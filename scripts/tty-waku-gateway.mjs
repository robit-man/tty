import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {loopbackREST, runSignalGateway, signalGateway} from './tty-signal-gateway.mjs';

const shardPattern = /^\/waku\/2\/rs\/(\d{1,5})\/(\d{1,4})$/;
const contentPrefix = '/tty/1/';
const contentSuffix = '/json';
const maxPayload = 32 * 1024;
const quiet = () => {};

async function readBatch(response) {
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 3 * 1024 * 1024) throw new Error('Waku relay batch too large.');
      chunks.push(value);
    }
    const batch = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    if (!Array.isArray(batch)) throw new Error('Invalid Waku relay batch.');
    return batch;
  } finally {
    await reader.cancel();
  }
}

export function wakuGateway({rest, shard, origins = [], tls} = {}) {
  const endpoint = loopbackREST(rest);
  const identifiers = shardPattern.exec(shard);
  if (!identifiers || Number(identifiers[1]) > 65535 || Number(identifiers[2]) > 1023) {
    throw new Error('Configure a valid Waku shard.');
  }
  const request = (path, body, signal) => fetch(endpoint + '/relay/v1/' + path, {
    method:body === undefined ? 'GET' : 'POST',
    body:body === undefined ? undefined : JSON.stringify(body),
    headers:body === undefined ? undefined : {'Content-Type':'application/json'},
    redirect:'error', signal:AbortSignal.any([signal, AbortSignal.timeout(3000)])
  });
  const messages = 'messages/' + encodeURIComponent(shard);

  async function publish(topic, payload, now, signal) {
    const reply = await request(messages, {
      payload:Buffer.from(JSON.stringify(payload)).toString('base64'),
      contentTopic:contentPrefix + topic + contentSuffix,
      timestamp:now * 1000000, ephemeral:true
    }, signal);
    await reply.body?.cancel();
    return reply.ok;
  }

  function distribute(entry, deliver) {
    if (!entry || typeof entry.contentTopic !== 'string' || typeof entry.payload !== 'string' ||
        !entry.contentTopic.startsWith(contentPrefix) || !entry.contentTopic.endsWith(contentSuffix) ||
        entry.payload.length > Math.ceil(maxPayload / 3) * 4) return;
    const age = Date.now() - entry.timestamp / 1000000;
    if (!Number.isFinite(age) || age > 12000 || age < -5000) return;
    const topic = entry.contentTopic.slice(contentPrefix.length, -contentSuffix.length);
    let payload;
    try { payload = JSON.parse(Buffer.from(entry.payload, 'base64').toString('utf8')); } catch (_) { return; }
    deliver(topic, payload);
  }

  async function subscribe({signal, deliver, setReady, hasSubscribers}) {
    let subscribed = false;
    let activeUntil = 0;
    let hadSubscribers = false;
    while (!signal.aborted) {
      let delay = 200;
      try {
        if (!subscribed) {
          const reply = await request('subscriptions', [shard], signal);
          await reply.body?.cancel();
          if (!reply.ok) throw new Error('Waku subscription failed.');
          subscribed = true;
          setReady(true);
        }
        if (!hasSubscribers()) {
          hadSubscribers = false;
          delay = 100;
        }
        else {
          if (!hadSubscribers) activeUntil = Date.now() + 2000;
          hadSubscribers = true;
          const reply = await request(messages, undefined, signal);
          if (!reply.ok) {
            await reply.body?.cancel();
            throw new Error('Waku message retrieval failed.');
          }
          const batch = await readBatch(reply);
          if (batch.length) activeUntil = Date.now() + 2000;
          for (const entry of batch) distribute(entry, deliver);
          if (Date.now() < activeUntil) delay = 50;
        }
      } catch (_) {
        subscribed = false;
        setReady(false);
        delay = 1500;
      }
      await wait(delay, undefined, {signal}).catch(quiet);
    }
  }

  return signalGateway({path:'/v1/waku', origins, publish, subscribe, localEcho:true, tls});
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const {TTY_WAKU_REST:rest, TTY_WAKU_SHARD:shard, TTY_WAKU_ORIGINS:allowed = '', TTY_WAKU_PORT:port = '8080'} = process.env;
  const gateway = wakuGateway({rest, shard, origins:allowed.split(',').map(value => value.trim()).filter(Boolean)});
  runSignalGateway(gateway, port);
}
