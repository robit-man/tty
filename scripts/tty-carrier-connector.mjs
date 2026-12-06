import {readFile} from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import {WebSocket} from 'ws';

const idPattern = /^[0-9a-f]{32}$/;
const keyPattern = /^[A-Za-z0-9_-]{43}$/;
const providers = ['nats', 'waku', 'zenoh', 'matrix', 'libp2p'];
const headerSize = 33;
const quiet = () => {};
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());

const settings = JSON.parse(await readFile(process.argv[2], 'utf8'));
const key = (await readFile(settings.keyFile, 'utf8')).trim();
const ingress = new URL(settings.ingress);
if (!keyPattern.test(key) || ingress.protocol !== 'wss:' || ingress.href !== `wss://${ingress.host}/`) {
  throw new Error('Configure a TLS connector origin and a private carrier registration key.');
}
const targets = Object.entries(settings.targets).map(([provider, destination]) => {
  const target = new URL(destination);
  const expectedPath = provider === 'nats' ? '/' : `/v1/${provider}`;
  if (!providers.includes(provider) || !['127.0.0.1','[::1]'].includes(target.hostname) ||
      target.href !== `ws://${target.host}${expectedPath}` || !target.port) {
    throw new Error(`Configure a loopback WebSocket listener for ${provider}.`);
  }
  return [provider, target];
});
if (!targets.length) throw new Error('Configure at least one provider listener.');

function attach(provider, target, onReady) {
  const maxPayload = provider === 'nats' ? 1024 * 1024 + 4096 : 32 * 1024;
  const address = new URL(`/v1/carriers/${provider}/connector`, ingress);
  const tunnel = new WebSocket(address, {headers:{Authorization:`Bearer ${key}`},
    perMessageDeflate:false, handshakeTimeout:8000, maxPayload:maxPayload + headerSize});
  const sessions = new Map();
  const send = (data, options) => {
    if (tunnel.readyState !== WebSocket.OPEN || tunnel.bufferedAmount > 4 * maxPayload) return false;
    tunnel.send(data, options, error => { if (error) tunnel.terminate(); });
    return true;
  };
  const retire = (id, notify) => {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    session.wire.terminate();
    if (notify) send(JSON.stringify({type:'close', id}));
  };
  const accept = id => {
    if (sessions.has(id) || sessions.size >= 128) {
      send(JSON.stringify({type:'close', id}));
      return;
    }
    const wire = new WebSocket(target, {perMessageDeflate:false, handshakeTimeout:5000, maxPayload});
    const queue = [];
    const session = {wire, queue, queued:0};
    sessions.set(id, session);
    wire.on('error', () => retire(id, true));
    wire.on('close', () => retire(id, true));
    wire.on('open', () => {
      for (const [data, binary] of queue) wire.send(data, {binary});
      session.queued = 0;
      queue.length = 0;
    });
    wire.on('message', (data, binary) => {
      const frame = Buffer.allocUnsafe(headerSize + data.length);
      frame.write(id, 0, 32, 'ascii');
      frame[32] = binary ? 0 : 1;
      data.copy(frame, headerSize);
      if (!send(frame, {binary:true})) retire(id, true);
    });
  };

  tunnel.on('message', (data, binary) => {
    if (!binary) {
      let message;
      try { message = JSON.parse(data); } catch { tunnel.terminate(); return; }
      if (!idPattern.test(message?.id || '')) { tunnel.terminate(); return; }
      if (message.type === 'open') accept(message.id);
      else if (message.type === 'close') retire(message.id, false);
      else tunnel.terminate();
      return;
    }
    if (data.length < headerSize || data[32] > 1) { tunnel.terminate(); return; }
    const id = data.toString('ascii', 0, 32);
    const session = sessions.get(id);
    if (!session) return;
    const payload = data.subarray(headerSize);
    if (session.wire.readyState === WebSocket.OPEN) {
      if (session.wire.bufferedAmount + payload.length > maxPayload * 4) retire(id, true);
      else session.wire.send(payload, {binary:!data[32]});
    } else if (session.wire.readyState === WebSocket.CONNECTING && session.queued + payload.length <= maxPayload) {
      session.queue.push([payload, !data[32]]);
      session.queued += payload.length;
    } else retire(id, true);
  });

  return new Promise(resolve => {
    let timer, alive = true;
    const close = () => tunnel.terminate();
    stop.signal.addEventListener('abort', close, {once:true});
    tunnel.on('error', quiet);
    tunnel.on('unexpected-response', (_request, response) => {
      console.error(`${provider} ingress rejected the connector (${response.statusCode})`);
      response.destroy();
      close();
    });
    tunnel.on('pong', () => { alive = true; });
    tunnel.on('open', () => {
      onReady();
      timer = setInterval(() => {
        if (!alive) return close();
        alive = false;
        tunnel.ping();
      }, 25000);
    });
    tunnel.once('close', () => {
      stop.signal.removeEventListener('abort', close);
      clearInterval(timer);
      for (const id of sessions.keys()) retire(id, false);
      resolve();
    });
  });
}

await Promise.all(targets.map(async ([provider, target]) => {
  let delay = 1000;
  while (!stop.signal.aborted) {
    await attach(provider, target, () => { delay = 1000; console.log(`${provider} ingress connected`); });
    await wait(delay + Math.random() * 500, undefined, {signal:stop.signal}).catch(quiet);
    delay = Math.min(30000, delay * 2);
  }
}));
