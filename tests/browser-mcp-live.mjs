import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const {chromium, webkit, devices} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const origin = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const insecureFixture = process.env.TTY_TEST_TLS === 'self-signed';
const fixtureLink = (await readFile(process.env.TTY_TEST_RELAY_LINK_FILE, 'utf8')).trim();
const raw = Buffer.from(new URL(fixtureLink).hash.split('.')[2], 'base64url').toString('hex');
const staged = process.env.TTY_STAGE;
const mobile = Boolean(process.env.TTY_WEBKIT);
const browser = mobile ? await webkit.launch({executablePath:process.env.TTY_WEBKIT})
  : await chromium.launch({executablePath:process.env.TTY_CHROMIUM,args:['--no-sandbox','--disable-quic']});
const agent = new Client({name:'tty-browser-integration',version:'1.0.0'});

async function action(name,args) {
  return (await agent.callTool({name,arguments:args})).structuredContent;
}
async function waitFor(fn, label) {
  for (let attempt=0; attempt<100; attempt++) {
    const value=await fn();
    if (value) return value;
    await new Promise(resolve=>setTimeout(resolve,300));
  }
  throw new Error(label);
}
async function fresh(context) {
  const page = await context.newPage();
  if(staged) await page.route(origin, route=>route.fulfill({path:staged,contentType:'text/html'}));
  page.on('pageerror', error=>console.error('PAGEERROR',error.message));
  return page;
}
async function goto(page) {
  for(let attempt=0;;attempt++) {
    try { await page.goto(origin); break; }
    catch(error) {
      if(attempt>=2||!String(error).includes('ERR_NETWORK_CHANGED')) throw error;
      await new Promise(resolve=>setTimeout(resolve,750));
    }
  }
}
async function signIn(page) {
  await goto(page);
  await page.locator('#endpoint').fill(raw);
  await page.locator('#username').fill('roko');
  await page.locator('#connect').click();
  await page.locator('.xterm-rows').getByText('TTY_RELAY_SSH_READY',{exact:true}).waitFor();
}
async function sharePane(page) {
  await page.getByRole('button',{name:/Terminal sharing for pane/}).first().click();
  await page.locator('#share-dialog').waitFor();
}
async function ownerPin(host) {
  return waitFor(async () => {
    const value=(await host.locator('#share-pin').textContent()).trim();
    return /^[A-Z2-9]{4}$/.test(value)?value:false;
  },'Owner PIN did not arrive');
}
const contexts=[];
try {
  const ownerContext=await browser.newContext({
    ...(mobile ? devices['iPhone 15'] : {permissions:['clipboard-read','clipboard-write']}),
    ignoreHTTPSErrors:insecureFixture
  });
  contexts.push(ownerContext);
  if (mobile) await ownerContext.addInitScript(() => {
    let clipboard = '';
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{clipboard=value;},readText:async()=>clipboard}});
  });
  const host=await fresh(ownerContext);
  const html=staged ? await readFile(staged,'utf8') : await (await host.request.get(origin)).text();
  const manifest=JSON.parse(html.match(/<script id="tty-mcp-manifest"[^>]*>([\s\S]*?)<\/script>/)[1]);
  const remote=manifest.url;
  assert.equal(remote,'https://tty.pointblankllc.com/mcp');
  assert(manifest.instructions.some(step=>step.includes('64-character browser relay key')));
  assert(manifest.instructions.some(step=>step.includes('four-character PIN')));
  await agent.connect(new StreamableHTTPClientTransport(new URL(remote),
    {requestInit:{headers:{'User-Agent':'TTY-MCP-Browser-Smoke/1'}}}));
  await signIn(host);
  assert((await host.evaluate(()=>window.TTYMCP.listTools())).some(tool=>tool.name==='tty_join'));
  await sharePane(host);
  const directPin=await ownerPin(host);
  await host.getByRole('button',{name:'Copy for agent',exact:true}).click();
  const clip=await host.evaluate(()=>navigator.clipboard.readText());
  assert(clip.includes(remote) && clip.includes('Ask me for the four-character PIN'));
  assert(!clip.includes('PIN '+directPin));
  const direct=clip.match(/with invite (https:\/\/\S+?)\. Ask me/)?.[1];
  assert.equal(new URL(direct).origin,new URL(origin).origin);
  const joined=await action('tty_join',{invite:direct,pin:directPin});
  assert.equal(joined.state,'pending');
  await host.getByText('PIN verified for an MCP client.',{exact:false}).waitFor();
  assert((await action('tty_send_input',{session:joined.session,text:'before-approval',enter:true})).error);
  await host.locator('#share-approval-permissions').getByRole('button',{name:'Write',exact:true}).click();
  await host.getByRole('button',{name:'Approve and share',exact:true}).click();
  await waitFor(async ()=>(await action('tty_status',{session:joined.session})).state==='approved','MCP approval missing');
  assert((await action('tty_read_screen',{session:joined.session})).lines.includes('TTY_RELAY_SSH_READY'));
  assert.equal((await action('tty_send_input',{session:joined.session,text:'mcp-fixture',enter:true})).state,'sent');
  await host.getByText('received:mcp-fixture',{exact:true}).waitFor();
  await waitFor(async ()=>(await action('tty_read_screen',{session:joined.session})).lines.includes('received:mcp-fixture'),
    'MCP read did not receive SSH output');
  await action('tty_disconnect',{session:joined.session});
  await host.locator('#share-peers').waitFor({state:'hidden'});
  console.log('PASS hosted MCP joined real SSH through TTY, owner granted Write, and live terminal input/output matched');

  await host.locator('#browser-peer-settings summary').click();
  const key=await waitFor(async()=>{
    const value=(await host.locator('#browser-peer-key').textContent()).trim();
    return /^[a-f0-9]{64}$/.test(value)?value:false;
  },'Browser peer key missing');
  assert.equal((await action('tty_request_invite',{peerKey:key})).state,'offline');
  await host.getByRole('button',{name:'Accept requests',exact:true}).click();
  await host.getByText('Ready for requests.',{exact:true}).waitFor();

  const guestContext=await browser.newContext({...(mobile ? devices['iPhone 15'] : {}),ignoreHTTPSErrors:insecureFixture});
  contexts.push(guestContext);
  await guestContext.addInitScript(()=>{
    window.testMcpTools=[];
    Object.defineProperty(navigator,'modelContext',{value:{registerTool:def=>window.testMcpTools.push(def.name)}});
  });
  const guest=await fresh(guestContext);
  await goto(guest);
  await guest.getByRole('button',{name:'Join share',exact:true}).click();
  await guest.waitForFunction(()=>window.testMcpTools.includes('tty_join'));
  await guest.locator('#share-link').fill(key);
  await guest.getByRole('button',{name:'Request invite',exact:true}).click();
  await host.locator('#browser-peer-request').getByRole('button',{name:'Send invite'}).click();
  await guest.getByText('Invite received. Ask the owner for the PIN separately.',{exact:true}).waitFor();
  const pin=await ownerPin(host);
  for (const [i, char] of [...pin].entries()) await guest.locator('.share-pin-cell').nth(i).fill(char);
  await guest.getByRole('button',{name:'Verify PIN',exact:true}).click();
  await host.getByRole('button',{name:'Approve and share',exact:true}).click();
  await guest.locator('.xterm-rows').getByText('TTY_RELAY_SSH_READY',{exact:true}).waitFor();
  assert(await guest.locator('.xterm-helper-textarea').isEditable()===false);
  await host.getByRole('button',{name:/End sharing with peer/}).click();
  await host.locator('#share-peers').waitFor({state:'hidden'});
  await guest.close();
  console.log('PASS two browser profiles connected by peer key, received invite, entered PIN, and obtained View-only SSH');

  await signIn(host);
  await sharePane(host);
  await host.locator('#browser-peer-settings summary').click();
  await host.getByText('Ready for requests.',{exact:true}).waitFor();
  await waitFor(async()=>((await host.locator('#browser-peer-key').textContent()).trim()===key),'Browser peer key did not survive reload');
  const request=await action('tty_request_invite',{peerKey:key});
  assert.equal(request.state,'pending');
  await host.locator('#browser-peer-request').getByRole('button',{name:'Send invite'}).click();
  const response=await waitFor(async()=>{
    const item=await action('tty_poll_invite',{peerKey:key,requestToken:request.requestToken});
    return item.state==='ready'?item:false;
  },'MCP peer invite missing');
  assert.equal(new URL(response.invite).origin,new URL(origin).origin);
  assert.equal(response.pin,undefined);
  const relayGuest=await action('tty_join',{invite:response.invite,pin:await ownerPin(host)});
  assert.equal(relayGuest.state,'pending');
  await host.getByRole('button',{name:'Approve and share',exact:true}).click();
  await waitFor(async ()=>(await action('tty_status',{session:relayGuest.session})).state==='approved','Key-based MCP approval missing');
  const screen=await action('tty_read_screen',{session:relayGuest.session});
  assert(screen.lines.includes('TTY_RELAY_SSH_READY'));
  assert.match((await action('tty_send_input',{session:relayGuest.session,text:'read-only-fixture'})).error,/Write permission/);
  await action('tty_disconnect',{session:relayGuest.session});
  await host.locator('#share-peers').waitFor({state:'hidden'});
  if (!await host.locator('#browser-peer-settings').evaluate(el=>el.open)) await host.locator('#browser-peer-settings summary').click();
  await host.getByRole('button',{name:'Rotate key',exact:true}).click();
  await waitFor(async()=>((await host.locator('#browser-peer-key').textContent()).trim()!==key),'Browser key did not rotate');
  await host.getByText('Ready for requests.',{exact:true}).waitFor();
  assert.equal((await action('tty_request_invite',{peerKey:key})).state,'offline');
  console.log('PASS discovered MCP from HTML, joined live SSH by browser relay key and PIN, enforced View-only, and retired the rotated key');
} finally {
  for (const context of contexts) await context.close();
  await agent.close();
  await browser.close();
}
