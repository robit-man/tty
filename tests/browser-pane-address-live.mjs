import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';

const {chromium} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM, args:['--no-sandbox']});
const addresses = ['a'.repeat(64), 'b'.repeat(64)];
const rooms = ['c'.repeat(64), addresses[1]];
const recents = addresses.map((address, index) => ({user:'fixture',
  link:site + '#tty=v3.' + rooms[index] + '.' + Buffer.from(address, 'hex').toString('base64url')}));

async function openPage(options = {}) {
  const page = await browser.newPage(options);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {origin:new URL(site).origin});
  await page.addInitScript(({rooms, recents}) => {
    if (sessionStorage.getItem('pane-address-fixture')) return;
    sessionStorage.setItem('pane-address-fixture', '1');
    localStorage.setItem('tty-workspace', JSON.stringify(rooms.map((room, index) => ({
      user:'fixture', host:'relay.' + room, qtty:'fixture-' + index
    }))));
    localStorage.setItem('tty-recent-sessions', JSON.stringify(recents));
  }, {rooms, recents});
  if (process.env.TTY_STAGE) await page.route(site, route => route.fulfill({path:process.env.TTY_STAGE, contentType:'text/html'}));
  await page.goto(site);
  await page.locator('#connect-dialog').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#connect-dialog').waitFor({state:'hidden'});
  return page;
}

async function copyAddress(page, expected, touch = false) {
  const menu = page.locator('#pane-address-menu');
  await menu.waitFor();
  const bounds = await menu.boundingBox();
  const viewport = page.viewportSize();
  assert(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= viewport.width && bounds.y + bounds.height <= viewport.height);
  const copy = menu.getByRole('menuitem', {name:'Copy address'});
  if (touch) await copy.tap();
  else await copy.click();
  await menu.waitFor({state:'hidden'});
  await page.waitForFunction(async expected => await navigator.clipboard.readText() === expected, expected);
}

try {
  const desktop = await openPage({viewport:{width:1280, height:800}});
  const menu = desktop.locator('#pane-address-menu');
  const fontMenu = desktop.locator('#pane-font-menu');
  const activeLabel = desktop.locator('.pane-label:visible');
  for (const [index, address] of addresses.entries()) {
    await desktop.locator('#tab-' + (index + 1)).click();
    assert.equal(await desktop.locator('#tab-' + (index + 1) + ' .tab-address').textContent(), address.slice(0, 4));
    await activeLabel.click({button:'right'});
    assert.equal(await fontMenu.isVisible(), false);
    await copyAddress(desktop, address);
  }
  await activeLabel.press('Shift+F10');
  await menu.waitFor();
  await desktop.keyboard.press('Escape');
  await menu.waitFor({state:'hidden'});
  assert.equal(await activeLabel.evaluate(label => label === document.activeElement), true);
  await activeLabel.click();
  await fontMenu.waitFor();
  await desktop.keyboard.press('Escape');
  await fontMenu.waitFor({state:'hidden'});
  await activeLabel.click({button:'right'});
  await desktop.locator('#session-status').click();
  await menu.waitFor({state:'hidden'});
  console.log('PASS right-click copies each pane’s original key, including a legacy relay room; keyboard, dismissal and text sizing work.');
  await desktop.reload();
  await desktop.locator('#connect-dialog').waitFor();
  await desktop.locator('#recents-toggle').click();
  assert.deepEqual(await desktop.locator('.recent-host').allTextContents(), addresses);
  await desktop.locator('#recents-toggle').click();
  await desktop.keyboard.press('Escape');
  await desktop.locator('#connect-dialog').waitFor({state:'hidden'});
  await desktop.locator('#tab-1').click();
  await activeLabel.click({button:'right'});
  await copyAddress(desktop, addresses[0]);
  await desktop.evaluate(() => localStorage.removeItem('tty-recent-sessions'));
  await desktop.reload();
  await desktop.locator('#connect-dialog').waitFor();
  await desktop.keyboard.press('Escape');
  await desktop.locator('#connect-dialog').waitFor({state:'hidden'});
  await desktop.locator('#tab-1').click();
  assert.equal(await desktop.locator('#tab-1 .tab-address').isVisible(), false);
  await activeLabel.click({button:'right'});
  assert.equal(await menu.isVisible(), false);
  console.log('PASS reload restores the original legacy key from saved connection history; an unknown room is never copied as a key.');
  await desktop.close();

  const mobile = await openPage({viewport:{width:390, height:844}, isMobile:true, hasTouch:true, deviceScaleFactor:2});
  const mobileLabel = mobile.locator('.pane-label:visible');
  const mobileMenu = mobile.locator('#pane-address-menu');
  const mobileFont = mobile.locator('#pane-font-menu');
  const cdp = await mobile.context().newCDPSession(mobile);
  await mobile.locator('#tab-1').click();
  const rect = await mobileLabel.boundingBox();
  const x = Math.round(rect.x + rect.width / 2), y = Math.round(rect.y + rect.height / 2);
  const touch = async (type, touchPoints = []) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints});
  await mobileLabel.tap();
  await mobileFont.waitFor();
  await mobileLabel.tap();
  await mobileFont.waitFor({state:'hidden'});
  await touch('touchStart', [{x,y}]);
  await mobileMenu.waitFor();
  await mobile.waitForTimeout(1000);
  await touch('touchEnd');
  assert.equal(await mobileMenu.isVisible(), true);
  assert.equal(await mobileFont.isVisible(), false);
  await copyAddress(mobile, addresses[0], true);
  await touch('touchStart', [{x,y}]);
  await touch('touchMove', [{x:x + 30, y:y + 30}]);
  await mobile.locator('#app[data-dragging="true"]').waitFor();
  await mobile.waitForTimeout(600);
  assert.equal(await mobileMenu.isVisible(), false);
  await touch('touchCancel');
  await mobile.locator('#app[data-dragging="true"]').waitFor({state:'hidden'});
  console.log('PASS real touch long-press copies the address, short taps resize text, and dragging cancels the press.');
  await mobile.close();
} finally {
  await browser.close();
}
