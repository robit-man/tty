import {createServer} from 'node:http';
import {createServer as createSecureServer} from 'node:https';
import {WebSocket, WebSocketServer} from 'ws';

const topicPattern = /^[A-Za-z0-9_-]{43}$/;
const maxPayload = 32 * 1024;
const burst = 96;

function signalPayload(value) {
  return typeof value === 'string' || (value && typeof value === 'object' && !Array.isArray(value));
}

export function loopbackREST(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.href !== url.origin + '/') {
    throw new Error('Configure a loopback broker REST origin.');
  }
  return url.origin;
}

export function runSignalGateway(gateway, port) {
  gateway.server.listen(Number(port), '127.0.0.1');
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void gateway.close(); });
}

export function signalGateway({path, origins, publish, subscribe, localEcho = false, tls}) {
  const subscriptions = new Map();
  const announcements = new Map();
  const clients = new WebSocketServer({noServer:true, maxPayload, perMessageDeflate:false});
  const shutdown = new AbortController();
  const handle = (_request, response) => response.writeHead(404).end();
  const server = tls ? createSecureServer(tls, handle) : createServer(handle);
  server.headersTimeout = 4000;
  server.maxConnections = 136;
  let subscribed = false;
  let publishing = 0;

  function deliver(topic, payload) {
    if (typeof topic !== 'string' || !topicPattern.test(topic) || !signalPayload(payload)) return;
    const data = JSON.stringify({topic, payload});
    if (Buffer.byteLength(data) > maxPayload) return;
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

  server.on('upgrade', (incoming, socket, head) => {
    const origin = incoming.headers.origin;
    if (incoming.url !== path || clients.clients.size >= 128 || (origin && !origins.includes(origin))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!subscribed) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    clients.handleUpgrade(incoming, socket, head, peer => {
      const topics = new Set();
      let allowance = burst, last = Date.now();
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
        allowance = Math.min(burst, allowance + (now - last) / 125);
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
          if (publishing >= 64) { peer.close(1013); return; }
          publishing++;
          void publish(topic, payload, now, shutdown.signal).then(accepted => {
            if (!accepted) peer.close(1013);
            else if (localEcho) deliver(topic, payload);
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
  server.once('listening', () => {
    void subscribe({signal:shutdown.signal, deliver,
      setReady:ready => { subscribed = ready; }, hasSubscribers:() => subscriptions.size > 0});
  });
  function close() {
    shutdown.abort();
    clearInterval(heartbeat);
    for (const peer of clients.clients) peer.terminate();
    clients.close();
    return new Promise(resolve => server.close(resolve));
  }
  return {server, close};
}
