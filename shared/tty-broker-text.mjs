import {finalizeEvent, generateSecretKey, verifyEvent} from 'nostr-tools/pure';

const eventKind = 25081;
const textLimit = 100000;
const base64 = bytes => {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let text = '';
  for (let offset = 0; offset < bytes.length; offset += 0x4000) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 0x4000));
  }
  return btoa(text);
};
function decode(content, receive) {
  if (typeof content !== 'string' || content.length > textLimit) return;
  try {
    receive(typeof Uint8Array.fromBase64 === 'function' ? Uint8Array.fromBase64(content) :
      Uint8Array.from(atob(content), char => char.charCodeAt(0)));
  } catch (_) {}
}

export function textBroker(route, topic, receive, disconnected, signal) {
  const ws = route.type === 'stomp' ? new WebSocket(route.url, 'v12.stomp') : new WebSocket(route.url);
  ws.binaryType = 'arraybuffer';
  return new Promise((resolve, reject) => {
    let closed = false, ready = false;
    let stompInput = '', nextId = 3;
    const signingKey = route.type === 'nostr' ? generateSecretKey() : null;
    const published = new Set();
    const received = new Set();
    const timeout = setTimeout(fail, 4000);
    const sendJSON = value => send(JSON.stringify(value));
    const stomp = (command, headers = '', data = '') => send(command + '\n' + headers + '\n' + data + '\0');

    function send(value) {
      if (ws.readyState !== WebSocket.OPEN) throw new Error('TTY text broker disconnected.');
      if (ws.bufferedAmount + value.length > 1024 * 1024) throw new Error('TTY broker send queue is full.');
      ws.send(value);
    }
    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', fail);
      signingKey?.fill(0);
      ws.close();
    }
    function fail() {
      if (closed) return;
      close();
      reject(new Error('TTY text broker disconnected.'));
      disconnected();
    }
    function subscribed() {
      if (ready) return;
      ready = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', fail);
      resolve({publish, close});
    }
    function publish(name, packet) {
      const content = base64(packet);
      if (route.type === 'stomp') {
        stomp('SEND', 'destination:/topic/' + name + '\ncontent-type:text/plain\ncontent-length:' + content.length + '\n', content);
      } else if (route.type === 'centrifugo') {
        sendJSON({id:nextId++, publish:{channel:name, data:{b:content}}});
      } else if (packet[32] !== 2) {
        const event = finalizeEvent({kind:eventKind, created_at:Math.floor(Date.now() / 1000), tags:[['t', name]], content}, signingKey);
        if (published.size >= 128) throw new Error('Nostr publisher acknowledgments are delayed.');
        published.add(event.id);
        sendJSON(['EVENT', event]);
      }
    }

    function onStomp(text) {
      stompInput += text;
      if (stompInput.length > textLimit) { fail(); return; }
      let end;
      while ((end = stompInput.indexOf('\0')) !== -1) {
        const raw = stompInput.slice(0, end).replace(/^\s+/, '');
        stompInput = stompInput.slice(end + 1);
        const match = /^(\w+)(?:\r?\n)([\s\S]*?)\r?\n\r?\n([\s\S]*)$/.exec(raw);
        if (!match) continue;
        const [, command, headers, body] = match;
        const fields = Object.fromEntries(headers.split(/\r?\n/).map(line => {
          const colon = line.indexOf(':');
          return [line.slice(0, colon), line.slice(colon + 1)];
        }));
        if (command === 'CONNECTED') stomp('SUBSCRIBE', 'id:tty\ndestination:/topic/' + topic + '\nack:auto\nreceipt:tty\n');
        if (command === 'RECEIPT' && fields['receipt-id'] === 'tty') subscribed();
        if (command === 'ERROR') { fail(); return; }
        if (ready && command === 'MESSAGE' && fields.destination === '/topic/' + topic) decode(body, receive);
      }
    }
    function onCentrifugo(message) {
      if (!message || typeof message !== 'object' || Array.isArray(message)) return;
      if (message.error || message.push?.disconnect || message.push?.unsubscribe) { fail(); return; }
      if (!Object.keys(message).length) sendJSON({});
      if (message.id === 1 && message.connect) sendJSON({id:2, subscribe:{channel:topic}});
      if (message.id === 2 && message.subscribe) subscribed();
      if (ready && message.push?.channel === topic) decode(message.push.pub?.data?.b, receive);
    }
    function onNostr(message) {
      if (!Array.isArray(message)) return;
      const [kind, id, event] = message;
      if (kind === 'AUTH' || (kind === 'CLOSED' && id === 'tty')) { fail(); return; }
      if (kind === 'OK' && published.delete(id) && event !== true) { fail(); return; }
      if (kind === 'EOSE' && id === 'tty') subscribed();
      if (!ready || kind !== 'EVENT' || id !== 'tty' || event?.kind !== eventKind || received.has(event.id) ||
          !Number.isSafeInteger(event.created_at) || Math.abs(event.created_at - Date.now() / 1000) > 120 ||
          !Array.isArray(event.tags) || !event.tags.some(tag => Array.isArray(tag) && tag[0] === 't' && tag[1] === topic) ||
          typeof event.content !== 'string' || !verifyEvent(event)) return;
      received.add(event.id);
      if (received.size > 128) received.delete(received.values().next().value);
      decode(event.content, receive);
    }
    ws.addEventListener('open', () => {
      try {
        if (route.type === 'stomp') stomp('STOMP', 'accept-version:1.2\nhost:/\nheart-beat:0,0\n');
        else if (route.type === 'centrifugo') sendJSON({id:1, connect:{}});
        else sendJSON(['REQ', 'tty', {kinds:[eventKind], '#t':[topic], limit:1, since:Math.floor(Date.now() / 1000) - 5}]);
      } catch (_) { fail(); }
    });
    ws.addEventListener('message', ({data}) => {
      const text = data instanceof ArrayBuffer ? new TextDecoder().decode(data) : data;
      if (typeof text !== 'string' || text.length > textLimit) { fail(); return; }
      try {
        if (route.type === 'stomp') onStomp(text);
        else if (route.type === 'centrifugo') {
          for (const line of text.split('\n')) if (line) onCentrifugo(JSON.parse(line));
        } else onNostr(JSON.parse(text));
      } catch (_) { fail(); }
    });
    ws.addEventListener('error', fail);
    ws.addEventListener('close', fail);
    signal.addEventListener('abort', fail, {once:true});
    if (signal.aborted) fail();
  });
}
