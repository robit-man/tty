import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

const {chromium} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM, args:['--no-sandbox']});
try {
  const page = await browser.newPage();
  const site = 'https://tty.pointblankllc.com/';
  if (!process.env.TTY_LIVE) {
    await page.route(site, route => route.fulfill({path:resolve('index.html'), contentType:'text/html'}));
  }
  await page.addInitScript(() => {
    let active;
    let generation = 1;
    const fingerprint = 'SHA256:' + 'A'.repeat(43);
    window.terminalRequests = [];
    window.restartHost = () => {
      generation++;
      active.close();
    };
    class FixtureSocket {
      readyState = WebSocket.CONNECTING;
      queue = Promise.resolve();
      constructor() {
        queueMicrotask(() => {
          this.readyState = WebSocket.OPEN;
          this.onopen?.();
        });
      }
      reply(value) {
        this.queue = this.queue.then(() => this.onmessage?.({data:value instanceof ArrayBuffer ? value : JSON.stringify(value)}));
      }
      close() {
        this.readyState = WebSocket.CLOSED;
        queueMicrotask(() => this.onclose?.({}));
      }
      send(data) {
        if (typeof data !== 'string') return;
        const request = JSON.parse(data);
        if (request.type === 'hello') {
          window.terminalRequests.push(request);
          this.reply({type:'ssh-password', hostKey:fingerprint, challenge:'A'.repeat(32)});
        }
        if (request.type === 'ssh-password' && request.password === 'fixture-password') {
          active = this;
          this.reply({type:'ready', v:1, auth:'password', hostKey:fingerprint,
            session:String(generation).repeat(32), resume:'A'.repeat(43)});
          this.reply(new TextEncoder().encode('\x1b]5379;qtty;existing\x07' +
            (generation === 1 ? 'Running shell before update' : 'Same shell after update')).buffer);
        }
        if (request.type === 'resume') {
          window.terminalRequests.push(request);
          this.reply({type:'error', code:'expired', message:'The broker restarted.'});
        }
        if (request.type === 'ping') this.reply({type:'pong', in:0});
      }
    }
    Object.defineProperty(window, 'TTYTerminalSocket', {get:() => FixtureSocket, set() {}});
  });
  await page.goto(site);
  await page.locator('#endpoint').fill(site + '#tty=v3.' + 'a'.repeat(64) + '.' + 'A'.repeat(43));
  await page.locator('#username').fill('fixture');
  await page.locator('#connect').click();
  await page.locator('#quick-password').fill('fixture-password');
  await page.locator('#quick-password').press('Enter');
  await page.getByText('Running shell before update', {exact:true}).waitFor();
  assert.equal(await page.evaluate(() => Object.values(localStorage).some(value => value.includes('fixture-password'))), false);
  await page.evaluate(() => window.restartHost());
  await page.getByText('Same shell after update', {exact:true}).waitFor();
  const attempts = await page.evaluate(() => window.terminalRequests);
  assert.equal(attempts[0].auth, 'password-if-available');
  assert.equal(attempts[1].type, 'resume');
  assert.deepEqual({type:attempts[2].type, auth:attempts[2].auth, attach:attempts[2].attach, user:attempts[2].user,
    hostKey:attempts[2].hostKey}, {type:'hello', auth:'password', attach:'existing', user:'fixture',
    hostKey:'SHA256:'+'A'.repeat(43)});
  assert.equal(await page.locator('#connect-dialog').isVisible(), false);
  console.log('PASS Chromium reauthenticated after a broker restart and reopened the same qtty session without saving the password.');
} finally {
  await browser.close();
}
