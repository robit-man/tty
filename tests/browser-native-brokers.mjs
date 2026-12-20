import {embedTransportConfig} from '../scripts/configure-transports.mjs';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:https';
import {pathToFileURL} from 'node:url';

const {chromium} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const fixture = process.env.TTY_TRANSPORT_FIXTURE;
const load = async name => await readFile(fixture + '/' + name, 'utf8');
const malicious = process.env.TTY_TEST_MALICIOUS_RELAY === '1';
const offline = process.env.TTY_TEST_BROKERS_DOWN === '1';
const esp = process.env.TTY_TEST_ESP === '1';
const publicBroker = process.env.TTY_TEST_LIVE_BROKER === '1';
const legacyDNS = process.env.TTY_TEST_LEGACY_DNS === '1';
const discovery = process.env.TTY_TEST_PKARR === '1' ? JSON.parse(await load('directory.json')) : null;
const fake = {type:'relay', url:'wss://localhost:24222/fake'};
const routes = malicious ? [fake] : JSON.parse(await load('routes.json'));
const publicRoutes = new Set(publicBroker ? routes.map(({url}) => new URL(url).href) : []);
const html = embedTransportConfig(await readFile(new URL('../index.html', import.meta.url), 'utf8'), {legacyRelay:legacyDNS, routes:discovery ? [] : routes, directory:discovery});
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM,
  args:[publicBroker ? '--host-resolver-rules=MAP tty-relay.pointblankllc.com ~NOTFOUND' :
    '--host-resolver-rules=MAP *.pointblankllc.com ~NOTFOUND, MAP pointblankllc.com ~NOTFOUND']});
