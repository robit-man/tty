import assert from 'node:assert/strict';
import test from 'node:test';
import {TTYMcpGuest} from '../relay/mcp.mjs';
import {ttyInvite} from '../relay/browser-peer.mjs';
import relay from '../relay/worker.mjs';
import site from '../cloudflare/worker.mjs';
import {createTTYShare} from '../shared/tty-share.mjs';

const protocol = createTTYShare(null, new URL('https://tty.pointblankllc.com/'));

test('public MCP supports HTTPS mirrors and rejects invalid Origins and simple form POSTs', async () => {
  const env = {TTY_ORIGINS:'https://tty.pointblankllc.com'};
  const queued = [];
  const ctx = {waitUntil(task) {queued.push(task);}};
  const rpc = (method, params, origin, host = 'tty.pointblankllc.com', type = 'application/json') =>
    relay.fetch(new Request('https://' + host + '/mcp', {
    method:'POST', headers:{'Content-Type':type,'Accept':'application/json, text/event-stream',
      ...(origin && {Origin:origin})},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}),env,ctx);
  assert.equal((await rpc('tools/list', undefined, 'null')).status,403);
  assert.equal((await rpc('tools/list', undefined, 'https://mirror.example, https://other.example')).status,403);
  assert.equal((await rpc('tools/list', undefined, 'https://mirror.example','tty-relay.pointblankllc.com')).status,403);
  assert.equal((await rpc('tools/list', undefined, 'https://mirror.example','tty.pointblankllc.com','text/plain')).status,415);
  const initialized = await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'test',version:'1'}});
  assert.match((await initialized.json()).result.instructions,/ask the user for the four-character PIN/);
  const response = await rpc('tools/list', undefined, 'https://mirror.example');
  assert.equal(response.headers.get('Access-Control-Allow-Origin'),'https://mirror.example');
  assert.equal(response.headers.get('Access-Control-Allow-Credentials'),null);
  assert((await response.json()).result.tools.some(tool=>tool.name==='tty_send_input'));
  await Promise.all(queued);
});

test('site forwards guest routes only and keeps request headers through the service binding', async () => {
  const env = {
    ASSETS:{fetch:request => new Response('asset ' + new URL(request.url).pathname)},
    TTY_RELAY:{fetch:request => new Response(request.url + ' ' + request.headers.get('Origin'))}
  };
  const get = path => site.fetch(new Request('https://preview.example' + path, {headers:{Origin:'https://mirror.example'}}), env);
  assert.equal(await (await get('/')).text(), 'asset /');
  assert.equal(await (await get('/v1/host/key')).text(), 'asset /v1/host/key');
  assert.equal(await (await get('/mcp')).text(), 'https://tty.pointblankllc.com/mcp https://mirror.example');
});

test('same-origin relay lookup requires the lookup credential without an Origin header', async () => {
  const env = {
    TTY_KEYS: {
      idFromName: id => id,
      get: () => ({fetch: () => new Response('room')})
    }
  };
  const resolve = (host, headers) => relay.fetch(new Request('https://' + host + '/v1/resolve', {headers}), env);
  const proof = {'X-TTY-Lookup':'a'.repeat(64)};
  assert.equal(await (await resolve('tty.pointblankllc.com', proof)).text(), 'room');
  assert.equal((await resolve('tty.pointblankllc.com')).status, 400);
  assert.equal((await resolve('tty.pointblankllc.com', {...proof,Origin:'null'})).status, 403);
  assert.equal((await resolve('tty-relay.pointblankllc.com', proof)).status, 403);
});

test('agent enforces owner permissions and returns rendered terminal text', async () => {
  const state = {storage:{setAlarm:async()=>{},deleteAlarm:async()=>{}}};
  const guest = new TTYMcpGuest(state);
  const post = (path,args={}) => guest.fetch(new Request('https://tty-mcp.internal'+path,{
    method:'POST',body:JSON.stringify(args)})).then(response=>response.json());
  assert((await post('/send',{text:'fixture input'})).error);
  guest.phase = 'pending';
  guest.pair = {closed:false,send:async()=>{throw new Error('Read-only peer sent input');},close(){}};
  guest.packet(protocol.kind.screen,protocol.pack({cols:24,rows:3,user:'fixture',permissions:{view:true,write:false},
    screen:'\x1b[31mvisible\x1b[0m'}));
  assert.equal((await post('/read')).lines[0],'visible');
  assert.match((await post('/send',{text:'fixture input'})).error,/Write permission/);
  assert.equal((await post('/close')).state,'closed');
  assert((await post('/read')).error);
});

test('MCP invites can come from any HTTPS host and supply only the room and public key', () => {
  const room = Buffer.alloc(16,1).toString('base64url');
  const publicKey = Buffer.concat([Buffer.of(4),Buffer.alloc(64,1)]).toString('base64url');
  const fragment = '#ttyshare=v2.'+room+'.'+publicKey;
  assert.equal(ttyInvite('https://tty.pointblankllc.com/'+fragment).room,room);
  assert.deepEqual(ttyInvite('https://mirror.example/terminal/index.html'+fragment),{room,hostKey:publicKey});
  assert.equal(ttyInvite('http://mirror.example/'+fragment),null);
  assert.equal(ttyInvite('https://user@mirror.example/'+fragment),null);
  assert.equal(ttyInvite('https://mirror.example/#ttyshare=v2.invalid'),null);
});
