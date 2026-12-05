import {createServer} from 'node:http';
import {createServer as createSecureServer} from 'node:https';
import {pathToFileURL} from 'node:url';

const pathPattern = /^\/v1\/mesh\/(tty\.(esp|host)\.v1\.[a-f0-9]{64})\/(node|[a-f0-9]{32})$/;
const clientId = /^[a-f0-9]{32}$/;
const retention = 90000;

export function meshMailbox({origin = '*', tls} = {}) {
  const topics = new Map();
  let allocated = 0;

  function dispose(mailbox) {
    for (const packet of mailbox.queue) allocated -= packet.length;
    mailbox.queue.length = 0;
    mailbox.stream?.end();
  }
  function sweep() {
    const now = Date.now();
    for (const [name, topic] of topics) {
      for (const [id, mailbox] of topic) {
        if (mailbox.expires < now && !mailbox.stream) {
          dispose(mailbox);
          topic.delete(id);
        }
      }
      if (!topic.size) topics.delete(name);
    }
  }
  const timer = setInterval(() => {
    sweep();
    for (const topic of topics.values()) {
      for (const entry of topic.values()) {
        if (entry.stream && !entry.stream.write(': keepalive\n\n')) entry.stream.destroy();
      }
    }
  }, 15000);
  timer.unref();

  function deliver(mailbox, packet) {
    if (mailbox.stream) {
      if (mailbox.stream.destroyed || mailbox.stream.writableNeedDrain) return false;
      mailbox.stream.write('data: ' + packet.toString('base64') + '\n\n');
      return true;
    }
    if (mailbox.queue.length >= 32 || allocated + packet.length > 8 * 1024 * 1024) return false;
    mailbox.queue.push(packet);
    allocated += packet.length;
    return true;
  }

  const handle = async (request, response) => {
    const headers = {'Cache-Control':'no-store', 'Access-Control-Allow-Origin':origin};
    function reply(status, data = Buffer.alloc(0)) {
      response.writeHead(status, {...headers, 'Content-Length':data.length, 'Content-Type':'application/octet-stream'}).end(data);
    }
    try {
      const match = pathPattern.exec(request.url);
      if (!match) { reply(404); return; }
      if (request.method === 'OPTIONS') {
        response.writeHead(204, {...headers, 'Access-Control-Allow-Methods':'GET, PUT, POST, OPTIONS',
          'Access-Control-Allow-Headers':'Content-Type'}).end();
        return;
      }
      if (!['GET', 'PUT', 'POST'].includes(request.method)) { reply(405); return; }
      const [, name, profile, id] = match;
      const max = (profile === 'esp' ? 2064 : 65535) + 33;
      let topic = topics.get(name);
      if (request.method === 'PUT') {
        if (!topic) {
          if (topics.size >= 128) { reply(429); return; }
          topic = new Map();
          topics.set(name, topic);
        }
        if (!topic.has(id)) {
          if (topic.size >= 33) { reply(429); return; }
          topic.set(id, {expires:Date.now() + retention, queue:[]});
        }
      }
      const mailbox = topic?.get(id);
      if (!mailbox) { reply(404); return; }
      mailbox.expires = Date.now() + retention;
      if (request.method === 'PUT') { reply(200); return; }
      if (request.method === 'GET') {
        if (id !== 'node' && request.headers.accept === 'text/event-stream') {
          if (mailbox.stream) { reply(409); return; }
          response.writeHead(200, {...headers, 'Content-Type':'text/event-stream', 'X-Accel-Buffering':'no'});
          response.flushHeaders();
          mailbox.stream = response;
          response.once('close', () => {
            if (mailbox.stream === response) delete mailbox.stream;
            mailbox.expires = Date.now() + retention;
          });
          while (mailbox.queue.length && !response.destroyed) {
            const packet = mailbox.queue.shift();
            allocated -= packet.length;
            deliver(mailbox, packet);
          }
          return;
        }
        if (mailbox.stream) { reply(409); return; }
        const packet = mailbox.queue.shift();
        if (packet) allocated -= packet.length;
        reply(200, packet);
        return;
      }
      const length = Number(request.headers['content-length']);
      if (!Number.isInteger(length) || length < 33 || length > max) { reply(413); return; }
      let size = 0;
      const chunks = [];
      for await (const part of request) {
        size += part.length;
        if (size > length) { reply(413); return; }
        chunks.push(part);
      }
      if (size !== length) { reply(400); return; }
      const packet = Buffer.concat(chunks);
      const target = packet.subarray(0, 32).toString('latin1');
      if (!clientId.test(target) || (id !== 'node' && target !== id) ||
          (packet[32] === 1 ? size < 50 : packet[32] !== 2 || size !== 33)) { reply(400); return; }
      const recipient = topic.get(id === 'node' ? target : 'node');
      if (!recipient) { reply(404); return; }
      reply(deliver(recipient, id === 'node' ? packet.subarray(32) : packet) ? 200 : 429);
    } catch (_) {
      if (!response.headersSent) reply(400);
      else response.destroy();
    }
  };
  const server = tls ? createSecureServer(tls, handle) : createServer(handle);
  server.requestTimeout = 5000;
  server.headersTimeout = 4000;
  server.maxConnections = 128;
  server.on('close', () => clearInterval(timer));
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = Number(process.env.TTY_MAILBOX_PORT || 8080);
  meshMailbox({origin:process.env.TTY_MAILBOX_ORIGIN}).listen(port, '127.0.0.1');
}
