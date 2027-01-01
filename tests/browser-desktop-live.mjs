import {openDesktopMenu} from './desktop-menus-live.mjs';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {verifyClipboard, verifyTerminalPaste} from './desktop-clipboard-live.mjs';
import {traceDesktopFrames, verifyDesktopRegions} from './desktop-regions-live.mjs';

// The SSH fixture opens the desktop helper on a private Xvfb display. Its two
// overlapping apps are Blue application and Orange application.
const {chromium, firefox, webkit, devices} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const fixture = new URL((await readFile(process.env.TTY_TEST_RELAY_LINK_FILE, 'utf8')).trim());
const key = Buffer.from(fixture.hash.split('.')[2], 'base64url').toString('hex');
const events = process.env.TTY_DESKTOP_EVENTS;
const engine = process.env.TTY_WEBKIT ? webkit : process.env.TTY_FIREFOX ? firefox : chromium;
const mobile = process.env.TTY_TEST_MOBILE === '1';
const relayOnly = process.env.TTY_TEST_RELAY_ONLY === '1';
const testFailback = process.env.TTY_TEST_FAILBACK === '1';
const peerRoute = process.env.TTY_TEST_PEER_ROUTE;
const browser = await engine.launch({
  executablePath: process.env.TTY_WEBKIT || process.env.TTY_FIREFOX || process.env.TTY_CHROMIUM,
  headless: !process.env.TTY_TEST_BROWSER_DISPLAY,
  ...(engine === chromium ? {args:['--no-sandbox', '--disable-quic', ...(peerRoute ? ['--disable-features=WebRtcHideLocalIpsWithMdns'] : [])]} : {})
});

