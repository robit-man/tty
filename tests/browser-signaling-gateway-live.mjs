import assert from 'node:assert/strict';
import {createHash, X509Certificate} from 'node:crypto';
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
const [cert, key, config] = await Promise.all(['cert.pem', 'key.pem', 'registry.json'].map(load));
const registry = JSON.parse(config);
const tls = {cert, key};
const sameGateway = process.env.TTY_SIGNAL_TEST_SHARED === '1';
const provider = process.env.TTY_SIGNAL_TEST_PROVIDER || 'waku';
const backup = process.env.TTY_SIGNAL_TEST_BACKUP_NATS;
const adapters = {waku:{create:wakuGateway, label:'Waku'}, zenoh:{create:zenohGateway, label:'Zenoh'},
  matrix:{create:matrixGateway, label:'Matrix'}, libp2p:{create:libp2pGateway, label:'libp2p'}};
const native = provider === 'nats';
const {create, label} = native ? {label:'NATS'} : adapters[provider];
let publisher, receiver;
if (provider === 'matrix') {
  [publisher, receiver] = JSON.parse(await load('matrix-devices.json'));
  assert.notEqual(publisher.token, receiver.token);
} else if (provider === 'libp2p') {
  [publisher, receiver] = JSON.parse(await load('libp2p-peers.json'));
  assert.notEqual(publisher.seed, receiver.seed);
} else if (!native) {
  const endpoints = process.env.TTY_SIGNAL_TEST_REST.split(',');
  assert.notEqual(endpoints[0], endpoints[1]);
  [publisher, receiver] = endpoints.map(rest => ({rest, shard:process.env.TTY_WAKU_SHARD}));
}
const hostUrl = native ? registry.routes.find(({type}) => type === 'nats').url : registry.providers.find(({type}) => type === provider).urls[0];
const hostPort = Number(new URL(hostUrl).port);
const listen = (server, port = 0) => new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
const server = createServer(tls, (request, res) => res.writeHead(200, {'Content-Type':'text/html'})
  .end(request.url === '/nested/guest/' ? guestHtml : html));
