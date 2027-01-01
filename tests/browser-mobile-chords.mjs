import {openDesktopMenu} from './desktop-menus-live.mjs';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// Exercise the real toolbar and typing fields with a local transport fixture.
const {chromium, firefox, webkit, devices} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT));
const engine = process.env.TTY_FIREFOX ? firefox : process.env.TTY_WEBKIT ? webkit : chromium;
// Run with xvfb-run for real browser shortcuts at the window manager boundary.
const physical = process.env.TTY_TEST_DESKTOP_SHORTCUTS === '1';
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const browser = await engine.launch({
  executablePath:process.env.TTY_FIREFOX || process.env.TTY_WEBKIT || process.env.TTY_CHROMIUM,
  headless:!physical,
  ...(engine === chromium ? {args:['--no-sandbox']} : {})
});

try {
  const page = await browser.newPage(physical ? {viewport:{width:1000,height:720}} : devices['iPhone 15']);
  if (!process.env.TTY_LIVE) {
    await page.route(site, route => route.fulfill({path:resolve('index.html'), contentType:'text/html'}));
  }
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const encoder = new TextEncoder(), decoder = new TextDecoder();
    const received = window.input = {terminal:'', desktop:[]};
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
          received.terminal += decoder.decode(data);
          return;
        }
        const message = JSON.parse(data);
        if (message.type === 'hello') {
          this.reply({type:'ready', v:1, session:'a'.repeat(32), resume:'A'.repeat(43), desktop:true});
          this.reply(encoder.encode('Mobile input fixture\r\n').buffer);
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
        } else if (message.type === 'desktop-key' || message.type === 'desktop-text') {
          received.desktop.push(message);
        } else if (message.type === 'ping') {
          this.reply({type:'pong', in:encoder.encode(received.terminal).length});
        }
      }
    }
    Object.defineProperty(window, 'TTYTerminalSocket', {get:() => FixtureSocket, set() {}});
  });

  await page.goto(site, {waitUntil:'domcontentloaded'});
  const link = new URL(site);
  link.hash = 'tty=v3.' + 'a'.repeat(64) + '.' + 'A'.repeat(43);
  await page.locator('#endpoint').fill(link.href);
  await page.locator('#username').fill('fixture');
  await page.locator('#connect').evaluate(button => button.form.requestSubmit(button));
  await page.getByText('Mobile input fixture', {exact:true}).waitFor().catch(async error => {
    throw new Error(await page.locator('#connect-error').textContent() || errors.join('; ') || error.message);
  });
  await page.locator('#connect-dialog').waitFor({state:'hidden'});
  if (physical) {
    const cdp = engine === chromium ? await page.context().newCDPSession(page) : null;
    const permission = setting => cdp.send('Browser.setPermission', {
      permission:{name:'keyboard-lock'}, setting, origin:new URL(site).origin
    });
    if (cdp) await permission('granted');
    await page.getByRole('button', {name:/Open desktop for terminal pane/}).click();
    await page.locator('.desktop-screen').waitFor();
    const capture = page.locator('.desktop-capture');
    const captured = () => page.waitForFunction(() => document.querySelector('.desktop-capture')?.getAttribute('aria-pressed') === 'true');
    const released = () => page.waitForFunction(() => document.querySelector('.desktop-capture')?.getAttribute('aria-pressed') === 'false');
    const assertWindowed = async () => {
      assert.equal(await capture.getAttribute('aria-pressed'), 'false');
      assert.equal(await page.evaluate(() => document.fullscreenElement), null);
    };
    await assertWindowed();
    await page.locator('.desktop-viewport').click();
    await assertWindowed();
    const control = page.locator('.desktop-control');
    await openDesktopMenu(page, 'Desktop controls');
    await control.click();
    await control.click();
    await assertWindowed();
    await openDesktopMenu(page, 'Pane actions');
    await page.getByRole('button', {name:/Fill window with pane/}).click();
    await assertWindowed();
    await page.getByRole('button', {name:/Show controls for pane/}).click();
    await openDesktopMenu(page, 'Pane actions');
    await page.getByRole('button', {name:/Restore pane/}).click();
    await openDesktopMenu(page, 'Desktop controls');
    await capture.click();
    await captured();
    assert(await page.evaluate(() => document.fullscreenElement?.matches('[data-desktop]')));
    await page.evaluate(() => { document.title = 'TTY keyboard capture fixture'; window.input.desktop.length = 0; });
    const windowId = execFileSync('xdotool', ['search', '--sync', '--onlyvisible', '--name', 'TTY keyboard capture fixture'],
      {encoding:'utf8', timeout:5000}).trim().split('\n').at(-1);
    const press = (...keys) => execFileSync('xdotool', ['windowfocus', '--sync', windowId, 'key',
      '--clearmodifiers', '--delay', '70', ...keys], {timeout:5000});
    press('ctrl+a', 'ctrl+w');
    await page.waitForFunction(() => window.input.desktop.some(entry => entry.code === 'KeyW'));
    // Focus is still inside the pane when one of its controls has focus.
    await page.locator('.pane-pull-tab').click();
    await openDesktopMenu(page, 'Desktop controls');
    await page.locator('.desktop-source').focus();
    press('ctrl+shift+n');
    await page.waitForFunction(() => window.input.desktop.some(entry => entry.code === 'KeyN'));
    const letters = await page.evaluate(() => window.input.desktop
      .filter(entry => /^Key[A-Z]$/.test(entry.code ?? '')).map(entry => [entry.code, entry.tap]));
    assert.deepEqual(letters, [['KeyA',true], ['KeyW',true], ['KeyN',true]]);
    assert.equal(await capture.getAttribute('aria-pressed'), 'true');
    const sequence = await page.evaluate(() => window.input.desktop.map(({code,down}) => [code,down]));
    let ctrl = false, shift = false;
    for (const [code, down] of sequence) {
      if (code === 'ControlLeft' || code === 'ControlRight') ctrl = down;
      if (code === 'ShiftLeft' || code === 'ShiftRight') shift = down;
      if (['KeyA', 'KeyW', 'KeyN'].includes(code)) assert(ctrl, code + ' reached the remote without Ctrl');
      if (code === 'KeyN') assert(shift, 'KeyN reached the remote without Shift');
    }
    await page.evaluate(() => document.exitFullscreen());
    await released();
    await page.locator('.desktop-viewport').click();
    assert.equal(await page.evaluate(() => document.fullscreenElement), null);

    // Reopening a pane and clicking its content are windowed interactions.
    await openDesktopMenu(page, 'Session tools');
    await page.getByRole('button', {name:/Return to terminal pane/}).click();
    await page.getByRole('button', {name:/Open desktop for terminal pane/}).click();
    await page.locator('.desktop-screen').waitFor();
    await assertWindowed();
    await page.locator('.desktop-viewport').click();
    await assertWindowed();
    await openDesktopMenu(page, 'Desktop controls');
    await capture.click();
    await captured();
    await page.evaluate(() => document.exitFullscreen());
    await released();

    // Toolbar Ctrl followed by a letter is safe even in windowed mode.
    await page.evaluate(() => { window.input.desktop.length = 0; });
    await openDesktopMenu(page, 'Desktop controls');
    await page.getByRole('button', {name:'Desktop keyboard', exact:true}).click();
    await page.getByRole('button', {name:'Ctrl', exact:true}).click();
    await page.keyboard.insertText('w');
    await page.waitForFunction(() => window.input.desktop.some(entry => entry.code === 'KeyW'));
    if (cdp) {
      await page.evaluate(() => {
        navigator.keyboard.lock = async () => { throw new DOMException('Permission denied', 'NotAllowedError'); };
      });
      await openDesktopMenu(page, 'Desktop controls');
      await capture.click();
      await page.getByText('Browser shortcut capture is unavailable. Use Desktop keyboard for shortcuts.').waitFor();
      assert.equal(await capture.getAttribute('aria-pressed'), 'false');
      assert.equal(await page.evaluate(() => document.fullscreenElement), null);
    }
    assert.deepEqual(errors, []);
    console.log('PASS', engine.name(), 'physical Ctrl+A, Ctrl+W and Ctrl+Shift+N reached the focused remote pane');
  } else {
    const terminal = page.locator('.xterm-helper-textarea');
    await terminal.focus();
    await page.evaluate(() => window.showMobileToolbar());
    const toolbar = page.locator('#soft-keys');
    const tap = name => toolbar.getByRole('button', {name, exact:true}).tap();
    const type = value => page.keyboard.insertText(value);
    const focused = field => field.evaluate(element => document.activeElement === element);

    await tap('Ctrl');
    assert(await focused(terminal));
    await type('w');
    await tap('Shift');
    await type('z');
    await tap('Alt');
    await type('dm');
    await tap('Escape');
    await type('e');
    await tap('Shift');
    await tap('Tab');
    await type('t');
    assert.equal(await page.evaluate(() => window.input.terminal), '\x17Z\x1bdm\x1be\x1b[Zt');

    await page.getByRole('button', {name:/Open desktop for terminal pane/}).tap();
    await page.locator('.desktop-screen').waitFor();
    await openDesktopMenu(page, 'Desktop controls');
    await page.getByRole('button', {name:'Desktop keyboard', exact:true}).tap();
    const typing = page.locator('.desktop-typing');
    await tap('Ctrl');
    assert(await focused(typing));
    await type('w');
    await tap('Ctrl');
    await tap('Shift');
    await tap('Alt');
    await type('qrest');
    await tap('Escape');
    await type('e');
    await tap('Alt');
    await tap('Tab');
    await type('t');
    await page.waitForFunction(() => window.input.desktop.some(entry => entry.text === 't'));
    const desktop = await page.evaluate(() => window.input.desktop.map(entry => entry.text ?? [entry.code, entry.down, entry.tap ?? false]));
    assert.deepEqual(desktop, [
      ['ControlLeft',true,false], ['KeyW',true,true], ['ControlLeft',false,false],
      ['ControlLeft',true,false], ['ShiftLeft',true,false], ['AltLeft',true,false],
      ['KeyQ',true,true], ['AltLeft',false,false], ['ShiftLeft',false,false], ['ControlLeft',false,false], 'rest',
      ['Escape',true,true], 'e',
      ['AltLeft',true,false], ['Tab',true,true], ['AltLeft',false,false], 't'
    ]);
    assert(await focused(typing));
    assert.deepEqual(errors, []);
    console.log('PASS', engine.name(), 'real mobile toolbar, terminal bytes, desktop chords and Escape/Tab with letters');
  }
} finally {
  await browser.close();
}
