import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

// The fixture's SSH account uses the same password for sudo and may run id as root.
const {chromium} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const fixture = process.env.TTY_SUDO_FIXTURE;
const link = (await readFile(fixture + '/link', 'utf8')).trim();
const password = await readFile(fixture + '/password', 'utf8');
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM, args:['--no-sandbox', '--disable-quic']});

try {
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  if (process.env.TTY_STAGE) {
    await page.route(site, route => route.fulfill({path:process.env.TTY_STAGE, contentType:'text/html'}));
  }
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('WebAuthn.enable');
  await devtools.send('WebAuthn.addVirtualAuthenticator', {options:{
    protocol:'ctap2', ctap2Version:'ctap2_1', transport:'internal', hasResidentKey:true,
    hasUserVerification:true, isUserVerified:true, automaticPresenceSimulation:true, hasPrf:true
  }});
  const credentials = [];
  const assertions = [];
  devtools.on('WebAuthn.credentialAdded', event => credentials.push(event.credential.credentialId));
  devtools.on('WebAuthn.credentialAsserted', event => assertions.push(event.credential.credentialId));
  await page.goto(site);
  await page.locator('#endpoint').fill(link);
  await page.locator('#username').fill('roko');
  await page.locator('#quick-remember').check();
  await page.locator('#connect').click();
  await page.locator('#quick-password').fill(password);
  await page.getByRole('button', {name:'Create passkey', exact:true}).click();
  await page.getByRole('button', {name:'Confirm passkey', exact:true}).click();
  await page.locator('#connect-dialog').waitFor({state:'hidden'});
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('tty-passkey-workspace') || '{}').count === 1);

  const terminal = page.locator('.xterm-helper-textarea');
  const use = page.getByRole('button', {name:'Use saved password', exact:true});
  async function run(command) {
    await terminal.focus();
    await page.keyboard.insertText(command);
    await terminal.press('Enter');
  }
  async function line(text) {
    await page.waitForFunction(text => Array.from(document.querySelectorAll('.xterm-rows > div'))
      .some(row => row.textContent.trim() === text), text).catch(async error => {
      const screen = (await page.locator('.xterm-rows').innerText()).replaceAll(password, '[redacted]');
      throw new Error('Expected terminal line ' + text + '\n' + screen, {cause:error});
    });
  }

  await run("printf '\\nPassword: '; read -r ignored; printf '\\nGENERIC_DONE\\n'");
  await line('Password:');
  assert.equal(await use.isVisible(), false);
  await terminal.press('Enter');
  await line('GENERIC_DONE');
  await run("printf '\\n[sudo] password for other: '; read -r ignored; printf '\\nOTHER_DONE\\n'");
  await line('[sudo] password for other:');
  assert.equal(await use.isVisible(), false);
  await terminal.press('Enter');
  await line('OTHER_DONE');

  await run('sudo -k; sudo /usr/bin/id -u');
  await line('[sudo] password for roko:');
  await use.waitFor();
  assert.equal(assertions.length, 1);
  assert.equal(credentials.length, 1);
  await use.click();
  await line('0');
  assert.deepEqual(assertions, [credentials[0], credentials[0]]);
  assert.equal(await use.isVisible(), false);
  assert.equal((await page.locator('.xterm-rows').textContent()).includes(password), false);
  assert.deepEqual(errors, []);
  console.log('PASS real sudo used the enrolled workspace passkey. Generic and other-account prompts stayed manual.');
} finally {
  await browser.close();
}
