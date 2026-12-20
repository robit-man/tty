import {connect as connectMQTT} from 'mqtt';
import {textBroker} from './tty-broker-text.mjs';
import {httpBroker} from './tty-broker-http.mjs';

const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const encoder = new TextEncoder();
const healthByRoute = new Map();
export const espFrameLimit = 2064;
const hostFrameLimit = 65535;

export function capabilityToken(value) {
  if (!/^[0-9a-f]{64}$/i.test(value)) throw new Error('Invalid Relay key.');
  return btoa(String.fromCharCode(...value.match(/../g).map(byte => parseInt(byte, 16))))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export async function rendezvous(token, purpose = 'lookup') {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode('tty-relay-' + purpose + '-v1:' + token));
  return hex(new Uint8Array(bytes));
}

export function brokerRoutes(routes = []) {
  if (!Array.isArray(routes) || routes.length > 12) throw new Error('Invalid TTY broker routes.');
  const seen = new Set();
  return routes.map(({type, url, espOnly}) => {
    if (!['mqtt', 'nats', 'nostr', 'stomp', 'centrifugo', 'https', 'sse', 'relay'].includes(type) || typeof url !== 'string') throw new Error('Unsupported TTY broker route.');
    if ((espOnly !== undefined && typeof espOnly !== 'boolean') || (espOnly && type === 'relay')) throw new Error('Invalid ESP route scope.');
    const endpoint = new URL(url);
    const protocol = ['https', 'sse'].includes(type) ? 'https:' : 'wss:';
    if (endpoint.protocol !== protocol || endpoint.username || endpoint.password ||
        /[?#\s]/.test(url) || endpoint.port === '0' || url.length > 2048) throw new Error('Broker URLs require TLS without credentials, query parameters or fragments.');
    const key = type + ':' + endpoint.href;
    if (seen.has(key)) throw new Error('Duplicate TTY broker route.');
    seen.add(key);
    return {type, url:endpoint.href, ...(espOnly ? {espOnly:true} : {})};
  });
}

function waitFor(signal, ms) {
  if (!ms) return Promise.resolve();
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    signal.addEventListener('abort', cancel, {once:true});
  });
}

async function nats(url, topic, receive, disconnected, signal, connect) {
  const client = await connect({servers:url, reconnect:false, ignoreServerUpdates:true, timeout:4000, pingInterval:15000});
  const cancel = () => void client.close();
  signal.addEventListener('abort', cancel, {once:true});
  try {
    signal.throwIfAborted();
    client.subscribe(topic, {callback(error, packet) {
      if (error) disconnected();
      else receive(packet.data);
    }});
    void client.closed().then(disconnected, disconnected);
    await client.flush();
    signal.throwIfAborted();
    return {publish:(subject, packet) => client.publish(subject, packet), close:cancel, flush:() => client.flush(),
      maxPacket:client.info?.max_payload};
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

function mqtt(url, topic, receive, disconnected, signal) {
  const client = connectMQTT(url, {protocolVersion:4, reconnectPeriod:0, connectTimeout:4000, clean:true,
    queueQoSZero:false, keepalive:15, resubscribe:false});
  return new Promise((resolve, reject) => {
    const close = () => client.end(true);
    let closed = false;
    const fail = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener('abort', fail);
      reject(new Error('MQTT connection closed.'));
      close();
      disconnected();
    };
    signal.addEventListener('abort', fail, {once:true});
    client.on('error', fail);
    client.on('close', fail);
    client.on('message', (name, packet) => { if (name === topic) receive(packet); });
    client.once('connect', () => {
      client.subscribe(topic, {qos:0}, (error, granted) => {
        if (error || granted?.[0]?.qos !== 0) { fail(); return; }
        signal.removeEventListener('abort', fail);
        resolve({close, publish:(name, packet) => new Promise((done, reject) => {
          client.publish(name, packet, {qos:0}, error => {
            if (error) { fail(); reject(error); }
            else done();
          });
        })});
      });
    });
    if (signal.aborted) fail();
  });
}

async function openBroker(route, token, signal, profile, connectNATS) {
  const lookup = await rendezvous(token);
  const id = hex(crypto.getRandomValues(new Uint8Array(16)));
  const topic = 'tty.' + profile + '.v1.' + lookup;
  const outbound = topic + '.in';
  const incoming = topic + '.out.' + id;
  const limit = profile === 'esp' ? espFrameLimit : hostFrameLimit;
  const tag = encoder.encode(id);
  const wire = new EventTarget();
  let connection, state = 0;
  Object.defineProperty(wire, 'readyState', {get:() => state});
  wire.route = route.type.toUpperCase();
  if (route.type === 'sse') wire.carrier = 'HTTPS';
  wire.frameLimit = limit;
  wire.profile = profile;

  function finish(pending) {
    if (state === 3) return;
    state = 3;
    if (pending) {
      let timer;
      void Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, 750); })])
        .catch(() => {}).finally(() => { clearTimeout(timer); connection?.close(); });
    } else connection?.close();
    wire.dispatchEvent(new Event('close'));
  }
  function receive(packet) {
    if (state !== 1) return;
    if (packet.length === 1 && packet[0] === 2) { wire.peerClosed = true; finish(); return; }
    if (packet[0] !== 1 || packet.length < 18 || packet.length > limit + 1) return;
    const data = new Uint8Array(packet.subarray(1)).buffer;
    wire.dispatchEvent(new MessageEvent('message', {data}));
  }

  function publish(kind, bytes) {
    const packet = new Uint8Array(tag.length + 1 + bytes.byteLength);
    packet.set(tag);
    packet[tag.length] = kind;
    packet.set(bytes, tag.length + 1);
    return connection.publish(outbound, packet);
  }
  wire.send = data => {
    if (state !== 1) return;
    const bytes = new Uint8Array(data);
    if (bytes.length > wire.sendFrameLimit) throw new Error('TTY broker frame too large.');
    return publish(1, bytes);
  };
  wire.close = () => {
    let pending;
    if (state === 1) {
      try {
        const sent = publish(2, new Uint8Array());
        pending = connection.flush ? Promise.resolve(sent).then(() => connection.flush()) : sent;
      } catch (_) {}
    }
    finish(pending);
  };

  try {
    signal.throwIfAborted();
    if (route.type === 'nats') connection = await nats(route.url, incoming, receive, finish, signal, connectNATS);
    else if (route.type === 'mqtt') connection = await mqtt(route.url, incoming, receive, finish, signal);
    else if (['https', 'sse'].includes(route.type)) connection = await httpBroker(route, incoming, receive, finish, signal);
    else connection = await textBroker(route, incoming, receive, finish, signal);
    // The broker counts the client tag and frame kind as part of the packet.
    wire.sendFrameLimit = Math.min(limit, (connection.maxPacket ?? Infinity) - tag.length - 1);
    if (wire.sendFrameLimit < 48) throw new Error('TTY broker cannot carry a Noise handshake.');
    if (connection.flush) wire.flush = connection.flush;
    signal.throwIfAborted();
    if (state === 3) throw new Error('Broker disconnected.');
    state = 1;
    return wire;
  } catch (error) {
    connection?.close();
    throw error;
  }
}

