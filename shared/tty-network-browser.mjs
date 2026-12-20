import { createNetwork, decodeHex, networkConfig, roomCredentials } from './tty-network.mjs';
import { peerWires } from './tty-peer-wire.mjs';
import { brokerCandidates, capabilityToken, openRelay, rendezvous } from './tty-broker.mjs';
import { discoverRoutes } from './tty-pkarr.mjs';
import { nknAddress } from './tty-nkn.mjs';
import { shareRelay } from './tty-share-carriers.mjs';
import { requestBrowserInvite, serveBrowserPeer } from './tty-browser-peer.mjs';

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

export function browserRoutes(token) {
  return config.providers.flatMap(provider => {
    if (provider.type === 'nkn') return provider.urls.map(url => Object.assign(async signal => {
      const address = await nknAddress(token);
      signal.throwIfAborted();
      const wire = new WebSocket(url.replace(/\/$/, '') + '/v1/nkn/' + address);
      wire.route = 'NKN';
      return wire;
    }, {carrier:'NKN'}));
    return [Object.assign(async signal => {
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
          return {room:spec.room, open:peerWires(spec, publicKey, error => console.warn('TTY signaling', provider.type, error.code))};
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
    }, {carrier:'WebRTC'})];
  });
}

const connect = window.TTYShareVendor.connect;
const openBrowserPeer = (invite, host, signal) =>
  shareRelay({...config, relay:false}, connect, invite, host, undefined, {browserPeer:true, signal});
const browserPeer = config.routes.some(({type, espOnly}) => type === 'nats' && !espOnly) || config.providers.some(({type}) => type !== 'nkn') ? {
  serve:(key, signal, onMessage) => serveBrowserPeer(openBrowserPeer, key, signal, onMessage),
  request:(key, signal) => requestBrowserInvite(openBrowserPeer, key, signal)
} : null;

window.TTYNetwork = Object.freeze({
  relay:config.relay, browserPeer, capabilityToken, rendezvous, openRelay,
  shareRelay:(invite, host, legacy) => shareRelay(config, connect, invite, host, legacy),
  browserRoutes: (token, hostOnly) => {
    const brokers = brokerCandidates(config.routes, token, window.TTYShareVendor.connect, hostOnly);
    return [...brokers.filter(open => !open.cooldown && open.profile !== 'esp'), ...browserRoutes(token),
      ...brokers.filter(open => !open.cooldown && open.profile === 'esp'), ...brokers.filter(open => open.cooldown)];
  },
  discover: config.directory?.relays.length ? async (token, signal, hostOnly) => {
    const routes = await discoverRoutes(config.directory, token, signal);
    const additional = routes.filter(route => !config.routes.some(known => known.type === route.type && known.url === route.url));
    return brokerCandidates(additional, token, window.TTYShareVendor.connect, hostOnly);
  } : null
});
