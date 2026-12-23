import { createRelayManager, createTopicStrategy } from '@trystero-p2p/core';
import { joinRoom as nostr } from '@trystero-p2p/nostr';
import { joinRoom as mqtt } from '@trystero-p2p/mqtt';
import { joinRoom as torrent } from '@trystero-p2p/torrent';
import { joinRoom as websocket } from '@trystero-p2p/ws-relay';
import { joinRoom as supabase } from '@trystero-p2p/supabase';
import { joinRoom as firebase } from '@trystero-p2p/firebase';
import { brokerRoutes } from './tty-broker.mjs';
import { directoryConfig } from './tty-pkarr.mjs';

const encoder = new TextEncoder();
const appId = 'pointblank.tty.rendezvous.v1';
const gatewayProviders = ['waku', 'zenoh', 'matrix', 'libp2p'];
const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
const hexKey = /^[a-f0-9]{64}$/;
export const streamId = /^[a-f0-9]{32}$/;
export const peerFrameLimit = 65535;
// Trystero's 16 KiB inline action includes its header and stream metadata.
// Binary Noise records below this limit avoid a bulk offer/accept round trip.
export const peerInlineFrameLimit = 16000;
export const randomStream = () => hex(crypto.getRandomValues(new Uint8Array(16)));
export function peerFrame(value) {
  if (value instanceof ArrayBuffer && value.byteLength <= peerFrameLimit) return value;
  if (ArrayBuffer.isView(value) && value.byteLength <= peerFrameLimit) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }
  return null;
}
export const decodeHex = value => Uint8Array.from(value.match(/../g), byte => parseInt(byte, 16));
export const peerProof = (room, attempt, browser, host) =>
  encoder.encode(JSON.stringify([appId + ':host-proof', room, attempt, browser, host]));

function validateURL(value, protocol) {
  if (typeof value !== 'string') throw new Error('Invalid signaling endpoint.');
  const url = new URL(value);
  if (url.protocol !== protocol || url.username || url.password || url.hash) {
    throw new Error('Signaling endpoints require TLS and may not contain credentials or fragments.');
  }
  return url.href;
}

export function networkConfig(input) {
  const configuredProviders = input?.providers ?? [];
  if (!input || typeof input !== 'object' || !Array.isArray(configuredProviders) || configuredProviders.length > 12 ||
      ('legacyRelay' in input && typeof input.legacyRelay !== 'boolean')) {
    throw new Error('Invalid signaling provider list.');
  }
  const names = new Set();
  const providers = configuredProviders.map(provider => {
    const {type, urls, url, key} = provider;
    if (names.has(type)) throw new Error('Combine endpoints of the same type in one provider.');
    names.add(type);
    if (['nats', 'nostr', 'mqtt', 'torrent', 'websocket', ...gatewayProviders].includes(type)) {
      if (!Array.isArray(urls) || !urls.length || urls.length > 32) throw new Error('Invalid signaling relay list.');
      const endpoints = [...new Set(urls.map(value => validateURL(value, 'wss:')))];
      if (gatewayProviders.includes(type) && endpoints.some(value => new URL(value).search)) {
        throw new Error('Signaling gateways may not contain queries.');
      }
      return {type, urls:endpoints};
    }
    if (type === 'firebase') return {type, url:validateURL(url, 'https:')};
    if (type === 'nkn') {
      const endpoints = urls ?? [url];
      if (!Array.isArray(endpoints) || !endpoints.length || endpoints.length > 8) throw new Error('Invalid NKN gateways.');
      const gateways = [...new Set(endpoints.map(value => validateURL(value, 'wss:')))];
      if (gateways.some(address => new URL(address).search)) throw new Error('NKN gateways may not contain queries.');
      return {type, urls:gateways};
    }
    if (type === 'supabase' && typeof key === 'string' && key.length <= 2048 && key) {
      return {type, url:validateURL(url, 'https:'), key};
    }
    throw new Error('Unsupported signaling provider.');
  });
  const routes = brokerRoutes(input.routes);
  const directory = directoryConfig(input.directory);
  const relay = input.legacyRelay ?? input.relay !== false;
  if (!relay && !providers.length && !routes.length && !directory?.relays.length) throw new Error('Select at least one signaling provider.');
  const iceServers = input.iceServers ?? [];
  if (!Array.isArray(iceServers) || iceServers.length > 8 || iceServers.some(server => {
    const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
    return !urls.length || urls.length > 8 || urls.some(url => typeof url !== 'string' || !/^(stun|stuns|turns?):[^\s]+$/.test(url));
  })) throw new Error('Invalid WebRTC ICE server list.');
  const pinned = Object.entries(input.hostKeys ?? {});
  if (pinned.length > 4096 || pinned.some(([room, key]) => !hexKey.test(room) ||
    typeof key !== 'string' || !hexKey.test(key))) throw new Error('Invalid peer host key pins.');
  return {providers, routes, directory, iceServers, hostKeys:new Map(pinned), relay};
}

