import {createServer} from 'node:http';
import {createServer as createSecureServer} from 'node:https';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {WebSocket, WebSocketServer} from 'ws';

const shardPattern = /^\/waku\/2\/rs\/(\d{1,5})\/(\d{1,4})$/;
const topicPattern = /^[A-Za-z0-9_-]{43}$/;
const contentPrefix = '/tty/1/';
const contentSuffix = '/json';
const maxPayload = 32 * 1024;
const quiet = () => {};

async function readBatch(response) {
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 3 * 1024 * 1024) throw new Error('Waku relay batch too large.');
      chunks.push(value);
    }
    const batch = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    if (!Array.isArray(batch)) throw new Error('Invalid Waku relay batch.');
    return batch;
  } finally {
    await reader.cancel();
  }
}

function signalPayload(value) {
  return typeof value === 'string' || (value && typeof value === 'object' && !Array.isArray(value));
}

export function wakuGateway({rest, shard, origins = [], tls} = {}) {
  const endpoint = new URL(rest);
  const identifiers = shardPattern.exec(shard);
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
      endpoint.username || endpoint.password || endpoint.href !== endpoint.origin + '/' ||
      !identifiers || Number(identifiers[1]) > 65535 || Number(identifiers[2]) > 1023) {
    throw new Error('Configure a loopback Waku REST endpoint and valid Waku shard.');
  }
  const subscriptions = new Map();
  const announcements = new Map();
  const clients = new WebSocketServer({noServer:true, maxPayload, perMessageDeflate:false});
  const shutdown = new AbortController();
  const request = (path, body) => fetch(endpoint.origin + '/relay/v1/' + path, {
    method:body === undefined ? 'GET' : 'POST',
    body:body === undefined ? undefined : JSON.stringify(body),
    headers:body === undefined ? undefined : {'Content-Type':'application/json'},
    redirect:'error', signal:AbortSignal.any([shutdown.signal, AbortSignal.timeout(3000)])
  });
  const messages = 'messages/' + encodeURIComponent(shard);
  const handle = (_request, response) => response.writeHead(404).end();
  const server = tls ? createSecureServer(tls, handle) : createServer(handle);
  server.headersTimeout = 4000;
  server.maxConnections = 136;
  let subscribed = false;
  let publishing = 0;

  function deliver(topic, payload) {
    const data = JSON.stringify({topic, payload});
    if (typeof payload?.peerId === 'string' && /^[A-Za-z0-9_-]{20}$/.test(payload.peerId) &&
        Object.keys(payload).length === 1) {
      if (announcements.size >= 256) announcements.delete(announcements.keys().next().value);
      announcements.set(topic, {data, until:Date.now() + 12000});
    }
    const listeners = subscriptions.get(topic);
    if (!listeners) return;
    const size = Buffer.byteLength(data);
    for (const peer of listeners) {
      if (peer.readyState !== WebSocket.OPEN) continue;
      if (peer.bufferedAmount + size > maxPayload * 4) peer.terminate();
      else peer.send(data);
    }
  }

  function distribute(entry) {
    if (!entry || typeof entry.contentTopic !== 'string' || typeof entry.payload !== 'string' ||
        !entry.contentTopic.startsWith(contentPrefix) || !entry.contentTopic.endsWith(contentSuffix) ||
        entry.payload.length > Math.ceil(maxPayload / 3) * 4) return;
    const age = Date.now() - entry.timestamp / 1000000;
    if (!Number.isFinite(age) || age > 12000 || age < -5000) return;
    const topic = entry.contentTopic.slice(contentPrefix.length, -contentSuffix.length);
    if (!topicPattern.test(topic)) return;
    let payload;
    try { payload = JSON.parse(Buffer.from(entry.payload, 'base64').toString('utf8')); } catch (_) { return; }
    if (signalPayload(payload)) deliver(topic, payload);
  }

  async function poll() {
    while (!shutdown.signal.aborted) {
      let delay = 200;
      try {
        if (!subscribed) {
          const reply = await request('subscriptions', [shard]);
          await reply.body?.cancel();
          if (!reply.ok) throw new Error('Waku subscription failed.');
          subscribed = true;
        }
        if (!subscriptions.size) delay = 500;
        else {
          const reply = await request(messages);
          if (!reply.ok) {
            await reply.body?.cancel();
            throw new Error('Waku message retrieval failed.');
          }
          for (const entry of await readBatch(reply)) distribute(entry);
        }
      } catch (_) {
        subscribed = false;
        delay = 1500;
      }
      await wait(delay, undefined, {signal:shutdown.signal}).catch(quiet);
    }
  }

  server.on('upgrade', (incoming, socket, head) => {
    const origin = incoming.headers.origin;
    if (incoming.url !== '/v1/waku' || clients.clients.size >= 128 || (origin && !origins.includes(origin))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!subscribed) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    clients.handleUpgrade(incoming, socket, head, peer => {
      const topics = new Set();
      let allowance = 32, last = Date.now();
      function unsubscribe(topic) {
        if (!topics.delete(topic)) return;
        const peers = subscriptions.get(topic);
        peers.delete(peer);
        if (!peers.size) subscriptions.delete(topic);
      }
      peer.on('error', () => peer.terminate());
      peer.on('pong', () => { peer.awaitingPong = false; });
      peer.on('close', () => { for (const topic of topics) unsubscribe(topic); });
      peer.on('message', (body, binary) => {
        const now = Date.now();
        allowance = Math.min(32, allowance + (now - last) / 125);
        last = now;
        if (--allowance < 0 || binary) { peer.close(1008); return; }
        let command;
        try { command = JSON.parse(body); } catch (_) { peer.close(1008); return; }
        const {type, topic, payload} = command ?? {};
        if (typeof topic !== 'string' || !topicPattern.test(topic)) { peer.close(1008); return; }
        if (type === 'unsubscribe') unsubscribe(topic);
        else if (type === 'subscribe') {
          if (topics.has(topic)) return;
          if (topics.size >= 32) { peer.close(1008); return; }
          if (!subscriptions.has(topic)) subscriptions.set(topic, new Set());
          subscriptions.get(topic).add(peer);
          topics.add(topic);
          const announcement = announcements.get(topic);
          // A room can subscribe just after its peer's first announcement.
          if (announcement?.until > now) peer.send(announcement.data);
        } else if (type === 'publish' && signalPayload(payload)) {
          if (publishing >= 32) { peer.close(1013); return; }
          publishing++;
          void request(messages, {
            payload:Buffer.from(JSON.stringify(payload)).toString('base64'),
            contentTopic:contentPrefix + topic + contentSuffix,
            timestamp:now * 1000000, ephemeral:true
          }).then(async reply => {
            await reply.body?.cancel();
            if (!reply.ok) peer.close(1013);
            else deliver(topic, payload);
          }).catch(() => peer.terminate()).finally(() => { publishing--; });
        } else peer.close(1008);
      });
    });
  });
  const heartbeat = setInterval(() => {
    for (const peer of clients.clients) {
      if (peer.awaitingPong) peer.terminate();
      else { peer.awaitingPong = true; peer.ping(); }
    }
  }, 15000);
  heartbeat.unref();
  server.once('listening', () => { void poll(); });
  function close() {
    shutdown.abort();
    clearInterval(heartbeat);
    for (const peer of clients.clients) peer.terminate();
    clients.close();
    return new Promise(resolve => server.close(resolve));
  }
  return {server, close};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const {TTY_WAKU_REST:rest, TTY_WAKU_SHARD:shard, TTY_WAKU_ORIGINS:allowed = '', TTY_WAKU_PORT:port = '8080'} = process.env;
  const gateway = wakuGateway({rest, shard, origins:allowed.split(',').map(value => value.trim()).filter(Boolean)});
  gateway.server.listen(Number(port), '127.0.0.1');
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void gateway.close(); });
}
