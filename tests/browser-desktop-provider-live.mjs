import {openDesktopMenu} from './desktop-menus-live.mjs';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {verifyClipboard} from './desktop-clipboard-live.mjs';

const {chromium, webkit, devices} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const fixture = new URL((await readFile(process.env.TTY_TEST_RELAY_LINK_FILE, 'utf8')).trim());
const key = Buffer.from(fixture.hash.split('.')[2], 'base64url').toString('hex');
const backend = process.env.TTY_DESKTOP_PROVIDER || 'VNC';
const engine = process.env.TTY_WEBKIT ? webkit : chromium;
const mobile = process.env.TTY_TEST_MOBILE === '1';
const browser = await engine.launch({
  executablePath: process.env.TTY_WEBKIT || process.env.TTY_CHROMIUM,
  ...(engine === chromium ? {args:['--no-sandbox', '--disable-quic']} : {})
});

try {
  const page = await browser.newPage(mobile ? devices['iPhone 15'] : {});
  if (process.env.TTY_STAGE) {
    await page.route(site, route => route.fulfill({path:process.env.TTY_STAGE, contentType:'text/html'}));
  }
  const target = process.env.TTY_TEST_DIRECT === '1' ? 'Cloudflare Tunnel' : 'TTY Relay';
  let interrupted = false;
  if (process.env.TTY_TEST_INTERRUPTED_UPGRADE === '1') {
    await page.routeWebSocket('wss://*.trycloudflare.com/ws/desktop', socket => {
      const server = socket.connectToServer();
      let records = 0;
      server.onMessage(data => {
        if (++records <= 2) socket.send(data);
        if (records === 2) {
          interrupted = true;
          setTimeout(() => socket.close(), 400);
        }
      });
    });
  } else if (target === 'TTY Relay') {
    await page.routeWebSocket('wss://*.trycloudflare.com/ws/desktop', socket => socket.close());
  }
  page.on('pageerror', error => console.error('Browser error:', error.message));
  await page.goto(site);
  await page.locator('#endpoint').fill(key);
  await page.locator('#username').fill('roko');
  await page.locator('#connect').click();
  await page.getByText('TTY_RELAY_SSH_READY', {exact:true}).waitFor();
  await page.getByRole('button', {name:/Open desktop for terminal pane/}).click();
  const status = page.locator('.desktop-status');
  const canvas = page.locator('.desktop-screen');
  const viewport = page.locator('.desktop-viewport');
  const control = page.locator('.desktop-control');
  await page.waitForFunction(([transport, provider]) => {
    const value = document.querySelector('.desktop-status').textContent;
    return value.startsWith(transport) && value.includes(provider);
  }, [target, backend], {timeout:60000}).catch(async error => {
    throw new Error('Desktop provider did not paint: ' + await status.textContent(), {cause:error});
  });
  const point = await canvas.evaluate((el, wayland) => wayland ?
    {x:Math.round(el.width * .4), y:Math.round(el.height * .6)} : {x:90, y:84}, backend === 'WAYLAND');
  await page.waitForFunction(({x, y}) => {
    const el = document.querySelector('.desktop-screen');
    const pixels = el.getContext('2d').getImageData(x - 16, y - 16, 32, 32).data;
    let blue = 0;
    for (let offset = 0; offset < pixels.length; offset += 4) {
      if (pixels[offset + 2] > 200 && pixels[offset] < 70) blue++;
    }
    return blue > 800;
  }, point, {timeout:5000}).catch(error => {
    throw new Error('The provider did not render the blue app.', {cause:error});
  });
  if (process.env.TTY_TEST_IDLE === '1') {
    await page.waitForTimeout(22000);
    assert((await status.textContent()).startsWith(target), 'The desktop dropped while idle');
  }
  if (process.env.TTY_TEST_INTERRUPTED_UPGRADE === '1') assert(interrupted, 'No candidate arrived to interrupt');
  const filename = process.env.TTY_DESKTOP_EVENTS;
  const contents = () => readFile(filename, 'utf8').catch(() => '');
  const position = await canvas.evaluate((el, {x, y}) => {
    const rect = el.getBoundingClientRect();
    const bounds = el.parentElement.getBoundingClientRect();
    return {
      x:Math.round(rect.left - bounds.left + x * rect.width / el.width),
      y:Math.round(rect.top - bounds.top + y * rect.height / el.height)
    };
  }, point);
  let offset = (await contents()).length;
  assert.equal(await control.getAttribute('aria-pressed'), 'true');
  if (process.env.TTY_TEST_XCLIP) await verifyClipboard(page, {provider:backend, browserClipboard:engine === chromium});
  await openDesktopMenu(page, 'Desktop controls');
  await control.click();
  if (mobile) await viewport.tap({position});
  else await viewport.click({position});
  await page.waitForTimeout(200);
  assert.equal((await contents()).slice(offset), '');
  await openDesktopMenu(page, 'Desktop controls');
  await control.click();
  if (mobile) await viewport.tap({position});
  else await viewport.click({position});
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await contents()).slice(offset).includes('blue button 1')) break;
    await page.waitForTimeout(100);
  }
  assert.match((await contents()).slice(offset), /blue button 1/);
  if (mobile) {
    await openDesktopMenu(page, 'Desktop controls');
    await page.locator('.desktop-keyboard').click();
    await page.keyboard.insertText('m');
  } else {
    await page.keyboard.press('KeyM');
  }
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await contents()).slice(offset).includes('blue key m')) break;
    await page.waitForTimeout(100);
  }
  const observed = (await contents()).slice(offset);
  assert.match(observed, /blue button 1/);
  assert.match(observed, /blue key m/);
  await openDesktopMenu(page, 'Session tools');
  await page.getByRole('button', {name:/Return to terminal pane/}).click();
  await viewport.waitFor({state:'detached'});
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.insertText('TTY-PTY-OK');
  await page.getByText('TTY-PTY-OK',{exact:true}).waitFor();
  console.log('PASS', engine.name(), backend, target, 'screen pixels, View mode, mouse or touch, keyboard, and SSH');
} finally {
  await browser.close();
}