export async function roomCredentials(token) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Invalid Relay key.');
  const key = await crypto.subtle.importKey('raw', encoder.encode(token),
    {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
  const derive = async label => hex(await crypto.subtle.sign('HMAC', key, encoder.encode(appId + ':' + label)));
  const [room, password] = await Promise.all([derive('room'), derive('password')]);
  return {room, password};
}

export function createNetwork(connect) {
  const relays = createRelayManager(() => null, relay => {
    relay.isClosed = true;
    relay.ready.then(client => client.close()).catch(() => {});
  });
  async function connectNATS(server, relay) {
    let delay = 1000;
    while (!relay.isClosed) {
      try {
        const client = await connect({servers:server, ignoreServerUpdates:true, reconnect:true,
          maxReconnectAttempts:-1, timeout:4000, pingInterval:15000});
        if (!relay.isClosed) return client;
        await client.close();
      } catch (_) {
        if (relay.isClosed) break;
        await new Promise(resolve => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 15000);
      }
    }
    throw new Error('NATS signaling was closed.');
  }
  const nats = createTopicStrategy({
    steadyAnnounceIntervalMs:10000,
    init: config => config.relayConfig.urls.map(server => {
      const relay = relays.register(server, () => {
        const relay = {isClosed:false};
        relay.ready = connectNATS(server, relay);
        return relay;
      });
      return relays.lease(relay, relay.ready);
    }),
    async subscribeTopic(client, topic, onMessage) {
      const subject = appId + '.' + topic;
      const subscription = client.subscribe(subject, {callback(error, message) {
        if (error || message.data.length > 65536) return;
        try {
          Promise.resolve(onMessage(topic, message.json())).catch(() => {});
        } catch (_) {}
      }});
      try {
        await client.flush();
      } catch (error) {
        subscription.unsubscribe();
        throw error;
      }
      return () => subscription.unsubscribe();
    },
    publishTopic(client, topic, message) {
      client.publish(appId + '.' + topic, encoder.encode(JSON.stringify(message)));
    }
  });
  const strategies = {nats, nostr, mqtt, torrent, websocket, supabase, firebase};
  return async (config, token, {allow = () => true, ...options} = {}) => {
    const {room, password} = await roomCredentials(token);
    if (!allow()) throw new Error('Peer transport was cancelled.');
    return config.providers.filter(provider => provider.type !== 'nkn').map(provider => {
      const {type, urls, url, key} = provider;
      // warnOnRelayFailure:false keeps individual relay failures (rate limits, IP
      // blocks, offline hosts) out of the console; the room still fails over to the
      // remaining relays and the UI surfaces the overall connection state.
      const relayConfig = type === 'supabase' ? {supabaseKey:key} : urls ? {urls, warnOnRelayFailure:false} : {warnOnRelayFailure:false};
      const strategy = gatewayProviders.includes(type) ? websocket : strategies[type];
      return {type, roomHash:room, room:strategy({
        appId:gatewayProviders.includes(type) ? appId + ':' + type : url || appId,
        password, relayConfig, identity:'none', maxReceiveBytes:4 * peerFrameLimit,
        rtcConfig:{iceServers:config.iceServers}, ...options
      }, room)};
    });
  };
}
