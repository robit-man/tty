// Noise rev. 34 NNpsk0, X25519/AES-GCM/SHA-256. Only empty handshake payloads.
const protocol = new TextEncoder().encode('Noise_NNpsk0_25519_AESGCM_SHA256');
const prologue = new TextEncoder().encode('tty-websocket-v2');
const empty = new Uint8Array();
const maxPayload = 65535 - 17;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});
const join = (a, b) => {
  const result = new Uint8Array(a.length + b.length);
  result.set(a);
  result.set(b, a.length);
  return result;
};
const mixHash = async (hash, data) => new Uint8Array(await crypto.subtle.digest('SHA-256', join(hash, data)));
const importCipher = (raw, usage) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [usage]);

async function hkdf(chain, material, count) {
  // RFC 5869 with empty info. Web Crypto HMAC also accepts Noise Split's empty IKM.
  const hmac = raw => crypto.subtle.importKey('raw', raw, {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const prk = await crypto.subtle.sign('HMAC', await hmac(chain), material);
  const key = await hmac(prk);
  const output = [];
  let previous = empty;
  for (let index = 1; index <= count; index++) {
    previous = new Uint8Array(await crypto.subtle.sign('HMAC', key, join(previous, Uint8Array.of(index))));
    output.push(previous);
  }
  return output;
}

function cipher(sequence = 0, additionalData = empty) {
  const iv = new Uint8Array(12);
  if (sequence >= 2 ** 32) throw new Error('Noise record limit reached');
  new DataView(iv.buffer).setUint32(8, sequence);
  return {name: 'AES-GCM', iv, additionalData};
}

async function initiate(secret) {
  const psk = Uint8Array.from(atob(secret.replace(/-/g, '+').replace(/_/g, '/') + '='), char => char.charCodeAt(0));
  const initial = new Uint8Array(32);
  initial.set(protocol);
  let hash = await mixHash(initial, prologue);
  let [chain, pskHash] = await hkdf(initial, psk, 3);
  hash = await mixHash(hash, pskHash);
  const ephemeral = await crypto.subtle.generateKey('X25519', false, ['deriveBits']);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
  hash = await mixHash(hash, publicKey);
  let key;
  [chain, key] = await hkdf(chain, publicKey, 2);
  const tag = new Uint8Array(await crypto.subtle.encrypt(cipher(0, hash), await importCipher(key, 'encrypt'), empty));
  hash = await mixHash(hash, tag);

  return {
    message: join(publicKey, tag),
    async finish(frame) {
      if (!(frame instanceof ArrayBuffer) || frame.byteLength !== 48) throw new Error('Invalid Noise reply');
      const reply = new Uint8Array(frame);
      const peerKey = reply.subarray(0, 32);
      hash = await mixHash(hash, peerKey);
      [chain] = await hkdf(chain, peerKey, 2);
      const publicPeer = await crypto.subtle.importKey('raw', peerKey, 'X25519', false, []);
      const shared = await crypto.subtle.deriveBits({name: 'X25519', public: publicPeer}, ephemeral.privateKey, 256);
      [chain, key] = await hkdf(chain, shared, 2);
      await crypto.subtle.decrypt(cipher(0, hash), await importCipher(key, 'decrypt'), reply.subarray(32));
      const [outgoing, incoming] = await hkdf(chain, empty, 2);
      return Promise.all([importCipher(outgoing, 'encrypt'), importCipher(incoming, 'decrypt')]);
    }
  };
}

export class NoiseSocket {
  constructor(host, secret, desktop = false, wire = null, network = null) {
    if (!wire && network?.privacy) throw new Error('Privacy mode requires a TTY Relay key.');
    if (!crypto.subtle) throw new Error('Open TTY on HTTPS to use encrypted terminals.');
    this.receiving = Promise.resolve();
    this.sending = Promise.resolve();
    this.readSequence = 0;
    this.writeSequence = 0;
    this.queued = 0;
    this.pendingSend = 0;
    this.route = wire?.route || (host.startsWith('relay.') ? 'TTY Relay' : 'Cloudflare Tunnel');
    this.carrier = wire?.carrier || this.route;
    if (wire) {
      this.bind(wire, secret);
    } else {
      this.bind(new WebSocket('wss://' + host + (desktop ? '/ws/desktop' : '/ws/v2')), secret);
      this.stopPrivacy = network?.watchPrivacy(enabled => {
        if (enabled) this.fail('Privacy mode closed the direct tunnel. Connect using a Relay key.');
      });
    }
  }

  bind(wire, secret) {
    this.wire = wire;
    wire.binaryType = 'arraybuffer';
    const onOpen = async () => {
      try {
        this.handshake = await initiate(secret);
        secret = '';
        if (!this.closing && this.wire.readyState === WebSocket.OPEN) this.wire.send(this.handshake.message);
      } catch (_) {
        this.fail('This browser could not start an encrypted connection. Try updating your browser.');
      }
    };
    if (wire.readyState === WebSocket.OPEN) queueMicrotask(onOpen);
    else wire.addEventListener('open', onOpen, {once:true});
    wire.addEventListener('message', ({data}) => {
      this.queued += data.byteLength || data.length || 0;
      if (this.queued > 16 * 1024 * 1024) {
        this.fail('The terminal sent data faster than this browser could process it.');
        return;
      }
      this.receiving = this.receiving.then(async () => {
        if (this.closing) return;
        if (!this.incoming) {
          [this.outgoing, this.incoming] = await this.handshake.finish(data);
          this.handshake = null;
          if (!this.closing) this.onopen?.();
          return;
        }
        if (!(data instanceof ArrayBuffer) || data.byteLength < 17 || data.byteLength > (wire.frameLimit || 65535)) {
          throw new Error('Invalid Noise frame');
        }
        const body = new Uint8Array(await crypto.subtle.decrypt(cipher(this.readSequence++), this.incoming, data));
        if (body[0] !== 0 && body[0] !== 1) throw new Error('Invalid Noise message type');
        if (!this.closing) await this.onmessage?.({data: body[0] === 0 ? decoder.decode(body.subarray(1)) : body.buffer.slice(1)});
      }).catch(() => {
        this.fail(this.incoming ? 'The encrypted terminal connection was interrupted.'
          : 'Couldn’t verify the encrypted terminal connection. Check the relay key.');
      }).finally(() => { this.queued -= data.byteLength || data.length || 0; });
    });
    wire.addEventListener('error', () => this.onerror?.());
    wire.addEventListener('close', async () => {
      this.stopPrivacy?.();
      await this.receiving;
      this.onclose?.({secureError: this.secureError});
    }, {once:true});
  }

  get readyState() {
    if (this.closing || this.wire?.readyState >= WebSocket.CLOSING) return WebSocket.CLOSING;
    return this.incoming ? WebSocket.OPEN : WebSocket.CONNECTING;
  }

  get sendPayloadLimit() {
    return (this.wire.sendFrameLimit ?? this.wire.frameLimit ?? maxPayload + 17) - 17;
  }

  send(message) {
    if (this.readyState !== WebSocket.OPEN) return;
    const text = typeof message === 'string';
    const bytes = text ? encoder.encode(message) : message;
    this.pendingSend += bytes.length;
    if (this.pendingSend > 16 * 1024 * 1024) {
      this.fail('The terminal connection could not keep up with outgoing data.');
      return;
    }
    this.sending = this.sending.then(async () => {
      const size = text ? this.sendPayloadLimit : Math.min(this.sendPayloadLimit,
        (this.wire.preferredFrameLimit ?? 65535) - 17);
      if (text && bytes.length > size) throw new Error('Oversized Noise control message');
      for (let start = 0; start < Math.max(1, bytes.length); start += size) {
        if (this.wire.readyState !== WebSocket.OPEN) return;
        const body = join(Uint8Array.of(text ? 0 : 1), bytes.subarray(start, start + size));
        const frame = await crypto.subtle.encrypt(cipher(this.writeSequence++), this.outgoing, body);
        if (this.wire.bufferedAmount > 16 * 1024 * 1024) throw new Error('WebSocket send queue is full');
        if (this.wire.readyState === WebSocket.OPEN) await this.wire.send(frame);
      }
    }).catch(() => this.fail('The encrypted terminal connection was interrupted.'))
      .finally(() => { this.pendingSend -= bytes.length; });
    return this.sending;
  }

  close(code = 1000) {
    if (this.closing) return;
    this.stopPrivacy?.();
    this.closing = true;
    if (!this.outgoing) this.wire?.close(code);
    else this.sending.finally(() => this.wire.close(code));
  }

  fail(message) {
    this.stopPrivacy?.();
    this.secureError = message;
    this.closing = true;
    this.wire.close(4002);
  }
}
export class RacingSocket {
  constructor(host, secret, desktop, network, activeCarrier, hostOnly = Boolean(activeCarrier), independent = false, preference) {
    this.controller = new AbortController();
    this.candidates = new Set();
    this.queue = [];
    this.running = 0;
    const bulk = ['files', 'files-retry', 'bulk', 'bulk-retry'].includes(preference);
    this.concurrency = bulk ? 2 : independent || preference === 'desktop' ? 3 : 8;
    this.activeCarrier = independent ? undefined : activeCarrier;
    this.preference = preference;
    this.stopPrivacy = network.watchPrivacy?.(enabled => {
      if (!enabled || this.closed || (this.winner && !['WebRTC','NKN','Cloudflare Tunnel'].includes(this.winner.carrier))) return;
      const winner = this.winner;
      this.closed = true;
      this.stopPrivacy?.();
      this.cancelOthers();
      if (winner) winner.fail('Privacy mode switched to broker relays.');
      else this.onclose?.({secureError:'Privacy mode switched to broker relays.'});
    });
    const excluded = independent ? activeCarrier : undefined;
    const eligible = open => !excluded || open.carrier !== excluded;
    const opens = network.browserRoutes(secret, hostOnly).filter(eligible);
    if (bulk || preference === 'desktop') {
      const rank = open => open.cooldown ? 5 : ['NATS', 'WebSocket relay', 'TTY Relay'].includes(open.carrier) ? 0
        : open.carrier === 'WebRTC' ? 2 : open.carrier === 'HTTPS' ? 3 : 1;
      opens.sort((a, b) => rank(a) - rank(b));
    }
    const legacy = network.relay && excluded !== 'TTY Relay';
    this.pending = (legacy ? 1 : 0) + opens.length + (network.discover ? 1 : 0);
    this.timer = setTimeout(() => this.fail(), 18000);
    const signal = this.controller.signal;
    const start = async open => {
      let wire;
      try {
        const candidate = await open();
        wire = candidate.wire;
        signal.throwIfAborted();
        if (excluded && (wire.carrier || wire.route) === excluded) throw new Error('Carrier already in use.');
        if (wire.readyState >= WebSocket.CLOSING) throw new Error('TTY route disconnected.');
        this.add(new NoiseSocket(host, secret, desktop, wire));
      } catch (_) {
        wire?.close();
        this.rejected();
      }
    };
    const queue = open => {
      this.queue.push(() => start(async () => ({wire:await open(signal)})));
      this.advance();
    };
    if (legacy) {
      const address = network.capabilityToken(host.slice(6)) === secret ? undefined : host.slice(6);
      queue(signal => network.openRelay('wss://tty.pointblankllc.com', secret, signal, address));
    }
    for (const open of opens) queue(open);
    if (network.discover) void network.discover(secret, signal, hostOnly).then(discovered => {
      if (signal.aborted) return;
      const available = discovered.filter(eligible);
      this.pending += available.length;
      for (const open of available) queue(open);
    }).catch(() => {}).finally(() => this.rejected(false));
    if (!this.pending) queueMicrotask(() => this.fail());
  }

  add(socket) {
    this.candidates.add(socket);
    const timeout = setTimeout(() => { if (this.winner !== socket) socket.close(); },
      socket.carrier === 'WebRTC' ? 12000 : socket.carrier === 'NKN' ? 10000 : 6000);
    socket.onclose = event => {
      clearTimeout(timeout);
      this.candidates.delete(socket);
      if (this.fallback === socket) {
        clearTimeout(this.fallbackTimer);
        this.fallback = null;
      }
      if (this.winner === socket) {
        this.closed = true;
        this.stopPrivacy?.();
        this.onclose?.(event);
      } else {
        if (!this.closed && !this.winner && !socket.incoming) socket.wire?.failed?.();
        this.rejected();
      }
    };
    socket.onopen = () => {
      if (this.winner || this.closed) return;
      clearTimeout(timeout);
      if (this.priority(socket) === 3 || this.pending === 1) {
        this.choose(socket);
      } else if (!this.fallback) {
        // Give bulk traffic a short chance to find independent capacity.
        this.fallback = socket;
        this.fallbackTimer = setTimeout(() => {
          if (this.fallback) this.choose(this.fallback);
        }, 750);
      } else if (this.priority(socket) > this.priority(this.fallback)) {
        const slower = this.fallback;
        this.fallback = socket;
        slower.close();
      } else {
        socket.close();
      }
    };
  }

  priority(socket) {
    if (this.preference === 'desktop') {
      if (socket.carrier === this.activeCarrier) return 1;
      return ['WebRTC', 'NATS', 'WebSocket relay', 'TTY Relay'].includes(socket.carrier) ? 3 : 2;
    }
    if (['files', 'files-retry', 'bulk', 'bulk-retry'].includes(this.preference)) {
      if (this.preference.endsWith('-retry') && socket.carrier === this.activeCarrier) return 1;
      if (['WebRTC', 'NATS', 'WebSocket relay', 'TTY Relay'].includes(socket.carrier)) return 3;
      return socket.carrier === 'HTTPS' ? 1 : 2;
    }
    if (!this.activeCarrier) return 3;
    if (socket.carrier === 'HTTPS') return 1;
    return socket.carrier === this.activeCarrier ? 2 : 3;
  }

  choose(socket) {
    if (this.winner || this.closed || socket.readyState !== WebSocket.OPEN) return;
    this.winner = socket;
    this.route = socket.route;
    this.carrier = socket.carrier;
    socket.wire?.authenticated?.();
    this.cancelOthers();
    socket.onmessage = event => this.onmessage?.(event);
    socket.onerror = event => this.onerror?.(event);
    this.onopen?.();
  }

  advance() {
    while (!this.controller.signal.aborted && this.running < this.concurrency && this.queue.length) {
      this.running++;
      void this.queue.shift()();
    }
  }

  rejected(running = true) {
    if (running) this.running--;
    this.pending--;
    if (this.pending === 1 && this.fallback && !this.winner) this.choose(this.fallback);
    else if (this.pending === 0 && !this.winner) this.fail();
    else this.advance();
  }

  cancelOthers() {
    clearTimeout(this.timer);
    clearTimeout(this.fallbackTimer);
    this.fallback = null;
    this.controller.abort();
    this.queue.length = 0;
    for (const socket of this.candidates) if (socket !== this.winner) socket.close();
  }

  get readyState() {
    return this.closed ? WebSocket.CLOSED : this.winner?.readyState ?? WebSocket.CONNECTING;
  }

  send(data) {
    return this.winner?.send(data);
  }

  get sendPayloadLimit() {
    return this.winner?.sendPayloadLimit;
  }

  get flush() {
    return this.winner?.wire.flush;
  }

  close(code) {
    if (this.closed) return;
    this.stopPrivacy?.();
    this.closed = true;
    this.cancelOthers();
    this.winner?.close(code);
  }

  fail() {
    if (this.closed) return;
    this.close();
    this.onclose?.({secureError:'Couldn’t authenticate the machine over an available TTY route.'});
  }
}
