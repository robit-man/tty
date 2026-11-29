import assert from 'node:assert/strict';
import test from 'node:test';
import {handleMcp, TTYMcpGuest} from '../relay/mcp.mjs';
import {ttyInvite} from '../relay/browser-peer.mjs';
import {createTTYShare} from '../shared/tty-share.mjs';

const protocol = createTTYShare(null, new URL('https://tty.pointblankllc.com/'));

test('standard MCP discovery and allowed origins', async () => {
  const env = {TTY_ORIGINS:'https://tty.pointblankllc.com'};
  const queued = [];
  const ctx = {waitUntil(task) {queued.push(task);}};
  const rpc = (method, params, origin) => handleMcp(new Request('https://tty-relay.pointblankllc.com/mcp', {
    method:'POST', headers:{'Content-Type':'application/json','Accept':'application/json, text/event-stream',
      ...(origin && {Origin:origin})},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}),env,ctx,'fixture');
  const rejected = await rpc('tools/list', undefined,'https://unapproved.invalid');
  assert.equal(rejected.status,403);
  const initialized = await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'test',version:'1'}});
  assert.match((await initialized.json()).result.instructions,/Ask the user for the four-character PIN/);
  const response = await rpc('tools/list', undefined, 'https://tty.pointblankllc.com');
  assert.equal(response.headers.get('Access-Control-Allow-Origin'),'https://tty.pointblankllc.com');
  assert((await response.json()).result.tools.some(tool=>tool.name==='tty_send_input'));
  await Promise.all(queued);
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

test('MCP invite parser pins the TTY origin and never navigates to the invite URL', () => {
  const room = Buffer.alloc(16,1).toString('base64url');
  const publicKey = Buffer.concat([Buffer.of(4),Buffer.alloc(64,1)]).toString('base64url');
  const fragment = '#ttyshare=v2.'+room+'.'+publicKey;
  assert.equal(ttyInvite('https://tty.pointblankllc.com/'+fragment).room,room);
  assert.equal(ttyInvite('https://unapproved.invalid/'+fragment),null);
  assert.equal(ttyInvite('https://robit-man.github.io/another-project/'+fragment),null);
});
