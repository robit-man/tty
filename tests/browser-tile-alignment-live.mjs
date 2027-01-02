import {openDesktopMenu} from './desktop-menus-live.mjs';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const {chromium} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM, args:['--no-sandbox']});

try {
  const page = await browser.newPage({viewport:{width:1600, height:900}, hasTouch:true});
  page.setDefaultTimeout(8000);
  if (!process.env.TTY_LIVE) await page.route(site, route => route.fulfill({path:resolve('index.html'), contentType:'text/html'}));
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const sizes = {'screen.wide':[720, 360], 'screen.tall':[360, 720], 'screen.square':[480, 480]};
    const sources = [
      {id:'screen.wide', title:'Wide display'},
      {id:'screen.tall', title:'Tall display'},
      {id:'screen.square', title:'Square display'}
    ];
    let terminalCount = 0;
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
        this.queue = this.queue.then(() => this.onmessage?.({
          data:value instanceof ArrayBuffer ? value : JSON.stringify(value)
        }));
      }
      close() { this.readyState = WebSocket.CLOSED; }
      send(payload) {
        if (typeof payload !== 'string') return;
        const message = JSON.parse(payload);
        if (message.type === 'hello' || message.type === 'fork') {
          this.reply({type:'ready', v:1, session:(++terminalCount).toString(16).padStart(32, '0'),
            resume:'A'.repeat(43), desktop:true});
        } else if (message.type === 'desktop') {
          const preferred = message.session.endsWith('2') ? [sources[1], sources[0], sources[2]] : sources;
          this.reply({type:'desktop-ready', backend:'x11', control:true, sources:preferred});
        } else if (message.type === 'desktop-select') {
          this.source = message.source;
          this.painted = false;
          this.reply({type:'desktop-selected', source:this.source});
        } else if (message.type === 'desktop-frame' && !this.painted) {
          this.painted = true;
          const canvas = document.createElement('canvas');
          [canvas.width, canvas.height] = sizes[this.source];
          const jpeg = atob(canvas.toDataURL('image/jpeg').split(',')[1]);
          const bytes = Uint8Array.from(jpeg, character => character.charCodeAt(0)).buffer;
          this.reply({type:'desktop-frame', bytes:bytes.byteLength});
          this.reply(bytes);
        } else if (message.type === 'desktop-frame') {
          this.reply({type:'desktop-unchanged'});
        } else if (message.type === 'ping') {
          this.reply({type:'pong', in:0});
        }
      }
    }
    Object.defineProperty(window, 'TTYTerminalSocket', {get:() => FixtureSocket, set() {}});
  });

  await page.goto(site);
  const connect = async id => {
    const link = new URL(site);
    link.hash = 'tty=v3.' + String(id).repeat(64) + '.' + 'A'.repeat(43);
    await page.locator('#endpoint').fill(link.href);
    await page.locator('#username').fill('fixture');
    await page.locator('#connect').click();
    await page.locator('#connect-dialog').waitFor({state:'hidden'});
    await page.locator('#terminal-' + id + ' .pane-desktop').waitFor();
  };
  const first = page.locator('#terminal-1');
  const second = page.locator('#terminal-2');
  const add = page.locator('#add-sidebar-session');
  const autoTile = page.getByRole('button', {name:'Fit tiles to live screens'});
  await connect(1);
  assert.equal(await autoTile.isVisible(), false);
  if (!await add.isVisible()) await page.locator('#toggle-sessions').click();
  await add.waitFor();
  const start = await add.boundingBox(), target = await first.boundingBox();
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width * .9, target.y + target.height / 2, {steps:10});
  await page.locator('.dock-target[data-highlight=true]').waitFor();
  await page.mouse.up();
  await connect(2);
  const row = page.locator('#panes > .pane-split[data-axis=row]');
  const vertical = row.getByRole('separator', {name:'Resize terminal panes'});
  await vertical.waitFor();
  assert.equal((await vertical.boundingBox()).width, 1);

  await page.locator('#tab-1').hover();
  assert.equal(await first.evaluate(element => getComputedStyle(element, '::after').borderTopWidth), '1px');
  assert.equal(await second.getAttribute('data-tab-hover'), null);
  assert.equal(await page.locator('#tab-2').getAttribute('aria-selected'), 'true');
  await page.locator('#add-session').hover();
  assert.equal(await first.getAttribute('data-tab-hover'), null);
  assert.deepEqual(await first.evaluate(element => {
    const style = getComputedStyle(element);
    return [style.backgroundColor, style.borderRadius, style.boxShadow, getComputedStyle(element.firstElementChild).backgroundColor];
  }), ['rgba(0, 0, 0, 0)', '0px', 'none', 'rgba(0, 0, 0, 0)']);

  for (const pane of [first, second]) {
    await pane.locator('.pane-desktop').click();
    await pane.locator('.desktop-screen').waitFor();
  }
  assert.equal(await first.locator('.desktop-surface').evaluate(element => getComputedStyle(element).backgroundColor), 'rgba(0, 0, 0, 0)');
  const screenFits = async (pane, expected) => {
    await page.waitForFunction(([id, ratio]) => {
      const panel = document.getElementById(id);
      const viewport = panel.querySelector('.desktop-viewport').getBoundingClientRect();
      const screen = panel.querySelector('.desktop-screen').getBoundingClientRect();
      return Math.abs(viewport.width - ratio * viewport.height) < 2 &&
        ['left', 'top', 'right', 'bottom'].every(edge => Math.abs(screen[edge] - viewport[edge]) < 1);
    }, [await pane.getAttribute('id'), expected]);
  };
  await autoTile.click();
  await screenFits(first, 2);
  await screenFits(second, .5);
  const firstWidth = (await first.boundingBox()).width, secondWidth = (await second.boundingBox()).width;
  assert(Math.abs(firstWidth - 4 * secondWidth) < 2, 'wide and tall panes should align at the same screen height');
  // The fixture sends no new frames on resize. Static desktops must still fit.
  await page.setViewportSize({width:880, height:900});
  await screenFits(first, 2);
  await screenFits(second, .5);
  assert((await first.boundingBox()).width < firstWidth);
  assert.equal(await autoTile.getAttribute('aria-pressed'), 'true');
  await page.setViewportSize({width:1600, height:460});
  await screenFits(first, 2);
  await screenFits(second, .5);
  await page.setViewportSize({width:1320, height:780});
  await screenFits(first, 2);
  await screenFits(second, .5);
  await openDesktopMenu(second, 'Desktop controls');
  await second.locator('.desktop-source').click();
  await second.getByRole('button', {name:'Square display', exact:true}).click();
  await screenFits(second, 1);
  await screenFits(first, 2);

  let seam = await vertical.boundingBox();
  await page.mouse.move(seam.x - 1, seam.y + seam.height / 2);
  await page.mouse.down();
  await page.mouse.move(seam.x + 39, seam.y + seam.height / 2, {steps:5});
  await page.mouse.up();
  assert.equal(await autoTile.getAttribute('aria-pressed'), 'false');
  assert(Math.abs((await vertical.boundingBox()).x - seam.x - 40) < 2);

  const terminal = await second.boundingBox();
  const sidebarButton = await add.boundingBox();
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints});
  await touch('touchStart', [{x:sidebarButton.x + sidebarButton.width / 2, y:sidebarButton.y + sidebarButton.height / 2}]);
  await touch('touchMove', [{x:terminal.x + terminal.width / 2, y:terminal.y + terminal.height * .1}]);
  await page.locator('.dock-target[data-highlight=true]').waitFor();
  await touch('touchEnd', []);
  await connect(3);

  const horizontal = page.locator('.pane-split[data-axis=column] > .pane-divider');
  await horizontal.waitFor();
  seam = await horizontal.boundingBox();
  assert.equal(seam.height, 1);
  const x = Math.round(seam.x + seam.width / 2), y = Math.ceil(seam.y + 1);
  await touch('touchStart', [{x, y}]);
  await touch('touchMove', [{x, y:y + 38}]);
  await touch('touchEnd', []);
  assert(Math.abs((await horizontal.boundingBox()).y - seam.y - 38) < 2);

  await autoTile.click();
  await screenFits(first, 2);
  await screenFits(second, 1);
  assert.equal(await page.locator('#terminal-3').getAttribute('data-screen-fit'), null);

  const drop = await second.boundingBox();
  await openDesktopMenu(first, 'Pane actions');
  await first.getByRole('button', {name:/Fill window with pane/}).click();
  await first.locator('.pane-pull-tab').click();
  await openDesktopMenu(first, 'Desktop controls');
  await first.locator('.desktop-source').click();
  const source = first.getByRole('button', {name:'Square display', exact:true});
  await source.waitFor();
  const sourceBox = await source.boundingBox();
  await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(drop.x + drop.width / 2, drop.y + drop.height * .9, {steps:8});
  await page.locator('.dock-target[data-highlight=true]').waitFor();
  await page.mouse.up();
  await page.locator('#terminal-4 .desktop-screen').waitFor();
  assert.equal(await page.locator('#terminal-4 .desktop-source-label').textContent(), 'Square display');
  assert.equal(await first.getAttribute('data-full-window'), null);
  assert.deepEqual(errors, []);
  console.log('PASS paired portrait and landscape tiles, live source and viewport size changes, tab hover, sidebar docking, and both one-pixel divider orientations with mouse and touch.');
} finally {
  await browser.close();
}
