import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {loopbackREST, runSignalGateway, signalGateway} from './tty-signal-gateway.mjs';

const keyPrefix = '/tty/signal/v1/';
const quiet = () => {};

async function readEvents(body, deliver, signal) {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(quiet); };
  let buffer = '';
  signal.addEventListener('abort', cancel, {once:true});
  try {
    while (!signal.aborted) {
      const {value, done} = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, {stream:true});
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const event = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (event.length > 65536 || !event.startsWith('event: PUT\ndata: ')) continue;
        let sample;
        try { sample = JSON.parse(event.slice('event: PUT\ndata: '.length)); } catch (_) { continue; }
        if (typeof sample?.key !== 'string' || !sample.key.startsWith(keyPrefix.slice(1)) ||
            typeof sample.value?.sent !== 'number') continue;
        const age = Date.now() - sample.value.sent;
        if (age > 12000 || age < -5000) continue;
        deliver(sample.key.slice(keyPrefix.length - 1), sample.value.payload);
      }
      if (buffer.length > 65536) throw new Error('Zenoh signaling event is too large.');
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(quiet);
  }
}

export function zenohGateway({rest, origins = [], tls} = {}) {
  const endpoint = loopbackREST(rest) + keyPrefix;
  async function publish(topic, payload, sent, signal) {
    const response = await fetch(endpoint + topic, {method:'PUT', redirect:'error',
      headers:{'Content-Type':'application/json'}, body:JSON.stringify({sent, payload}),
      signal:AbortSignal.any([signal, AbortSignal.timeout(3000)])});
    await response.body?.cancel();
    return response.ok;
  }

  async function subscribe({signal, deliver, setReady}) {
    while (!signal.aborted) {
      const attempt = new AbortController();
      const abort = () => attempt.abort();
      signal.addEventListener('abort', abort, {once:true});
      const timeout = setTimeout(() => attempt.abort(), 3000);
      try {
        const response = await fetch(endpoint + '*', {headers:{Accept:'text/event-stream'}, redirect:'error',
          signal:attempt.signal});
        clearTimeout(timeout);
        if (!response.ok || !response.headers.get('Content-Type')?.startsWith('text/event-stream')) {
          await response.body?.cancel();
          throw new Error('Zenoh signaling subscription failed.');
        }
        setReady(true);
        await readEvents(response.body, deliver, signal);
      } catch (_) {
        attempt.abort();
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
        setReady(false);
      }
      await wait(1200, undefined, {signal}).catch(quiet);
    }
  }

  return signalGateway({path:'/v1/zenoh', origins, publish, subscribe, tls});
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const {TTY_ZENOH_REST:rest, TTY_ZENOH_ORIGINS:allowed = '', TTY_ZENOH_PORT:port = '8080'} = process.env;
  const gateway = zenohGateway({rest, origins:allowed.split(',').map(value => value.trim()).filter(Boolean)});
  runSignalGateway(gateway, port);
}
