const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal:true});
const lifetime = 120000;
const maxPending = 64;
const maxFrame = 2400;
const quiet = () => {};
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const base64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const invitationId = /^[a-f0-9]{32}$/;

async function openChannel(open, key, owner, signal) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid browser peer key.');
  const bytes = Uint8Array.from(key.match(/../g), pair => parseInt(pair, 16));
  const secret = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveBits', 'deriveKey']);
  bytes.fill(0);
  const params = purpose => ({name:'HKDF', hash:'SHA-256', salt:encoder.encode('tty-browser-peer-v1'), info:encoder.encode(purpose)});
  const algorithm = {name:'AES-GCM', length:256};
  const [routing, sendKey, receiveKey] = await Promise.all([
    crypto.subtle.deriveBits(params('routing'), secret, 384),
    crypto.subtle.deriveKey(params(owner ? 'answer' : 'request'), secret, algorithm, false, ['encrypt']),
    crypto.subtle.deriveKey(params(owner ? 'request' : 'answer'), secret, algorithm, false, ['decrypt'])
  ]);
  const material = new Uint8Array(routing);
  const room = base64(material.subarray(0, 16));
  const hostKey = base64(material.subarray(16));
  material.fill(0);
  signal.throwIfAborted();
  const socket = await open({room, hostKey}, owner, AbortSignal.any([signal, AbortSignal.timeout(12000)]));
  const prefix = 'robit.tty.browser.v1.' + room;
  const topic = id => id ? prefix + '.down.' + id : prefix + '.join';
  const cipher = (iv, name) => ({name:'AES-GCM', iv, additionalData:encoder.encode(name)});
  let authenticating = 0;
  return {
    close:() => socket.close(), closed:() => socket.closed(), flush:() => socket.flush(),
    listen(id, callback) {
      const name = topic(id);
      socket.subscribe(name, {callback:(_error, {data, carrier}) => {
        if (signal.aborted || data.byteLength < 29 || data.byteLength > maxFrame || authenticating >= 16) return;
        authenticating++;
        void crypto.subtle.decrypt(cipher(data.subarray(0, 12), name), receiveKey, data.subarray(12))
          .then(bytes => {
            const message = JSON.parse(decoder.decode(bytes));
            const now = Date.now();
            if (!signal.aborted && typeof message?.id === 'string' && invitationId.test(message.id) && (!id || id === message.id) &&
                Number.isSafeInteger(message.expires) && message.expires > now && message.expires <= now + lifetime + 5000) {
              callback(message, carrier);
            }
          }).catch(quiet).finally(() => authenticating--);
      }});
    },
    async frame(id, message) {
      const name = topic(id);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const body = await crypto.subtle.encrypt(cipher(iv, name), sendKey, encoder.encode(JSON.stringify(message)));
      const frame = new Uint8Array(iv.length + body.byteLength);
      frame.set(iv);
      frame.set(new Uint8Array(body), iv.length);
      return carrier => socket.publish(name, frame, carrier);
    }
  };
}

export async function serveBrowserPeer(open, key, signal, onMessage) {
  const channel = await openChannel(open, key, true, signal);
  const requests = new Map();
  let pending;
  function reply(record, state, invite) {
    pending = pending === record ? undefined : pending;
    record.answer = channel.frame(record.id, {id:record.id, expires:record.expires, state, invite});
    return record.answer.then(send => Promise.any([...record.carriers.values()].map(send)));
  }
  channel.listen(null, (message, carrier) => {
    const now = Date.now();
    for (const [id, record] of requests) if (record.expires <= now) requests.delete(id);
    if (pending?.expires <= now) pending = undefined;
    const existing = requests.get(message.id);
    if (message.type === 'cancel') {
      if (!existing && requests.size < maxPending) requests.set(message.id, {...message, cancelled:true});
      if (!existing || existing.expires !== message.expires || existing.cancelled) return;
      existing.cancelled = true;
      pending = pending === existing ? undefined : pending;
      onMessage({type:'cancel', id:message.id});
      return;
    }
    if (message.type !== 'request') return;
    if (existing) {
      if (existing.cancelled || existing.expires !== message.expires) return;
      existing.carriers.set(carrier.slot, carrier);
      if (existing.answer) void existing.answer.then(send => send(carrier)).catch(quiet);
      return;
    }
    if (requests.size >= maxPending) return;
    const record = {...message, carriers:new Map([[carrier.slot, carrier]])};
    requests.set(message.id, record);
    if (pending) {
      void reply(record, 'busy').catch(quiet);
      return;
    }
    pending = record;
    onMessage({type:'request', client:'browser', id:message.id, expires:message.expires});
  });
  return {
    close:channel.close, closed:channel.closed,
    async answer(message, invite) {
      const record = requests.get(message.id);
      if (!record || record !== pending || record.expires <= Date.now() || record.cancelled || signal.aborted) return false;
      try {
        await reply(record, invite ? 'ready' : 'declined', invite);
        return true;
      } catch (_) {
        return false;
      }
    }
  };
}

export async function requestBrowserInvite(open, key, signal) {
  const deadline = AbortSignal.timeout(lifetime);
  const opening = AbortSignal.any([signal, deadline]);
  const expires = Date.now() + lifetime;
  const channel = await openChannel(open, key, false, opening);
  const id = hex(crypto.getRandomValues(new Uint8Array(16)));
  let timer;
  let attempt;
  const abort = () => attempt.resolve({state:'expired'});
  try {
    attempt = Promise.withResolvers();
    channel.listen(id, message => {
      if (message.expires === expires && ['ready', 'declined', 'busy'].includes(message.state)) attempt.resolve(message);
    });
    const send = await channel.frame(null, {type:'request', id, expires});
    if (opening.aborted) return {state:'expired'};
    opening.addEventListener('abort', abort, {once:true});
    // Core NATS does not retain requests for listeners that arrive later.
    timer = setInterval(() => { void send().catch(quiet); }, 2500);
    void send().catch(quiet);
    const reply = await Promise.race([attempt.promise, channel.closed().then(() => ({state:'offline'}))]);
    return reply;
  } finally {
    clearInterval(timer);
    opening.removeEventListener('abort', abort);
    if (signal.aborted && Date.now() < expires) {
      const sendCancel = async () => {
        const send = await channel.frame(null, {type:'cancel', id, expires});
        await send();
        await channel.flush();
      };
      await Promise.race([sendCancel().catch(quiet), new Promise(resolve => setTimeout(resolve, 500))]);
    }
    void channel.close().catch(quiet);
  }
}
