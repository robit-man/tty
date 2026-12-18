import { browserRendezvous } from './browser-peer.mjs';
import { handleMcp } from './mcp.mjs';
export { TTYBrowserPeer } from './browser-peer.mjs';
export { TTYMcpGuest } from './mcp.mjs';

const routePattern = /^\/v1\/(host|terminal)\/([0-9a-f]{64})$/;
const hex = /^[0-9a-f]{64}$/;
const token = /^[A-Za-z0-9_-]{43}$/;
const clientId = /^[0-9a-f]{32}$/;
const protocol = 'tty.relay.v1';
const maxFrame = 65_535;
const maxClients = 8;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

async function digest(text) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const plain = (status, message) => new Response(message, { status, headers: { 'Cache-Control': 'no-store' } });
const connected = ws => ws.readyState === WebSocket.OPEN;
const lookupHeader = 'X-TTY-Lookup';
const publicOrigin = 'https://tty.pointblankllc.com';

function browserOrigin(request, env, url) {
  const origin = request.headers.get('Origin');
  if (origin === null) return null;
  if (url.origin !== publicOrigin) {
    return (env.TTY_ORIGINS?.split(',') || []).includes(origin) ? origin : null;
  }
  // The public TTY API is bound to the official HTTPS host. Browser clients on
  // other origins still need the same relay credentials or share approval.
  try {
    const source = new URL(origin);
    return source.protocol === 'https:' && source.origin === origin ? origin : null;
  } catch (_) {
    return null;
  }
}

function close(ws, code = 1012) {
  if (connected(ws)) ws.close(code);
}

async function resolveKey(request, env, key, origin, hostedAPI) {
  // A same-origin GET has no Origin header. It still requires the lookup hash.
  if (!origin && (!hostedAPI || request.headers.has('Origin') || request.method !== 'GET')) {
    return plain(403, 'Origin denied');
  }
  const headers = new Headers({'Cache-Control': 'no-store', 'Vary': 'Origin'});
  if (origin) headers.set('Access-Control-Allow-Origin', origin);
  if (request.method === 'OPTIONS') {
    headers.set('Access-Control-Allow-Methods', 'GET');
    headers.set('Access-Control-Allow-Headers', lookupHeader);
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== 'GET') return new Response(null, { status: 405, headers });
  const lookup = request.headers.get(lookupHeader) || '';
  if (!hex.test(lookup)) return new Response(null, { status: 400, headers });
  if (env.RELAY_JOIN_LIMIT && !(await env.RELAY_JOIN_LIMIT.limit({ key })).success) {
    return new Response(null, { status: 429, headers });
  }
  let route;
  try {
    const directory = env.TTY_KEYS.get(env.TTY_KEYS.idFromName(lookup));
    route = await directory.fetch('https://directory.internal/');
  } catch (_) {
    return new Response(null, { status: 503, headers });
  }
  return new Response(route.body, { status: route.status, headers });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/health' && request.method === 'GET') return plain(200, 'ok');
    const key = request.headers.get('CF-Connecting-IP') || 'local';
    const allowedOrigin = browserOrigin(request, env, url);
    if (url.pathname === '/mcp' && !url.search) return handleMcp(request, env, ctx, key, allowedOrigin);
    if (url.pathname.startsWith('/v1/browser/')) return browserRendezvous(request, env, key, allowedOrigin);
    if (url.pathname === '/v1/resolve' && !url.search) {
      return resolveKey(request, env, key, allowedOrigin, url.origin === publicOrigin);
    }
    const route = routePattern.exec(url.pathname);
    if (!route || url.search) return plain(404, 'Not found');
    if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return plain(426, 'WebSocket required');
    }
    const [, role, address] = route;
    const limiter = role === 'host' ? env.RELAY_HOST_LIMIT : env.RELAY_JOIN_LIMIT;
    if (limiter && !(await limiter.limit({ key })).success) return plain(429, 'Try again later');
    const origin = request.headers.get('Origin');
    if (role === 'host') {
      const registration = request.headers.get('X-TTY-Registration') || '';
      if (origin || !token.test(registration) || !same(address, await digest(registration))) {
        return plain(403, 'Registration denied');
      }
      if (!hex.test(request.headers.get('X-TTY-Admission') || '')) return plain(403, 'Registration denied');
      const lookup = request.headers.get(lookupHeader);
      if (lookup !== null) {
        if (!hex.test(lookup)) return plain(403, 'Registration denied');
        const directory = env.TTY_KEYS.get(env.TTY_KEYS.idFromName(lookup));
        const claim = await directory.fetch('https://directory.internal/', { method: 'PUT', body: address });
        if (!claim.ok) return plain(403, 'Registration denied');
      }
    } else {
      if (!allowedOrigin) return plain(403, 'Origin denied');
      const protocols = (request.headers.get('Sec-WebSocket-Protocol') || '').split(',').map(text => text.trim());
      if (protocols.length !== 2 || protocols[0] !== protocol || !hex.test(protocols[1])) {
        return plain(403, 'Terminal link required');
      }
    }
    try {
      return await env.TTY_ROOMS.get(env.TTY_ROOMS.idFromName(address)).fetch(request);
    } catch (_) {
      return plain(503, 'Provider is offline');
    }
  },
};

