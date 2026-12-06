import {createNetwork} from './tty-network.mjs';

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

export async function shareRelay(config, connect, invite, host, legacy, {browserPeer, signal} = {}) {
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
  if (typeof RTCPeerConnection === 'function') {
    const providers = config.providers.filter(provider => provider.type !== 'nkn');
    if (providers.length) {
      const rooms = await createNetwork(connect)({...config, providers}, await shareToken(invite),
        {passive:host, maxReceiveBytes:maxShareRecord});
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
  const cancel = () => aborted.reject(signal.reason);
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, {once:true});
  try {
    await Promise.race([Promise.any(ready), aborted.promise]);
  } catch (error) {
    void close();
    signal?.throwIfAborted();
    throw new Error('No terminal sharing carrier is available.', {cause:error});
  } finally {
    signal?.removeEventListener('abort', cancel);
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