try {
  const page = await browser.newPage({...mobile && devices['iPhone 15'], ignoreHTTPSErrors:Boolean(peerRoute)});
  if (process.env.TTY_TEST_FRAME_REGIONS) await traceDesktopFrames(page);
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
  const tab = page.getByRole('tab', {selected:true});
  const tabUser = tab.locator('.tab-user'), tabAddress = tab.locator('.tab-address');
  assert.equal(await tabUser.textContent(), 'roko');
  assert.equal(await tabAddress.textContent(), key.slice(0, 4));
  await tabUser.evaluate(el => { el.textContent = 'very_long_fixture_username'; });
  assert(await tabUser.evaluate(el => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'));
  assert(await tabAddress.evaluate(el => el.getBoundingClientRect().right <= el.parentElement.getBoundingClientRect().right));
  await tabUser.evaluate(el => { el.textContent = 'roko'; });
  const testClipboard = process.env.TTY_TEST_XCLIP &&
    (engine === chromium || process.env.TTY_TEST_BROWSER_DISPLAY);
  if (testClipboard) await verifyTerminalPaste(page);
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
  const target = peerRoute || (relayOnly ? 'TTY Relay' : 'Cloudflare Tunnel');
  await page.waitForFunction(name => document.querySelector('.desktop-status').textContent.startsWith(name), target,
    {timeout:65000}).catch(async error => {
    throw new Error(target + ' did not carry the desktop: ' + await status.textContent(), {cause:error});
  });
  assert.equal(await control.getAttribute('aria-pressed'), 'true');
  if (!mobile) {
    await viewport.hover();
    assert.notEqual(await viewport.evaluate(el => getComputedStyle(el).cursor), 'none');
  }
  if (process.env.TTY_TEST_XCLIP) await verifyClipboard(page, {browserClipboard:Boolean(testClipboard)});
  assert.equal(await canvas.evaluate(el => el.width), 1024);
  assert.deepEqual(await viewport.boundingBox(), before);
  const overlap = await canvas.evaluate(el => [...el.getContext('2d').getImageData(360, 225, 1, 1).data]);
  assert(overlap[0] > 200 && overlap[2] < 70, 'The desktop fixture did not have overlapping windows: ' + overlap);
  if (process.env.TTY_TEST_FRAME_REGIONS) {
    await verifyDesktopRegions(page, async () => {
      await desktopButton.click();
      await canvas.waitFor();
    }, async () => {
      await openDesktopMenu(panel, 'Session tools');
      await page.getByRole('button', {name:/Return to terminal pane/}).click();
      await viewport.waitFor({state:'detached'});
    });
  }
  const sources = panel.locator('.desktop-source');
  const menu = panel.getByRole('group', {name:'Desktop, display or application window'});
  const clickSource = button => mobile ? button.tap() : button.click();
  const mouseLocation = () => {
    const output = execFileSync('xdotool', ['getmouselocation', '--shell'], {
      env:{...process.env, DISPLAY:process.env.TTY_TEST_DISPLAY}, encoding:'utf8'
    });
    return Number(/^X=(\d+)$/m.exec(output)[1]);
  };
  if (process.env.TTY_TEST_DISPLAY) {
    await openDesktopMenu(panel, 'Desktop controls');
    await clickSource(sources);
    await menu.getByRole('button', {name:/Display LEFT/}).waitFor();
    await clickSource(menu.getByRole('button', {name:/Display RIGHT/}));
    await page.waitForFunction(() => {
      const screen = document.querySelector('.desktop-screen');
      return !screen.hidden && screen.width === 512 && screen.height === 700;
    });
    assert.deepEqual(await viewport.boundingBox(), before);
    const sample = await canvas.evaluate(el => [...el.getContext('2d').getImageData(8, 125, 1, 1).data]);
    assert(sample[0] > 200 && sample[2] < 70, 'Capture did not start at the right display offset.');
    const point = await canvas.evaluate(el => {
      const a = el.getBoundingClientRect(), b = el.parentElement.getBoundingClientRect();
      return {x:a.left - b.left + a.width * .65, y:a.top - b.top + a.height * .65};
    });
    if (mobile) await viewport.tap({position:point});
    else await viewport.click({position:point});
    for (let attempt = 0; attempt < 20 && mouseLocation() < 512; attempt++) await page.waitForTimeout(50);
    assert(mouseLocation() >= 512, 'Remote pointer was sent to the wrong display.');
    console.log('PASS selected the right display, cropped pixels, and mapped pointer into its X11 region');
  }
  await openDesktopMenu(panel, 'Desktop controls');
  await clickSource(sources);
  await menu.getByRole('button', {name:'Orange application', exact:true}).waitFor();
  await page.waitForTimeout(250);
  assert(await menu.isVisible(), 'The source menu closed after releasing the trigger');
  await clickSource(menu.getByRole('button', {name:'Blue application', exact:true}));
  await menu.waitFor({state:'hidden'});
  assert.match(await sources.textContent(), /Blue application/);
  await openDesktopMenu(panel, 'Desktop controls');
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
  await openDesktopMenu(panel, 'Desktop controls');
  await mode.click();
  assert.equal(await mode.getAttribute('aria-label'), 'Viewport mode: Cover');
  assert.deepEqual(await viewport.boundingBox(), before);
  if (!mobile) {
    const rect = await viewport.boundingBox();
    await page.mouse.move(rect.x + 10, rect.y + 10);
    const first = await canvas.evaluate(el => el.style.transform);
    await page.mouse.move(rect.x + rect.width - 10, rect.y + rect.height - 10);
    assert.notEqual(await canvas.evaluate(el => el.style.transform), first);
  }
  await openDesktopMenu(panel, 'Desktop controls');
  await mode.click();
  assert.equal(await mode.getAttribute('aria-label'), 'Viewport mode: Fit');
  const targetPoint = await canvas.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const parent = el.parentElement.getBoundingClientRect();
    return {x:rect.left - parent.left + rect.width * .2, y:rect.top - parent.top + rect.height * .25};
  });
  if (mobile) {
    await viewport.tap({position:targetPoint});
    if (process.env.TTY_TEST_DISPLAY && engine === chromium) {
      const cdp = await page.context().newCDPSession(page);
      const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', {
        type, touchPoints:points.map(([x, y], id) => ({x, y, id}))
      });
      const rect = await canvas.boundingBox(), cx = rect.x + rect.width * .5, cy = rect.y + rect.height * .5;
      // Let the previous direct tap reach the fixture before measuring the pinch.
      await page.waitForTimeout(250);
      async function swipe(distance, moves) {
        const points = y => [[cx - 26, y], [cx + 26, y]];
        await touch('touchStart', [points(cy)[0]]);
        await touch('touchStart', points(cy));
        for (let step = 1; step <= moves; step++) {
          await touch('touchMove', points(cy - distance * step / moves));
        }
        await touch('touchEnd', []);
      }
      if (events) {
        const beforeHold = (await contents()).length;
        await touch('touchStart', [[cx, cy]]);
        for (let attempt = 0; attempt < 20 && !(await contents()).slice(beforeHold).includes('blue button 3'); attempt++) {
          await page.waitForTimeout(60);
        }
        await touch('touchEnd', []);
        await page.waitForTimeout(150);
        assert.deepEqual((await contents()).slice(beforeHold).match(/blue button [123]\b/g), ['blue button 3']);

        const starting = (await contents()).length;
        await swipe(48, 6);
        await swipe(-96, 1);
        // Staggered events from vertically stacked fingers temporarily widen
        // their spacing even though both are moving up for a scroll.
        await touch('touchStart', [[cx, cy - 16]]);
        await touch('touchStart', [[cx, cy - 16], [cx, cy + 16]]);
        await touch('touchMove', [[cx, cy - 82], [cx, cy + 16]]);
        await page.waitForTimeout(100);
        assert.equal((await canvas.boundingBox()).width, rect.width);
        await touch('touchMove', [[cx, cy - 82], [cx, cy - 14]]);
        await touch('touchEnd', []);
        for (let attempt = 0; attempt < 40; attempt++) {
          if (((await contents()).slice(starting).match(/blue button [45]\b/g) || []).length === 4) break;
          await page.waitForTimeout(50);
        }
        const observed = (await contents()).slice(starting);
        assert.deepEqual(observed.match(/blue button [45]\b/g), ['blue button 5', 'blue button 4', 'blue button 4', 'blue button 5']);
        assert.doesNotMatch(observed, /button [123]|drag|orange/);
        assert.equal((await canvas.boundingBox()).width, rect.width);
      }
      const beforePinch = (await contents()).length;
      await touch('touchStart', [[cx - 26, cy]]);
      await touch('touchStart', [[cx - 26, cy], [cx + 26, cy]]);
      await touch('touchMove', [[cx - 65, cy], [cx + 65, cy]]);
      await touch('touchEnd', []);
      assert((await canvas.boundingBox()).width > rect.width * 1.5);
      assert.deepEqual(await viewport.boundingBox(), before);
      assert.doesNotMatch((await contents()).slice(beforePinch), /button/);
      await openDesktopMenu(panel, 'Desktop controls');
      await mode.click();
      await mode.click();

      await panel.getByRole('button', {name:'Touch mode: Direct'}).click();
      await panel.getByRole('button', {name:'Touch mode: Relative'}).waitFor();
      const x0 = mouseLocation();
      await touch('touchStart', [[cx + 60, cy]]);
      await touch('touchMove', [[cx + 84, cy]]);
      await touch('touchEnd', []);
      for (let attempt = 0; attempt < 20 && mouseLocation() === x0; attempt++) await page.waitForTimeout(50);
      const x1 = mouseLocation();
      assert(x1 - x0 > 8 && x1 - x0 < 80, 'Relative drag moved the cursor to the finger instead of applying a delta.');
      await viewport.tap({position:targetPoint});
      await page.waitForTimeout(150);
      assert.equal(mouseLocation(), x1);
      await openDesktopMenu(panel, 'Desktop controls');
      await panel.getByRole('button', {name:'Touch mode: Relative'}).click();
      console.log('PASS long-press right click, staggered scroll, pinch zoom, and relative input');
    }
    await openDesktopMenu(panel, 'Desktop controls');
    await panel.locator('.desktop-right').click();
    await viewport.tap({position:targetPoint});
    await openDesktopMenu(panel, 'Desktop controls');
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
    await openDesktopMenu(panel, 'Desktop controls');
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
  await openDesktopMenu(panel, 'Session tools');
  await page.getByRole('button', {name:/Return to terminal pane/}).click();
  await viewport.waitFor({state:'detached'});
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.insertText('SSH still works');
  await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent.includes('SSH still works'));
  console.log('PASS', engine.name(), mobile ? 'iPhone touch' : 'desktop mouse', target,
    'stable pane, Fit and Cover, window selection, primary and secondary input, View mode, and SSH');
} finally {
  await browser.close();
}
