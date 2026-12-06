import {carrierKeyHash} from './carrier-config.mjs';

const providerPath = /^\/v1\/carriers\/(nats|waku|zenoh|matrix|libp2p)(?:\/(connector|health))?$/;
const identifier = /^[0-9a-f]{32}$/;
const keyPattern = /^[A-Za-z0-9_-]{43}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal:true});
const response = (status, body) => new Response(body, {status, headers:{'Cache-Control':'no-store'}});
const open = socket => socket?.readyState === WebSocket.OPEN;
const maxConnections = 128;
const prefixLength = 33;

function sameHash(left, right) {
  if (left.length !== right?.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return difference === 0;
}

async function connectorAuthorized(request, expected) {
  const header = request.headers.get('Authorization') || '';
  const key = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!keyPattern.test(key) || request.headers.has('Origin')) return false;
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(key)));
  const digest = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  return sameHash(digest, expected);
}

function validOrigin(value) {
  if (value === null) return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch { return false; }
}

export async function carrierIngress(request, env) {
  const url = new URL(request.url);
  const route = providerPath.exec(url.pathname);
  if (!route || url.search) return response(404, 'Unknown provider');
  const [, carrier, role = 'client'] = route;
  if (request.method !== 'GET') return response(405, 'Method denied');
  if (role !== 'health' && request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return response(426, 'WebSocket required');
  }
  if (!validOrigin(request.headers.get('Origin'))) return response(403, 'Origin denied');
  if (role === 'connector' && !await connectorAuthorized(request, env.TTY_CARRIER_KEY_HASH ?? carrierKeyHash)) {
    return response(403, 'Registration denied');
  }
  const key = request.headers.get('CF-Connecting-IP') || 'local';
  if (env.CARRIER_LIMIT && !(await env.CARRIER_LIMIT.limit({key})).success) return response(429, 'Try again later');
  const upstream = new Request(`https://carriers.internal/${carrier}/${role}`, request);
  upstream.headers.delete('Authorization');
  const protocols = upstream.headers.get('Sec-WebSocket-Protocol')?.split(',').map(value => value.trim()) ?? [];
  if (carrier === 'nats' && protocols.includes('nats')) upstream.headers.set('Sec-WebSocket-Protocol', 'nats');
  else upstream.headers.delete('Sec-WebSocket-Protocol');
  return env.TTY_CARRIERS.get(env.TTY_CARRIERS.idFromName(carrier)).fetch(upstream);
}

const limitFor = carrier => carrier === 'nats' ? 1024 * 1024 + 4096 : 32 * 1024;

function close(socket, code = 1012) {
  if (open(socket)) {
    try { socket.close(code); } catch (_) {}
  }
}

function send(socket, data) {
  if (!open(socket)) return false;
  try { socket.send(data); return true; } catch (_) { close(socket, 1011); return false; }
}

export class TTYCarrierIngress {
  constructor(state) { this.state = state; }

  connector() { return this.state.getWebSockets('connector').find(open); }

  fetch(request) {
    const [, carrier, role] = new URL(request.url).pathname.split('/');
    const connector = this.connector();
    if (role === 'health') {
      return Response.json({carrier, online:Boolean(connector)}, {headers:{'Cache-Control':'no-store'}});
    }
    if (role === 'client' && !connector) return response(503, 'Provider is offline');
    const clients = this.state.getWebSockets('client');
    if (role === 'client' && clients.length >= maxConnections) return response(429, 'Provider is at capacity');
    const pair = new WebSocketPair();
    if (role === 'connector') {
      close(connector);
      for (const client of clients) close(client);
      this.state.acceptWebSocket(pair[1], ['connector']);
      pair[1].serializeAttachment({role, carrier, generation:crypto.randomUUID()});
    } else {
      const id = crypto.randomUUID().replaceAll('-', '');
      const {generation} = connector.deserializeAttachment();
      this.state.acceptWebSocket(pair[1], ['client', id]);
      pair[1].serializeAttachment({role, carrier, id, generation});
      if (!send(connector, JSON.stringify({type:'open', id}))) close(pair[1]);
    }
    const headers = new Headers();
    if (request.headers.has('Sec-WebSocket-Protocol')) headers.set('Sec-WebSocket-Protocol', 'nats');
    return new Response(null, {status:101, webSocket:pair[0], headers});
  }

  webSocketMessage(socket, data) {
    const session = socket.deserializeAttachment();
    const connector = this.connector();
    if (connector?.deserializeAttachment().generation !== session.generation) return close(socket);
    const limit = limitFor(session.carrier);
    if (session.role === 'client') {
      const text = typeof data === 'string';
      const bytes = text ? encoder.encode(data) : new Uint8Array(data);
      if (bytes.byteLength > limit) return close(socket, 1009);
      const frame = new Uint8Array(prefixLength + bytes.byteLength);
      frame.set(encoder.encode(session.id));
      frame[32] = text ? 1 : 0;
      frame.set(bytes, prefixLength);
      if (!send(connector, frame)) close(socket);
      return;
    }
    if (typeof data === 'string') {
      if (data.length > 100) return close(socket, 1008);
      let message;
      try { message = JSON.parse(data); } catch { return close(socket, 1008); }
      if (message?.type !== 'close' || !identifier.test(message.id || '')) return close(socket, 1008);
      return close(this.state.getWebSockets(message.id).find(open));
    }
    if (data.byteLength < prefixLength || data.byteLength > prefixLength + limit) return close(socket, 1009);
    const bytes = new Uint8Array(data);
    let id, payload;
    try {
      id = decoder.decode(bytes.subarray(0, 32));
      if (!identifier.test(id) || bytes[32] > 1) return close(socket, 1008);
      payload = bytes[32] ? decoder.decode(bytes.subarray(prefixLength)) : data.slice(prefixLength);
    } catch { return close(socket, 1008); }
    const client = this.state.getWebSockets(id).find(open);
    if (client?.deserializeAttachment().generation === session.generation) send(client, payload);
  }

  webSocketClose(socket) {
    const session = socket.deserializeAttachment();
    if (session.role === 'connector') {
      for (const client of this.state.getWebSockets('client')) {
        if (client.deserializeAttachment().generation === session.generation) close(client);
      }
    } else {
      const connector = this.connector();
      if (connector?.deserializeAttachment().generation === session.generation) {
        send(connector, JSON.stringify({type:'close', id:session.id}));
      }
    }
  }

  webSocketError(socket) {
    this.webSocketClose(socket);
    close(socket, 1011);
  }
}
