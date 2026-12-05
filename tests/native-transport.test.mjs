import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {brokerRoutes, capabilityToken, rendezvous} from '../shared/tty-broker.mjs';
import {networkConfig} from '../shared/tty-network.mjs';
import {directoryIdentity, verifyRoutes} from '../shared/tty-pkarr.mjs';
import {meshMailbox} from '../scripts/tty-mesh-mailbox.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/transport-vectors.json', import.meta.url)));

test('raw capability derives the v22 lookup, admission and Pkarr name', async () => {
  const token = capabilityToken(fixture.capability.toUpperCase());
  assert.equal(token, fixture.token);
  assert.equal(await rendezvous(token), fixture.lookup);
  assert.equal(await rendezvous(token, 'admission'), fixture.admission);
  assert.equal((await directoryIdentity(token)).name, fixture.directory);
});

test('provider and directory configuration require TLS and allow disabling Pointblank', () => {
  assert.deepEqual(networkConfig({legacyRelay:false, routes:[{type:'mqtt', url:'wss://mqtt.example/'}]}).routes,
    [{type:'mqtt', url:'wss://mqtt.example/'}]);
  for (const url of ['ws://bad.example/', 'wss://user@bad.example/', 'wss://broker.example/?', 'wss://broker.example/#']) {
    assert.throws(() => brokerRoutes([{type:'mqtt', url}]));
  }
  assert.throws(() => networkConfig({legacyRelay:false}));
});

test('validates Python-signed Pkarr records and rejects tampering, replay and unauthorized origins', async () => {
  const token = capabilityToken(fixture.capability);
  const identity = await directoryIdentity(token);
  const signed = Buffer.from(fixture.signed, 'base64');
  const origins = new Set(['wss://mqtt.example']);
  const time = fixture.time * 1000;
  const manifest = await verifyRoutes(signed, identity, origins, time);
  assert.deepEqual(manifest.routes, [{type:'mqtt', url:'wss://mqtt.example/mqtt'}]);
  assert.deepEqual((await verifyRoutes(signed, identity, new Set(), time)).routes, []);
  await assert.rejects(verifyRoutes(signed, identity, origins, time + 181000), /Expired/);
  const corrupt = Buffer.from(signed);
  corrupt[corrupt.length - 1] ^= 1;
  await assert.rejects(verifyRoutes(corrupt, identity, origins, time), /signature/);
});

test('native HTTP mailbox preserves v22 binary envelope and isolates client streams', async () => {
  const service = meshMailbox();
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
  try {
    const client = 'a'.repeat(32);
    const room = 'http://127.0.0.1:' + service.address().port + '/v1/mesh/tty.esp.v1.' + '1'.repeat(64) + '/';
    const node = room + 'node', peer = room + client;
    const post = (url, body) => fetch(url, {method:'POST', body});
    assert.equal((await fetch(node, {method:'PUT'})).status, 200);
    assert.equal((await fetch(peer, {method:'PUT'})).status, 200);
    const frame = Buffer.concat([Buffer.from(client), Buffer.of(1), Buffer.alloc(48, 5)]);
    assert.equal((await post(peer, frame)).status, 200);
    assert.deepEqual(Buffer.from(await (await fetch(node)).arrayBuffer()), frame);
    assert.equal((await post(node, frame)).status, 200);
    assert.deepEqual(Buffer.from(await (await fetch(peer)).arrayBuffer()), frame.subarray(32));
    assert.equal((await post(peer, Buffer.concat([Buffer.from('b'.repeat(32)), frame.subarray(32)]))).status, 400);
    assert.equal((await post(peer, Buffer.alloc(2100))).status, 413);
  } finally {
    await new Promise(resolve => service.close(resolve));
  }
});
