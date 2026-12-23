import assert from 'node:assert/strict';
import test from 'node:test';
import {createTTYDesktop} from '../shared/tty-desktop.mjs';

test('Desktop keeps its dimensions and input mode through compression and transport changes', async (t) => {
  class Element {
    children = [];
    style = {};
    dataset = {};
    handlers = new Map();
    attributes = new Map();
    append(element) { this.children.push(element); }
    prepend() {}
    remove() {}
    getContext() { return {drawImage() {}, clearRect() {}}; }
    getBoundingClientRect() { return {left:0, top:0, width:240, height:120}; }
    addEventListener(type, handler) { this.handlers.set(type, [...this.handlers.get(type) ?? [], handler]); }
    emit(type, event = {}) {
      const detail = {currentTarget:this, preventDefault(){}, ...event};
      for (const handler of this.handlers.get(type) ?? []) handler(detail);
    }
    setPointerCapture() {}
    setAttribute(name, value) { this.attributes.set(name, value); }
    focus() {}
    blur() {}
  }
  const elements = new Map();
  const sockets = [];
  class Socket {
    readyState = 1;
    sent = [];
    constructor(_host, _key, direct, _avoid, _hostOnly, independent) {
      this.route = direct ? 'Cloudflare Tunnel' : independent ? 'NATS' : 'TTY Relay';
      if (independent) this.carrier = 'NATS';
      sockets.push(this);
    }
    send(value) { this.sent.push(JSON.parse(value)); }
    close() { this.closed = true; }
    message(value) { return this.onmessage({data: JSON.stringify(value)}); }
    pixels() { return this.onmessage({data: new Uint8Array([1]).buffer}); }
  }
  const template = {content:{cloneNode:() => ({querySelector(selector) {
    if (!elements.has(selector)) elements.set(selector, Object.assign(new Element(), {hidden:selector === '.desktop-source-menu'}));
    return elements.get(selector);
  }})}};
  globalThis.document = {
    getElementById: () => template,
    createElement: () => new Element(),
    addEventListener() {}
  };
  globalThis.window = {Guacamole:{Keyboard: class {}}, addEventListener() {}};
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.Image = class {
    naturalWidth = 10;
    naturalHeight = 10;
    async decode() {}
  };

  const desktop = createTTYDesktop(Socket);
  const session = {state:'online', resume:{host:'relay.fixture', key:'fixture'}, desktopAccess:true, socket:new Socket(),
    id:1, frame:new Element(), panel:new Element(), body:new Element(), paneActions:new Element(), desktopButton:new Element()};
  const ready = {type:'desktop-ready', backend:'x11', sources:[
    {id:'desktop', title:'Full desktop'}, {id:'blue', title:'Blue application'}
  ], control:true, keyboardTap:true};
  const offer = {type:'desktop-offer', host:'fixture.trycloudflare.com', key:'A'.repeat(43)};
  const frame = {type:'desktop-frame', bytes:1};
  const label = () => elements.get('.desktop-status').textContent;
  const realPerformance = globalThis.performance;
  let clock = 0;
  globalThis.performance = {now:() => clock};
  t.after(() => { globalThis.performance = realPerformance; });

  try {
    desktop.open(session);
    const relay = sockets.at(-1);
    assert.equal(desktop.route(session), undefined);
    await relay.message(ready);
    await relay.message({type:'desktop-selected', source:'desktop'});
    await new Promise(resolve => setTimeout(resolve, 5));
    const initialRequest = relay.sent.at(-1);
    assert.equal(initialRequest.type, 'desktop-frame');
    clock = 1000;
    await relay.message(frame);
    await relay.pixels();
    assert.match(label(), /^TTY Relay/);
    assert.equal(desktop.route(session), 'TTY Relay');
    assert.equal(session.frame.inert, true);
    assert.deepEqual(relay.sent.at(-1), {type:'desktop-control', enabled:true});
    const viewport = elements.get('.desktop-viewport');
    const screen = elements.get('.desktop-screen');
    const key = (type, repeat = false) => viewport.emit(type, {type, code:'KeyL', repeat});
    key('keydown');
    key('keydown');
    key('keyup');
    await Promise.resolve();
    assert.deepEqual(relay.sent.filter(message => message.type === 'desktop-key'), [
      {type:'desktop-key', code:'KeyL', down:true, tap:true}
    ]);

    // The toolbar clears its state in place. Capture it before clearing and
    // check every letter for each possible combination of the three latches.
    const empty = {Ctrl:false, Shift:false, Alt:false};
    const latched = {...empty};
    desktop.useModifiers({peek:() => latched, take:() => {
      const selected = {...latched};
      Object.assign(latched, empty);
      return selected;
    }});
    const typing = elements.get('.desktop-typing');
    const sentKeys = from => relay.sent.slice(from).filter(message => message.type === 'desktop-key')
      .map(({code, down, tap}) => [code, down, tap ?? false]);
    let mark;
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    const names = ['Ctrl', 'Shift', 'Alt'], codes = ['ControlLeft', 'ShiftLeft', 'AltLeft'];
    for (let mask = 1; mask < 8; mask++) {
      const held = codes.filter((code, index) => mask & (1 << index));
      for (const letter of 'abcdefghijklmnopqrstuvwxyz') {
        for (const [index, name] of names.entries()) latched[name] = !!(mask & (1 << index));
        mark = relay.sent.length;
        typing.value = letter;
        typing.emit('input');
        await tick();
        assert.deepEqual(sentKeys(mark), [
          ...held.map(code => [code, true, false]),
          ['Key' + letter.toUpperCase(), true, true],
          ...held.slice().reverse().map(code => [code, false, false])
        ]);
        assert.deepEqual(latched, empty);
      }
    }
    mark = relay.sent.length;
    latched.Ctrl = true;
    typing.value = 'ab';
    typing.emit('input');
    await tick();
    assert.deepEqual(sentKeys(mark), [['ControlLeft', true, false], ['KeyA', true, true], ['ControlLeft', false, false]]);
    assert.deepEqual(relay.sent.slice(mark).filter(message => message.type === 'desktop-text'), [{type:'desktop-text', text:'b'}]);

    mark = relay.sent.length;
    latched.Shift = true;
    typing.emit('keydown', {key:'Tab', code:''});
    typing.emit('keydown', {key:'Escape', code:'Unidentified'});
    typing.emit('keydown', {key:'x', code:'KeyX', ctrlKey:true});
    await tick();
    assert.deepEqual(sentKeys(mark), [
      ['ShiftLeft', true, false], ['Tab', true, true], ['ShiftLeft', false, false],
      ['Escape', true, true], ['ControlLeft', true, false], ['KeyX', true, true], ['ControlLeft', false, false]
    ]);

    mark = relay.sent.length;
    viewport.emit('keydown', {key:'a', code:'KeyA', ctrlKey:true});
    viewport.emit('keydown', {key:'w', code:'KeyW', ctrlKey:true});
    await tick();
    assert.deepEqual(sentKeys(mark), [
      ['ControlLeft', true, false], ['KeyA', true, true], ['ControlLeft', false, false],
      ['ControlLeft', true, false], ['KeyW', true, true], ['ControlLeft', false, false]
    ]);

    const touch = (type, clientX, clientY, timeStamp) =>
      viewport.emit(type, {pointerType:'touch', pointerId:7, clientX, clientY, timeStamp});
    const pointerButtons = from => relay.sent.slice(from).filter(message => message.type === 'desktop-pointer')
      .map(message => message.buttons);
    // Double tap and hold presses the left button and drags until the finger lifts.
    mark = relay.sent.length;
    touch('pointerdown', 120, 60, 10000);
    touch('pointerup', 120, 60, 10080);
    touch('pointerdown', 124, 62, 10250);
    touch('pointermove', 150, 60, 10300);
    touch('pointerup', 150, 60, 10400);
    assert.deepEqual(pointerButtons(mark), [1, 0, 1, 1, 0]);
    // Holding the second tap presses under the finger, not back at the first tap.
    mark = relay.sent.length;
    touch('pointerdown', 120, 60, 50000);
    touch('pointerup', 120, 60, 50080);
    touch('pointerdown', 124, 62, 50250);
    await new Promise(resolve => setTimeout(resolve, 240));
    touch('pointerup', 124, 62, 50600);
    const held = relay.sent.slice(mark).filter(message => message.type === 'desktop-pointer');
    assert.deepEqual(held.map(message => message.buttons), [1, 0, 1, 0]);
    assert.deepEqual([held.at(-2).x, held.at(-2).y], [64 / 120, 62 / 120]);
    // A quick double tap is a double-click on the first tap's spot, with no drag.
    mark = relay.sent.length;
    touch('pointerdown', 120, 60, 30000);
    touch('pointerup', 120, 60, 30060);
    touch('pointerdown', 126, 63, 30200);
    touch('pointermove', 128, 64, 30230);
    touch('pointerup', 128, 64, 30260);
    const clicks = relay.sent.slice(mark).filter(message => message.type === 'desktop-pointer');
    assert.deepEqual(clicks.map(message => message.buttons), [1, 0, 1, 0]);
    assert.deepEqual(clicks.map(message => [message.x, message.y]), Array(4).fill([.5, .5]));
    assert.equal(screen.style.width, '120px');
    assert.equal(screen.style.transform, 'translate(60px, 0px)');
    elements.get('.desktop-mode').emit('click');
    viewport.emit('pointerdown', {clientX:60, clientY:90, button:2, buttons:2});
    assert.equal(screen.style.width, '240px');
    assert.equal(screen.style.transform, 'translate(0px, -120px)');
    assert.deepEqual(relay.sent.at(-1), {type:'desktop-pointer', x:.25, y:.875, buttons:2, wheel:0});
    viewport.emit('pointerdown', {clientX:60, clientY:30, button:0, buttons:1});
    assert.equal(screen.style.transform, 'translate(0px, 0px)');
    assert.deepEqual(relay.sent.at(-1), {type:'desktop-pointer', x:.25, y:.125, buttons:1, wheel:0});

    viewport.getBoundingClientRect = () => ({left:0, top:0, width:120, height:240});
    for (const [clientX, offset, x] of [[15, 0, .0625], [30, 0, .125], [60, -60, .5], [90, -120, .875], [105, -120, .9375]]) {
      viewport.emit('pointerdown', {clientX, clientY:120, button:0, buttons:1});
      assert.equal(screen.style.transform, `translate(${offset}px, 0px)`);
      assert.deepEqual(relay.sent.at(-1), {type:'desktop-pointer', x, y:.5, buttons:1, wheel:0});
    }
    delete viewport.getBoundingClientRect;
    viewport.emit('pointerdown', {clientX:60, clientY:30, button:0, buttons:1});

    await new Promise(resolve => setTimeout(resolve, 25));
    const nextRequest = relay.sent.findLast(message => message.type === 'desktop-frame');
    assert.equal(nextRequest.width, initialRequest.width);
    assert(nextRequest.quality < initialRequest.quality);
    // A long press tolerates small finger movement and right-clicks.
    mark = relay.sent.length;
    touch('pointerdown', 60, 30, 20000);
    touch('pointermove', 70, 30, 20100);
    await new Promise(resolve => setTimeout(resolve, 560));
    touch('pointerup', 70, 30, 20600);
    assert.deepEqual(pointerButtons(mark), [2, 0]);
    // Holding the second tap still presses the button before the finger lifts.
    mark = relay.sent.length;
    touch('pointerdown', 60, 30, 40000);
    touch('pointerup', 60, 30, 40060);
    touch('pointerdown', 60, 30, 40200);
    await new Promise(resolve => setTimeout(resolve, 240));
    assert.deepEqual(pointerButtons(mark), [1, 0, 1]);
    touch('pointerup', 60, 30, 40600);
    assert.deepEqual(pointerButtons(mark), [1, 0, 1, 0]);

    const trigger = elements.get('.desktop-source');
    const menu = elements.get('.desktop-source-menu');
    trigger.emit('click');
    assert.equal(trigger.attributes.get('aria-expanded'), 'true');
    const blue = menu.children[1];
    await relay.message({type:'desktop-sources', sources:[
      ...ready.sources, {id:'orange', title:'Orange application'}
    ]});
    assert.equal(menu.hidden, false);
    assert.equal(menu.children[1], blue);
    blue.emit('click');
    assert.equal(menu.hidden, true);
    assert.deepEqual(relay.sent.at(-1), {type:'desktop-select', source:'blue'});

    desktop.onSignal(session, offer);
    const incomplete = sockets.at(-1);
    await incomplete.message(ready);
    assert.equal(relay.closed, undefined);
    assert.match(label(), /^TTY Relay/);
    assert.equal(desktop.route(session), 'TTY Relay');
    incomplete.onclose();
    assert.equal(relay.closed, undefined);
    assert.match(label(), /^TTY Relay/);

    desktop.onSignal(session, offer);
    const complete = sockets.at(-1);
    await complete.message(ready);
    await complete.message({type:'desktop-selected', source:'blue'});
    await complete.message(frame);
    await complete.pixels();
    assert.equal(relay.closed, true);
    assert.match(label(), /^Cloudflare Tunnel/);
    assert.equal(desktop.route(session), 'Cloudflare Tunnel');
    assert.deepEqual(complete.sent.at(-1), {type:'desktop-control', enabled:true});

    t.mock.timers.enable({apis:['setTimeout']});
    complete.onclose();
    const recovered = sockets.at(-1);
    await recovered.message(ready);
    await recovered.message({type:'desktop-selected', source:'blue'});
    await recovered.message(frame);
    await recovered.pixels();
    assert.match(label(), /^TTY Relay/);
    assert.equal(screen.style.transform, 'translate(0px, 0px)');
    assert.deepEqual(recovered.sent.at(-1), {type:'desktop-control', enabled:true});

    recovered.onclose();
    assert.equal(desktop.isOpen(session), true);
    assert.equal(desktop.route(session), undefined);
    assert.equal(screen.hidden, false);
    assert.equal(label(), 'Reconnecting desktop…');
    t.mock.timers.tick(500);
    const interrupted = sockets.at(-1);
    assert.notEqual(interrupted, recovered);
    await interrupted.message({type:'desktop-error', message:'The desktop provider disconnected or timed out.'});
    t.mock.timers.tick(999);
    assert.equal(sockets.at(-1), interrupted);
    t.mock.timers.tick(1);
    const reconnected = sockets.at(-1);
    await reconnected.message(ready);
    assert.deepEqual(reconnected.sent.at(-1), {type:'desktop-select', source:'blue'});
    await reconnected.message({type:'desktop-selected', source:'blue'});
    await reconnected.message(frame);
    await reconnected.pixels();
    assert.match(label(), /^TTY Relay/);
    key('keydown', true);
    key('keyup');
    await Promise.resolve();
    assert.equal(reconnected.sent.some(message => message.type === 'desktop-key'), false);
    assert.equal(elements.get('.desktop-mode').attributes.get('aria-pressed'), 'true');

    desktop.suspend(session);
    session.state = 'reconnecting';
    t.mock.timers.tick(10000);
    assert.equal(sockets.at(-1), reconnected);
    assert.equal(screen.hidden, false);
    assert.equal(session.frame.inert, true);

    session.state = 'online';
    desktop.restore(session);
    const resumed = sockets.at(-1);
    assert.notEqual(resumed, reconnected);
    await resumed.message({...ready, tileSize:96, stream:1});
    const selected = resumed.sent.at(-1);
    assert.deepEqual(selected, {type:'desktop-select', source:'blue', selection:1});
    await resumed.message({type:'desktop-selected', source:'blue', selection:1});
    assert.equal(resumed.sent.at(-1).type, 'desktop-stream');
    assert.equal(resumed.sent.at(-1).window, 2);
    const revision = {...frame, selection:1, size:[10, 10]};
    await resumed.message({...revision, seq:1, base:0});
    await resumed.pixels();
    assert.equal(resumed.sent.at(-1).type, 'desktop-stream-ack');
    assert.equal(resumed.sent.at(-1).seq, 1);
    assert.equal(resumed.sent.at(-1).resync, false);
    await resumed.message({...revision, seq:3, base:2, tiles:[0]});
    await resumed.pixels();
    assert.equal(resumed.sent.at(-1).resync, true);
    await resumed.message({...revision, seq:4, base:3, tiles:[0]});
    await resumed.pixels();
    assert.equal(resumed.sent.at(-1).resync, false);
    await resumed.message({...revision, seq:5, base:0});
    await resumed.pixels();
    assert.equal(resumed.sent.at(-1).seq, 5);
    assert.equal(resumed.sent.at(-1).resync, false);
    assert.equal(resumed.sent.some(message => message.type === 'desktop-frame'), false);

    desktop.onSignal(session, offer);
    const fast = sockets.at(-1);
    await fast.message({...ready, tileSize:96, stream:1});
    await fast.message({type:'desktop-selected', source:'blue', selection:1});
    assert.equal(fast.sent.at(-1).window, 4);
    await fast.message({...revision, seq:1, base:0});
    await fast.pixels();
    assert.equal(desktop.route(session), 'Cloudflare Tunnel');
    assert.equal(resumed.closed, undefined);
    assert.deepEqual(resumed.sent.at(-1), {type:'desktop-select', source:'blue', selection:2});
    const pauseMark = resumed.sent.length;
    // Drain a frame sent before the old provider received its selection reset.
    await resumed.message({...revision, seq:6, base:5, tiles:[0]});
    await resumed.pixels();
    await resumed.message({type:'desktop-selected', source:'blue', selection:2});
    assert.equal(resumed.sent.length, pauseMark);
    fast.onclose();
    assert.equal(sockets.at(-1), fast, 'Failback must not create a new relay socket');
    assert.deepEqual(resumed.sent.at(-1), {type:'desktop-select', source:'blue', selection:3});
    await resumed.message({type:'desktop-selected', source:'blue', selection:3});
    assert.equal(resumed.sent.at(-1).type, 'desktop-stream');
    await resumed.message({...revision, selection:3, seq:7, base:0});
    await resumed.pixels();
    assert.equal(desktop.route(session), 'TTY Relay');
    assert.equal(resumed.sent.at(-1).seq, 7);
    resumed.onclose();
    assert.equal(desktop.open(session), false);
    t.mock.timers.tick(10000);
    assert.equal(sockets.at(-1), fast);

    // MQTT can continue receiving a frame while its slow broker takes longer
    // than the former eight-second whole-frame deadline. An independent path
    // can upgrade it even while Cloudflare is cooling down.
    desktop.open(session);
    const mqtt = sockets.at(-1);
    mqtt.route = mqtt.carrier = 'MQTT';
    await mqtt.message({...ready, tileSize:96, stream:1});
    const mqttSource = mqtt.sent.at(-1).source;
    await mqtt.message({type:'desktop-selected', source:mqttSource, selection:1});
    assert.equal(mqtt.sent.at(-1).width, 1280);
    assert.equal(mqtt.sent.at(-1).window, 1);
    desktop.onSignal(session, {type:'desktop-upgrade-unavailable', retryAfter:120});
    await mqtt.message({...revision, bytes:2, selection:1, seq:1, base:0});
    clock += 5000;
    t.mock.timers.tick(5000);
    await mqtt.pixels();
    const alternate = sockets.at(-1);
    assert.notEqual(alternate, mqtt);
    assert.equal(alternate.carrier, 'NATS');
    clock += 5000;
    t.mock.timers.tick(5000);
    await mqtt.pixels();
    assert.equal(desktop.route(session), 'MQTT');
    assert.equal(mqtt.closed, undefined);
    await alternate.message({...ready, tileSize:96, stream:1});
    await alternate.message({type:'desktop-selected', source:mqttSource, selection:1});
    await alternate.message({...revision, selection:1, seq:1, base:0});
    await alternate.pixels();
    assert.equal(desktop.route(session), 'NATS');
    assert.equal(mqtt.closed, undefined, 'The original carrier stays authenticated');
    await mqtt.message({type:'desktop-selected', source:mqttSource, selection:2});
    alternate.onclose();
    assert.equal(sockets.at(-1), alternate, 'Failover reuses the parked broker');
    await mqtt.message({type:'desktop-selected', source:mqttSource, selection:3});
    await mqtt.message({...revision, selection:3, seq:2, base:0});
    await mqtt.pixels();
    assert.equal(desktop.route(session), 'MQTT');
  } finally {
    desktop.disconnect(session);
  }
  assert.equal(session.frame.inert, false);
});
