import {createNetwork} from './tty-network.mjs';
import {connect as connectMQTT} from 'mqtt';

const quiet = () => {};
const maxShareRecord = 262288;
const roleTopic = /^robit\.tty\.share\.v2\.[A-Za-z0-9_-]{22}\.(?:join|(?:up|down)\.[A-Za-z0-9_-]{22})$/;
const browserTopic = /^robit\.tty\.browser\.v1\.[A-Za-z0-9_-]{22}\.(?:join|down\.[a-f0-9]{32})$/;

async function shareToken(invite) {
  const name = new TextEncoder().encode(JSON.stringify(['tty-share-carrier-v1', invite.room, invite.hostKey]));
  const key = new Uint8Array(await crypto.subtle.digest('SHA-256', name));
  return btoa(String.fromCharCode(...key)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function openNats(connect, url) {
  const socket = await connect({servers:url, reconnect:false, ignoreServerUpdates:true,
    timeout:8000, pingInterval:15000, maxPingOut:2, waitOnFirstConnect:false});
  return {
    label:'NATS', close:() => socket.close(), closed:socket.closed(),
    flush:() => socket.flush(),
    publish:(topic, data) => socket.publish(topic, data),
    subscribe:(topic, callback) => socket.subscribe(topic, {callback})
  };
}

async function openMqtt(url) {
  const socket = connectMQTT(url, {clean:true, reconnectPeriod:0, connectTimeout:8000, queueQoSZero:false});
  const disconnected = Promise.withResolvers();
  const handlers = new Map(), pending = new Set();
  socket.once('close', disconnected.resolve);
  socket.on('error', quiet);
  try {
    await Promise.race([new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    }), disconnected.promise.then(() => { throw new Error('MQTT disconnected.'); })]);
  } catch (error) { socket.end(true); throw error; }
  socket.on('message', (topic, data, packet) => {
    if (!packet.retain && data.length <= maxShareRecord) handlers.get(topic)?.(null, {data:new Uint8Array(data)});
  });
  const flush = () => Promise.all([...pending]);
  return {
    label:'MQTT', closed:disconnected.promise, flush,
    close:async () => { handlers.clear(); socket.end(true); },
    async publish(topic, data) {
      await flush();
      if (!socket.connected) throw new Error('MQTT disconnected.');
      await socket.publishAsync(topic, data, {qos:1, retain:false});
    },
    subscribe(topic, callback) {
      handlers.set(topic, callback);
      const subscription = socket.subscribeAsync(topic, {qos:1}).then(granted => {
        if (granted.some(item => item.qos > 2)) throw new Error('MQTT subscription refused.');
      });
      pending.add(subscription);
      void subscription.catch(() => socket.end(true)).finally(() => pending.delete(subscription));
      return {unsubscribe() { handlers.delete(topic); void socket.unsubscribeAsync(topic).catch(quiet); }};
    }
  };
}

function openPeer({type, room}) {
  const action = room.makeAction('tty-share');
  const handlers = new Map();
  const disconnected = Promise.withResolvers();
  const label = {waku:'Waku', zenoh:'Zenoh', matrix:'Matrix', libp2p:'libp2p'}[type] || type;
  let joinFrame;
  let closed = false;
  let queued = 0;
  const send = async (topic, data, peer) => {
    if (closed) return;
    queued += data.byteLength;
    try {
      if (queued > 1024 * 1024) throw new Error('The share transport buffer is full.');
      await action.send(data, {target:peer, metadata:topic});
    } finally {
      queued -= data.byteLength;
    }
  };
  room.onError(quiet);
  room.onPeerJoin(({peerId}) => {
    if (joinFrame) void send(joinFrame.topic, joinFrame.data, peerId).catch(quiet);
  });
  action.onMessage((data, {peerId, metadata}) => {
    const callback = handlers.get(metadata);
    if (!callback) return;
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) :
      ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
    if (bytes && bytes.byteLength <= maxShareRecord) callback(null, {data:bytes, peer:peerId});
  });
  return {
    label:label + ' / WebRTC',
    closed:disconnected.promise,
    flush:() => room.ready,
    async close() {
      if (closed) return;
      closed = true;
      joinFrame = null;
      handlers.clear();
      disconnected.resolve();
      await room.leave();
    },
    async publish(topic, data, peer) {
      if (peer === undefined) joinFrame = {topic, data};
      else joinFrame = null;
      await send(topic, data, peer);
    },
    subscribe(topic, callback) {
      handlers.set(topic, callback);
      return {unsubscribe:() => handlers.delete(topic)};
    }
  };
}

