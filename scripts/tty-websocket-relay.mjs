import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {createServer} from 'node:http';
import {createServer as createSecureServer} from 'node:https';
import {pathToFileURL} from 'node:url';
import {WebSocket, WebSocketServer} from 'ws';

const protocol = 'tty.relay.v1';
const route = /^\/v1\/(host|terminal)\/([0-9a-f]{64})$/;
const hash = /^[0-9a-f]{64}$/;
const token = /^[A-Za-z0-9_-]{43}$/;
const idPattern = /^[0-9a-f]{32}$/;
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function websocketRelay({tls, origins = []} = {}) {
  const rooms = new Map();
  const lookups = new Map();
  const wsServer = new WebSocketServer({noServer:true, maxPayload:65567, perMessageDeflate:false,
    handleProtocols: offers => offers.has(protocol) ? protocol : false});
  const accepted = origin => {
    try {
      const url = new URL(origin);
      return url.protocol === 'https:' && url.origin === origin && (!origins.length || origins.includes(origin));
    } catch (_) { return false; }
  };
  const send = (ws, data) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 1024 * 1024) { ws.terminate(); return; }
    ws.send(data);
  };
  const control = (ws, type, id) => send(ws, JSON.stringify({type, id}));
  const handle = (request, response) => {
    const origin = request.headers.origin;
    const headers = {'Cache-Control':'no-store', Vary:'Origin'};
    if (accepted(origin)) headers['Access-Control-Allow-Origin'] = origin;
    const reply = (status, body = '') => response.writeHead(status, headers).end(body);
    if (request.url !== '/v1/resolve') return reply(404);
    if (origin && !accepted(origin)) return reply(403);
    if (request.method === 'OPTIONS' && origin) {
      headers['Access-Control-Allow-Methods'] = 'GET';
      headers['Access-Control-Allow-Headers'] = 'X-TTY-Lookup';
      return reply(204);
    }
    if (request.method !== 'GET') return reply(405);
    const address = lookups.get(request.headers['x-tty-lookup'])?.address;
    if (!address || !rooms.has(address)) return reply(404);
    reply(200, address);
  };
  const server = tls ? createSecureServer(tls, handle) : createServer(handle);
  server.headersTimeout = 4000;
  server.maxConnections = 512;
  server.on('upgrade', (request, socket, head) => {
    const result = route.exec(request.url);
    const reject = status => socket.end('HTTP/1.1 ' + status + ' Rejected\r\nConnection: close\r\n\r\n');
    if (!result) return reject(404);
    const [, role, address] = result;
    if (role === 'host') {
      const {origin, 'x-tty-registration':registration, 'x-tty-lookup':lookup, 'x-tty-admission':admission} = request.headers;
      if (origin || !token.test(registration || '') || !hash.test(lookup || '') || !hash.test(admission || '') ||
          !same(address, createHash('sha256').update(registration).digest('hex'))) return reject(403);
      const now = Date.now();
      for (const [key, record] of lookups) if (!rooms.has(record.address) && record.expires < now) lookups.delete(key);
      const owner = lookups.get(lookup);
      if (owner && owner.address !== address) return reject(403);
      if ((!owner && lookups.size >= 1024) || (!rooms.has(address) && rooms.size >= 128)) return reject(429);
      wsServer.handleUpgrade(request, socket, head, host => {
        rooms.get(address)?.host.terminate();
        const room = {host, admission, peers:new Map()};
        rooms.set(address, room);
        lookups.set(lookup, {address, expires:now + 600000});
        host.on('error', () => host.terminate());
        host.on('close', () => {
          if (rooms.get(address) === room) rooms.delete(address);
          for (const peer of room.peers.values()) peer.terminate();
        });
        host.on('message', (data, binary) => {
          if (binary && data.length >= 49) {
            const id = data.subarray(0, 32).toString('latin1');
            if (!idPattern.test(id)) { host.terminate(); return; }
            const peer = room.peers.get(id);
            if (peer) send(peer, data.subarray(32));
          } else if (!binary && data.length <= 100) {
            try {
              const command = JSON.parse(data);
              if (command?.type !== 'close' || !idPattern.test(command.id || '')) throw new Error();
              room.peers.get(command.id)?.close();
            } catch (_) { host.terminate(); }
          } else host.terminate();
        });
        control(host, 'ready');
      });
      return;
    }
    const room = rooms.get(address);
    if (!room) return reject(404);
    const [offered, admission, ...rest] = (request.headers['sec-websocket-protocol'] || '').split(/,\s*/);
    if (!accepted(request.headers.origin) || offered !== protocol || rest.length || !hash.test(admission || '') ||
        !same(admission, room.admission)) return reject(403);
    if (room.peers.size >= 8) return reject(429);
    wsServer.handleUpgrade(request, socket, head, peer => {
      const id = randomBytes(16).toString('hex');
      room.peers.set(id, peer);
      control(room.host, 'open', id);
      peer.on('error', () => peer.terminate());
      peer.on('close', () => {
        room.peers.delete(id);
        control(room.host, 'close', id);
      });
      peer.on('message', (data, binary) => {
        if (!binary || data.length < 17 || data.length > 65535) { peer.terminate(); return; }
        send(room.host, Buffer.concat([Buffer.from(id, 'ascii'), data]));
      });
    });
  });
  server.on('close', () => wsServer.close());
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = Number(process.env.TTY_WS_RELAY_PORT || 8080);
  const origins = (process.env.TTY_WS_RELAY_ORIGINS || '').split(',').filter(Boolean);
  websocketRelay({origins}).listen(port, '127.0.0.1');
}
