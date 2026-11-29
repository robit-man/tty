import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {wsconnect} from '@nats-io/nats-core';
import {createTTYShare} from '../shared/tty-share.mjs';

const endpoint = new URL(process.env.TTY_MCP_TEST_URL || 'http://127.0.0.1:18858/mcp');
const protocol = createTTYShare(wsconnect, new URL('https://tty.pointblankllc.com/'));
const {kind} = protocol;
const agent = new Client({name:'tty-test',version:'1.0.0'});
const transport = new StreamableHTTPClientTransport(endpoint, {requestInit:{headers:{'User-Agent':'TTY-MCP-Smoke/1'}}});
let invitation;
async function call(name, args = {}) {
  const result = await agent.callTool({name, arguments:args});
  return result.structuredContent;
}
async function waitFor(check, label) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(label);
}
try {
  await agent.connect(transport);
  assert(agent.getInstructions().includes('four-character PIN'));
  assert((await agent.listTools()).tools.some(tool => tool.name === 'tty_read_screen'));
  const state = {approved:false};
  invitation = await protocol.createInvite({
    onRequest(mode, permissions, pair, allow, client) {
      assert.equal(mode,'request');
      assert.equal(client,'mcp');
      state.ready = () => {
        assert(allow());
        state.approved = true;
        pair.send(kind.screen,protocol.pack({cols:80,rows:24,user:'fixture',screen:'TTY MCP fixture\r\n> ',
          permissions:{view:true,write:false},peerId:1}));
      };
    },
    onPacket(type) { if (type === kind.input) throw new Error('View-only guest sent input'); },
    onClose() { state.closed = true; }
  });
  const rejected = await call('tty_join', {invite:invitation.url});
  assert.match(rejected.error,/PIN/);
  const badPin = (invitation.pin[0] === 'A' ? 'B' : 'A') + invitation.pin.slice(1);
  const invalid = await call('tty_join', {invite:invitation.url,pin:badPin});
  await waitFor(async () => {
    const snapshot = await call('tty_status',{session:invalid.session});
    if (snapshot.state === 'closed') assert.match(snapshot.reason,/PIN was rejected/);
    return snapshot.state === 'closed';
  },'Invalid PIN did not close');
  const joined = await call('tty_join',{invite:invitation.url,pin:invitation.pin});
  assert.equal(joined.state,'pending');
  assert((await call('tty_read_screen',{session:joined.session})).error);
  assert((await call('tty_send_input',{session:joined.session,text:'fixture'})).error);
  await waitFor(() => state.ready,'Owner did not receive approval request');
  state.ready();
  await waitFor(async () => (await call('tty_status',{session:joined.session})).state==='approved','Agent did not receive approval');
  const screen = await call('tty_read_screen',{session:joined.session});
  assert.equal(screen.lines[0],'TTY MCP fixture');
  assert.match((await call('tty_send_input',{session:joined.session,text:'fixture'})).error,/Write permission/);
  assert.equal((await call('tty_disconnect',{session:joined.session})).state,'closed');
  await waitFor(() => state.closed,'Owner was not notified when the agent disconnected');
  console.log('PASS standard MCP client, PIN validation, explicit approval, screen read, View-only enforcement, and disconnect');
} finally {
  invitation?.close('');
  await agent.close();
}
