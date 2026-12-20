import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import DHT from 'bittorrent-dht';
import {brokerCandidates, brokerRoutes, capabilityToken, rendezvous} from '../shared/tty-broker.mjs';
import {networkConfig} from '../shared/tty-network.mjs';
import {directoryIdentity, verifyRoutes} from '../shared/tty-pkarr.mjs';
import {nknAddress} from '../shared/tty-nkn.mjs';
import {meshMailbox} from '../scripts/tty-mesh-mailbox.mjs';
import {pkarrRelay, verifyMutable} from '../scripts/tty-pkarr-dht.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/transport-vectors.json', import.meta.url)));

test('raw capability derives the v22 lookup, admission and Pkarr name', async () => {
  const token = capabilityToken(fixture.capability.toUpperCase());
  assert.equal(token, fixture.token);
  assert.equal(await rendezvous(token), fixture.lookup);
  assert.equal(await rendezvous(token, 'admission'), fixture.admission);
  assert.equal((await directoryIdentity(token)).name, fixture.directory);
});

test('NATS upload records fit the negotiated packet limit including the client envelope', async () => {
  const packets = [];
  let flushes = 0;
  const connect = async () => ({
    info:{max_payload:65536},
    publish:(_subject, packet) => packets.push(packet),
    subscribe() {},
    closed:() => new Promise(() => {}),
    async flush() { flushes++; },
    close() {}
  });
  const [open] = brokerCandidates([{type:'nats', url:'wss://nats.example/'}], fixture.token, connect, true);
  const wire = await open(new AbortController().signal);
  try {
    assert.equal(wire.frameLimit, 65535);
    assert.equal(wire.sendFrameLimit, 65503);
    wire.send(new ArrayBuffer(wire.sendFrameLimit));
    await wire.flush();
    assert.equal(packets[0].byteLength, 65536);
    assert.equal(flushes, 2);
    assert.throws(() => wire.send(new ArrayBuffer(wire.sendFrameLimit + 1)), /frame too large/);
  } finally {
    wire.close();
  }
});

test('provider and directory configuration require TLS and allow disabling Pointblank', () => {
  assert.deepEqual(networkConfig({legacyRelay:false, routes:[{type:'mqtt', url:'wss://mqtt.example/'}]}).routes,
    [{type:'mqtt', url:'wss://mqtt.example/'}]);
  for (const url of ['ws://bad.example/', 'wss://user@bad.example/', 'wss://broker.example/?', 'wss://broker.example/#']) {
    assert.throws(() => brokerRoutes([{type:'mqtt', url}]));
  }
  assert.throws(() => networkConfig({legacyRelay:false}));
  assert.throws(() => networkConfig({providers:[{type:'nkn', url:'ws://nkn.example'}]}));
  assert.deepEqual(networkConfig({legacyRelay:false, providers:[{type:'nkn', url:'wss://nkn.example'}]}).providers,
    [{type:'nkn', urls:['wss://nkn.example/']}]);
  assert.deepEqual(networkConfig({legacyRelay:false, providers:[{type:'waku', urls:['wss://waku.example/v1/waku']}]}).providers,
    [{type:'waku', urls:['wss://waku.example/v1/waku']}]);
  assert.throws(() => networkConfig({providers:[{type:'waku', urls:['wss://waku.example/v1/waku?secret=value']}]}));
  assert.deepEqual(networkConfig({legacyRelay:false, providers:[{type:'zenoh', urls:['wss://zenoh.example/v1/zenoh']}]}).providers,
    [{type:'zenoh', urls:['wss://zenoh.example/v1/zenoh']}]);
  assert.deepEqual(networkConfig({legacyRelay:false, providers:[{type:'matrix', urls:['wss://matrix.example/v1/matrix']}]}).providers,
    [{type:'matrix', urls:['wss://matrix.example/v1/matrix']}]);
  assert.deepEqual(networkConfig({legacyRelay:false, providers:[{type:'libp2p', urls:['wss://peer.example/v1/libp2p']}]}).providers,
    [{type:'libp2p', urls:['wss://peer.example/v1/libp2p']}]);
});

