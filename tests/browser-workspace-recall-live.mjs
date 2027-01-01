import assert from 'node:assert/strict';
import {createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const playwright = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT));
const engine = process.env.TTY_BROWSER || 'chromium';
const browser = await playwright[engine].launch({executablePath:process.env.TTY_BROWSER_EXECUTABLE});
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const store = 'tty-passkey-workspace';
const passphrase = 'fixture workspace recall passphrase';
const savedPassword = 'fixture saved password';
const unsavedPassword = 'fixture unsaved password';
const hostKey = 'SHA256:' + 'B'.repeat(43);
const secret = 'C'.repeat(43);
const link = user => 'https://' + user + '-workspace-fixture.trycloudflare.com/#tty=v2.' + 'E'.repeat(43);
const salt = randomBytes(32), iv = randomBytes(12);
const key = pbkdf2Sync(passphrase, salt, 600000, 32, 'sha256');
const aad = Buffer.from('tty passkey workspace v1');
const cipher = createCipheriv('aes-256-gcm', key, iv);
cipher.setAAD(aad);
const ciphertext = Buffer.concat([cipher.update(JSON.stringify({
  profiles:[{id:'profile', user:'saved', link:link('saved'), hostKey, password:savedPassword}],
  panes:[{id:'pane', profile:'profile'}], layout:'pane', active:'pane'
})), cipher.final(), cipher.getAuthTag()]);
const vault = JSON.stringify({version:2, count:1, salt:salt.toString('base64'), iv:iv.toString('base64'), data:ciphertext.toString('base64')});

try {
  const page = await browser.newPage({viewport:{width:1100, height:760}});
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  if (!process.env.TTY_LIVE) await page.route(site, route => route.fulfill({path:resolve('index.html'), contentType:'text/html'}));
  await page.addInitScript(({store, vault, hostKey, secret, savedPassword, unsavedPassword}) => {
    if (!localStorage.getItem(store)) localStorage.setItem(store, vault);
    const encoder = new TextEncoder(), decoder = new TextDecoder();
    const sessionId = {saved:'a', before:'b', after:'c'};
    window.logins = [];
    class FixtureSocket {
      readyState = WebSocket.CONNECTING;
      constructor(host) {
        this.user = host.split('-')[0];
        queueMicrotask(() => {
          this.readyState = WebSocket.OPEN;
          this.onopen?.();
        });
      }
      reply(value) {
        queueMicrotask(() => this.onmessage?.({data:typeof value === 'string' ? encoder.encode(value).buffer : JSON.stringify(value)}));
      }
      ready(verified) {
        this.reply({type:'ready', v:1, session:sessionId[this.user].repeat(32), resume:secret,
          ...(verified ? {auth:'password', hostKey} : {})});
      }
      send(data) {
        if (typeof data !== 'string') {
          this.input = (this.input || '') + decoder.decode(data);
          if (this.input.endsWith('\r') && this.input.trim() === unsavedPassword) {
            window.logins.push([this.user, 'terminal password']);
            this.reply('\r\n' + this.user + ' shell ready\r\n');
          }
          return;
        }
        const message = JSON.parse(data);
        if (message.type === 'hello') {
          window.logins.push([this.user, message.auth ?? 'interactive']);
          if (message.auth) this.reply({type:'ssh-password', hostKey, challenge:'T'.repeat(32)});
          else {
            this.ready(false);
            this.reply(this.user + ' SSH password: ');
          }
        } else if (message.type === 'ssh-password') {
          if (message.password !== (this.user === 'saved' ? savedPassword : unsavedPassword)) {
            this.reply({type:'error', message:'Wrong fixture password'});
            return;
          }
          this.ready(true);
          this.reply(this.user + ' shell ready\r\n');
        } else if (message.type === 'resume') {
          window.logins.push([this.user, 'resume']);
          if (this.user === 'saved') {
            this.reply({type:'resumed', v:1, offset:0, in:0, auth:'password', hostKey});
            this.reply('saved shell ready\r\n');
          } else this.reply({type:'error', code:'expired'});
        } else if (message.type === 'ping') this.reply({type:'pong', in:0});
      }
      close() { this.readyState = WebSocket.CLOSED; }
    }
    Object.defineProperty(window, 'TTYTerminalSocket', {get:() => FixtureSocket, set() {}});
  }, {store, vault, hostKey, secret, savedPassword, unsavedPassword});

  const connectOnce = async user => {
    await page.locator('#endpoint').fill(link(user));
    await page.locator('#username').fill(user);
    await page.locator('#connect').click();
    await page.locator('#quick-password').fill(unsavedPassword);
    await page.locator('#quick-sign-in-once').click();
    await page.getByText(user + ' shell ready', {exact:true}).waitFor();
    await page.locator('#connect-dialog').waitFor({state:'hidden'});
  };
  const unlock = async restored => {
    const button = page.locator('#unlock-workspace');
    await button.click();
    await page.locator('#unlock-passphrase').fill(passphrase);
    await button.click();
    await page.locator('#connect-dialog').waitFor({state:'hidden'});
    if (restored) await page.waitForFunction(() => window.logins.some(([user, auth]) => user === 'saved' && auth === 'resume'));
    else await page.getByText('saved shell ready', {exact:true}).waitFor();
  };
  const openConnect = () => page.locator('#add-session').click();
  await page.goto(site);
  await connectOnce('before');
  await openConnect();
  await unlock(false);
  await openConnect();
  await connectOnce('after');

  const readVault = () => page.evaluate(store => JSON.parse(localStorage.getItem(store)), store);
  await page.waitForFunction(store => JSON.parse(localStorage.getItem(store)).count === 3, store);
  const encrypted = await readVault();
  const bytes = Buffer.from(encrypted.data, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(encrypted.iv, 'base64'));
  decipher.setAAD(aad);
  decipher.setAuthTag(bytes.subarray(-16));
  const data = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]));
  assert.deepEqual(data.profiles.map(({user, password}) => [user, password]).sort(),
    [['after', null], ['before', null], ['saved', savedPassword]]);
  assert.equal(await page.evaluate(password => Object.values(localStorage).some(value => value.includes(password)) ||
    Object.values(sessionStorage).some(value => value.includes(password)), unsavedPassword), false);

  await page.reload();
  await unlock(true);
  for (const user of ['before', 'after']) {
    await page.locator('#tabs').getByRole('tab', {name:new RegExp(', ' + user + ' at ')}).click();
    await page.getByText(user + ' SSH password:', {exact:true}).waitFor();
    const terminal = page.locator('.terminal-panel[data-active="true"] .xterm-helper-textarea');
    await terminal.focus();
    await page.keyboard.insertText(unsavedPassword);
    await page.keyboard.press('Enter');
    await page.getByText(user + ' shell ready', {exact:true}).waitFor();
  }
  assert.deepEqual((await page.evaluate(() => window.logins)).map(login => login.join(':')).sort(),
    ['after:interactive', 'after:resume', 'after:terminal password', 'before:interactive', 'before:resume',
      'before:terminal password', 'saved:resume']);
  assert.deepEqual(errors, []);
  console.log('PASS workspace recall before and after unlock, with expired terminal sessions prompting inside their panes');
} finally {
  await browser.close();
}