let html, guestHtml;
await listen(server);
const origin = 'https://localhost:' + server.address().port;
const guestOrigin = 'https://127.0.0.1:' + server.address().port;
const origins = [origin, guestOrigin];
const hostGateway = native ? null : await create({...publisher, origins, tls});
const gateway = native || sameGateway ? hostGateway : await create({...receiver, origins, tls});
let browser;
try {
  if (!native) await listen(hostGateway.server, hostPort);
  if (!native && !sameGateway) await listen(gateway.server);
  const route = native ? hostUrl : 'wss://localhost:' + gateway.server.address().port + '/v1/' + provider;
  const source = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const configured = url => source.replace(
    '<script type="application/json" id="tty-network-config">{"providers":[]}</script>',
    '<script type="application/json" id="tty-network-config">' +
      JSON.stringify({legacyRelay:false, routes:native ? [{type:'nats', url}] : backup ? [{type:'nats', url:backup}] : [],
        providers:native ? [] : [{type:provider, urls:[url]}]}) + '</script>'
  );
  html = configured(route);
  guestHtml = configured(hostUrl);
  if (!native) await new Promise((resolve, reject) => {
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
  const pin = createHash('sha256').update(new X509Certificate(cert).publicKey.export({format:'der', type:'spki'})).digest('base64');
  browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM,
    args:['--host-resolver-rules=MAP *.pointblankllc.com ~NOTFOUND, MAP demo.nats.io ~NOTFOUND',
      '--disable-features=WebRtcHideLocalIpsWithMdns', '--ignore-certificate-errors-spki-list=' + pin]});
  const page = await browser.newPage({permissions:['clipboard-read', 'clipboard-write']});
  const egress = [];
  let peerKey;
  let exposed = false;
  const watch = request => egress.push(request.url());
  const watchSocket = (socket) => {
    egress.push(socket.url());
    socket.on('framesent', ({payload}) => {
      if (peerKey && payload.includes(peerKey)) exposed = true;
    });
  };
  page.on('request', watch);
  page.on('websocket', watchSocket);
  async function openTerminal() {
    await page.locator('#endpoint').fill((await load('relay-key')).trim());
    await page.locator('#username').fill((await load('ssh-user')).trim());
    await page.locator('#connect').click();
    await page.getByText('NATIVE_BROKER_SSH_READY', {exact:true}).waitFor({timeout:25000}).catch(async error => {
      throw new Error(await page.locator('#connect-error').textContent() || 'SSH fixture did not open', {cause:error});
    });
  }
  await page.goto(origin + '/nested/tty/');
  await openTerminal();
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('real-' + provider + '-signaling');
  await page.keyboard.press('Enter');
  await page.getByText('SSH_RECEIVED:real-' + provider + '-signaling', {exact:true}).waitFor();
  await page.locator('#session-status').click();
  const carrier = native ? 'NATS' : 'WebRTC (' + label + ' signaling)';
  assert.ok((await page.locator('.stats-session-detail').textContent()).endsWith(' · ' + carrier));
  console.log('PASS Chromium authenticated a real OpenSSH session over ' + carrier + ' with Pointblank DNS blocked');
  if (process.env.TTY_SIGNAL_TEST_SHARE) {
    await page.locator('#session-status').click();
    await page.getByRole('button', {name:/Terminal sharing for pane/}).first().click();
    const persistent = process.env.TTY_SIGNAL_TEST_SHARE === 'key';
    const keySettings = page.locator('#browser-peer-settings summary');
    const keyOutput = page.locator('#browser-peer-key');
    if (persistent) {
      await keySettings.click();
      await page.getByRole('button', {name:'Accept requests', exact:true}).click();
      await page.getByText('Ready for requests.', {exact:true}).waitFor();
      await page.waitForFunction(() => /^[a-f0-9]{64}$/.test(document.getElementById('browser-peer-key').textContent));
      peerKey = (await keyOutput.textContent()).trim();
      assert.match(peerKey, /^[a-f0-9]{64}$/);
      await page.reload();
      await openTerminal();
      await page.getByRole('button', {name:/Terminal sharing for pane/}).first().click();
      await keySettings.click();
      await page.getByText('Ready for requests.', {exact:true}).waitFor();
      await page.waitForFunction(() => /^[a-f0-9]{64}$/.test(document.getElementById('browser-peer-key').textContent));
      assert.ok((await keyOutput.textContent()).trim() === peerKey, 'Browser peer key changed after reload');
      await page.getByRole('button', {name:'Close terminal sharing'}).click();
    }
    const guest = await browser.newPage();
    let lostRoutes = 0;
    if (backup) await guest.routeWebSocket(backup, socket => {
      lostRoutes++;
      socket.close();
    });
    guest.on('request', watch);
    guest.on('websocket', watchSocket);
    try {
      await guest.goto(guestOrigin + '/nested/guest/');
      await guest.getByRole('button', {name:'Join share', exact:true}).click();
      const link = guest.locator('#share-link');
      if (persistent) {
        await link.fill(peerKey);
        await guest.locator('#share-verify').click();
        await page.getByRole('button', {name:'Send invite', exact:true}).click({timeout:14000});
        await guest.getByText('Invite received. Ask the owner for the PIN separately.', {exact:true}).waitFor({timeout:14000});
      } else {
        await page.getByRole('button', {name:'Copy invite', exact:true}).click();
        await link.fill(await page.evaluate(() => navigator.clipboard.readText()));
      }
      assert.ok((await link.inputValue()).startsWith(origin + '/nested/tty/#ttyshare='));
      const pin = (await page.locator('#share-pin').textContent()).trim();
      for (const [index, char] of [...pin].entries()) await guest.locator('.share-pin-cell').nth(index).fill(char);
      await guest.getByRole('button', {name:'Verify PIN', exact:true}).click();
      await page.locator('#share-approval').waitFor({timeout:15000});
      assert.equal(await guest.locator('.terminal-panel[data-guest=true]').count(), 0);
      await page.locator('#share-approval-permissions').getByRole('button', {name:'Write', exact:true}).click();
      await page.getByRole('button', {name:'Approve and share', exact:true}).click();
      await guest.locator('#share-dialog').waitFor({state:'hidden'});
      await guest.locator('.terminal-panel[data-guest=true] .xterm-helper-textarea').focus();
      await guest.keyboard.type('browser-peer-signaling');
      await guest.keyboard.press('Enter');
      const output = 'SSH_RECEIVED:browser-peer-signaling';
      await page.getByText(output, {exact:true}).waitFor({timeout:10000});
      await guest.getByText(output, {exact:true}).waitFor({timeout:10000});
      await page.getByRole('button', {name:/End sharing with peer/}).click();
      await guest.getByText('Terminal sharing ended.', {exact:true}).waitFor({timeout:8000});
      if (persistent) {
        assert.equal(exposed, false, 'A carrier frame contained the raw browser peer key');
        assert.ok(egress.every(url => !url.includes(peerKey) && !url.includes('/v1/browser/')));
      }
      if (backup) assert.ok(lostRoutes > 0, 'The browser did not attempt the blocked NATS route');
      console.log('PASS browser-to-browser ' + (persistent ? 'persistent key after reload, ' : '') +
        'PIN, owner approval, SSH input and output, and revocation over ' + label + (backup ? ' with NATS blocked' : ''));
    } finally {
      await guest.close();
    }
  }
  if (!native && process.env.TTY_QUICK_TUNNEL) {
    await page.close();
    const test = join(process.env.TTY_QUICK_TUNNEL, 'tests', 'native-peer-client.py');
    const {stdout} = await promisify(execFile)('python3', [test, process.env.TTY_TRANSPORT_FIXTURE, route, provider], {
      env:{...process.env, NODE_EXTRA_CA_CERTS:join(process.env.TTY_TRANSPORT_FIXTURE, 'cert.pem')}, timeout:25000
    });
    console.log(stdout.trim());
  }
} finally {
  await browser?.close();
  await Promise.all([new Promise(resolve => server.close(resolve)), hostGateway?.close(), !sameGateway && gateway?.close()]);
}
