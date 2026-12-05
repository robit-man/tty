import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {access, readFile} from 'node:fs/promises';
import {createServer} from 'node:https';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {promisify} from 'node:util';
import {WebSocket} from 'ws';
import {wakuGateway} from '../scripts/tty-waku-gateway.mjs';
import {zenohGateway} from '../scripts/tty-zenoh-gateway.mjs';
import {matrixGateway} from '../scripts/tty-matrix-gateway.mjs';
import {libp2pGateway} from '../scripts/tty-libp2p-gateway.mjs';

const {chromium} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const load = name => readFile(join(process.env.TTY_TRANSPORT_FIXTURE, name), 'utf8');
const [cert, key, registry] = await Promise.all(['cert.pem', 'key.pem', 'registry.json'].map(load));
const tls = {cert, key};
const sameGateway = process.env.TTY_SIGNAL_TEST_SHARED === '1';
const provider = process.env.TTY_SIGNAL_TEST_PROVIDER || 'waku';
const adapters = {waku:{create:wakuGateway, label:'Waku'}, zenoh:{create:zenohGateway, label:'Zenoh'},
  matrix:{create:matrixGateway, label:'Matrix'}, libp2p:{create:libp2pGateway, label:'libp2p'}};
const {create, label} = adapters[provider];
let publisher, receiver;
if (provider === 'matrix') {
  [publisher, receiver] = JSON.parse(await load('matrix-devices.json'));
  assert.notEqual(publisher.token, receiver.token);
} else if (provider === 'libp2p') {
  [publisher, receiver] = JSON.parse(await load('libp2p-peers.json'));
  assert.notEqual(publisher.seed, receiver.seed);
} else {
  const endpoints = process.env.TTY_SIGNAL_TEST_REST.split(',');
  assert.notEqual(endpoints[0], endpoints[1]);
  [publisher, receiver] = endpoints.map(rest => ({rest, shard:process.env.TTY_WAKU_SHARD}));
}
const hostPort = Number(new URL(JSON.parse(registry).providers.find(({type}) => type === provider).urls[0]).port);
const listen = (server, port = 0) => new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
const server = createServer(tls, (_req, res) => res.writeHead(200, {'Content-Type':'text/html'}).end(html));
let html;
await listen(server);
const origin = 'https://localhost:' + server.address().port;
const hostGateway = await create({...publisher, origins:[origin], tls});
const gateway = sameGateway ? hostGateway : await create({...receiver, origins:[origin], tls});
let browser;
try {
  await listen(hostGateway.server, hostPort);
  if (!sameGateway) await listen(gateway.server);
  const route = 'wss://localhost:' + gateway.server.address().port + '/v1/' + provider;
  const providers = [{type:provider, urls:[route]}];
  html = (await readFile(new URL('../index.html', import.meta.url), 'utf8')).replace(
    '<script type="application/json" id="tty-network-config">{"providers":[]}</script>',
    '<script type="application/json" id="tty-network-config">' + JSON.stringify({legacyRelay:false, providers}) + '</script>'
  );
  await new Promise((resolve, reject) => {
    const denied = new WebSocket(route, {origin:'https://unapproved.example', ca:cert});
    denied.on('unexpected-response', (_request, response) => {
      response.resume();
      if (response.statusCode === 403) resolve();
      else reject(new Error('The signaling gateway accepted an unapproved origin.'));
    });
    denied.on('error', reject);
  });
  const started = join(process.env.TTY_TRANSPORT_FIXTURE, 'gateway-ready');
  for (let attempt = 0; ; attempt++) {
    try { await access(started); break; } catch (error) {
      if (attempt === 60) throw error;
      await wait(200);
    }
  }
  browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM,
    args:['--host-resolver-rules=MAP *.pointblankllc.com ~NOTFOUND', '--disable-features=WebRtcHideLocalIpsWithMdns']});
  const page = await browser.newPage({ignoreHTTPSErrors:true});
  await page.goto(origin + '/nested/tty/');
  await page.locator('#endpoint').fill((await load('relay-key')).trim());
  await page.locator('#username').fill((await load('ssh-user')).trim());
  await page.locator('#connect').click();
  await page.getByText('NATIVE_BROKER_SSH_READY', {exact:true}).waitFor({timeout:25000}).catch(async error => {
    throw new Error(await page.locator('#connect-error').textContent() || 'SSH fixture did not open', {cause:error});
  });
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('real-' + provider + '-signaling');
  await page.keyboard.press('Enter');
  await page.getByText('SSH_RECEIVED:real-' + provider + '-signaling', {exact:true}).waitFor();
  await page.locator('#session-status').click();
  assert.ok((await page.locator('.stats-session-detail').textContent()).endsWith(' · WebRTC (' + label + ' signaling)'));
  console.log('PASS Chromium authenticated a real OpenSSH session over WebRTC using ' +
    (sameGateway ? 'one shared ' + label + ' gateway' : 'two ' + label + ' gateways') + ' with Pointblank DNS blocked');
  if (process.env.TTY_QUICK_TUNNEL) {
    await page.close();
    const test = join(process.env.TTY_QUICK_TUNNEL, 'tests', 'native-peer-client.py');
    const {stdout} = await promisify(execFile)('python3', [test, process.env.TTY_TRANSPORT_FIXTURE, route, provider], {
      env:{...process.env, NODE_EXTRA_CA_CERTS:join(process.env.TTY_TRANSPORT_FIXTURE, 'cert.pem')}, timeout:25000
    });
    console.log(stdout.trim());
  }
} finally {
  await browser?.close();
  await Promise.all([new Promise(resolve => server.close(resolve)), hostGateway.close(), !sameGateway && gateway.close()]);
}
