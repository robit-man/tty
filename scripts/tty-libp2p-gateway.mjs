import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {generateKeyPairFromSeed} from '@libp2p/crypto/keys';
import {gossipsub} from '@libp2p/gossipsub';
import {identify} from '@libp2p/identify';
import {noise} from '@libp2p/noise';
import {peerIdFromPrivateKey, peerIdFromString} from '@libp2p/peer-id';
import {tcp} from '@libp2p/tcp';
import {yamux} from '@libp2p/yamux';
import {multiaddr} from '@multiformats/multiaddr';
import {createLibp2p} from 'libp2p';
import {runSignalGateway, signalGateway} from './tty-signal-gateway.mjs';

const signalTopic = '/tty/signaling/1';
const encode = new TextEncoder();
const decode = new TextDecoder('utf8', {fatal:true});
const quiet = () => {};

async function identity(seed) {
  if (typeof seed !== 'string' || !/^[0-9a-f]{64}$/i.test(seed)) {
    throw new Error('Configure a private, random 32-byte libp2p identity seed.');
  }
  const bytes = Buffer.from(seed, 'hex');
  try { return await generateKeyPairFromSeed('Ed25519', bytes); }
  finally { bytes.fill(0); }
}

export async function libp2pPeerId(seed) {
  return peerIdFromPrivateKey(await identity(seed)).toString();
}

export async function libp2pGateway({seed, listen = '/ip4/127.0.0.1/tcp/4001', peers = [],
  accept = [], origins = [], tls} = {}) {
  if (!Array.isArray(peers) || !Array.isArray(accept) || peers.length + accept.length > 32) {
    throw new Error('Configure at most 32 libp2p peers.');
  }
  const allowed = new Set(accept.map(value => peerIdFromString(value).toString()));
  const destinations = peers.map(value => {
    if (typeof value !== 'string' || value.length > 512) throw new Error('Invalid libp2p address.');
    const address = multiaddr(value);
    const target = address.getComponents().at(-1);
    if (target?.name !== 'p2p') throw new Error('A libp2p destination must include its Peer ID.');
    const peer = peerIdFromString(target.value);
    allowed.add(peer.toString());
    return {address, peer};
  });
  if (!allowed.size) throw new Error('Configure at least one known libp2p peer.');
  const denyUnknown = peer => !allowed.has(peer.toString());
  const node = await createLibp2p({
    privateKey:await identity(seed),
    addresses:{listen:[listen]},
    transports:[tcp()],
    connectionEncrypters:[noise()],
    streamMuxers:[yamux()],
    connectionManager:{maxConnections:32},
    connectionGater:{denyInboundEncryptedConnection:denyUnknown, denyOutboundEncryptedConnection:denyUnknown},
    services:{identify:identify(), pubsub:gossipsub({allowPublishToZeroTopicPeers:true, fallbackToFloodsub:false})}
  });
  const pubsub = node.services.pubsub;

  async function publish(topic, payload, sent) {
    await pubsub.publish(signalTopic, encode.encode(JSON.stringify({topic, payload, sent})));
    return true;
  }

  async function subscribe({signal, deliver, setReady}) {
    const receive = ({detail}) => {
      if (detail.topic !== signalTopic || detail.type !== 'signed' || !allowed.has(detail.from.toString()) ||
          detail.data.byteLength > 36 * 1024) return;
      let message;
      try { message = JSON.parse(decode.decode(detail.data)); } catch (_) { return; }
      const age = Date.now() - message?.sent;
      if (age <= 12000 && age >= -5000) deliver(message.topic, message.payload);
    };
    pubsub.addEventListener('message', receive);
    pubsub.subscribe(signalTopic);
    setReady(true);
    try {
      while (!signal.aborted) {
        await Promise.allSettled(destinations.filter(({peer}) => !node.getConnections(peer).length).map(({address}) =>
          node.dial(address, {signal:AbortSignal.any([signal, AbortSignal.timeout(3500)])})
        ));
        await wait(1500 + Math.random() * 1500, undefined, {signal}).catch(quiet);
      }
    } finally {
      setReady(false);
      pubsub.removeEventListener('message', receive);
      pubsub.unsubscribe(signalTopic);
    }
  }

  const gateway = signalGateway({path:'/v1/libp2p', origins, publish, subscribe, localEcho:true, tls});
  return {server:gateway.server, async close() {
    await gateway.close();
    await node.stop();
  }};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const {TTY_LIBP2P_SEED:seed, TTY_LIBP2P_LISTEN:listen, TTY_LIBP2P_PEERS:peers = '', TTY_LIBP2P_ACCEPT:accept = '',
    TTY_LIBP2P_ORIGINS:origins = '', TTY_LIBP2P_PORT:port = '8080'} = process.env;
  const list = value => value.split(',').map(item => item.trim()).filter(Boolean);
  if (process.argv[2] === '--print-peer-id') console.log(await libp2pPeerId(seed));
  else runSignalGateway(await libp2pGateway({seed, listen, peers:list(peers), accept:list(accept), origins:list(origins)}), port);
}
