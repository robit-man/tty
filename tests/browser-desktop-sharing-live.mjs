import {openDesktopMenu} from './desktop-menus-live.mjs';
import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

// A private Quick Tunnel fixture exposes a desktop with two sources, records
// pointer/key/text commands in events, and changes color on desktop-change.
const {chromium} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const fixture = process.env.TTY_DESKTOP_SHARE_FIXTURE;
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM,
  args:['--no-sandbox', '--allow-insecure-localhost']});
const key = (await readFile(fixture + '/relay-key', 'utf8')).trim();
const user = (await readFile(fixture + '/ssh-user', 'utf8')).trim();
const readEvents = async () => (await readFile(fixture + '/events', 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(JSON.parse);
async function page() {
  const context = await browser.newContext({ignoreHTTPSErrors:true, viewport:{width:1440,height:900},
    permissions:['clipboard-read', 'clipboard-write']});
  const page = await context.newPage();
  page.on('pageerror', error => console.error('Page error:', error.message));
  if (process.env.TTY_STAGE) await page.route(site, route => route.fulfill({path:process.env.TTY_STAGE, contentType:'text/html'}));
  await page.goto(site);
  await page.evaluate(() => {
    const join = window.TTYShare.joinInvite;
    window.TTYShare.joinInvite = async (...args) => window.testSharePair = await join(...args);
  });
  return page;
}
async function invite(owner, receive = false) {
  if (!await owner.locator('#share-dialog').isVisible()) {
    if (await owner.getByRole('button', {name:'Pane actions', exact:true}).isVisible()) {
      await openDesktopMenu(owner, 'Pane actions');
    }
    await owner.getByRole('button', {name:/sharing for pane/}).click();
  }
  if (receive) await owner.locator('#share-receive').click();
  else if (await owner.locator('#share-generate').isVisible()) await owner.locator('#share-generate').click();
  await owner.locator('#share-qr[src]').waitFor({timeout:30000});
  const pin = await owner.locator('#share-pin').textContent();
  assert.equal(pin.length, 4);
  await owner.locator('#share-copy').click();
  await owner.waitForFunction(() => document.querySelector('#share-status').textContent === 'Invite link copied.');
  const url = await owner.evaluate(() => navigator.clipboard.readText());
  return {url, pin};
}
async function join(guest, {url, pin}, give = false) {
  if (!await guest.locator('#share-dialog').isVisible()) {
    if (give) {
      await openDesktopMenu(guest, 'Pane actions');
      await guest.getByRole('button', {name:/sharing for pane/}).click();
    }
    else await guest.getByRole('button', {name:'Join share', exact:true}).click();
  }
  if (!await guest.locator('#share-connect-panel').isVisible()) await guest.locator('#share-connect-tab').click();
  await guest.locator('#share-link').fill(url);
  await guest.locator('#share-mode').selectOption(give ? 'give' : 'request');
  for (const [index, letter] of [...pin].entries()) await guest.locator('.share-pin-cell').nth(index).fill(letter);
  await guest.locator('#share-verify').click();
}
async function color(page, expected, size = [960,640]) {
  await page.waitForFunction(({expected, size}) => {
    const canvas = document.querySelector('.desktop-screen');
    if (!canvas || canvas.hidden || canvas.width !== size[0] || canvas.height !== size[1]) return false;
    return [...canvas.getContext('2d').getImageData(100,100,1,1).data].slice(0,3).every((value,i) => Math.abs(value - expected[i]) < 12);
  }, {expected, size}, {timeout:30000});
}
async function approve(owner, write = false) {
  await owner.locator('#share-approval').waitFor({timeout:30000});
  if (write) await owner.locator('#share-approval-permissions [data-permission=write]').click();
  await owner.locator('#share-approve').click();
}
async function waitEvent(predicate) {
  for (let i = 0; i < 100; i++) {
    if ((await readEvents()).some(predicate)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('The authorized desktop input did not reach the remote provider.');
}
try {
  const owner = await page();
  await owner.locator('#endpoint').fill(key);
  await owner.locator('#username').fill(user);
  await owner.locator('#connect').click();
  await owner.getByText('NATIVE_BROKER_SSH_READY',{exact:true}).waitFor({timeout:30000});
  await owner.getByRole('button',{name:'Open desktop for terminal pane 1'}).click();
  await color(owner, [32,64,128]);
  const viewer = await page();
  await join(viewer, await invite(owner));
  await approve(owner);
  await color(viewer, [32,64,128]);
  assert.equal(await viewer.locator('.desktop-control').isDisabled(), true);
  assert.equal(await viewer.locator('.desktop-keyboard').isDisabled(), true);
  assert.equal(await viewer.locator('.tab-mode[data-mode=desktop]').count(), 1);
  assert.equal(await viewer.getByText('NATIVE_BROKER_SSH_READY',{exact:true}).count(), 0);
  await viewer.locator('.desktop-viewport').click();
  await viewer.keyboard.press('KeyA');
  // Exercise the encrypted receiver-side permission checks, bypassing UI controls.
  await viewer.evaluate(async () => {
    const {kind,pack} = window.TTYShare;
    await window.testSharePair.send(kind.desktopMessage,pack({type:'desktop-key',code:'KeyZ',down:true,tap:true}));
    await window.testSharePair.send(kind.desktopMessage,pack({type:'desktop-pointer',x:.5,y:.5,buttons:1,wheel:0}));
    await window.testSharePair.send(kind.input,new TextEncoder().encode('TERMINAL_LEAK\r'));
  });
  await viewer.waitForTimeout(500);
  assert.deepEqual(await readEvents(), []);
  console.log('PASS view-only guest sees the remote desktop and cannot send desktop or terminal input');

  await owner.locator('#share-close').click();
  await openDesktopMenu(owner, 'Desktop controls');
  await owner.locator('.desktop-control').click();
  assert.equal(await owner.locator('.desktop-control').getAttribute('aria-pressed'), 'false');
  const writer = await page();
  await join(writer, await invite(owner));
  await approve(owner, true);
  await color(writer, [32,64,128]);
  await openDesktopMenu(writer, 'Desktop controls');
  await writer.locator('.desktop-control:not([disabled])').waitFor();
  const viewport = writer.locator('.desktop-viewport');
  await viewport.click();
  await writer.keyboard.press('KeyB');
  await waitEvent(event => event.kind === 'mouse' && event.buttons === 1);
  await waitEvent(event => event.kind === 'key' && event.code === 'KeyB' && event.down);
  await openDesktopMenu(writer, 'Desktop controls');
  await writer.locator('.desktop-keyboard').click();
  await writer.locator('.desktop-typing').fill('DESKTOP_TEXT');
  await waitEvent(event => event.kind === 'text' && event.text.includes('DESKTOP_TEXT'));
  console.log('PASS writable guest sends pointer, keyboard, and text through the active remote desktop');

  await writeFile(fixture + '/desktop-change', 'change');
  await Promise.all([color(owner,[0,128,64]),color(viewer,[0,128,64]),color(writer,[0,128,64])]);
  await owner.locator('#share-close').click();
  await openDesktopMenu(owner, 'Desktop controls');
  await owner.locator('.desktop-source').click();
  await owner.getByRole('button',{name:'Test window',exact:true}).click();
  await Promise.all([owner,viewer,writer].map(page => color(page,[128,32,64],[450,300])));
  console.log('PASS both guests receive live updates and follow the owner’s selected remote application');

  const receiver = await page();
  await receiver.getByRole('button',{name:'Join share',exact:true}).click();
  await receiver.locator('#share-tab').click();
  await join(owner, await invite(receiver,true), true);
  await receiver.getByRole('button',{name:'Accept desktop',exact:true}).waitFor({timeout:30000});
  await approve(receiver);
  await color(receiver,[128,32,64],[450,300]);
  console.log('PASS reverse-direction offer shares the selected desktop');

  if (!await owner.locator('#share-dialog').isVisible()) {
    await openDesktopMenu(owner, 'Pane actions');
    await owner.getByRole('button',{name:/Desktop sharing for pane/}).click();
  }
  await owner.getByRole('button',{name:'End sharing with peer 2'}).click();
  await writer.locator('.desktop-status').filter({hasText:/sharing ended/i}).waitFor({timeout:10000});
  assert.equal(await writer.locator('.desktop-control').isDisabled(), true);
  await owner.locator('#share-close').click();
  await openDesktopMenu(owner, 'Session tools');
  await owner.getByRole('button',{name:/Return to terminal pane/}).click();
  await viewer.locator('.desktop-status').filter({hasText:/sharing ended/i}).waitFor({timeout:10000});
  assert.equal(await viewer.locator('.terminal-panel[data-desktop]').count(), 1);
  console.log('PASS revocation disables input and closing the owner’s desktop ends the desktop share');

  const terminal = await page();
  await join(terminal,await invite(owner));
  await approve(owner);
  await terminal.getByText('NATIVE_BROKER_SSH_READY',{exact:true}).waitFor({timeout:15000});
  assert.equal(await terminal.locator('.desktop-screen').count(),0);
  console.log('PASS terminal sharing still opens the actual terminal');
} finally {
  await browser.close();
}
