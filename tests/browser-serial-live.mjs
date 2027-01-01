import {openDesktopMenu} from './desktop-menus-live.mjs';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const {chromium} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM});
try {
  const page = await browser.newPage({viewport:{width:390, height:844}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  if (!process.env.TTY_LIVE) {
    await page.route(site, route => route.fulfill({path:resolve('index.html'), contentType:'text/html'}));
  }
  await page.addInitScript(() => {
    const fixture = window.serialFixture = {selected:0, closed:0, deviceInput:[], hostInput:[], acks:0, supported:true};
    const port = fixture.port = new EventTarget();
    port.getInfo = () => ({usbVendorId:0x1234, usbProductId:0x5678});
    port.open = async settings => {
      fixture.settings = settings;
      port.readable = new ReadableStream({start(controller) { fixture.deviceOutput = controller; }});
      port.writable = new WritableStream({write(bytes) { fixture.deviceInput.push(...bytes); }});
    };
    port.close = async () => {
      if (port.readable.locked || port.writable.locked) throw new Error('The serial streams are still locked.');
      fixture.closed++;
    };
    fixture.serialAPI = {getPorts:async () => fixture.selected ? [port] : [], requestPort: async () => {
      if (!navigator.userActivation.isActive) throw new Error('Missing browser user activation.');
      fixture.selected++;
      return port;
    }};
    Object.defineProperty(navigator, 'serial', {value:undefined, configurable:true});

    class Socket {
      readyState = WebSocket.CONNECTING;
      constructor() {
        queueMicrotask(() => {
          this.readyState = WebSocket.OPEN;
          this.onopen?.();
        });
      }
      reply(data) {
        queueMicrotask(() => this.onmessage?.({data: data instanceof ArrayBuffer ? data : JSON.stringify(data)}));
      }
      close() {
        this.readyState = WebSocket.CLOSED;
        queueMicrotask(() => this.onclose?.({}));
      }
      send(data) {
        if (typeof data !== 'string') {
          if (fixture.serial !== this) throw new Error('Serial bytes reached the terminal connection.');
          fixture.hostInput.push(...data);
          this.reply({type:'serial-ack', bytes:data.byteLength});
          return;
        }
        const request = JSON.parse(data);
        if (request.type === 'hello' || request.type === 'fork') {
          fixture.terminal = this;
          this.reply({type:'ready', v:1, session:'a'.repeat(32), resume:'A'.repeat(43), serial:fixture.supported,
            serialRemote:fixture.supported, desktop:true, files:true});
        }
        if (request.type === 'ping') this.reply({type:'pong', in:0});
        if (request.type === 'serial') {
          if (request.mode === 'list') {
            this.reply({type:'serial-devices', devices:[{path:'/dev/ttyUSB0',available:true}, {path:'/dev/ttyACM0',available:false}]});
            return;
          }
          fixture.serial = this;
          fixture.request = request;
          this.reply({type:'serial-ready', path:request.mode === 'remote' ? request.path : '/dev/pts/37'});
        }
        if (request.type === 'serial-ack') fixture.acks += request.bytes;
      }
    }
    Object.defineProperty(window, 'TTYTerminalSocket', {get:() => Socket, set() {}});
  });

  await page.goto(site);
  await page.locator('#endpoint').fill(site + '#tty=v3.' + 'a'.repeat(64) + '.' + 'A'.repeat(43));
  await page.locator('#username').fill('fixture');
  await page.locator('#connect').click();
  const button = page.locator('#terminal-1 .pane-serial');
  await button.waitFor();
  const tabMode = page.locator('#tab-1 .tab-mode');
  assert.equal(await tabMode.getAttribute('aria-label'), 'Terminal');
  await page.getByRole('button', {name:'Open desktop for terminal pane 1'}).click();
  await page.locator('#tab-1 .tab-mode[data-mode="desktop"]').waitFor();
  const desktop = page.locator('.terminal-panel[data-desktop="true"]');
  const share = desktop.getByRole('button', {name:'Desktop sharing for pane 1'});
  await openDesktopMenu(desktop, 'Pane actions');
  await share.click();
  await page.locator('#share-dialog').waitFor();
  await page.locator('#share-close').click();
  await page.locator('#share-dialog').waitFor({state:'hidden'});
  await openDesktopMenu(desktop, 'Session tools');
  await button.click();
  await page.locator('#serial-device-select').locator('option[value="/dev/ttyUSB0"]').waitFor({state:'attached'});
  assert.equal(await page.locator('#serial-device-select option[value="/dev/ttyACM0"]').evaluate(option => option.disabled), true);
  await page.getByRole('button', {name:'Connect to device'}).click();
  await page.locator('#serial-console .xterm').waitFor();
  assert.equal(await page.locator('#serial-path').inputValue(), '/dev/ttyUSB0');
  assert.deepEqual(await page.evaluate(() => window.serialFixture.request),
    {type:'serial', v:1, session:'a'.repeat(32), resume:'A'.repeat(43), mode:'remote', path:'/dev/ttyUSB0', settings:null});
  await page.evaluate(() => window.serialFixture.serial.reply(new TextEncoder().encode('REMOTE_SERIAL_READY').buffer));
  await page.locator('#serial-console').getByText('REMOTE_SERIAL_READY', {exact:true}).waitFor();
  await page.locator('#serial-console .xterm-helper-textarea').press('X');
  await page.waitForFunction(() => window.serialFixture.hostInput.length === 1 && window.serialFixture.acks === 19);
  await page.getByRole('button', {name:'Disconnect', exact:true}).click();
  await page.evaluate(() => Object.defineProperty(navigator, 'serial', {value:window.serialFixture.serialAPI, configurable:true}));
  await page.locator('#serial-direction').selectOption('local');
  await page.locator('#serial-settings summary').click();
  await page.locator('#serial-custom').check();
  await page.locator('#serial-baud').fill('57600');
  assert.equal(await page.evaluate(() => window.serialFixture.selected), 0);
  await page.getByRole('button', {name:'Choose device'}).click();
  await page.locator('#serial-path').waitFor();
  assert.equal(await page.locator('#serial-path').inputValue(), '/dev/pts/37');
  assert.equal(await button.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await page.evaluate(() => window.serialFixture.request),
    {type:'serial', v:1, session:'a'.repeat(32), resume:'A'.repeat(43)});
  assert.equal(await page.evaluate(() => window.serialFixture.settings.baudRate), 57600);
  await page.locator('#serial-close').click();
  await page.locator('#serial-dialog').waitFor({state:'hidden'});
  await page.evaluate(() => {
    window.serialFixture.hostInput = [];
    window.serialFixture.acks = 0;
    window.serialFixture.deviceOutput.enqueue(Uint8Array.of(0, 3, 10, 13, 255));
    window.serialFixture.serial.reply(Uint8Array.of(129, 0, 13, 10).buffer);
  });
  await page.waitForFunction(() => window.serialFixture.hostInput.length === 5 && window.serialFixture.acks === 4);
  assert.deepEqual(await page.evaluate(() => window.serialFixture.hostInput), [0, 3, 10, 13, 255]);
  assert.deepEqual(await page.evaluate(() => window.serialFixture.deviceInput), [129, 0, 13, 10]);
  await openDesktopMenu(desktop, 'Session tools');
  await button.click();
  await page.getByRole('button', {name:'Disconnect', exact:true}).click();
  await page.waitForFunction(() => window.serialFixture.closed === 1);
  await page.locator('#serial-refresh').click();
  await page.locator('#serial-device-select').selectOption('0');
  await page.getByRole('button', {name:'Share device'}).click();
  await page.locator('#serial-path').waitFor();
  await page.evaluate(() => window.serialFixture.port.dispatchEvent(new Event('disconnect')));
  await page.waitForFunction(() => window.serialFixture.closed === 2);
  assert.equal(await button.getAttribute('aria-pressed'), 'false');
  assert.equal(await page.evaluate(() => window.serialFixture.settings.baudRate), 57600);
  await page.locator('#serial-close').click();
  await page.locator('#serial-dialog').waitFor({state:'hidden'});
  await openDesktopMenu(desktop, 'Session tools');
  await page.getByRole('button', {name:'Return to terminal pane 1'}).click();
  await page.locator('#tab-1 .tab-mode[data-mode="terminal"]').waitFor();
  await page.getByRole('button', {name:'Open desktop for terminal pane 1'}).click();
  await openDesktopMenu(desktop, 'Session tools');
  await desktop.getByRole('button', {name:'Fork terminal pane 1'}).click();
  await page.getByRole('button', {name:'Serial device for terminal pane 2'}).waitFor();
  await page.evaluate(() => { window.serialFixture.supported = false; });
  await page.locator('#add-session').click();
  await page.locator('#endpoint').fill(site + '#tty=v3.' + 'b'.repeat(64) + '.' + 'A'.repeat(43));
  await page.locator('#username').fill('legacy');
  await page.locator('#connect').click();
  await page.getByRole('button', {name:'Serial device for terminal pane 3'}).click();
  assert.match(await page.locator('#serial-status').textContent(), /Update Quick Tunnel.*2\.12\.3/);
  assert.equal(await page.getByRole('button', {name:'Choose device'}).isDisabled(), true);
  assert.deepEqual(errors, []);
  console.log('PASS Chromium mode icons, remote serial terminal, local device sharing, enumeration, binary transfer, unplug, and older-host messaging');
} finally {
  await browser.close();
}
