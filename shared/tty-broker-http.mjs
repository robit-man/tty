const maxFrame = 65535 + 1;
const maxQueue = 1024 * 1024;

export async function httpBroker(route, topic, receive, disconnected, signal) {
  const controller = new AbortController();
  const [prefix, id] = topic.split('.out.');
  const url = route.url.replace(/\/$/, '') + '/v1/mesh/' + prefix + '/' + id;
  let closed = false, outbound = Promise.resolve(), queued = 0, longPoll = false;
  const close = () => {
    if (closed) return;
    closed = true;
    controller.abort();
  };
  const failed = () => { if (!closed) { close(); disconnected(); } };
  const request = async (method, body, stream = false) => {
    const signal = stream ? controller.signal : AbortSignal.any([controller.signal, AbortSignal.timeout(3500)]);
    while (true) {
      const response = await fetch(url, {method, body, redirect:'error', credentials:'omit', cache:'no-store',
        headers:{...(body ? {'Content-Type':'application/octet-stream'} : {}),
          ...(stream ? {Accept:'text/event-stream'} : method !== 'PUT' && longPoll ? {Prefer:'wait=2'} : {})}, signal});
      if (response.status === 200) return response;
      const retryAfter = Number(response.headers.get('Retry-After'));
      await response.body?.cancel();
      // An overflowing mailbox rejects this frame before it can be queued.
      if (method !== 'POST' || response.status !== 429) throw new Error('TTY HTTP broker refused the request.');
      await new Promise(resolve => setTimeout(resolve, Math.min(3500, Math.max(100, retryAfter * 1000 || 100))));
      signal.throwIfAborted();
    }
  };
  const read = async response => {
    const length = Number(response.headers.get('Content-Length'));
    if (!Number.isSafeInteger(length) || length > maxFrame || length < 0) {
      await response.body?.cancel();
      throw new Error('Invalid TTY HTTP response length.');
    }
    const reader = response.body?.getReader();
    if (!reader) return;
    const packet = new Uint8Array(length);
    let offset = 0;
    try {
      while (true) {
        const {value, done} = await reader.read();
        if (done) break;
        if (offset + value.length > length) throw new Error('Oversized TTY HTTP response.');
        packet.set(value, offset);
        offset += value.length;
      }
      if (offset !== length) throw new Error('Incomplete TTY HTTP response.');
      if (offset) receive(packet);
      return offset > 0;
    } finally {
      await reader.cancel();
    }
  };
  const events = async () => {
    const response = await request('GET', undefined, true);
    if (!response.headers.get('Content-Type')?.startsWith('text/event-stream')) {
      await response.body?.cancel();
      throw new Error('TTY HTTP broker does not provide an event stream.');
    }
    let text = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      let end;
      while ((end = text.indexOf('\n')) !== -1) {
        if (end > 2 * maxFrame) throw new Error('Oversized TTY event.');
        const event = text.slice(0, end);
        text = text.slice(end + 1);
        if (event.startsWith('data: ')) receive(Uint8Array.from(atob(event.slice(6)), char => char.charCodeAt(0)));
      }
      if (text.length > 2 * maxFrame) throw new Error('Oversized TTY event.');
    }
    failed();
  };
  const poll = async () => {
    let lastFrame = performance.now();
    while (!closed) {
      const started = performance.now();
      if (await read(await request('GET'))) lastFrame = performance.now();
      else if (!longPoll || performance.now() - started < 1000) {
        await new Promise(resolve => setTimeout(resolve, performance.now() - lastFrame < 2000 ? 50 : 300));
      }
    }
  };
  signal.addEventListener('abort', close, {once:true});
  try {
    signal.throwIfAborted();
    const registered = await request('PUT');
    longPoll = registered.headers.get('TTY-Mailbox-Long-Poll') === '1';
    await registered.body?.cancel();
    signal.throwIfAborted();
    void (route.type === 'sse' ? events() : poll()).catch(failed);
    return {close, publish(_name, packet) {
      queued += packet.length;
      if (queued > maxQueue) { failed(); return; }
      outbound = outbound.then(async () => {
        if (!closed) await (await request('POST', packet)).body?.cancel();
      }).catch(failed).finally(() => { queued -= packet.length; });
      return outbound;
    }};
  } finally {
    signal.removeEventListener('abort', close);
  }
}
