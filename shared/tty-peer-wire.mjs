import {decodeHex, peerFrame, peerInlineFrameLimit, peerProof, randomStream} from './tty-network.mjs';

const quiet = () => {};

export function peerWires({type, room, roomHash}, hostKey, onError = quiet) {
  room.onError(onError);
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
    wire.carrier = 'WebRTC';
    wire.preferredFrameLimit = peerInlineFrameLimit;
    Object.defineProperty(wire, 'bufferedAmount', {get:() => queued});
    wire.send = data => {
      if (state !== 1) return;
      queued += data.byteLength;
      if (queued > 16 * 1024 * 1024) {
        entry.close();
        return;
      }
      pending = pending.then(() => state === 1 ? frame.send(data, {target:entry.peer, metadata:id}) : undefined)
        .catch(() => entry.close()).finally(() => { queued -= data.byteLength; });
      return pending;
    };
    wire.close = () => entry.close();
    streams.set(id, entry);
    for (const peer of Object.keys(room.getPeers())) ask(id, peer);
    return wire;
  };
}