export async function shareRelay(config, connect, invite, host, legacy, {browserPeer, signal, privacy = false} = {}) {
  signal?.throwIfAborted();
  const slots = new Set();
  const listeners = new Map();
  const disconnected = Promise.withResolvers();
  let closing = false;
  let joinFrame;
  let opening = 0;
  const topicPattern = browserPeer ? browserTopic : roleTopic;
  const names = config.routes.filter(route => route.type === 'nats' && !route.espOnly).map(route => route.url);
  if (config.relay) names.push(legacy);
  const starts = [...new Set(names)].map(url => () => openNats(connect, url));
  if (privacy) {
    for (const route of config.routes.filter(route => route.type === 'mqtt' && !route.espOnly)) starts.push(() => openMqtt(route.url));
  }
  if (!privacy && typeof RTCPeerConnection === 'function') {
    const providers = config.providers.filter(provider => provider.type !== 'nkn');
    if (providers.length) {
      const rooms = await createNetwork(connect)({...config, providers}, await shareToken(invite),
        {passive:host, maxReceiveBytes:maxShareRecord, allow:() => !signal?.aborted});
      if (signal?.aborted) {
        await Promise.allSettled(rooms.map(spec => spec.room.leave()));
        signal.throwIfAborted();
      }
      starts.push(...rooms.map(spec => () => openPeer(spec)));
    }
  }
  function subscribe(slot, topic, entry) {
    entry.subscriptions.set(slot, slot.subscribe(topic, (error, message) => {
      if (!error && message && slots.has(slot)) {
        entry.callback(null, {data:message.data, carrier:{slot, peer:message.peer, label:slot.label}});
      }
    }));
  }
  function remove(slot) {
    slots.delete(slot);
    for (const entry of listeners.values()) entry.subscriptions.delete(slot);
    if (!slots.size && !opening) disconnected.resolve();
  }
  async function close() {
    if (closing) return;
    closing = true;
    signal?.removeEventListener('abort', cancel);
    joinFrame = null;
    const active = [...slots];
    slots.clear();
    listeners.clear();
    disconnected.resolve();
    await Promise.allSettled(active.map(slot => slot.close()));
  }
  opening = starts.length;
  const ready = starts.map(async start => {
    let slot;
    try {
      slot = await start();
      if (closing) throw new Error('Terminal sharing ended.');
      slots.add(slot);
      void slot.closed.then(() => remove(slot), () => remove(slot));
      for (const [topic, entry] of listeners) subscribe(slot, topic, entry);
      await slot.flush();
      if (joinFrame && slots.has(slot)) await slot.publish(joinFrame.topic, joinFrame.data);
      return slot;
    } catch (error) {
      if (slot) {
        remove(slot);
        await slot.close().catch(quiet);
      }
      throw error;
    } finally {
      opening--;
      if (!slots.size && !opening) disconnected.resolve();
    }
  });
  const aborted = Promise.withResolvers();
  const cancel = () => { aborted.reject(signal.reason); void close(); };
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, {once:true});
  try {
    await Promise.race([Promise.any(ready), aborted.promise]);
  } catch (error) {
    void close();
    signal?.throwIfAborted();
    throw new Error('No terminal sharing carrier is available.', {cause:error});
  }
  return {
    isClosed:() => closing || (!slots.size && !opening),
    closed:() => disconnected.promise,
    flush:() => Promise.any([...slots].map(slot => slot.flush())),
    close,
    async publish(topic, data, carrier) {
      if (closing || !topicPattern.test(topic)) throw new Error('Invalid terminal sharing publication.');
      if (carrier) {
        joinFrame = null;
        if (!slots.has(carrier.slot)) throw new Error('Terminal sharing carrier disconnected.');
        await carrier.slot.publish(topic, data, carrier.peer);
      } else {
        joinFrame = {topic, data};
        await Promise.any([...slots].map(slot => Promise.resolve().then(() => slot.publish(topic, data))));
      }
    },
    subscribe(topic, {callback}) {
      if (!topicPattern.test(topic)) throw new Error('Invalid terminal sharing subscription.');
      const entry = {callback, subscriptions:new Map()};
      listeners.set(topic, entry);
      for (const slot of slots) subscribe(slot, topic, entry);
      return {unsubscribe() {
        if (listeners.get(topic) !== entry) return;
        listeners.delete(topic);
        for (const subscription of entry.subscriptions.values()) subscription.unsubscribe();
        entry.subscriptions.clear();
      }};
    }
  };
}
