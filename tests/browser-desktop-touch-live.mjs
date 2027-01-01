import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// Real touch events drive the desktop pointer pipeline so the double tap and hold
// gesture is checked the way a phone delivers it. Set TTY_FIREFOX or TTY_WEBKIT to
// run the same assertions in those engines.
const {chromium, firefox, webkit, devices} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const engine = process.env.TTY_FIREFOX ? firefox : process.env.TTY_WEBKIT ? webkit : chromium;
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const browser = await engine.launch({
  executablePath:process.env.TTY_FIREFOX || process.env.TTY_WEBKIT || process.env.TTY_CHROMIUM,
  ...(engine === chromium ? {args:['--no-sandbox', '--disable-quic']} : {})
});

try {
  const page = await browser.newPage({...devices['iPhone 15'], isMobile:engine !== firefox});
  if (!process.env.TTY_LIVE) {
    await page.route(site, route => route.fulfill({path:resolve('index.html'), contentType:'text/html'}));
  }
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const encoder = new TextEncoder(), decoder = new TextDecoder();
    window.input = {desktop:[]};
    window.showMobileToolbar = () => {
      const height = visualViewport.height - 300;
      Object.defineProperty(visualViewport, 'height', {get:() => height});
      visualViewport.dispatchEvent(new Event('resize'));
    };
    function picture() {
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 48;
      return Uint8Array.from(atob(canvas.toDataURL('image/jpeg').split(',')[1]), c => c.charCodeAt(0)).buffer;
    }
    class FixtureSocket {
      readyState = WebSocket.CONNECTING;
      route = 'TTY Relay';
      tail = Promise.resolve();
      painted = false;
      constructor() {
        queueMicrotask(() => {
          this.readyState = WebSocket.OPEN;
          this.onopen?.();
        });
      }
      reply(value) {
        this.tail = this.tail.then(() => this.onmessage?.({data:value instanceof ArrayBuffer ? value : JSON.stringify(value)}));
      }
      close() { this.readyState = WebSocket.CLOSED; }
      send(data) {
        if (typeof data !== 'string') {
          return;
        }
        const message = JSON.parse(data);
        if (message.type === 'hello') {
          this.reply({type:'ready', v:1, session:'a'.repeat(32), resume:'A'.repeat(43), desktop:true});
          this.reply(encoder.encode('Desktop touch fixture\r\n').buffer);
        } else if (message.type === 'desktop') {
          this.reply({type:'desktop-ready', backend:'x11', control:true, keyboardTap:true,
            sources:[{id:'desktop', title:'Full desktop'}]});
        } else if (message.type === 'desktop-select') {
          this.reply({type:'desktop-selected', source:'desktop'});
        } else if (message.type === 'desktop-frame' && !this.painted) {
          this.painted = true;
          const image = picture();
          this.reply({type:'desktop-frame', bytes:image.byteLength});
          this.reply(image);
        } else if (message.type === 'desktop-frame') {
          this.reply({type:'desktop-unchanged'});
        } else if (message.type === 'desktop-pointer') {
          window.input.desktop.push(message);
        } else if (message.type === 'desktop-key' || message.type === 'desktop-text') {
          window.input.desktop.push(message);
        }
      }
    }
    Object.defineProperty(window, 'TTYTerminalSocket', {get:() => FixtureSocket, set(){}});
  });

  await page.goto(site, {waitUntil:'domcontentloaded'});
  const link = new URL(site);
  link.hash = 'tty=v3.' + 'a'.repeat(64) + '.' + 'A'.repeat(43);
  const terminal = () => page.locator('.terminal-panel[data-active="true"]');
  const connect = async user => {
    await page.locator('#endpoint').fill(link.href);
    await page.locator('#username').fill(user);
    await page.locator('#connect').evaluate(button => button.form.requestSubmit(button));
    await terminal().getByText('Desktop touch fixture', {exact:true}).waitFor();
    await page.locator('#connect-dialog').waitFor({state:'hidden'});
  };
  const showDesktop = () => terminal().getByRole('button', {name:/Open desktop for terminal pane/}).tap();
  await connect('fixture');
  await showDesktop();
  await page.locator('.desktop-screen').waitFor();
  const panel = page.locator('.terminal-panel[data-desktop]');
  const bar = panel.locator('.pane-bar');
  assert.equal(await bar.getByRole('button', {name:/^(Pane actions|Session tools|Desktop controls)$/}).count(), 3);
  const paneActions = bar.getByRole('button', {name:'Pane actions'});
  const tools = bar.getByRole('button', {name:'Session tools'});
  const controls = bar.getByRole('button', {name:'Desktop controls'});
  assert.equal(await controls.evaluate(button => getComputedStyle(button, '::after').content), 'none');
  const menu = name => bar.getByRole('group', {name, exact:true});
  assert.equal(await bar.locator(':popover-open').count(), 0);
  await paneActions.tap();
  await menu('Pane actions').getByRole('button', {name:/Close terminal pane/}).waitFor();
  await menu('Pane actions').getByRole('button', {name:/Minimize session/}).waitFor();
  await menu('Pane actions').getByRole('button', {name:/Desktop sharing/}).waitFor();
  await tools.tap();
  await menu('Pane actions').waitFor({state:'hidden'});
  await menu('Session tools').getByRole('button', {name:/Return to terminal pane/}).waitFor();
  await menu('Session tools').getByRole('button', {name:/Serial device/}).waitFor();
  await menu('Session tools').getByRole('button', {name:/Browse files/}).waitFor();
  await controls.tap();
  await menu('Session tools').waitFor({state:'hidden'});
  await menu('Desktop controls').getByRole('button', {name:'Desktop keyboard'}).waitFor();
  await menu('Desktop controls').getByRole('button', {name:/Change desktop source/}).tap();
  await menu('Desktop controls').getByRole('button', {name:'Full desktop', exact:true}).tap();
  await page.keyboard.press('Escape');
  await menu('Desktop controls').waitFor({state:'hidden'});
  await paneActions.tap();
  await menu('Pane actions').getByRole('button', {name:/Fill window/}).tap();
  await panel.locator('.pane-pull-tab').tap();
  await paneActions.tap();
  await menu('Pane actions').getByRole('button', {name:/Restore pane/}).tap();
  assert.equal(await panel.getAttribute('data-full-window'), null);
  assert.equal(await bar.locator(':popover-open').count(), 0);
  console.log('PASS three compact desktop menus, display picker, and full-window restore on touch');
  await page.evaluate(() => window.showMobileToolbar());
  const viewport = page.locator('.desktop-viewport');
  const box = await viewport.boundingBox();
  assert.ok(box, 'the desktop viewport is laid out');
  const at = (fx, fy) => ({x:Math.round(box.x + box.width * fx), y:Math.round(box.y + box.height * fy)});
  // Synthetic touch pointers reach every engine's pointer pipeline. The desktop
  // captures the pointer for the gesture, which a synthetic id never owns.
  await page.evaluate(() => {
    document.querySelector('.desktop-viewport').setPointerCapture = () => {};
  });
  let finger = {x:0, y:0};
  const touch = (type, points) => page.evaluate(({type, points, finger}) => {
    const name = {touchStart:'pointerdown', touchMove:'pointermove', touchEnd:'pointerup'}[type];
    const target = points.length ? points[points.length - 1] : finger;
    document.querySelector('.desktop-viewport').dispatchEvent(new PointerEvent(name, {
      pointerType:'touch', pointerId:1, clientX:target.x, clientY:target.y, bubbles:true, cancelable:true
    }));
  }, {type, points, finger});
  const tap = async (point, hold = 0) => {
    finger = point;
    await touch('touchStart', [point]);
    if (hold) await page.waitForTimeout(hold);
    await touch('touchEnd', []);
  };
  const dragFrom = async (point, to, hold) => {
    finger = point;
    await touch('touchStart', [point]);
    if (hold) await page.waitForTimeout(hold);
    for (let step = 1; step <= 4; step++) {
      await touch('touchMove', [{
        x:Math.round(point.x + (to.x - point.x) * step / 4),
        y:Math.round(point.y + (to.y - point.y) * step / 4)
      }]);
      await page.waitForTimeout(16);
    }
    await touch('touchEnd', []);
  };
  const pointers = async () => {
    await page.evaluate(() => { window.input.desktop.length = 0; });
    return async () => page.evaluate(() => window.input.desktop
      .filter(entry => entry.type === 'desktop-pointer').map(entry => [entry.buttons, entry.x, entry.y]));
  };

  // The press for a held second tap must land under the finger rather than back
  // at the first tap, so a double tap and hold drags from where it pressed.
  const first = at(.4, .5), second = at(.44, .53);
  const singleTap = async (point) => {
    finger = point;
    await page.waitForTimeout(400);            // let any double-tap window expire
    const collect = await pointers();
    await tap(point, 40);
    const got = await collect();
    assert.deepEqual(got.map(entry => entry[0]), [1, 0], 'a lone tap is a single click');
    return [got[0][1], got[0][2]];
  };
  const run = async (gap, hold, to) => {
    const collect = await pointers();
    await tap(first, 40);
    await page.waitForTimeout(gap);
    if (to) await dragFrom(second, at(...to), hold);
    else await tap(second, hold);
    return collect();
  };
  const assertHeldUnderFinger = (got, pressAt) => {
    assert.ok(got.some(entry => entry[0] === 1), 'the left button is pressed');
    assert.equal(got.at(-1)[0], 0, 'the left button is released when the finger lifts');
    assert.equal(got[2][0], 1, 'the held second tap presses the left button');
    assert.ok(Math.abs(got[2][1] - pressAt[0]) < .02 && Math.abs(got[2][2] - pressAt[1]) < .02,
      'the press lands under the finger, not back at the first tap');
  };

  const pressAt = await singleTap(second);
  await page.waitForTimeout(400);

  // A quick double tap is a double-click: two presses and no held button.
  assert.deepEqual((await run(60, 40, null)).map(entry => entry[0]), [1, 0, 1, 0]);
  // Holding the second tap and dragging keeps the button down until it lifts.
  assertHeldUnderFinger(await run(60, 260, [.62, .5]), pressAt);
  // Slower human double taps and longer holds still press under the finger.
  for (const gap of [200, 340, 420, 600]) {
    assertHeldUnderFinger(await run(gap, 260, [.62, .5]), pressAt);
  }
  for (const hold of [700, 1200]) {
    assertHeldUnderFinger(await run(60, hold, [.62, .5]), pressAt);
  }

  assert.deepEqual(errors, []);
  console.log('PASS double tap and hold becomes click and drag with real touch events');

  await page.reload();
  await terminal().locator('.desktop-screen').waitFor();
  await controls.tap();
  const keyboard = menu('Desktop controls').getByRole('button', {name:'Desktop keyboard', exact:true});
  await page.waitForFunction(() => {
    const button = document.querySelector('.pane-action-popover:popover-open .desktop-keyboard');
    if (!button) return false;
    const {x,y,width,height} = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  });
  const center = async locator => {
    const {x,y,width,height} = await locator.boundingBox();
    return {x:Math.round(x + width / 2), y:Math.round(y + height / 2)};
  };
  await keyboard.click({trial:true});
  const start = await center(keyboard);
  const cdp = engine === chromium ? await page.context().newCDPSession(page) : null;
  const pinGesture = cdp ? (type, point) => cdp.send('Input.dispatchTouchEvent', {
    type:{down:'touchStart', move:'touchMove', up:'touchEnd'}[type], touchPoints:point ? [point] : []
  }) : (type, point) => type === 'up' ? page.mouse.up() : type === 'move'
    ? page.mouse.move(point.x, point.y) : page.mouse.move(point.x, point.y).then(() => page.mouse.down());
  await pinGesture('down', start);
  const pinGroup = () => terminal().getByRole('group', {name:'Pinned desktop actions'});
  await terminal().locator('.pane-pin-ghost:popover-open').waitFor({state:'attached'});
  const target = await center(pinGroup());
  await pinGesture('move', target);
  await pinGesture('up');
  const pinnedKeyboard = () => pinGroup().getByRole('button', {name:'Desktop keyboard', exact:true});
  await pinnedKeyboard().waitFor();
  assert.equal(await terminal().locator('.desktop-typing').evaluate(field => field === document.activeElement), false);
  await pinnedKeyboard().tap();
  await page.waitForFunction(() => document.activeElement?.matches('.desktop-typing'));
  assert.equal(await bar.locator('.pane-action-popover:popover-open').count(), 0);
  console.log('PASS press and drag pins Desktop keyboard without sending a click or opening a menu');

  const pinFromMenu = async name => {
    await controls.tap();
    await menu('Desktop controls').getByRole('button', {name}).press('Shift+F10');
    await bar.getByRole('button', {name:'Pin to pane bar', exact:true}).click();
    await page.keyboard.press('Escape');
  };
  await pinFromMenu('Viewport mode: Fit');
  await pinGroup().getByRole('button', {name:'Viewport mode: Fit', exact:true}).tap();
  await pinGroup().getByRole('button', {name:'Viewport mode: Cover', pressed:true}).waitFor();
  await pinFromMenu(/Change desktop source/);
  await pinGroup().getByRole('button', {name:/Change desktop source/}).tap();
  await menu('Desktop controls').getByRole('button', {name:'Full desktop', exact:true}).tap();
  await page.keyboard.press('Escape');

  await page.locator('#add-session').tap();
  await connect('another');
  await showDesktop();
  await pinnedKeyboard().waitFor();
  await page.reload();
  await terminal().locator('.desktop-screen').waitFor();
  await pinnedKeyboard().waitFor();
  const holdPin = async () => {
    await pinnedKeyboard().click({trial:true});
    const point = await center(pinnedKeyboard());
    await pinGesture('down', point);
    await terminal().locator('.pane-pin-ghost:popover-open').waitFor({state:'attached'});
    return point;
  };
  const outside = await center(terminal().locator('.desktop-screen'));
  const discard = terminal().locator('.pane-pin-ghost[data-discard]:popover-open');
  await holdPin();
  await pinGesture('up');
  await terminal().getByRole('button', {name:'Unpin from pane bar', exact:true}).waitFor();
  await page.keyboard.press('Escape');
  const origin = await holdPin();
  await pinGesture('move', {x:origin.x - 24, y:origin.y});
  await pinGesture('move', outside);
  await discard.waitFor({state:'attached'});
  await pinGesture('move', origin);
  await pinGesture('up');
  await pinnedKeyboard().waitFor();
  assert.equal(await terminal().locator('.pane-action-popover:popover-open').count(), 0);

  const desktopInputs = await page.evaluate(() => window.input.desktop.length);
  await holdPin();
  await page.waitForTimeout(250);
  await pinGesture('move', outside);
  await discard.waitFor({state:'attached'});
  await pinGesture('up');
  await cdp?.detach();
  await pinnedKeyboard().waitFor({state:'hidden'});
  assert.equal(await page.evaluate(() => window.input.desktop.length), desktopInputs);
  await controls.tap();
  await keyboard.waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#tabs').getByRole('tab', {name:/, fixture/}).click();
  await terminal().locator('.desktop-screen').waitFor();
  await pinGroup().getByRole('button', {name:/Viewport mode:/}).waitFor();
  assert.equal(await pinnedKeyboard().count(), 0);
  await page.reload();
  await terminal().locator('.desktop-screen').waitFor();
  await pinGroup().getByRole('button', {name:/Viewport mode:/}).waitFor();
  assert.equal(await pinnedKeyboard().count(), 0);
  assert.deepEqual(errors, []);
  console.log('PASS pinned action state, source selection, reload, and drag out to unpin');

} finally {
  await browser.close();
}
