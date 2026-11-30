import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

// The SSH fixture opens the desktop helper on a private Xvfb display. Its two
// overlapping apps are Blue application and Orange application.
const {chromium, webkit, devices} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const fixture = new URL((await readFile(process.env.TTY_TEST_RELAY_LINK_FILE, 'utf8')).trim());
const key = Buffer.from(fixture.hash.split('.')[2], 'base64url').toString('hex');
const events = process.env.TTY_DESKTOP_EVENTS;
const engine = process.env.TTY_WEBKIT ? webkit : chromium;
const mobile = process.env.TTY_TEST_MOBILE === '1';
const relayOnly = process.env.TTY_TEST_RELAY_ONLY === '1';
const testFailback = process.env.TTY_TEST_FAILBACK === '1';
const browser = await engine.launch({
  executablePath: process.env.TTY_WEBKIT || process.env.TTY_CHROMIUM,
  ...(engine === chromium ? {args:['--no-sandbox', '--disable-quic']} : {})
});

try {
  const page = await browser.newPage(mobile ? devices['iPhone 15'] : {});
  if (process.env.TTY_STAGE) {
    await page.route(site, route => route.fulfill({path:process.env.TTY_STAGE, contentType:'text/html'}));
  }
  if (relayOnly) await page.routeWebSocket('wss://*.trycloudflare.com/ws/desktop', socket => socket.close());
  const directRoutes = new Set();
  if (testFailback) await page.routeWebSocket('wss://*.trycloudflare.com/ws/desktop', socket => {
    directRoutes.add(socket);
    socket.connectToServer();
  });
  if (!relayOnly) page.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== '/ws/desktop') return;
    console.log('Attempted the advertised Quick Tunnel');
    socket.on('socketerror', error => console.error('Quick Tunnel WebSocket:', error));
  });
  page.on('pageerror', error => console.error('Browser error:', error.message));
  await page.goto(site);
  await page.locator('#endpoint').fill(key);
  await page.locator('#username').fill('roko');
  await page.locator('#connect').click();
  await page.getByText('TTY_RELAY_SSH_READY', {exact:true}).waitFor({timeout:15000}).catch(async error => {
    throw new Error('SSH did not open: ' + await page.locator('#connect-error').textContent(), {cause:error});
  });
  const desktopButton = page.getByRole('button', {name:/Open desktop for terminal pane/});
  const panel = page.locator('.terminal-panel[data-active="true"]');
  const body = panel.locator('.pane-body');
  const before = await body.boundingBox();
  await desktopButton.click();
  const status = panel.locator('.desktop-status');
  const canvas = panel.locator('.desktop-screen');
  const viewport = panel.locator('.desktop-viewport');
  const control = panel.locator('.desktop-control');
  const mode = panel.locator('.desktop-mode');
  await canvas.waitFor({timeout:15000}).catch(async error => {
    throw new Error('Desktop did not paint: ' + await status.textContent(), {cause:error});
  });
  const target = relayOnly ? 'TTY Relay' : 'Cloudflare Tunnel';
  await page.waitForFunction(name => document.querySelector('.desktop-status').textContent.startsWith(name), target,
    {timeout:65000}).catch(async error => {
    throw new Error(target + ' did not carry the desktop: ' + await status.textContent(), {cause:error});
  });
  assert.equal(await control.getAttribute('aria-pressed'), 'true');
  assert.equal(await canvas.evaluate(el => el.width), 1024);
  assert.deepEqual(await viewport.boundingBox(), before);
  const overlap = await canvas.evaluate(el => [...el.getContext('2d').getImageData(360, 225, 1, 1).data]);
  assert(overlap[0] > 200 && overlap[2] < 70, 'The desktop fixture did not have overlapping windows: ' + overlap);
  const sources = panel.locator('.desktop-source');
  const menu = panel.getByRole('group', {name:'Desktop or application window'});
  const clickSource = button => mobile ? button.tap() : button.click();
  await clickSource(sources);
  await menu.getByRole('button', {name:'Orange application', exact:true}).waitFor();
  await page.waitForTimeout(250);
  assert(await menu.isVisible(), 'The source menu closed after releasing the trigger');
  await clickSource(menu.getByRole('button', {name:'Blue application', exact:true}));
  await menu.waitFor({state:'hidden'});
  assert.match(await sources.textContent(), /Blue application/);
  await clickSource(sources);
  await menu.getByRole('button', {name:'Blue application', pressed:true}).waitFor();
  await page.keyboard.press('Escape');
  await menu.waitFor({state:'hidden'});
  await page.waitForFunction(() => document.querySelector('.desktop-screen').width === 450 &&
    !document.querySelector('.desktop-screen').hidden);
  assert.deepEqual(await viewport.boundingBox(), before);
  const pixel = await canvas.evaluate(el => [...el.getContext('2d').getImageData(320, 180, 1, 1).data]);
  assert(pixel[2] > 200 && pixel[0] < 70, 'Covered part of the Blue window was not isolated: ' + pixel);

  const contents = async () => events ? readFile(events, 'utf8').catch(() => '') : '';
  let offset = (await contents()).length;
  await mode.click();
  assert.equal(await mode.textContent(), 'Cover');
  assert.deepEqual(await viewport.boundingBox(), before);
  if (!mobile) {
    const rect = await viewport.boundingBox();
    await page.mouse.move(rect.x + 10, rect.y + 10);
    const first = await canvas.evaluate(el => el.style.transform);
    await page.mouse.move(rect.x + rect.width - 10, rect.y + rect.height - 10);
    assert.notEqual(await canvas.evaluate(el => el.style.transform), first);
  }
  await mode.click();
  assert.equal(await mode.textContent(), 'Fit');
  const targetPoint = await canvas.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const parent = el.parentElement.getBoundingClientRect();
    return {x:rect.left - parent.left + rect.width * .2, y:rect.top - parent.top + rect.height * .25};
  });
  if (mobile) {
    await viewport.tap({position:targetPoint});
    await panel.locator('.desktop-right').click();
    await viewport.tap({position:targetPoint});
    await panel.locator('.desktop-keyboard').click();
    await page.keyboard.insertText('m');
  } else {
    const rect = await viewport.boundingBox();
    await page.mouse.move(rect.x + targetPoint.x, rect.y + targetPoint.y);
    await page.mouse.down();
    await page.mouse.move(rect.x + targetPoint.x + 10, rect.y + targetPoint.y + 10, {steps:4});
    await page.mouse.up();
    await viewport.click({button:'right', position:targetPoint});
    await page.keyboard.press('KeyM');
  }
  if (events) {
    for (let attempt = 0; attempt < 40; attempt++) {
      if ((await contents()).slice(offset).includes('blue key m')) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const observed = (await contents()).slice(offset);
    assert.match(observed, /blue button 1/);
    assert.match(observed, /blue button 3/);
    assert.match(observed, /blue key m/);
    if (!mobile) assert.match(observed, /blue drag/);
    assert.doesNotMatch(observed, /orange/);
    offset = (await contents()).length;
    await control.click();
    if (mobile) await viewport.tap({position:targetPoint});
    else await viewport.click({position:targetPoint});
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal((await contents()).slice(offset), '');
  }
  if (testFailback) {
    assert(directRoutes.size > 0);
    for (const route of directRoutes) route.close();
    await page.waitForFunction(() => document.querySelector('.desktop-status').textContent.startsWith('TTY Relay'));
    assert.equal(await canvas.evaluate(el => el.width), 450);
    console.log('PASS returned to Relay and retained the selected application');
  }
  await page.getByRole('button', {name:/Return to terminal pane/}).click();
  await viewport.waitFor({state:'detached'});
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.insertText('SSH still works');
  await page.getByText('SSH still works', {exact:true}).waitFor();
  console.log('PASS', engine.name(), mobile ? 'iPhone touch' : 'desktop mouse', target,
    'stable pane, Fit and Cover, window selection, primary and secondary input, View mode, and SSH');
} finally {
  await browser.close();
}