test('derives the same NKN address as the native client from a 32-byte capability', async () => {
  const token = Buffer.from(Array.from({length:32}, (_, index) => index)).toString('base64url');
  assert.equal(await nknAddress(token), '17ae87a05c3315303093e505a4669c05bf18e0356cab68a62444dad6e13ba896');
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

test('carries a signed Pkarr record between independent relays through a Mainline DHT node', async (t) => {
  const seed = new DHT({bootstrap:false, verify:verifyMutable});
  t.after(() => seed.destroy());
  seed.listen(0, '127.0.0.1');
  await once(seed, 'listening');
  const bootstrap = [{host:'127.0.0.1', port:seed.address().port}];

  async function relay(publishers) {
    const dht = new DHT({bootstrap, verify:verifyMutable});
    await once(dht, 'ready');
    const server = pkarrRelay({dht, publishers, clock:() => fixture.time * 1000});
    t.after(() => new Promise(resolve => server.close(resolve)));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + server.address().port + '/' + fixture.directory;
  }

  const writer = await relay([fixture.directory]);
  const reader = await relay([]);
  const signed = Buffer.from(fixture.signed, 'base64');
  const put = (url, body) => fetch(url, {method:'PUT', body});
  assert.equal((await fetch(reader)).status, 404);
  assert.equal((await put(reader, signed)).status, 403);
  const corrupt = Buffer.from(signed);
  corrupt[0] ^= 1;
  assert.equal((await put(writer, corrupt)).status, 400);
  assert.equal((await put(writer, signed)).status, 204);
  const read = await fetch(reader);
  assert.equal(read.status, 200);
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), signed);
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
    for (let i = 0; i < 32; i++) assert.equal((await post(peer, frame)).status, 200);
    const retried = Buffer.concat([Buffer.from(client), Buffer.of(1), Buffer.alloc(48, 7)]);
    assert.equal((await post(peer, retried)).status, 429);
    assert.deepEqual(Buffer.from(await (await fetch(node)).arrayBuffer()), frame);
    assert.equal((await post(peer, retried)).status, 200);
    for (let i = 0; i < 31; i++) assert.deepEqual(Buffer.from(await (await fetch(node)).arrayBuffer()), frame);
    assert.deepEqual(Buffer.from(await (await fetch(node)).arrayBuffer()), retried);
    assert.equal((await (await fetch(node)).arrayBuffer()).byteLength, 0);
  } finally {
    await new Promise(resolve => service.close(resolve));
  }
});

test('negotiated mailbox publications wait for queue capacity instead of receiving 429', async () => {
  const service = meshMailbox();
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
  const id = 'b'.repeat(32);
  const room = 'http://127.0.0.1:' + service.address().port + '/v1/mesh/tty.esp.v1.' + '3'.repeat(64) + '/';
  const node = room + 'node', peer = room + id;
  const frame = Buffer.concat([Buffer.from(id), Buffer.of(1), Buffer.alloc(48, 1)]);
  const last = Buffer.concat([Buffer.from(id), Buffer.of(1), Buffer.alloc(48, 2)]);
  try {
    await fetch(node, {method:'PUT'});
    await fetch(peer, {method:'PUT'});
    for (let i = 0; i < 32; i++) assert.equal((await fetch(peer, {method:'POST', body:frame})).status, 200);
    const waiting = fetch(peer, {method:'POST', headers:{Prefer:'wait=2'}, body:last});
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(Buffer.from(await (await fetch(node)).arrayBuffer()), frame);
    assert.equal((await waiting).status, 200);
    for (let i = 0; i < 31; i++) assert.deepEqual(Buffer.from(await (await fetch(node)).arrayBuffer()), frame);
    assert.deepEqual(Buffer.from(await (await fetch(node)).arrayBuffer()), last);
  } finally { await new Promise(resolve => service.close(resolve)); }
});

test('mailbox long poll wakes on delivery while preserving legacy polling and SSE queue order', async () => {
  const service = meshMailbox();
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
  const client = 'c'.repeat(32);
  const room = 'http://127.0.0.1:' + service.address().port + '/v1/mesh/tty.host.v1.' + '2'.repeat(64) + '/';
  const node = room + 'node', peer = room + client;
  const envelope = value => Buffer.concat([Buffer.from(client), Buffer.of(1), Buffer.alloc(50000, value)]);
  try {
    const register = await fetch(node, {method:'PUT'});
    assert.equal(register.headers.get('TTY-Mailbox-Long-Poll'), '1');
    await fetch(peer, {method:'PUT'});
    const waiting = fetch(node, {headers:{Prefer:'wait=2'}});
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal((await fetch(node)).status, 409, 'Only one poll may dequeue a mailbox at a time');
    const sent = performance.now();
    assert.equal((await fetch(peer, {method:'POST', body:envelope(5)})).status, 200);
    assert.deepEqual(Buffer.from(await (await waiting).arrayBuffer()), envelope(5));
    assert(performance.now() - sent < 500, 'Long poll did not wake promptly');
    assert.equal((await (await fetch(node)).arrayBuffer()).byteLength, 0);

    for (let i = 0; i < 8; i++) assert.equal((await fetch(node, {method:'POST', body:envelope(i)})).status, 200);
    const stream = await fetch(peer, {headers:{Accept:'text/event-stream'}});
    const reader = stream.body.getReader(), decoder = new TextDecoder();
    let buffer = '', received = 0;
    try {
      while (received < 8) {
        const {value, done} = await reader.read();
        assert.equal(done, false);
        buffer += decoder.decode(value, {stream:true});
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          assert.deepEqual(Buffer.from(line.slice(6), 'base64'), envelope(received++).subarray(32));
        }
      }
    } finally { await reader.cancel(); }
  } finally {
    await new Promise(resolve => service.close(resolve));
  }
});
