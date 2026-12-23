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
const peerHealth = new Map();
const privacyKey = 'tty-privacy-mode';
let privacy = false;
try { privacy = localStorage.getItem(privacyKey) === 'true'; } catch (_) {}
const privacyListeners = new Set();
function watchPrivacy(listener) {
  privacyListeners.add(listener);
  return () => privacyListeners.delete(listener);
}
function setPrivacy(enabled, persist = true) {
  enabled = Boolean(enabled);
  if (persist) try { localStorage.setItem(privacyKey, String(enabled)); } catch (_) {}
  if (privacy === enabled) return;
  privacy = enabled;
  if (enabled) {
    for (const key of active.values()) {
      clearTimeout(key.idle);
      void key.ready.then(({room}) => room.leave()).catch(quiet);
    }
    active.clear();
  }
  for (const listener of [...privacyListeners]) listener(enabled);
}
addEventListener('storage', event => {
  if (event.key === privacyKey) setPrivacy(event.newValue === 'true', false);
});
let config;
try {
  config = networkConfig(JSON.parse(document.getElementById('tty-network-config').textContent));
} catch (error) {
  console.error('TTY signaling configuration:', error.message);
  config = {providers:[], routes:[], iceServers:[], hostKeys:new Map(), relay:false};
}

export function browserRoutes(token) {
  if (privacy) return [];
  return config.providers.flatMap(provider => {
    if (provider.type === 'nkn') return provider.urls.map(url => Object.assign(async signal => {
      const address = await nknAddress(token);
      signal.throwIfAborted();
      if (privacy) throw new Error('Privacy mode uses broker relays only.');
      const wire = new WebSocket(url.replace(/\/$/, '') + '/v1/nkn/' + address);
      wire.route = 'NKN';
      return wire;
    }, {carrier:'NKN'}));
    const address = token + ':' + provider.type;
    const health = peerHealth.get(address);
    if (health?.until > Date.now() && !active.get(address)?.authenticated) return [];
    return [Object.assign(async signal => {
      if (typeof RTCPeerConnection !== 'function') throw new Error('WebRTC is unavailable.');
      signal.throwIfAborted();
      if (privacy) throw new Error('Privacy mode uses broker relays only.');
      let key = active.get(address);
      if (!key) {
        key = {references:0, authenticated:false, lastWarning:0};
        const failed = error => {
          const now = Date.now();
          if (!key.authenticated) {
            const prior = peerHealth.get(address);
            if (!prior || prior.until <= now) {
              const failures = Math.min(5, (prior?.failures || 0) + 1);
              peerHealth.set(address, {failures, until:now + Math.min(60000, 4000 * 2 ** failures)});
            }
          }
          if (error && now - key.lastWarning > 15000) {
            key.lastWarning = now;
            console.warn('TTY signaling', provider.type, error.code);
          }
        };
        const ready = (async () => {
          const {room} = await roomCredentials(token);
          const pin = config.hostKeys.get(room);
          const publicKey = pin ? await crypto.subtle.importKey('raw', decodeHex(pin), 'Ed25519', false, ['verify']) : null;
          signal.throwIfAborted();
          if (privacy) throw new Error('Privacy mode uses broker relays only.');
          const [spec] = await join({...config, providers:[provider]}, token, {allow:() => !privacy && !signal.aborted});
          if (privacy) { await spec.room.leave(); throw new Error('Privacy mode uses broker relays only.'); }
          return {room:spec.room, open:peerWires(spec, publicKey, failed)};
        })();
        Object.assign(key, {ready, failed});
        active.set(address, key);
      }
      clearTimeout(key.idle);
      key.references++;
      function release() {
        if (--key.references !== 0) return;
        // Keep rendezvous warm briefly for a replacement socket on the same machine.
        key.idle = setTimeout(() => {
          if (active.get(address) === key) active.delete(address);
          key.ready.then(({room}) => room.leave()).catch(quiet);
        }, key.authenticated ? 12000 : peerHealth.get(address)?.until > Date.now() ? 0 : 3000);
      }
      try {
        const session = await key.ready;
        signal.throwIfAborted();
        if (privacy) throw new Error('Privacy mode uses broker relays only.');
        const wire = session.open(release);
        wire.authenticated = () => { key.authenticated = true; peerHealth.delete(address); };
        wire.failed = () => key.failed();
        return wire;
      } catch (error) {
        if (!signal.aborted) key.failed();
        release();
        throw error;
      }
    }, {carrier:'WebRTC'})];
  });
}

const connect = window.TTYShareVendor.connect;
async function openShare(invite, host, legacy, options = {}) {
  const privateShare = privacy || invite.private === true;
  if (privateShare && options.browserPeer) throw new Error('Privacy mode uses one-time sharing invites.');
  const controller = new AbortController();
  const stop = watchPrivacy(enabled => { if (enabled && !privateShare) controller.abort(); });
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  try {
    const transport = await shareRelay(options.browserPeer ? {...config, relay:false} : config,
      connect, invite, host, legacy, {...options, privacy:privateShare, signal});
    void transport.closed().then(stop, stop);
    return transport;
  } catch (error) { stop(); throw error; }
}
const openBrowserPeer = (invite, host, signal) => openShare(invite, host, undefined, {browserPeer:true, signal});
const browserPeer = config.routes.some(({type, espOnly}) => type === 'nats' && !espOnly) || config.providers.some(({type}) => type !== 'nkn') ? {
  serve:(key, signal, onMessage) => serveBrowserPeer(openBrowserPeer, key, signal, onMessage),
  request:(key, signal) => requestBrowserInvite(openBrowserPeer, key, signal)
} : null;

window.TTYNetwork = Object.freeze({
  relay:config.relay, browserPeer, capabilityToken, rendezvous, openRelay,
  get privacy() { return privacy; }, setPrivacy, watchPrivacy,
  shareRelay:(invite, host, legacy) => openShare(invite, host, legacy),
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
