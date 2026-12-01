import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import worker from '../cloudflare/worker.mjs';
import { accessToken, alice, app, bob, env, interceptSigningKeys, origin } from './workspace-sso-fixture.mjs';

const playwright = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const engine = process.env.TTY_BROWSER || 'chromium';
const fixture = process.env.TTY_AUTH_FIXTURE;
const migrate = process.env.TTY_SSO_MIGRATE === '1';
const [html, link, password] = await Promise.all([
  readFile(new URL('../index.html', import.meta.url), 'utf8'),
  readFile(fixture + '/link', 'utf8'), readFile(fixture + '/password', 'utf8')
]);
const store = 'tty-passkey-workspace';
const restore = interceptSigningKeys();
let subject = alice;
let browser;
try {
  browser = await playwright[engine].launch(engine === 'chromium'
    ? {executablePath:process.env.TTY_CHROMIUM, args:['--no-sandbox', '--disable-quic']} : {});
  const context = await browser.newContext(process.env.TTY_DEVICE ? playwright.devices[process.env.TTY_DEVICE] : {});
  const serve = context => context.route(origin + '/**', async route => {
    const request = route.request();
    if (request.url() === origin + '/') return route.fulfill({body:html, contentType:'text/html'});
    if (!request.url().startsWith(app)) return route.continue();
    const headers = await request.allHeaders();
    // The fixture mimics the edge header using genuine RSA assertions. The Worker still verifies every signature.
    if (subject) headers['cf-access-jwt-assertion'] = accessToken(subject);
    const response = await worker.fetch(new Request(request.url(), {method:request.method(), headers}), env);
    const options = {status:response.status, headers:Object.fromEntries(response.headers)};
    if (response.body) options.body = Buffer.from(await response.arrayBuffer());
    return route.fulfill(options);
  });
  await serve(context);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/');
  const switchButton = page.locator('#workspace-enable-sso');
  await page.locator('#endpoint').fill(link.trim());
  await page.locator('#username').fill('roko');
  await page.locator('#quick-remember').check();
  await page.locator('#connect').click();
  const field = page.locator('#quick-password');
  await field.waitFor({timeout:20000});
  await field.fill(password);
  const version = expected => page.waitForFunction(([key, kind]) =>
    JSON.parse(localStorage.getItem(key) || '{}').version === kind, [store, expected]);
  const terminal = () => page.getByText('TTY_AUTH_OK', {exact:true}).first().waitFor({timeout:25000});
  if (migrate) {
    await page.locator('#quick-switch-key').click();
    for (const id of ['quick-passphrase', 'quick-passphrase-confirm']) {
      await page.locator('#' + id).fill('fixture isolated secure workspace phrase');
    }
    await page.locator('#quick-sign-in').click();
    await version(2);
    await terminal();
    await page.locator('#session-status').click();
    await switchButton.click();
  } else {
    await page.locator('#quick-sign-in-sso').click();
    await terminal();
  }
  await version(3).catch(async problem => {
    throw new Error('Version 3 was not saved. ' + await page.locator('#announcement').textContent() + ' ' +
      await page.locator('#connect-error').textContent(), {cause:problem});
  });
  const encrypted = await page.evaluate(key => localStorage.getItem(key), store);
  assert.equal(encrypted.includes(password), false);
  assert.equal(encrypted.includes(link.trim().split('#')[1]), false);
  assert.equal(encrypted.includes('fixture isolated secure workspace phrase'), false);

  subject = bob;
  await page.reload();
  const reconnect = page.locator('#unlock-workspace');
  await reconnect.click();
  await page.getByText('Could not unlock the workspace with that SSO account.', {exact:true}).waitFor();
  assert.equal(await page.getByText('TTY_AUTH_OK', {exact:true}).count(), 0);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), store), encrypted);

  subject = alice;
  await reconnect.click();
  await terminal();
  await page.locator('#connect-dialog').waitFor({state:'hidden'});
  await page.locator('#session-status').click();
  await page.locator('#stats-workspace').click();
  await page.getByText('Workspace locked.', {exact:true}).first().waitFor();
  assert.deepEqual(errors, []);

  if (engine === 'chromium') {
    const clean = await browser.newContext();
    await serve(clean);
    const copy = await clean.newPage();
    await copy.goto(origin + '/');
    await copy.evaluate(([key, value]) => localStorage.setItem(key, value), [store, encrypted]);
    await copy.reload();
    await copy.locator('#unlock-workspace').click();
    await copy.getByText('This browser is missing the device key for the saved workspace.', {exact:true}).waitFor();
    assert.equal(await copy.getByText('TTY_AUTH_OK', {exact:true}).count(), 0);
  }
  console.log('PASS', engine, browser.version(), migrate ? 'passphrase-to-SSO migration' : 'new SSO enrollment',
    'with popup sign-in, encrypted storage, wrong-account rejection, reload reconnect, and lock');
} finally {
  restore();
  await browser?.close();
}
