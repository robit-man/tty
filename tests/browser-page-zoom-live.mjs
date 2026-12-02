import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';

const {chromium, firefox, webkit, devices} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const executablePath = process.env.TTY_WEBKIT || process.env.TTY_FIREFOX || process.env.TTY_CHROMIUM;
const engine = process.env.TTY_WEBKIT ? webkit : process.env.TTY_FIREFOX ? firefox : chromium;
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const browser = await engine.launch({executablePath, ...(engine === chromium ? {args:['--no-sandbox']} : {})});

try {
  const page = await browser.newPage(engine === firefox ? {viewport:{width:430,height:800},hasTouch:true} : devices['iPhone 15']);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  if (process.env.TTY_STAGE) await page.route(site, route => route.fulfill({path:process.env.TTY_STAGE, contentType:'text/html'}));
  await page.goto(site);
  await page.locator('#connect-dialog').waitFor({timeout:10000}).catch(error => {
    throw new Error(errors.join('\n') || 'Connect dialog did not open', {cause:error});
  });
  const canceled = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.id = 'zoom-probe';
    probe.style.cssText = 'width:240px;height:100px;overflow:auto;';
    const surface = document.createElement('div');
    surface.style.cssText = 'height:200px;';
    const button = document.createElement('button');
    button.textContent = 'Count taps';
    button.type = 'button';
    window.taps = 0;
    button.onclick = () => { window.taps++; };
    surface.append(button);
    probe.append(surface);
    document.querySelector('#connect-dialog').append(probe);
    function dispatch(type, properties, target = surface) {
      const event = Object.assign(new Event(type, {bubbles:true,cancelable:true}), properties);
      // An app can consume the same gesture without bubbling it up to the page.
      target.addEventListener(type, event => event.stopPropagation(), {once:true});
      target.dispatchEvent(event);
      return event.defaultPrevented;
    }
    const a = {identifier:1,clientX:20,clientY:20}, b = {identifier:2,clientX:35,clientY:20};
    const tap = target => {
      dispatch('touchstart', {touches:[a]}, target);
      return dispatch('touchend', {touches:[],changedTouches:[a]}, target);
    };
    return {
      css:getComputedStyle(probe).touchAction,
      gestures:['gesturestart','gesturechange','gestureend'].map(type => dispatch(type, {})),
      pinch:['touchstart','touchmove'].map(type => dispatch(type, {touches:[a,b]})),
      wheels:[{ctrlKey:true}, {metaKey:true}, {}].map(values => dispatch('wheel', values)),
      surfaceTaps:[tap(surface),tap(surface)], buttonTaps:[tap(button),tap(button)]
    };
  });
  assert.match(canceled.css, /^(pan-x pan-y|manipulation)$/);
  assert.deepEqual(canceled.gestures, [true,true,true]);
  assert.deepEqual(canceled.pinch, [true,true]);
  assert.deepEqual(canceled.wheels, [true,true,false]);
  assert.deepEqual(canceled.surfaceTaps, [false,true]);
  assert.deepEqual(canceled.buttonTaps, [false,false]);

  const button = await page.getByRole('button', {name:'Count taps'}).boundingBox();
  const x = button.x + button.width / 2, y = button.y + button.height / 2;
  await page.touchscreen.tap(x,y);
  await page.touchscreen.tap(x,y);
  await page.waitForFunction(() => window.taps === 2);
  if (engine === chromium) {
    const cdp = await page.context().newCDPSession(page);
    const probe = await page.locator('#zoom-probe').boundingBox();
    const x = probe.x + probe.width / 2, y = probe.y + probe.height / 2;
    await cdp.send('Input.synthesizePinchGesture', {x,y,scaleFactor:1.6,gestureSourceType:'touch'});

    const desktop = await browser.newPage();
    if (process.env.TTY_STAGE) await desktop.route(site, route => route.fulfill({path:process.env.TTY_STAGE, contentType:'text/html'}));
    await desktop.goto(site);
    await desktop.locator('#connect-dialog').waitFor();
    await desktop.evaluate(() => addEventListener('wheel', event => {
      window.zoomWheelCanceled = event.isTrusted && event.ctrlKey && event.defaultPrevented;
    }, {once:true}));
    const dialog = await desktop.locator('#connect-dialog').boundingBox();
    await desktop.mouse.move(dialog.x + dialog.width / 2, dialog.y + dialog.height / 2);
    await desktop.keyboard.down('Control');
    await desktop.mouse.wheel(0,-140);
    await desktop.keyboard.up('Control');
    await desktop.waitForFunction(() => window.zoomWheelCanceled === true);
    assert.equal(await desktop.evaluate(() => visualViewport.scale), 1);
  }
  assert.equal(await page.evaluate(() => visualViewport.scale), 1);
  assert.deepEqual(errors, []);
  console.log('PASS', engine.name(), 'page zoom guards, two fast button taps, and a viewport scale of 1');
} finally {
  await browser.close();
}
