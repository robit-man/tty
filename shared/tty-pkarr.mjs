import {brokerRoutes} from './tty-broker.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal:true});
const alphabet = 'ybndrfg8ejkmcpqxot1uwisza345h769';
const label = encoder.encode('tty-pkarr-signing-v1');
const pkcs8 = Uint8Array.of(0x30,0x2e,0x02,0x01,0x00,0x30,0x05,0x06,0x03,0x2b,0x65,0x70,0x04,0x22,0x04,0x20);
const maxRecord = 1072;
const verified = new Map();

function concat(a, b) {
  const result = new Uint8Array(a.length + b.length);
  result.set(a);
  result.set(b, a.length);
  return result;
}

function fromURL(value) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='), char => char.charCodeAt(0));
}

function zbase32(bytes) {
  let result = '', bits = 0, value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    for (; bits >= 5; bits -= 5) result += alphabet[(value >>> (bits - 5)) & 31];
  }
  if (bits) result += alphabet[(value << (5 - bits)) & 31];
  return result;
}

export async function directoryIdentity(token) {
  const hmac = await crypto.subtle.importKey('raw', fromURL(token), {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
  const seed = new Uint8Array(await crypto.subtle.sign('HMAC', hmac, label));
  const signing = await crypto.subtle.importKey('pkcs8', concat(pkcs8, seed), 'Ed25519', true, ['sign']);
  seed.fill(0);
  const {x} = await crypto.subtle.exportKey('jwk', signing);
  const data = fromURL(x);
  return {name:zbase32(data), key:await crypto.subtle.importKey('raw', data, 'Ed25519', false, ['verify'])};
}

function https(value, protocols) {
  if (typeof value !== 'string' || value.length > 2048 || /[?#\s]/.test(value)) throw new Error('Invalid TTY directory URL.');
  const url = new URL(value);
  if (!protocols.includes(url.protocol) || url.username || url.password || url.port === '0') throw new Error('TTY directory requires TLS.');
  return url;
}

export function directoryConfig(config) {
  if (config == null) return null;
  if (!Array.isArray(config.relays) || config.relays.length > 4 || !Array.isArray(config.allowOrigins) ||
      config.allowOrigins.length > 24) throw new Error('Invalid TTY directory configuration.');
  return {
    relays:[...new Set(config.relays.map(url => https(url, ['https:']).href))],
    allowOrigins:new Set(config.allowOrigins.map(url => https(url, ['https:', 'wss:']).origin))
  };
}

export async function verifyRoutes(packet, directory, allowOrigins, now = Date.now()) {
  if (packet.length < 110 || packet.length > maxRecord) throw new Error('Invalid TTY directory record size.');
  const sequence = new DataView(packet.buffer, packet.byteOffset, packet.byteLength).getBigUint64(64);
  if (sequence > BigInt(Math.trunc(now + 30000)) * 1000n || sequence < BigInt(Math.trunc(now - 240000)) * 1000n) {
    throw new Error('Expired or future TTY directory sequence.');
  }
  const dns = packet.subarray(72);
  const encoded = concat(encoder.encode('3:seqi' + sequence + 'e1:v' + dns.length + ':'), dns);
  if (!await crypto.subtle.verify('Ed25519', directory.key, packet.subarray(0, 64), encoded)) {
    throw new Error('Invalid TTY directory signature.');
  }
  const view = new DataView(dns.buffer, dns.byteOffset, dns.byteLength);
  const name = encoder.encode(directory.name);
  const offset = 12 + 6 + name.length + 1;
  if (dns.length < offset + 10 || view.getUint16(4) !== 0 || view.getUint16(6) !== 1 ||
      view.getUint16(8) !== 0 || view.getUint16(10) !== 0 || dns[12] !== 4 || decoder.decode(dns.subarray(13, 17)) !== '_tty' ||
      dns[17] !== name.length || decoder.decode(dns.subarray(18, 18 + name.length)) !== directory.name ||
      dns[offset - 1] !== 0 || view.getUint16(offset) !== 16 || view.getUint16(offset + 2) !== 1 ||
      view.getUint16(offset + 8) !== dns.length - offset - 10) throw new Error('Invalid TTY directory DNS packet.');
  let manifest = new Uint8Array();
  for (let pos = offset + 10; pos < dns.length;) {
    const size = dns[pos++];
    if (pos + size > dns.length) throw new Error('Invalid TTY directory TXT record.');
    manifest = concat(manifest, dns.subarray(pos, pos += size));
  }
  const data = JSON.parse(decoder.decode(manifest));
  if (data.v !== 1 || !Number.isSafeInteger(data.exp) || data.exp * 1000 <= now || data.exp * 1000 > now + 240000) {
    throw new Error('Expired or invalid TTY directory manifest.');
  }
  const routes = brokerRoutes(data.routes).filter(route => allowOrigins.has(new URL(route.url).origin));
  return {sequence, expires:data.exp * 1000, routes};
}

async function fetchRecord(relay, directory, signal, allowOrigins) {
  const response = await fetch(relay.replace(/\/$/, '') + '/' + directory.name, {redirect:'error', credentials:'omit',
    signal:AbortSignal.any([signal, AbortSignal.timeout(3500)])});
  if (!response.ok || !response.body) throw new Error('TTY directory unavailable.');
  const reader = response.body.getReader();
  let packet = new Uint8Array();
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (packet.length + value.length > maxRecord) throw new Error('Oversized TTY directory record.');
      packet = concat(packet, value);
    }
  } finally { await reader.cancel(); }
  return await verifyRoutes(packet, directory, allowOrigins);
}

export async function discoverRoutes(config, token, signal) {
  if (!config?.relays.length || !config.allowOrigins.size) return [];
  const directory = await directoryIdentity(token);
  const candidates = await Promise.allSettled(config.relays.map(relay =>
    fetchRecord(relay, directory, signal, config.allowOrigins)));
  signal.throwIfAborted();
  const cached = verified.get(directory.name);
  const current = candidates.reduce((latest, entry) =>
    entry.status === 'fulfilled' && (!latest || entry.value.sequence > latest.sequence) ? entry.value : latest, cached);
  if (!current) return [];
  if (verified.size >= 64 && !cached) verified.delete(verified.keys().next().value);
  verified.set(directory.name, current);
  return current.expires > Date.now() ? current.routes : [];
}