export function brokerCandidates(routes, token, connectNATS, hostOnly = false) {
  const now = Date.now();
  const brokerProfiles = hostOnly ? ['host'] : ['host', 'esp'];
  const ordered = routes.flatMap(route => {
    const profiles = route.type === 'relay' ? ['relay'] : brokerProfiles.filter(profile => !route.espOnly || profile === 'esp');
    return profiles.map(profile => {
      const key = JSON.stringify([token, route.type, route.url, profile]);
      return {route, profile, key, health:healthByRoute.get(key)};
    });
  }).sort((a, b) => Number((a.health?.until || 0) > now) - Number((b.health?.until || 0) > now) ||
    (b.health?.success || 0) - (a.health?.success || 0));
  const candidates = ordered.map(({route, profile, key, health}, index) => {
    const cooldown = Math.max(0, (health?.until || 0) - now);
    const delay = cooldown +
      index * 90 + (profile === 'esp' ? 600 : 0);
    function remember(value) {
      if (!healthByRoute.has(key) && healthByRoute.size >= 96) healthByRoute.delete(healthByRoute.keys().next().value);
      healthByRoute.set(key, value);
    }
    function failed() {
      const failures = Math.min(7, (healthByRoute.get(key)?.failures ?? 0) + 1);
      remember({failures, until:Date.now() + Math.min(60000, 500 * 2 ** failures) * (1 + Math.random() / 4)});
    }
    const open = async signal => {
      await waitFor(signal, delay);
      try {
        const wire = profile === 'relay' ? await openRelay(route.url, token, signal) :
          await openBroker(route, token, signal, profile, connectNATS);
        wire.authenticated = () => remember({success:Date.now()});
        wire.failed = () => { if (!signal.aborted) failed(); };
        return wire;
      } catch (error) {
        if (!signal.aborted) failed();
        throw error;
      }
    };
    open.profile = profile;
    open.cooldown = cooldown;
    open.carrier = route.type === 'relay' ? (route.url.replace(/\/$/, '') === 'wss://tty.pointblankllc.com' ? 'TTY Relay' : 'WebSocket relay') :
      route.type === 'sse' ? 'HTTPS' : route.type.toUpperCase();
    return open;
  });
  return candidates;
}

export async function openRelay(url, token, signal, knownAddress) {
  const base = url.replace(/\/$/, '');
  let address = knownAddress;
  if (!address) {
    const response = await fetch(base.replace(/^wss:/, 'https:') + '/v1/resolve', {
      headers:{'X-TTY-Lookup':await rendezvous(token)}, credentials:'omit', cache:'no-store', redirect:'error', signal
    });
    if (!response.ok || !response.body) throw new Error('Relay lookup failed.');
    const reader = response.body.getReader();
    try {
      address = '';
      while (true) {
        const {value, done} = await reader.read();
        if (done) break;
        if (address.length + value.length > 64) throw new Error('Invalid Relay address.');
        address += String.fromCharCode(...value);
      }
    } finally { await reader.cancel(); }
    if (!/^[a-f0-9]{64}$/.test(address)) throw new Error('Invalid Relay address.');
  }
  const admission = await rendezvous(token, 'admission');
  signal.throwIfAborted();
  const wire = new WebSocket(base + '/v1/terminal/' + address, ['tty.relay.v1', admission]);
  wire.route = base === 'wss://tty.pointblankllc.com' ? 'TTY Relay' : 'WebSocket relay';
  return wire;
}