const site = createServer({cert:await load('cert.pem'), key:await load('key.pem')}, (request, response) => {
  if (request.url !== '/mirror/terminal/') { response.writeHead(404).end(); return; }
  response.writeHead(200, {'Content-Type':'text/html'}).end(html);
});
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
try {
  const page = await browser.newPage({ignoreHTTPSErrors:true});
  const unexpected = [];
  const fakeMessages = [];
  const failedLegacy = [];
  page.on('requestfailed', request => {
    if (new URL(request.url()).hostname === 'tty.pointblankllc.com') failedLegacy.push(request.failure());
  });
  await page.route('https://**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname === 'localhost' && Number(url.port) === site.address().port) return route.continue();
    if (legacyDNS && url.hostname === 'tty.pointblankllc.com') return route.continue();
    if (malicious && url.origin === 'https://localhost:24222' && url.pathname === '/fake/v1/resolve') {
      return route.fulfill({body:'e'.repeat(64), headers:{'Access-Control-Allow-Origin':'*'}});
    }
    if (offline) return route.abort();
    if (discovery?.relays.some(relay => new URL(relay).origin === url.origin)) return route.continue();
    if (routes.some(candidate => new URL(candidate.url.replace(/^wss:/, 'https:')).origin === url.origin)) return route.continue();
    unexpected.push(url.hostname);
    return route.abort();
  });
  await page.routeWebSocket('wss://**/*', socket => {
    if (malicious && socket.url().startsWith(fake.url + '/v1/terminal/')) {
      socket.onMessage(message => {
        fakeMessages.push(message);
        socket.send(Buffer.alloc(48, 13));
      });
      return;
    }
    if (offline) { socket.close(); return; }
    if (new URL(socket.url()).hostname === 'localhost' || publicRoutes.has(new URL(socket.url()).href)) return socket.connectToServer();
    unexpected.push(new URL(socket.url()).hostname);
    socket.close();
  });
  await page.addInitScript(() => {
    let TerminalSocket;
    const sockets = window.testTerminals = [];
    Object.defineProperty(window, 'TTYTerminalSocket', {
      get:() => TerminalSocket,
      set(value) {
        TerminalSocket = new Proxy(value, {construct(target, args) {
          const socket = Reflect.construct(target, args);
          sockets.push(socket);
          return socket;
        }});
      }
    });
  });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('https://localhost:' + site.address().port + '/mirror/terminal/');
  await page.locator('#endpoint').fill((await load('relay-key')).trim());
  if (!esp) await page.locator('#username').fill((await load('ssh-user')).trim());
  await page.locator('#connect').click();
  if (malicious || offline) {
    await page.getByText('Couldn’t authenticate the machine over an available TTY route.', {exact:true}).waitFor({timeout:24000});
    assert.equal(await page.locator('#quick-password').isVisible(), false);
    if (malicious) assert.deepEqual(fakeMessages.map(message => message.length), [48]);
    assert.deepEqual(errors, []);
    console.log(malicious ? 'PASS fake Noise reply rejected before sending application traffic' :
      'PASS all configured providers unavailable without falling back to Pointblank');
  } else if (esp) {
    await page.getByText(/TTY NODE \/ (?:protected|persistent) chat/).first().waitFor({timeout:25000});
    const password = process.env.TTY_ESP_PASSWORD_FILE ? await readFile(process.env.TTY_ESP_PASSWORD_FILE, 'utf8') : null;
    if (password !== null) {
      await page.getByText(/Password:/).first().waitFor();
      await page.evaluate(secret => window.testTerminals[0].send(new TextEncoder().encode(secret + '\r')), password.trimEnd());
    }
    await page.getByText('TTY NODE / persistent chat', {exact:true}).first().waitFor();
    assert.equal(await page.evaluate(() => window.testTerminals[0].winner.wire.profile), 'esp');
    await page.evaluate(() => window.testTerminals[0].send(new TextEncoder().encode('/who\r')));
    await page.getByText('guest', {exact:true}).waitFor();
    assert.deepEqual(errors, []);
    console.log('PASS browser exchanged encrypted chat input and output with an ESP-TTY v22 peer');
  } else {
    await page.getByText('NATIVE_BROKER_SSH_READY', {exact:true}).waitFor({timeout:23000});
    const winner = await page.evaluate(() => window.testTerminals[0].route);
    const display = route => route.type === 'relay' ? 'WebSocket relay' : route.type.toUpperCase();
    assert.ok(routes.some(route => display(route) === winner), winner);
    await page.locator('#session-status').click();
    const detail = page.locator('#connection-menu .stats-session-detail');
    const protocolLabels = {HTTPS:'HTTPS polling', NOSTR:'Nostr', CENTRIFUGO:'Centrifugo'};
    const protocol = route => protocolLabels[route] || route;
    assert.ok((await detail.textContent()).includes(' · ' + protocol(winner)));
    await page.waitForFunction(() => window.testTerminals[0].candidates.size === 1);
    await page.evaluate(() => window.testTerminals[0].send(new TextEncoder().encode('first-route\r')));
    await page.getByText('SSH_RECEIVED:first-route', {exact:true}).waitFor();
    const blocked = routes.find(route => display(route) === winner);
    if (new URL(blocked.url).protocol === 'https:') {
      await page.route(new URL(blocked.url).origin + '/**', route => route.abort());
    } else {
      const endpoint = new URL(blocked.url).href;
      await page.routeWebSocket(blocked.type === 'relay' ? endpoint + '**' : endpoint, socket => socket.close());
    }
    await page.evaluate(() => window.testTerminals[0].winner.wire.close());
    await page.getByText(/Session \d+ reconnected\./).waitFor({timeout:30000});
    const alternate = await page.evaluate(() => window.testTerminals.findLast(socket => !socket.parallelLane && socket.readyState === WebSocket.OPEN).route);
    assert.notEqual(alternate, winner);
    assert.ok((await detail.textContent()).includes(' · ' + protocol(alternate)));
    await page.evaluate(() => window.testTerminals.findLast(socket => !socket.parallelLane && socket.readyState === WebSocket.OPEN).send(new TextEncoder().encode('same-session\r')));
    await page.getByText('SSH_RECEIVED:same-session', {exact:true}).waitFor();
    assert.deepEqual(unexpected.filter(host => /pointblankllc\.com$/.test(host)), []);
    if (legacyDNS) assert.ok(failedLegacy.length, 'Pointblank DNS failure injection did not run');
    assert.deepEqual(errors, []);
    console.log('PASS Chromium connected by raw key through', winner, 'with Pointblank blocked and resumed the SSH PTY through', alternate);
  }
} finally {
  await browser.close();
  site.close();
}
