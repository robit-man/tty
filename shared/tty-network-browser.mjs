import { createNetwork, decodeHex, networkConfig, peerFrame, peerProof,
  randomStream, roomCredentials } from './tty-network.mjs';
import { brokerCandidates, capabilityToken, openRelay, rendezvous } from './tty-broker.mjs';
import { discoverRoutes } from './tty-pkarr.mjs';
import { nknAddress } from './tty-nkn.mjs';

const quiet = () => {};
const join = createNetwork(window.TTYShareVendor.connect);
const active = new Map();
let config;
try {
  config = networkConfig(JSON.parse(document.getElementById('tty-network-config').textContent));
} catch (error) {
  console.error('TTY signaling configuration:', error.message);
  config = {providers:[], routes:[], iceServers:[], hostKeys:new Map(), relay:false};
}

function peerWires({type, room, roomHash}, hostKey) {
  room.onError(error => console.warn('TTY signaling', type, error.code));
  const probe = room.makeAction('tty-probe');
  const accept = room.makeAction('tty-accept');
  const frame = room.makeAction('tty-frame');
  const end = room.makeAction('tty-close');
  const streams = new Map();
  const ask = (id, target) => probe.send(id, {target}).catch(quiet);

  room.onPeerJoin(({peerId}) => {
    for (const id of streams.keys()) ask(id, peerId);
  });
  room.onPeerLeave(({peerId}) => {
    for (const entry of streams.values()) if (entry.peer === peerId) entry.close(false);
  });
  accept.onMessage(async (message, {peerId}) => {
    const {id, signature} = message ?? {};
    const entry = streams.get(id);
    if (!entry || entry.peer || typeof signature !== 'string' || !/^[a-f0-9]{128}$/.test(signature)) return;
    try {
      const self = await room.getSelf();
      const verified = !hostKey || await crypto.subtle.verify('Ed25519', hostKey, decodeHex(signature),
        peerProof(roomHash, id, self.peerId, peerId));
      if (verified && streams.get(id) === entry && !entry.peer) entry.open(peerId);
    } catch (_) {}
  });
  frame.onMessage((payload, {peerId, metadata}) => {
    const entry = streams.get(metadata);
    if (entry?.peer !== peerId) return;
    const data = peerFrame(payload);
    if (data) entry.wire.dispatchEvent(new MessageEvent('message', {data}));
  });
  end.onMessage((id, {peerId}) => {
    const entry = streams.get(id);
    if (entry?.peer === peerId) entry.close(false);
  });

  return dispose => {
    const id = randomStream();
    const wire = new EventTarget();
    let state = 0, pending = Promise.resolve(), queued = 0;
    const entry = {
      wire, peer:null,
      open(peer) {
        if (state !== 0) return;
        this.peer = peer;
        wire.peerConnection = room.getPeers()[peer]?.connection;
        state = 1;
        wire.dispatchEvent(new Event('open'));
      },
      close(notify = true) {
        if (state === 3) return;
        state = 3;
        streams.delete(id);
        const closed = notify && this.peer ? end.send(id, {target:this.peer}).catch(quiet) : Promise.resolve();
        void closed.finally(dispose);
        wire.dispatchEvent(new Event('close'));
      }
    };
    Object.defineProperty(wire, 'readyState', {get:() => state});
    const providerLabel = {waku:'Waku', zenoh:'Zenoh', matrix:'Matrix'}[type] || type;
    wire.route = providerLabel + ' / WebRTC';
    wire.send = data => {
      if (state !== 1) return;
      queued += data.byteLength;
      if (queued > 16 * 1024 * 1024) {
        entry.close();
        return;
      }
      pending = pending.then(() => state === 1 ? frame.send(data, {target:entry.peer, metadata:id}) : undefined)
        .catch(() => entry.close()).finally(() => { queued -= data.byteLength; });
    };
    wire.close = () => entry.close();
    streams.set(id, entry);
    for (const peer of Object.keys(room.getPeers())) ask(id, peer);
    return wire;
  };
}

export function browserRoutes(token) {
  return config.providers.flatMap(provider => {
    if (provider.type === 'nkn') return provider.urls.map(url => async signal => {
      const address = await nknAddress(token);
      signal.throwIfAborted();
      const wire = new WebSocket(url.replace(/\/$/, '') + '/v1/nkn/' + address);
      wire.route = 'NKN';
      return wire;
    });
    return [async signal => {
      if (typeof RTCPeerConnection !== 'function') throw new Error('WebRTC is unavailable.');
      signal.throwIfAborted();
      const address = token + ':' + provider.type;
      let key = active.get(address);
      if (!key) {
        const ready = (async () => {
          const {room} = await roomCredentials(token);
          const pin = config.hostKeys.get(room);
          const publicKey = pin ? await crypto.subtle.importKey('raw', decodeHex(pin), 'Ed25519', false, ['verify']) : null;
          const [spec] = await join({...config, providers:[provider]}, token);
          return {room:spec.room, open:peerWires(spec, publicKey)};
        })();
        key = {references:0, ready};
        active.set(address, key);
      }
      clearTimeout(key.idle);
      key.references++;
      function release() {
        if (--key.references !== 0) return;
        // Keep rendezvous warm briefly for a replacement socket on the same machine.
        key.idle = setTimeout(() => {
          active.delete(address);
          key.ready.then(({room}) => room.leave()).catch(quiet);
        }, 12000);
      }
      try {
        const session = await key.ready;
        signal.throwIfAborted();
        return session.open(release);
      } catch (error) {
        release();
        throw error;
      }
    }];
  });
}

window.TTYNetwork = Object.freeze({
  relay:config.relay, capabilityToken, rendezvous, openRelay,
  browserRoutes: token => [...brokerCandidates(config.routes, token, window.TTYShareVendor.connect), ...browserRoutes(token)],
  discover: config.directory?.relays.length ? async (token, signal) => {
    const routes = await discoverRoutes(config.directory, token, signal);
    const additional = routes.filter(route => !config.routes.some(known => known.type === route.type && known.url === route.url));
    return brokerCandidates(additional, token, window.TTYShareVendor.connect);
  } : null
});
