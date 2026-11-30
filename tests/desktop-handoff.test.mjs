import assert from 'node:assert/strict';
import test from 'node:test';
import {createTTYDesktop} from '../shared/tty-desktop.mjs';

test('Relay keeps rendering until the candidate delivers its first desktop frame', async () => {
  class Element {
    options = [];
    style = {setProperty() {}};
    value = '';
    append(option) { this.options.push(option); this.value ||= option.value; }
    replaceChildren() { this.options = []; this.value = ''; }
    getContext() { return {drawImage() {}}; }
    addEventListener() {}
    setAttribute() {}
    showModal() { this.open = true; }
    close() { this.open = false; }
    blur() {}
  }
  const elements = new Map();
  const sockets = [];
  class Socket {
    readyState = 1;
    constructor() { sockets.push(this); }
    send() {}
    close() { this.closed = true; }
    message(value) { return this.onmessage({data: JSON.stringify(value)}); }
    pixels() { return this.onmessage({data: new Uint8Array([1]).buffer}); }
  }
  globalThis.document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    },
    createElement: () => new Element()
  };
  globalThis.window = {Guacamole:{Keyboard: class {}}, addEventListener() {}};
  globalThis.Image = class {
    naturalWidth = 10;
    naturalHeight = 10;
    async decode() {}
  };

  const desktop = createTTYDesktop(Socket);
  const session = {state:'online', resume:{host:'relay.fixture', key:'fixture'}, desktopAccess:true, socket:new Socket()};
  const ready = {type:'desktop-ready', sources:[{id:'desktop', title:'Full desktop'}], control:true};
  const offer = {type:'desktop-offer', host:'fixture.trycloudflare.com', key:'A'.repeat(43)};
  const frame = {type:'desktop-frame', bytes:1};
  const label = () => elements.get('desktop-status').textContent;

  try {
    desktop.open(session);
    const relay = sockets.at(-1);
    await relay.message(ready);
    await relay.message(frame);
    await relay.pixels();
    assert.match(label(), /^TTY Relay/);

    desktop.onSignal(session, offer);
    const incomplete = sockets.at(-1);
    await incomplete.message(ready);
    assert.equal(relay.closed, undefined);
    assert.match(label(), /^TTY Relay/);
    incomplete.onclose();
    assert.equal(relay.closed, undefined);
    assert.match(label(), /^TTY Relay/);

    desktop.onSignal(session, offer);
    const complete = sockets.at(-1);
    await complete.message(ready);
    await complete.message(frame);
    await complete.pixels();
    assert.equal(relay.closed, true);
    assert.match(label(), /^Cloudflare Tunnel/);
  } finally {
    desktop.disconnect(session);
  }
});
