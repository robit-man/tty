import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { pathToFileURL } from 'node:url';

const {chromium} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const fixture = process.env.TTY_SIGNALING_FIXTURE;
const config = JSON.parse(await readFile(fixture + '/home/.config/pointblank-tty/signaling.json', 'utf8'));
const {relay, iceServers} = config;
const pin = JSON.parse(await readFile(process.env.TTY_PIN_FILE || fixture + '/peer-pin.json', 'utf8'));
const hostKeys = {[pin.room]: process.env.TTY_BAD_PIN ? '0'.repeat(64) : pin.public_key};
const selected = process.env.TTY_PROVIDER?.split(',');
const providers = config.providers.filter(({type}) => !selected || selected.includes(type));
const html = (await readFile(new URL('../index.html', import.meta.url), 'utf8')).replace(
  '<script type="application/json" id="tty-network-config">{"providers":[]}</script>',
  '<script type="application/json" id="tty-network-config">' +
  JSON.stringify({providers, relay, iceServers, hostKeys}) + '</script>'
);
const server = createServer({cert:await readFile(fixture + '/cert.pem'), key:await readFile(fixture + '/key.pem')},
  (_request, response) => response.writeHead(200, {'Content-Type':'text/html'}).end(html));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM,
    args:['--no-sandbox', '--ignore-certificate-errors', '--disable-features=WebRtcHideLocalIpsWithMdns']});
  const page = await browser.newPage({ignoreHTTPSErrors:true});
  if (process.env.TTY_BLOCK_PORT) {
    await page.routeWebSocket('wss://localhost:' + process.env.TTY_BLOCK_PORT + '/', socket => socket.close());
  }
  const relayRequests = [];
  page.on('request', request => {
    if (new URL(request.url()).hostname === 'tty.pointblankllc.com') relayRequests.push(request.url());
  });
  await page.addInitScript(() => {
    let terminalSocket;
    window.fixtureSockets = [];
    Object.defineProperty(window, 'TTYTerminalSocket', {
      get:() => terminalSocket,
      set(value) {
        terminalSocket = new Proxy(value, {construct(target, args) {
          const socket = Reflect.construct(target, args);
          window.fixtureSockets.push(socket);
          return socket;
        }});
      }
    });
  });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  if (process.env.TTY_TRACE) page.on('console', message => console.error(message.text()));
  await page.goto('https://localhost:' + server.address().port + '/');
  const key = (await readFile(process.env.TTY_KEY_FILE || fixture + '/relay-key', 'utf8')).trim();
  assert.match(key, /^[a-f0-9]{64}$/);
  if (process.env.TTY_EXPECT_KEY) assert.equal(key, process.env.TTY_EXPECT_KEY);
  await page.locator('#endpoint').fill(key);
  await page.locator('#username').fill('roko');
  await page.locator('#quick-remember').check();
  await page.locator('#connect').click();
  const field = page.locator('#quick-password');
  if (process.env.TTY_BAD_PIN || process.env.TTY_EXPECT_OFFLINE) {
    await page.getByText('Couldn’t authenticate the machine over an available TTY route.', {exact:true})
      .waitFor({timeout:25000});
    assert.equal(await field.isVisible(), false);
    assert.deepEqual(errors, []);
    console.log(process.env.TTY_BAD_PIN
      ? 'PASS refused the wrong host signing pin before requesting SSH credentials'
      : 'PASS no SSH challenge was issued for the retired Relay key');
  } else {
    await field.waitFor({timeout:25000}).catch(async error => {
      throw new Error(await page.locator('#connect-error').textContent() + ' ' + errors.join(', '), {cause:error});
    });
    assert.match(await page.locator('#quick-host-key').textContent(), /SHA256:/);
    await field.fill(await readFile(fixture + '/password', 'utf8'));
    await page.locator('#quick-sign-in-once').click();
    await page.getByText('TTY_AUTH_OK', {exact:true}).waitFor();
    const route = await page.evaluate(() => window.fixtureSockets[0].route);
    if (process.env.TTY_EXPECT_ROUTE) assert.equal(route, process.env.TTY_EXPECT_ROUTE + ' / WebRTC');
    assert.match(route, / \/ WebRTC$/);
    console.log('PASS', browser.version(), route, 'Noise, verified SSH host key, and OpenSSH');
    if (process.env.TTY_SWITCH_ROUTE) {
      const current = route.split(' ')[0];
      const alternative = providers.find(({type}) => type !== current);
      const endpoint = providers.find(({type}) => type === current).urls[0];
      const before = await readFile(fixture + '/auth-log', 'utf8');
      await page.routeWebSocket(new URL(endpoint).href, socket => socket.close());
      await page.evaluate(() => {
        const {wire} = window.fixtureSockets[0].winner;
        wire.peerConnection?.close();
        wire.close();
      });
      await page.waitForFunction(expected => window.fixtureSockets.length > 1 &&
        window.fixtureSockets.at(-1).route === expected && window.fixtureSockets.at(-1).readyState === 1,
      alternative.type + ' / WebRTC', {timeout:25000});
      await page.getByText(/Session \d+ reconnected\./).waitFor({timeout:9000});
      await page.evaluate(() => window.fixtureSockets.at(-1).send(new TextEncoder().encode('tty-route-resumed\r')));
      await page.getByText(/tty-route-resumed/).first().waitFor({timeout:9000});
      assert.equal(await readFile(fixture + '/auth-log', 'utf8'), before);
      console.log('PASS resumed the same PTY over', alternative.type, 'after closing', current);
    }
  }
  assert.deepEqual(errors, []);
  if (relay === false) assert.deepEqual(relayRequests, []);
} finally {
  await browser?.close();
  server.close();
}
