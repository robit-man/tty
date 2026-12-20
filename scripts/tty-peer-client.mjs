import {readFile} from 'node:fs/promises';
import {wsconnect} from '@nats-io/nats-core';
import {RTCPeerConnection} from 'werift';
import WebSocket from 'ws';
import {createNetwork, decodeHex, networkConfig, peerFrameLimit, roomCredentials} from '../shared/tty-network.mjs';
import {peerWires} from '../shared/tty-peer-wire.mjs';

// The pipe carries a JSON setup record followed by opaque Noise records.
// Authentication, SSH credentials and terminal data handling stay in wssh.
// The ws package emits an unhandled 'error' event on connection failures, which
// would crash the client when a relay is unreachable; the browser API only
// reports failures through close, so attach a no-op error listener.
globalThis.WebSocket = class extends WebSocket {
  constructor(...args) { super(...args); this.on('error', () => {}); }
};
const incoming = process.stdin.iterator({destroyOnReturn:false});
let buffered = Buffer.alloc(0);
async function take(size) {
  while (buffered.length < size) {
    const {value, done} = await incoming.next();
    if (done) throw new Error('Local peer pipe closed.');
    buffered = Buffer.concat([buffered, value]);
  }
  const part = buffered.subarray(0, size);
  buffered = buffered.subarray(size);
  return part;
}
async function record(minimum, maximum) {
  const size = (await take(2)).readUInt16BE();
  if (size < minimum || size > maximum) throw new Error('Invalid local peer record.');
  return take(size);
}

let wire, room;
const stop = () => {
  process.stdin.destroy();
  wire?.close();
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
process.stdout.once('error', stop);
try {
  const {configFile, token, type} = JSON.parse((await record(2, 8192)).toString('utf8'));
  const config = networkConfig(JSON.parse(await readFile(configFile, 'utf8')));
  const provider = config.providers.find(item => item.type === type && type !== 'nkn');
  if (!provider) throw new Error('Signaling provider is unavailable.');
  const {room: hash} = await roomCredentials(token);
  const pin = config.hostKeys.get(hash);
  const hostKey = pin ? await crypto.subtle.importKey('raw', decodeHex(pin), 'Ed25519', false, ['verify']) : null;
  const [spec] = await createNetwork(wsconnect)({...config, providers:[provider]}, token, {rtcPolyfill:RTCPeerConnection});
  room = spec.room;
  wire = peerWires(spec, hostKey)(() => {});
  wire.addEventListener('close', stop, {once:true});
  wire.addEventListener('message', ({data}) => {
    if (data.byteLength < 17 || process.stdout.writableLength + data.byteLength > 16 * 1024 * 1024) {
      stop();
      return;
    }
    const prefix = Buffer.alloc(2);
    prefix.writeUInt16BE(data.byteLength);
    process.stdout.write(Buffer.concat([prefix, Buffer.from(data)]));
  });
  const opened = new Promise(resolve => {
    wire.addEventListener('open', () => resolve(true), {once:true});
    wire.addEventListener('close', () => resolve(false), {once:true});
  });
  while (wire.readyState !== WebSocket.CLOSED) {
    const data = await record(17, peerFrameLimit);
    if (!await opened || wire.readyState !== WebSocket.OPEN) break;
    await wire.send(data);
  }
} catch (_) {
  // The parent owns the connection race and handles an unsuccessful candidate.
} finally {
  stop();
  if (room) await room.leave().catch(() => {});
}
