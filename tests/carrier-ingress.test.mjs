import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import test from 'node:test';
import {carrierIngress} from '../cloudflare/carriers.mjs';

test('the public ingress permits HTTPS client origins and authorizes connector registration separately', async () => {
  const key = randomBytes(32).toString('base64url');
  const forwarded = [];
  const env = {
    TTY_CARRIER_KEY_HASH:createHash('sha256').update(key).digest('hex'),
    TTY_CARRIERS:{idFromName:name => name, get:name => ({fetch(request) {
      forwarded.push({name, url:request.url, headers:[...request.headers]});
      return new Response('forwarded');
    }})}
  };
  const call = (path, headers = {}) => carrierIngress(new Request(`https://tty.example/v1/carriers/${path}`,
    {headers:{Upgrade:'websocket', ...headers}}), env);
  assert.equal((await call('waku/connector')).status, 403);
  assert.equal((await call('waku/connector', {Authorization:`Bearer ${key}`, Origin:'https://app.example'})).status, 403);
  assert.equal((await call('waku/connector', {Authorization:`Bearer ${key}`})).status, 200);
  assert.equal((await call('nats', {Origin:'http://app.example'})).status, 403);
  assert.equal((await call('nats', {Origin:'https://independent.example', 'Sec-WebSocket-Protocol':'nats'})).status, 200);
  assert.equal((await call('unknown')).status, 404);
  assert.deepEqual(forwarded, [
    {name:'waku', url:'https://carriers.internal/waku/connector', headers:[['upgrade','websocket']]},
    {name:'nats', url:'https://carriers.internal/nats/client', headers:[['origin','https://independent.example'],['sec-websocket-protocol','nats'],['upgrade','websocket']]}
  ]);
});
