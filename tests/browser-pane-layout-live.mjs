import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const {chromium} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const fixture = process.env.TTY_AUTH_FIXTURE;
const link = (await readFile(fixture + '/link', 'utf8')).trim();
const password = await readFile(fixture + '/password', 'utf8');
const passphrase = 'fixture workspace display sizing';
const workspaceKey = 'tty-passkey-workspace';
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM, args:['--no-sandbox', '--disable-quic']});

try {
  const page = await browser.newPage({viewport:{width:1720, height:960}});
  let artifact = process.env.TTY_LEGACY_PAGE || process.env.TTY_STAGE;
  if (artifact) await page.route(site, route => artifact ? route.fulfill({path:artifact, contentType:'text/html'}) : route.continue());
  await page.goto(site);
  const row = page.locator('#panes > .pane-split[data-axis="row"]');
  const panels = page.locator('#panes .terminal-panel');
  const fontMenu = page.locator('#pane-font-menu');
  const fontValue = page.locator('#pane-font-value');
  const vault = () => page.evaluate(key => localStorage.getItem(key), workspaceKey);
  const waitForSave = raw => page.waitForFunction(([key, raw]) => localStorage.getItem(key) !== raw, [workspaceKey, raw]);
  const boxes = () => panels.evaluateAll(list => list.map(el => {
    const {x,y,width,height} = el.getBoundingClientRect();
    return {x,y,width,height};
  }));

  const connect = async count => {
    await page.locator('#endpoint').fill(link);
    await page.locator('#username').fill('roko');
    await page.locator('#quick-remember').check();
    await page.locator('#connect').click();
    await page.locator('#quick-password').fill(password);
    if (count === 1) {
      await page.locator('#quick-switch-key').click();
      await page.locator('#quick-passphrase').fill(passphrase);
      await page.locator('#quick-passphrase-confirm').fill(passphrase);
    }
    await page.locator('#quick-sign-in').click();
    await page.locator('#connect-dialog').waitFor({state:'hidden'});
    await page.waitForFunction(([key, count]) => JSON.parse(localStorage.getItem(key) || '{}').count === count,
      [workspaceKey, count]);
  };

  const reloadAndUnlock = async () => {
    await page.reload();
    await page.locator('#unlock-workspace').click();
    await page.locator('#unlock-passphrase').fill(passphrase);
    await page.locator('#unlock-passphrase').press('Enter');
    await page.locator('#connect-dialog').waitFor({state:'hidden'});
  };

  await connect(1);
  for (let count = 2; count <= 4; count++) {
    const target = await panels.last().boundingBox();
    const add = await page.locator('#add-session').boundingBox();
    await page.mouse.move(add.x + add.width / 2, add.y + add.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + target.width * .94, target.y + target.height / 2, {steps:12});
    const preview = await page.locator('.dock-target[data-highlight=true]').boundingBox();
    assert(preview && preview.height > target.height * .95, 'The preview should add a full-height pane.');
    await page.mouse.up();
    await connect(count);
    const members = await boxes();
    assert.equal(members.length, count);
    assert.equal(await row.locator(':scope > .terminal-panel').count(), count);
    assert(members.every(member => Math.abs(member.width - members[0].width) < 1 && member.y === members[0].y));
    if (count === 2 && process.env.TTY_LEGACY_PAGE) {
      artifact = process.env.TTY_STAGE;
      await reloadAndUnlock();
      await row.getByRole('separator').waitFor();
      assert.deepEqual(await boxes(), members);
      console.log('PASS restored a two-pane layout saved by the previous build');
    } else assert(Math.abs(preview.x - members.at(-1).x - 3) < 2);
  }

  const rawLayout = await vault();
  const resize = async (index, change) => {
    const divider = await row.getByRole('separator').nth(index).boundingBox();
    const x = divider.x + divider.width / 2, y = divider.y + divider.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + change, y, {steps:5});
    await page.mouse.up();
  };
  await resize(0, 35);
  const firstResize = await boxes();
  await resize(1, -28);
  const widths = (await boxes()).map(member => member.width);
  assert.equal(widths[0], firstResize[0].width);
  assert.equal(widths[3], firstResize[3].width);
  assert(widths[1] < firstResize[1].width && widths[2] > firstResize[2].width);
  await waitForSave(rawLayout);

  const setTextSize = async (index, delta) => {
    await panels.nth(index).getByRole('button', {name:/Text size for session/}).click();
    const control = fontMenu.getByRole('button', {name:delta > 0 ? 'Increase text size' : 'Decrease text size'});
    for (let count = 0; count < Math.abs(delta); count++) await control.click();
    assert.equal(await fontValue.textContent(), (13 + delta) + ' px');
  };
  const beforeFontSave = await vault();
  await setTextSize(0, 3);
  await waitForSave(beforeFontSave);
  await page.waitForFunction(() => !Object.keys(sessionStorage).some(key => key.startsWith('tty-pane-font:')));
  await page.evaluate(() => {
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    crypto.subtle.encrypt = (algorithm, ...args) => algorithm.additionalData &&
      new TextDecoder().decode(algorithm.additionalData) === 'tty passkey workspace v1'
      ? new Promise(() => {}) : encrypt(algorithm, ...args);
  });
  await setTextSize(3, -2);
  await reloadAndUnlock();
  await fontMenu.waitFor();
  assert.equal(await fontValue.textContent(), '11 px');
  assert.equal(await row.locator(':scope > .terminal-panel').count(), 4);
  assert.deepEqual((await boxes()).map(member => member.width), widths);
  await panels.nth(0).getByRole('button', {name:/Text size for session/}).click();
  assert.equal(await fontValue.textContent(), '16 px');
  assert.equal(await panels.nth(0).locator('.xterm-rows').evaluate(el => getComputedStyle(el).fontSize), '16px');
  assert.equal(await panels.nth(3).locator('.xterm-rows').evaluate(el => getComputedStyle(el).fontSize), '11px');
  console.log('PASS drag-docked four columns, resized adjacent panes independently, and restored the row, per-pane sizes, and open menu after reload');

  const add = await page.locator('#add-session').boundingBox();
  const target = await panels.first().boundingBox();
  await page.mouse.move(add.x + add.width / 2, add.y + add.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width * .5, target.y + target.height * .08, {steps:12});
  const preview = await page.locator('.dock-target[data-highlight=true]').boundingBox();
  assert(preview && preview.width > target.width * .95 && preview.height < target.height * .6);
  await page.mouse.up();
  await connect(5);
  const column = row.locator(':scope > .pane-split[data-axis="column"]');
  assert.equal(await column.locator(':scope > .terminal-panel').count(), 2);
  assert.equal(await row.locator(':scope > .terminal-panel').count(), 3);
  console.log('PASS an existing column can split vertically while keeping the other columns full-height');
} finally {
  await browser.close();
}
