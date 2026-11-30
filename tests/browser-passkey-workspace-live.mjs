import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const { chromium } = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const roots = [process.env.TTY_AUTH_FIXTURE, process.env.TTY_AUTH_FIXTURE_SECOND].filter(Boolean);
const authCount = async root => (await readFile(root + '/auth-log', 'utf8').catch(() => ''))
  .split('\n').filter(line => line === 'roko accepted').length;
const hosts = await Promise.all(roots.map(async root => ({
  root, link:(await readFile(root + '/link', 'utf8')).trim(),
  password:await readFile(root + '/password', 'utf8'),
  before:await authCount(root)
})));
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const storageKey = 'tty-passkey-workspace';
const expires = Number(process.env.TTY_AUTH_EXPIRE_MS ?? 0);
const prf = process.env.TTY_TEST_NO_PRF !== '1';
const browser = await chromium.launch({
  executablePath:process.env.TTY_CHROMIUM, args:['--no-sandbox', '--disable-quic']
});

try {
  const page = await browser.newPage();
  if (process.env.TTY_STAGE) {
    await page.route(site, route => route.fulfill({path:process.env.TTY_STAGE, contentType:'text/html'}));
  }
  page.on('pageerror', error => console.error('Browser error:', error.message));
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('WebAuthn.enable');
  await devtools.send('WebAuthn.addVirtualAuthenticator', {options:{
    protocol:'ctap2', ctap2Version:'ctap2_1', transport:'internal', hasResidentKey:true,
    hasUserVerification:true, isUserVerified:true, automaticPresenceSimulation:true, hasPrf:prf
  }});
  let assertions = 0;
  let registrations = 0;
  let ratio;
  devtools.on('WebAuthn.credentialAsserted', () => assertions++);
  devtools.on('WebAuthn.credentialAdded', () => registrations++);
  await page.goto(site);

  for (const [index, host] of hosts.entries()) {
    if (index > 0) {
      const button = await page.locator('#add-session').boundingBox();
      const pane = await page.locator('#terminals').boundingBox();
      await page.mouse.move(button.x + button.width / 2, button.y + button.height / 2);
      await page.mouse.down();
      await page.mouse.move(pane.x + pane.width * .9, pane.y + pane.height / 2, {steps:12});
      await page.mouse.up();
    }
    await page.locator('#endpoint').fill(host.link);
    await page.locator('#username').fill('roko');
    assert.equal(await page.locator('#quick-remember').isChecked(), false);
    await page.locator('#quick-remember').check();
    await page.locator('#connect').click();
    await page.locator('#quick-password').waitFor({timeout:18000}).catch(async error => {
      throw new Error('Missing SSH challenge. ' + await page.locator('#connect-error').textContent(), {cause:error});
    });
    assert.match(await page.locator('#quick-host-key').textContent(), /SHA256:/);
    await page.locator('#quick-password').fill(host.password);
    await page.locator('#quick-sign-in').click();
    if (!prf) {
      await page.getByText(/did not return a workspace encryption key/).waitFor();
      assert.equal(registrations, 1);
      assert.equal(await page.locator('#quick-password').inputValue(), host.password);
      await page.locator('#quick-sign-in-once').click();
      await page.getByText('TTY_AUTH_OK',{exact:true}).waitFor();
      assert.equal(await page.evaluate(key => localStorage.getItem(key), storageKey), null);
      assert.equal(await authCount(host.root), host.before + 1);
      console.log('PASS passkey without PRF can sign in without saving');
      break;
    }
    await page.waitForFunction(count => [...document.querySelectorAll('.xterm-rows > div')]
      .filter(row => row.textContent.trim() === 'TTY_AUTH_OK').length === count, index + 1, {timeout:20000}).catch(async error => {
      throw new Error('SSH login or passkey enrollment failed. ' + await page.locator('#connect-error').textContent(), {cause:error});
    });
    await page.waitForFunction(([key, count]) => JSON.parse(localStorage.getItem(key) || '{}').count === count,
      [storageKey, index + 1]);
    assert.equal(registrations, 1);
    await page.locator('#connect-dialog').waitFor({state:'hidden'});
    assert.equal(await authCount(host.root), host.before + 1);
  }

  if (prf && hosts.length === 2) {
    const separator = page.getByRole('separator', {name:'Resize terminal panes'});
    await separator.press('ArrowRight');
    const split = page.locator('.pane-split').first();
    ratio = await split.evaluate(el => el.style.getPropertyValue('--first'));
    assert.notEqual(ratio, '0.5fr');
    await page.waitForTimeout(250);
  }

  const stored = await page.evaluate(() => JSON.stringify(Object.fromEntries(Object.entries(localStorage))));
  for (const host of hosts) {
    assert.equal(stored.includes(host.password), false);
    assert.equal(stored.includes(host.link.split('#')[1]), false);
  }

  for (const [index, action] of (prf ? ['reload', 'lock'] : []).entries()) {
    const count = assertions;
    if (action === 'reload') {
      await page.reload();
      await page.locator('#unlock-workspace').waitFor();
      for (const host of hosts) assert.equal(await authCount(host.root), host.before + 1);
      if (expires) await page.waitForTimeout(expires);
      await page.locator('#unlock-workspace').click();
    } else {
      const status = page.locator('#session-status');
      await status.click();
      await page.locator('#stats-workspace').click();
      await page.getByText('Workspace locked.', {exact:true}).first().waitFor();
      if (expires) await page.waitForTimeout(expires);
      await status.click();
      await page.locator('#stats-workspace').click();
    }
    await page.waitForFunction(count => [...document.querySelectorAll('.xterm-rows > div')]
      .filter(row => row.textContent.trim() === 'TTY_AUTH_OK').length === count, hosts.length, {timeout:24000});
    await page.locator('#connect-dialog').waitFor({state:'hidden'});
    assert.equal(assertions, count + 1);
    for (const host of hosts) {
      assert.equal(await authCount(host.root), host.before + (expires ? index + 2 : 1));
    }
    if (ratio) {
      const split = page.locator('.pane-split').first();
      assert.equal(await split.evaluate(el => el.style.getPropertyValue('--first')), ratio);
      assert.equal(await split.locator('.terminal-panel').count(), 2);
    }
  }
  if (prf) console.log('PASS real WebAuthn PRF, OpenSSH, encrypted storage, single unlock for', hosts.length,
    'host(s), restored layout, lock, and', expires ? 'fresh password login after expiry' : 'PTY resume');
} finally {
  await browser.close();
}
