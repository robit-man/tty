import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

const {chromium} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM, args:['--no-sandbox']});
try {
  const page = await browser.newPage({viewport:{width:1280, height:780}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  if (!process.env.TTY_LIVE) {
    await page.route(site, route => route.fulfill({path:resolve('index.html'), contentType:'text/html'}));
  }
  await page.addInitScript(() => {
    let terminalCount = 0;
    window.uploads = [];
    const ready = () => ({
      type:'ready', v:1, session:String(++terminalCount).repeat(32), resume:'A'.repeat(43), files:true, desktop:true
    });
    class FixtureSocket {
      readyState = WebSocket.CONNECTING;
      route = 'TTY Relay';
      queue = Promise.resolve();
      constructor() {
        queueMicrotask(() => {
          this.readyState = WebSocket.OPEN;
          this.onopen?.();
        });
      }
      reply(value) {
        this.queue = this.queue.then(() => this.onmessage?.({data:typeof value === 'object' && !(value instanceof ArrayBuffer)
          ? JSON.stringify(value) : value}));
      }
      close() {
        this.readyState = WebSocket.CLOSED;
        queueMicrotask(() => this.onclose?.({}));
      }
      send(data) {
        if (typeof data !== 'string') {
          window.uploads.at(-1).bytes.push(...data);
          this.reply({type:'done'});
          return;
        }
        const request = JSON.parse(data);
        if (request.type === 'hello' || request.type === 'fork') this.reply(ready());
        if (request.type === 'ping') this.reply({type:'pong', in:0});
        if (request.type === 'files') {
          this.destination = request.session;
          this.ref = btoa('/pane/' + request.session[0]);
          this.reply({type:'files-ready', cwd:this.ref});
        }
        if (request.type === 'list') {
          this.reply({type:'directory', path:atob(this.ref), ref:this.ref, parent:btoa('/')});
          this.reply({type:'done'});
        }
        if (request.type === 'upload') {
          window.uploads.push({session:this.destination, ref:request.ref, name:request.name, bytes:[]});
          this.reply({type:'upload-ready'});
        }
        if (request.type === 'desktop') this.reply({type:'desktop-ready', backend:'x11', control:true,
          sources:[{id:'desktop', title:'Full desktop'}]});
        if (request.type === 'desktop-select') this.reply({type:'desktop-selected', source:request.source});
        if (request.type === 'desktop-frame') {
          if (this.sentFrame) {
            this.reply({type:'desktop-unchanged'});
            return;
          }
          this.sentFrame = true;
          const image = atob(document.createElement('canvas').toDataURL('image/jpeg').split(',')[1]);
          const bytes = Uint8Array.from(image, character => character.charCodeAt(0)).buffer;
          this.reply({type:'desktop-frame', bytes:bytes.byteLength});
          this.reply(bytes);
        }
      }
    }
    Object.defineProperty(window, 'TTYTerminalSocket', {configurable:true, get:() => FixtureSocket, set() {}});
  });
  await page.goto(site);
  await page.locator('#endpoint').fill(site + '#tty=v3.' + 'a'.repeat(64) + '.' + 'A'.repeat(43));
  await page.locator('#username').fill('fixture');
  await page.locator('#connect').click();
  const first = page.getByRole('button', {name:'Fork terminal pane 1'});
  await first.click({timeout:8000}).catch(async error => {
    throw new Error(JSON.stringify({errors, connect:await page.locator('#connect-error').textContent(),
      panes:await page.locator('.terminal-panel').count()}), {cause:error});
  });
  const desktop = page.getByRole('button', {name:'Open desktop for terminal pane 2'});
  await desktop.click();
  await page.locator('.desktop-screen').waitFor();
  const terminal = page.locator('.terminal-panel').nth(0);
  const screen = page.locator('.desktop-viewport');
  const drag = (target, type, file = true) => target.evaluate((element, {type, file}) => {
    const dataTransfer = new DataTransfer();
    if (file) dataTransfer.items.add(new File(['payload'], 'drop.txt'));
    else dataTransfer.setData('text/plain', 'ordinary text');
    const event = new DragEvent(type, {dataTransfer, bubbles:true, cancelable:true});
    element.dispatchEvent(event);
    return event.defaultPrevented;
  }, {type, file});
  assert.equal(await drag(terminal, 'dragover', false), false);
  assert.equal(await page.locator('[data-file-drop]').count(), 0);
  assert.equal(await drag(terminal, 'dragover'), true);
  assert.equal(await terminal.getAttribute('data-file-drop'), '');
  await drag(screen, 'dragenter');
  assert.equal(await terminal.getAttribute('data-file-drop'), null);
  const outlined = page.locator('.terminal-panel[data-file-drop]');
  assert.equal(await outlined.count(), 1);
  assert.equal(await outlined.evaluate(el => getComputedStyle(el, '::after').borderTopWidth), '2px');
  await drag(screen, 'dragleave');
  await outlined.waitFor({state:'detached'});
  await drag(screen, 'dragover');
  assert.equal(await drag(screen, 'drop'), true);
  await page.locator('#files-dialog').waitFor();
  await page.waitForFunction(() => window.uploads[0]?.bytes.length === 7);
  const uploads = await page.evaluate(() => window.uploads);
  assert.deepEqual(uploads, [{session:'2'.repeat(32), ref:btoa('/pane/2'), name:'drop.txt',
    bytes:Array.from(new TextEncoder().encode('payload'))}]);
  assert.equal(await outlined.count(), 0);
  assert.deepEqual(errors, []);
  console.log('PASS Chromium outlined only the hovered pane, removed it on leave and drop, and uploaded the File to the desktop pane’s SSH directory.');
} finally {
  await browser.close();
}