export class TTYKey {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    if (request.method === 'GET') {
      const address = await this.storage.get('address');
      return address ? plain(200, address) : plain(404, 'Unknown Relay key');
    }
    if (request.method !== 'PUT') return plain(405, 'Method denied');
    const address = await request.text();
    if (!hex.test(address)) return plain(400, 'Invalid address');
    // Keep the first owner even after disconnect so an invited client cannot take over discovery.
    const owned = await this.storage.transaction(async storage => {
      const owner = await storage.get('address');
      if (owner) return same(owner, address);
      await storage.put('address', address);
      return true;
    });
    return plain(owned ? 200 : 409, owned ? 'Registered' : 'Already registered');
  }
}

export class TTYRoom {
  constructor(state) {
    this.state = state;
  }

  sockets(tag) {
    return this.state.getWebSockets(tag).filter(connected);
  }

  host() {
    return this.sockets('host')[0];
  }

  async fetch(request) {
    const [, role] = routePattern.exec(new URL(request.url).pathname);
    if (role === 'host') {
      const admission = request.headers.get('X-TTY-Admission');
      for (const ws of this.sockets('terminal')) close(ws);
      for (const ws of this.sockets('host')) close(ws);
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1], ['host']);
      pair[1].serializeAttachment({ role, generation: crypto.randomUUID(), admission });
      pair[1].send(JSON.stringify({ type: 'ready' }));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    const host = this.host();
    if (!host) return plain(404, 'Machine is offline');
    const hostState = host.deserializeAttachment();
    const admission = request.headers.get('Sec-WebSocket-Protocol').split(',')[1].trim();
    if (!same(hostState.admission, admission)) return plain(403, 'Terminal link required');
    if (this.sockets('terminal').length >= maxClients) return plain(429, 'Machine is busy');

    const id = crypto.randomUUID().replaceAll('-', '');
    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1], ['terminal', id]);
    pair[1].serializeAttachment({ role, id, generation: hostState.generation });
    host.send(JSON.stringify({ type: 'open', id }));
    return new Response(null, { status: 101, webSocket: pair[0], headers: { 'Sec-WebSocket-Protocol': protocol } });
  }

  webSocketMessage(ws, data) {
    const sender = ws.deserializeAttachment();
    if (sender.role === 'host') {
      if (typeof data === 'string') {
        if (data.length > 100) return close(ws, 1008);
        let message;
        try { message = JSON.parse(data); } catch { return close(ws, 1008); }
        if (message?.type !== 'close' || !clientId.test(message.id)) return close(ws, 1008);
        return this.closeTerminal(message.id, sender.generation);
      }
      if (!(data instanceof ArrayBuffer) || data.byteLength <= 32 || data.byteLength > maxFrame + 32) {
        return close(ws, 1009);
      }
      let id;
      try { id = decoder.decode(data.slice(0, 32)); } catch { return close(ws, 1008); }
      if (!clientId.test(id)) return close(ws, 1008);
      const terminal = this.sockets(id)[0];
      if (!terminal) return;
      const peer = terminal.deserializeAttachment();
      if (peer.generation !== sender.generation) return;
      terminal.send(data.slice(32));
      return;
    }

    if (!(data instanceof ArrayBuffer) || data.byteLength < 17 || data.byteLength > maxFrame) return close(ws, 1009);
    const host = this.host();
    if (!host || host.deserializeAttachment().generation !== sender.generation) return close(ws);
    const frame = new Uint8Array(32 + data.byteLength);
    frame.set(encoder.encode(sender.id));
    frame.set(new Uint8Array(data), 32);
    host.send(frame.buffer);
  }

  closeTerminal(id, generation) {
    const terminal = this.sockets(id)[0];
    if (terminal?.deserializeAttachment().generation === generation) close(terminal);
  }

  disconnected(ws) {
    const peer = ws.deserializeAttachment();
    if (peer?.role === 'host') {
      for (const terminal of this.sockets('terminal')) {
        if (terminal.deserializeAttachment().generation === peer.generation) close(terminal);
      }
    } else if (peer?.role === 'terminal') {
      const host = this.host();
      if (host?.deserializeAttachment().generation === peer.generation) {
        host.send(JSON.stringify({ type: 'close', id: peer.id }));
      }
    }
  }

  webSocketClose(ws) {
    this.disconnected(ws);
  }

  webSocketError(ws) {
    this.disconnected(ws);
    close(ws, 1011);
  }
}
