import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {loopbackREST, runSignalGateway, signalGateway} from './tty-signal-gateway.mjs';

const eventType = 'org.pointblank.tty.signal.v1';
const quiet = () => {};
const filter = JSON.stringify({account_data:{types:[]}, presence:{types:[]}, room:{rooms:[]}});

async function readSync(body) {
  const chunks = [];
  let size = 0;
  for await (const part of body) {
    size += part.byteLength;
    if (size > 3 * 1024 * 1024) throw new Error('Matrix sync batch is too large.');
    chunks.push(part);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
}

export function matrixGateway({homeserver, token, peers, origins = [], tls} = {}) {
  const upstream = new URL(homeserver);
  if (upstream.username || upstream.password || /[?#\s]/.test(homeserver)) throw new Error('Invalid Matrix homeserver URL.');
  if (upstream.protocol !== 'https:') loopbackREST(homeserver);
  if (!/^[\x21-\x7e]{1,2048}$/.test(token || '') || !Array.isArray(peers) || !peers.length || peers.length > 16) {
    throw new Error('Configure a dedicated Matrix device and its signaling peers.');
  }
  const enrolled = new Map();
  for (const {user, device} of peers) {
    if (typeof user !== 'string' || !/^@[^:\s]{1,128}:[-A-Za-z0-9.:[\]]{1,253}$/.test(user) ||
        typeof device !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(device)) {
      throw new Error('Configure explicit Matrix user and device IDs.');
    }
    if (!enrolled.has(user)) enrolled.set(user, new Set());
    enrolled.get(user).add(device);
  }
  const api = upstream.href.replace(/\/$/, '') + '/_matrix/client/v3/';
  const request = (path, options, signal, timeout) => fetch(api + path, {
    ...options, headers:{Authorization:'Bearer ' + token, 'Content-Type':'application/json'},
    redirect:'error', signal:AbortSignal.any([signal, AbortSignal.timeout(timeout)])
  });
  let publishAfter = 0;

  async function publish(topic, payload, sent, signal) {
    if (Date.now() < publishAfter) return false;
    const content = {topic, payload, sent};
    const messages = Object.fromEntries([...enrolled].map(([user, devices]) =>
      [user, Object.fromEntries([...devices].map(device => [device, content]))]));
    const response = await request('sendToDevice/' + eventType + '/' + randomUUID(),
      {method:'PUT', body:JSON.stringify({messages})}, signal, 3000);
    await response.body?.cancel();
    if (response.status === 429) {
      const seconds = Number(response.headers.get('Retry-After'));
      publishAfter = Date.now() + 1000 * Math.min(120, Math.max(2, seconds || 0));
    }
    return response.ok;
  }

  async function subscribe({signal, deliver, setReady}) {
    let since, backoff = 1000;
    while (!signal.aborted) {
      try {
        const query = new URLSearchParams({timeout:since ? '10000' : '0', filter, set_presence:'offline'});
        if (since) query.set('since', since);
        const response = await request('sync?' + query, {}, signal, 15000);
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error('Matrix device sync failed.');
        }
        const batch = await readSync(response.body);
        if (typeof batch.next_batch !== 'string' || !batch.next_batch || batch.next_batch.length > 1024) {
          throw new Error('Matrix device sync returned an invalid cursor.');
        }
        since = batch.next_batch;
        setReady(true);
        backoff = 1000;
        if (!Array.isArray(batch.to_device?.events)) continue;
        for (const event of batch.to_device.events) {
          if (event?.type !== eventType || !enrolled.has(event.sender) || typeof event.content?.sent !== 'number') continue;
          const age = Date.now() - event.content.sent;
          if (age <= 12000 && age >= -5000) deliver(event.content.topic, event.content.payload);
        }
      } catch (_) {
        setReady(false);
        await wait(backoff + Math.random() * 250, undefined, {signal}).catch(quiet);
        backoff = Math.min(15000, backoff * 2);
      }
    }
  }

  return signalGateway({path:'/v1/matrix', origins, publish, subscribe, localEcho:true, tls});
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const {TTY_MATRIX_HOMESERVER:homeserver, TTY_MATRIX_TOKEN:token, TTY_MATRIX_PEERS:peers,
    TTY_MATRIX_ORIGINS:allowed = '', TTY_MATRIX_PORT:port = '8080'} = process.env;
  const gateway = matrixGateway({homeserver, token, peers:JSON.parse(peers || '[]'),
    origins:allowed.split(',').map(value => value.trim()).filter(Boolean)});
  runSignalGateway(gateway, port);
}
