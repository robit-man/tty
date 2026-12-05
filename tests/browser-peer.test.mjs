import assert from 'node:assert/strict';
import {test} from 'node:test';
import {requestBrowserInvite, serveBrowserPeer} from '../shared/tty-browser-peer.mjs';

test('browser peer authenticates, deduplicates and cancels invitations', {timeout:5000}, async () => {
  const key = 'ab'.repeat(32);
  const invite = 'https://host.example/terminal/#ttyshare=v2.fixture';
  const sockets = new Set();
  const captured = [];
  const topicCallbacks = [];
  async function open({room, hostKey}, owner) {
    const closed = Promise.withResolvers();
    const socket = {
      room, hostKey, owner, handlers:new Map(),
      close:async () => { sockets.delete(socket); closed.resolve(); },
      closed:() => closed.promise,
      flush:async () => {},
      subscribe(name, {callback}) { this.handlers.set(name, callback); },
      async publish(name, bytes) {
        captured.push({name, bytes});
        for (const peer of sockets) {
          if (peer.room !== room || peer.owner === owner) continue;
          const handler = peer.handlers.get(name);
          if (!handler) continue;
          const corrupt = new Uint8Array(bytes);
          corrupt[corrupt.length - 1] ^= 1;
          handler(null, {data:corrupt, carrier:{slot:socket}});
          if (!owner && topicCallbacks.length) topicCallbacks.shift()({handler, bytes, socket});
          handler(null, {data:bytes, carrier:{slot:socket}});
          handler(null, {data:bytes, carrier:{slot:socket}});
        }
      }
    };
    sockets.add(socket);
    return socket;
  }

  const ownerEvents = [];
  let next = Promise.withResolvers();
  const owner = await serveBrowserPeer(open, key, new AbortController().signal, message => {
    ownerEvents.push(message);
    next.resolve(message);
  });
  const first = new AbortController();
  const second = new AbortController();
  try {
    const requested = requestBrowserInvite(open, key, first.signal);
    const message = await next.promise;
    assert.equal(message.type, 'request');
    assert.equal(await owner.answer(message, invite), true);
    assert.equal((await requested).invite, invite);
    assert.equal(await owner.answer(message, invite), false);

    next = Promise.withResolvers();
    const inbound = Promise.withResolvers();
    topicCallbacks.push(inbound.resolve);
    const cancelled = requestBrowserInvite(open, key, second.signal);
    const outstanding = await next.promise;
    const old = await inbound.promise;
    next = Promise.withResolvers();
    second.abort();
    assert.equal((await next.promise).type, 'cancel');
    assert.equal((await cancelled).state, 'expired');
    assert.equal(await owner.answer(outstanding, invite), false);
    old.handler(null, {data:old.bytes, carrier:{slot:old.socket}});
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(ownerEvents.map(event => event.type), ['request', 'request', 'cancel']);
    assert.ok(captured.every(({name, bytes}) => !name.includes(key) && !Buffer.from(bytes).includes(invite)));
  } finally {
    first.abort();
    second.abort();
    await owner.close();
  }
});
