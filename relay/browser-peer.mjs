import { createTTYShare } from '../shared/tty-share.mjs';

const addressPattern = /^[0-9a-f]{64}$/;
const requestPattern = /^[0-9a-f]{32}$/;
const pathPattern = /^\/v1\/browser\/(host|request|poll|cancel)\/([0-9a-f]{64})$/;
const peerProtocol = 'tty.browser.v1';
const invitationLifetime = 120_000;
const ttyOrigin = 'https://tty.pointblankllc.com';
const mirrorOrigin = 'https://robit-man.github.io';
const share = createTTYShare(null, new URL(ttyOrigin));

export function ttyInvite(value) {
  try {
    const url = new URL(value);
    if ((url.origin !== ttyOrigin && !(url.origin === mirrorOrigin && url.pathname === '/tty/'))
        || url.username || url.password) return null;
    return share.parseInvite(url.href);
  } catch (_) {
    return null;
  }
}

export async function peerAction(env, key, action, token, client) {
  const peer = env.TTY_BROWSER_PEERS.get(env.TTY_BROWSER_PEERS.idFromName(key));
  return peer.fetch('https://browser-peer.internal/' + action, {
    method: 'POST', body: JSON.stringify({token, client})
  });
}

export async function browserRendezvous(request, env, address) {
  const route = pathPattern.exec(new URL(request.url).pathname);
  if (!route || new URL(request.url).search) return new Response(null, {status: 404});
  const [, action, key] = route;
  const origin = request.headers.get('Origin');
  if (!(env.TTY_ORIGINS?.split(',') || []).includes(origin)) return new Response(null, {status: 403});
  const cors = {'Access-Control-Allow-Origin': origin, 'Cache-Control': 'no-store', 'Vary': 'Origin'};
  if (action === 'host') {
    const protocols = (request.headers.get('Sec-WebSocket-Protocol') || '').split(',').map(value => value.trim());
    if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket'
        || protocols.length !== 2 || protocols[0] !== peerProtocol || !addressPattern.test(protocols[1])) {
      return new Response(null, {status: 403});
    }
    if (env.RELAY_HOST_LIMIT && !(await env.RELAY_HOST_LIMIT.limit({key: address})).success) {
      return new Response(null, {status: 429});
    }
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(protocols[1]));
    const actual = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    if (actual !== key) return new Response(null, {status: 403});
    const peer = env.TTY_BROWSER_PEERS.get(env.TTY_BROWSER_PEERS.idFromName(key));
    return peer.fetch(new Request('https://browser-peer.internal/host', request));
  }
  if (request.method === 'OPTIONS') {
    return new Response(null, {status: 204, headers: {...cors, 'Access-Control-Allow-Methods': 'POST',
      'Access-Control-Allow-Headers': 'X-TTY-Request'}});
  }
  if (request.method !== 'POST') return new Response(null, {status: 405, headers: cors});
  if (action === 'request' && env.RELAY_JOIN_LIMIT && !(await env.RELAY_JOIN_LIMIT.limit({key: address})).success) {
    return Response.json({state: 'rate-limited'}, {status: 429, headers: cors});
  }
  const token = request.headers.get('X-TTY-Request');
  if (action !== 'request' && !requestPattern.test(token || '')) {
    return Response.json({state: 'invalid'}, {status: 400, headers: cors});
  }
  const result = await peerAction(env, key, action, token, 'browser');
  return new Response(result.body, {status: result.status, headers: {...cors, 'Content-Type': 'application/json'}});
}

const result = (state, details = {}, status = 200) => Response.json({state, ...details}, {status});

export class TTYBrowserPeer {
  constructor(state) {
    this.state = state;
  }

  host() {
    return this.state.getWebSockets('browser-host').find(socket => socket.readyState === WebSocket.OPEN);
  }

  send(host, data) {
    if (host?.readyState === WebSocket.OPEN) {
      try { host.send(JSON.stringify(data)); } catch (_) {}
    }
  }

  async fetch(request) {
    const action = new URL(request.url).pathname;
    if (action === '/host') {
      const pair = new WebSocketPair();
      this.host()?.close(4009, 'Browser replaced');
      this.state.acceptWebSocket(pair[1], ['browser-host']);
      this.send(pair[1], {type: 'available'});
      const pending = await this.state.storage.get('pending');
      const waiting = pending && await this.state.storage.get('request:' + pending);
      if (waiting?.state === 'pending' && waiting.expires > Date.now()) {
        this.send(pair[1], {type: 'request', id: pending, client: waiting.client, expires: waiting.expires});
      }
      return new Response(null, {status: 101, webSocket: pair[0], headers: {'Sec-WebSocket-Protocol': peerProtocol}});
    }
    const {token, client} = await request.json();
    if (action === '/request') {
      const host = this.host();
      if (!host) return result('offline', {}, 404);
      const id = crypto.randomUUID().replaceAll('-', '');
      const expires = Date.now() + invitationLifetime;
      const record = {state: 'pending', client: client === 'mcp' ? 'mcp' : 'browser', expires};
      const created = await this.state.storage.transaction(async tx => {
        const pending = await tx.get('pending');
        const waiting = pending && await tx.get('request:' + pending);
        if (waiting?.state === 'pending' && waiting.expires > Date.now()) return false;
        await tx.put({pending: id, ['request:' + id]: record});
        return true;
      });
      if (!created) return result('busy', {}, 409);
      await this.scheduleCleanup(expires);
      this.send(host, {type: 'request', id, client: record.client, expires});
      return result('pending', {token: id, expires});
    }
    if (!requestPattern.test(token || '')) return result('invalid', {}, 400);
    if (action === '/cancel') {
      await this.state.storage.transaction(async tx => {
        if (await tx.get('pending') === token) await tx.delete('pending');
        await tx.delete('request:' + token);
      });
      this.send(this.host(), {type: 'cancel', id: token});
      return result('cancelled');
    }
    if (action !== '/poll') return result('invalid', {}, 404);
    const state = await this.state.storage.get('request:' + token);
    if (!state || state.expires <= Date.now()) return result('expired', {}, 404);
    return result(state.state, state.invite ? {invite: state.invite} : {});
  }

  async webSocketMessage(socket, data) {
    if (socket !== this.host() || typeof data !== 'string' || data.length > 2300) return;
    let message;
    try { message = JSON.parse(data); } catch (_) { return; }
    if (message?.type !== 'answer' || !requestPattern.test(message.id || '')
        || (message.invite !== null && !ttyInvite(message.invite))) return;
    const key = 'request:' + message.id;
    const updated = await this.state.storage.transaction(async tx => {
      if (await tx.get('pending') !== message.id) return false;
      const waiting = await tx.get(key);
      if (waiting?.state !== 'pending' || waiting.expires <= Date.now()) return false;
      await tx.put(key, {...waiting, state: message.invite ? 'ready' : 'declined', invite: message.invite});
      await tx.delete('pending');
      return true;
    });
    this.send(socket, {type: 'answer-status', id: message.id, delivered: updated});
  }

  async scheduleCleanup(expiry) {
    const current = await this.state.storage.getAlarm();
    if (current === null || current > expiry) await this.state.storage.setAlarm(expiry);
  }

  async alarm() {
    const now = Date.now();
    const requests = await this.state.storage.list({prefix: 'request:'});
    const expired = [];
    let next = Infinity;
    for (const [key, request] of requests) {
      if (request.expires <= now) expired.push(key);
      else next = Math.min(next, request.expires);
    }
    if (expired.length) await this.state.storage.delete(expired);
    if (Number.isFinite(next)) await this.state.storage.setAlarm(next);
  }
}
