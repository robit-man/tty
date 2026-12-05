import {createServer} from 'node:http';
import {createServer as createSecureServer} from 'node:https';
import {pathToFileURL} from 'node:url';
import {createInterface} from 'node:readline/promises';
import {WebSocketServer} from 'ws';
import {createNknClient, forwardNkn} from './nkn-stream.mjs';
import {nknAddress} from '../shared/tty-nkn.mjs';
import {capabilityToken} from '../shared/tty-broker.mjs';

const addressPattern = /^[a-f0-9]{64}$/;

export function nknGateway({addresses = [], origins = [], client = createNknClient(), tls} = {}) {
  const approved = new Set(addresses);
  if (!approved.size || [...approved].some(address => !addressPattern.test(address))) {
    client.close();
    throw new Error('Configure the public NKN addresses this gateway may reach.');
  }
  const websocket = new WebSocketServer({noServer:true, maxPayload:65535, perMessageDeflate:false});
  const handle = (_req, res) => res.writeHead(404).end();
  const server = tls ? createSecureServer(tls, handle) : createServer(handle);
  const available = new Promise(resolve => client.onConnect(resolve));
  let active = 0;
  server.on('upgrade', async (request, socket, head) => {
    socket.on('error', () => socket.destroy());
    const reject = status => socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\n\r\n');
    const address = request.url.match(/^\/v1\/nkn\/([a-f0-9]{64})$/)?.[1];
    const origin = request.headers.origin;
    if (!origin || !origin.startsWith('https://') || (origins.length > 0 && !origins.includes(origin)) ||
        !approved.has(address)) { reject('403 Forbidden'); return; }
    if (active >= 24 || client.isClosed) { reject('503 Service Unavailable'); return; }
    active++;
    let session, initialTimer;
    try {
      if (!client.isReady) {
        await Promise.race([available, new Promise((_, rejectReady) => {
          initialTimer = setTimeout(() => rejectReady(new Error('NKN gateway is offline.')), 2500);
        })]);
        clearTimeout(initialTimer);
      }
      session = await client.dial(address, {dialTimeout:4500});
      if (socket.destroyed) return;
      const peer = await new Promise((resolve, rejectUpgrade) => {
        socket.once('close', rejectUpgrade);
        websocket.handleUpgrade(request, socket, head, candidate => {
          socket.off('close', rejectUpgrade);
          resolve(candidate);
        });
      });
      await forwardNkn(session, peer);
    } catch (_) {
      if (!socket.destroyed) socket.destroy();
    } finally {
      clearTimeout(initialTimer);
      active--;
      if (session) void session.close().catch(() => {});
    }
  });
  server.once('close', () => {
    for (const peer of websocket.clients) peer.terminate();
    websocket.close();
    client.close();
  });
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === '--print-address') {
    const input = createInterface({input:process.stdin, output:process.stderr, terminal:false});
    try {
      const raw = await input.question('');
      console.log(await nknAddress(capabilityToken(raw.trim())));
    } finally {
      input.close();
    }
  } else {
    const addresses = (process.env.TTY_NKN_ADDRESSES || '').split(',').map(value => value.trim()).filter(Boolean);
    const origins = (process.env.TTY_NKN_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean);
    const port = Number(process.env.TTY_NKN_PORT || 8080);
    nknGateway({addresses, origins}).listen(port, '127.0.0.1');
  }
}
