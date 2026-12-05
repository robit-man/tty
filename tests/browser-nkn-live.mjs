import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:https';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {capabilityToken} from '../shared/tty-broker.mjs';
import {nknAddress} from '../shared/tty-nkn.mjs';
import {nknGateway} from '../scripts/tty-nkn-gateway.mjs';

const {chromium} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const load = name => readFile(join(process.env.TTY_TRANSPORT_FIXTURE, name), 'utf8');
const [cert, key, rawKey, username, registry] = await Promise.all(
  ['cert.pem', 'key.pem', 'relay-key', 'ssh-user', 'registry.json'].map(load)
);
const {providers} = JSON.parse(registry);
const provider = providers.find(item => item.type === 'nkn');
const endpoint = new URL(provider.urls?.[0] ?? provider.url);
const address = await nknAddress(capabilityToken(rawKey.trim()));
const tls = {cert, key};
const gateway = nknGateway({tls, addresses:[address]});
const html = (await readFile(new URL('../index.html', import.meta.url), 'utf8')).replace(
  '<script type="application/json" id="tty-network-config">{"providers":[]}</script>',
  '<script type="application/json" id="tty-network-config">' + JSON.stringify({legacyRelay:false, providers}) + '</script>'
);
const site = createServer(tls, (_req, res) => res.writeHead(200, {'Content-Type':'text/html'}).end(html));
await Promise.all([
  new Promise(resolve => gateway.listen(Number(endpoint.port), '127.0.0.1', resolve)),
  new Promise(resolve => site.listen(0, '127.0.0.1', resolve))
]);
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM,
  args:['--host-resolver-rules=MAP *.pointblankllc.com ~NOTFOUND']});
try {
  const page = await browser.newPage({ignoreHTTPSErrors:true});
  await page.goto('https://localhost:' + site.address().port + '/fixture/');
  await page.locator('#endpoint').fill(rawKey.trim());
  await page.locator('#username').fill(username.trim());
  await page.locator('#connect').click();
  await page.getByText('NATIVE_BROKER_SSH_READY', {exact:true}).waitFor({timeout:22000}).catch(async error => {
    throw new Error(await page.locator('#connect-error').textContent() || 'SSH fixture did not open', {cause:error});
  });
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('real-nkn-carrier');
  await page.keyboard.press('Enter');
  await page.getByText('SSH_RECEIVED:real-nkn-carrier', {exact:true}).waitFor();
  await page.locator('#session-status').click();
  assert.match(await page.locator('.stats-session-detail').textContent(), / · NKN$/);
  console.log('PASS Chromium connected to OpenSSH through a public NKN stream with Pointblank DNS blocked');
} finally {
  await browser.close();
  await Promise.all([site, gateway].map(server => new Promise(resolve => server.close(resolve))));
}
process.exit(0);
