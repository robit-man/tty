import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createPrivateKey, sign } from 'node:crypto';
import { wsconnect } from '@nats-io/nats-core';
import { RTCPeerConnection } from 'werift';
import WebSocket from 'ws';
import { createNetwork, networkConfig, peerFrame, peerFrameLimit, peerInlineFrameLimit, peerProof, streamId } from '../shared/tty-network.mjs';
import { nknSeed } from '../shared/tty-nkn.mjs';

const quiet = () => {};
// Node's built-in WebSocket cannot upgrade on the broker's JIT-less runtime, but the ws package emits an
// unhandled 'error' event on connection failures, which would crash the companion
// when a relay is unreachable. The browser API only reports failures through close,
// so attach a no-op error listener to match that behavior.
globalThis.WebSocket = class extends WebSocket {
  constructor(...args) { super(...args); this.on('error', () => {}); }
};
if (process.getuid?.() === 0) throw new Error('Run the TTY peer companion as a non-root user.');
const reader = createInterface({input:process.stdin});
const [line] = await once(reader, 'line');
const {port, token, configFile, signingSeed} = JSON.parse(line);
if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof configFile !== 'string' ||
    typeof signingSeed !== 'string' || !/^[a-f0-9]{64}$/.test(signingSeed)) process.exit(1);
const privateKey = createPrivateKey({format:'der', type:'pkcs8',
  key:Buffer.from('302e020100300506032b657004220420' + signingSeed, 'hex')});
const config = networkConfig(JSON.parse(await readFile(configFile, 'utf8')));
const rooms = await createNetwork(wsconnect)(config, token, {rtcPolyfill:RTCPeerConnection, passive:true});
const openSockets = new Set();

function bindRoom({room, roomHash}) {
  const frame = room.makeAction('tty-frame');
  const end = room.makeAction('tty-close');
  const accept = room.makeAction('tty-accept');
  const streams = new Map();
  const key = (peer, id) => peer + ':' + id;
  const endStream = (entry, notify = true) => {
    if (!streams.delete(key(entry.peer, entry.id))) return;
    clearTimeout(entry.timer);
    entry.socket.close();
    openSockets.delete(entry);
    if (notify) acceptClose(entry);
  };
  const acceptClose = ({peer, id}) => end.send(id, {target:peer}).catch(quiet);

  room.makeAction('tty-probe').onMessage(async (id, {peerId}) => {
    if (typeof id !== 'string' || !streamId.test(id)) return;
    try {
      const self = await room.getSelf();
      const signature = sign(null, peerProof(roomHash, id, peerId, self.peerId), privateKey).toString('hex');
      await accept.send({id, signature}, {target:peerId});
    } catch (_) {}
  });
  frame.onMessage((payload, {peerId:peer, metadata:id}) => {
    if (typeof id !== 'string' || !streamId.test(id)) return;
    const data = peerFrame(payload);
    if (!data || data.byteLength < 17) return;
    const address = key(peer, id);
    let entry = streams.get(address);
    if (!entry) {
      if (data.byteLength !== 48 || openSockets.size >= 24) return;
      const socket = new WebSocket('ws://127.0.0.1:' + port + '/ws/v2', {
        headers:{'X-TTY-Preferred-Frame':String(peerInlineFrameLimit)}, perMessageDeflate:false, maxPayload:peerFrameLimit
      });
      socket.binaryType = 'arraybuffer';
      entry = {peer, id, socket, sending:Promise.resolve(), queued:0};
      streams.set(address, entry);
      openSockets.add(entry);
      entry.timer = setTimeout(() => endStream(entry), 8000);
      socket.addEventListener('open', () => socket.send(data));
      socket.addEventListener('error', () => endStream(entry));
      socket.addEventListener('close', () => endStream(entry));
      socket.addEventListener('message', ({data:packet}) => {
        if (!(packet instanceof ArrayBuffer) || packet.byteLength < 17 || packet.byteLength > peerFrameLimit) {
          endStream(entry);
          return;
        }
        clearTimeout(entry.timer);
        entry.queued += packet.byteLength;
        if (entry.queued > 16 * 1024 * 1024) {
          endStream(entry);
          return;
        }
        if (entry.queued >= 1024 * 1024) socket.pause();
        entry.sending = entry.sending.then(() => streams.has(address)
          ? frame.send(packet, {target:peer, metadata:id}) : undefined)
          .catch(() => endStream(entry)).finally(() => {
            entry.queued -= packet.byteLength;
            if (entry.queued < 256 * 1024 && socket.readyState === WebSocket.OPEN) socket.resume();
          });
      });
    } else if (entry.socket.readyState === WebSocket.OPEN &&
               entry.socket.bufferedAmount + data.byteLength <= 16 * 1024 * 1024) {
      entry.socket.send(data);
    } else {
      endStream(entry);
    }
  });
  end.onMessage((id, {peerId}) => {
    const entry = typeof id === 'string' && streams.get(key(peerId, id));
    if (entry) endStream(entry, false);
  });
  room.onPeerLeave(({peerId}) => {
    for (const entry of streams.values()) if (entry.peer === peerId) endStream(entry, false);
  });
}

for (const spec of rooms) bindRoom(spec);
const readiness = rooms.map(({room}) => room.ready);
let nkn;
if (config.providers.some(({type}) => type === 'nkn')) {
  const {createNknClient, forwardNkn} = await import('./nkn-stream.mjs');
  const seed = Buffer.from(await nknSeed(token));
  nkn = createNknClient({seed:seed.toString('hex')});
  seed.fill(0);
  nkn.listen();
  nkn.onSession(async session => {
    if (openSockets.size >= 24) {
      await session.close().catch(quiet);
      return;
    }
    const socket = new WebSocket('ws://127.0.0.1:' + port + '/ws/v2', {
      handshakeTimeout:4000, maxPayload:peerFrameLimit
    });
    socket.on('error', quiet);
    const entry = {socket};
    openSockets.add(entry);
    try {
      await once(socket, 'open');
      await forwardNkn(session, socket);
    } catch (_) {
      socket.close();
      await session.close().catch(quiet);
    } finally {
      openSockets.delete(entry);
    }
  });
  readiness.push(new Promise(resolve => nkn.onConnect(resolve)));
}
if (!readiness.length) process.exit(1);
const shutdown = new AbortController();
reader.once('close', () => shutdown.abort());
process.once('SIGTERM', () => shutdown.abort());
process.once('SIGINT', () => shutdown.abort());
process.on('SIGPIPE', quiet);
try {
  await Promise.any(readiness);
  process.stdout.write('ready\n');
  if (!shutdown.signal.aborted) await once(shutdown.signal, 'abort');
} finally {
  for (const {socket} of openSockets) socket.close();
  nkn?.close();
  await Promise.race([Promise.allSettled(rooms.map(({room}) => room.leave())),
    new Promise(resolve => setTimeout(resolve, 1500))]);
  reader.close();
  process.stdin.pause();
}
