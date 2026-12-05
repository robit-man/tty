import {createHash, createPublicKey, verify} from 'node:crypto';
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';
import DHT from 'bittorrent-dht';
import {verifyRoutes} from '../shared/tty-pkarr.mjs';

const alphabet = 'ybndrfg8ejkmcpqxot1uwisza345h769';
const namePattern = new RegExp('^[' + alphabet + ']{52}$');
const ed25519 = Buffer.from('302a300506032b6570032100', 'hex');
const packetType = 'application/pkarr.org/relays#payload';
const maxValueLength = 999;

function decodeName(name) {
  if (!namePattern.test(name)) return null;
  const result = Buffer.alloc(32);
  let value = 0, bits = 0, offset = 0;
  for (const char of name) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) result[offset++] = value >>> (bits -= 8);
  }
  return (value & ((1 << bits) - 1)) === 0 ? result : null;
}

export function verifyMutable(signature, message, key) {
  if (signature?.length !== 64 || key?.length !== 32) return false;
  const publicKey = createPublicKey({key:Buffer.concat([ed25519, key]), format:'der', type:'spki'});
  return verify(null, message, publicKey, signature);
}

export function pkarrRelay({dht = new DHT({verify:verifyMutable}), publishers = [], clock = Date.now} = {}) {
  const approved = new Set(publishers);
  if ([...approved].some(name => !decodeName(name))) throw new Error('Invalid Pkarr publisher name');
  let active = 0;

  async function validate(packet, name, key) {
    const publicKey = await crypto.subtle.importKey('raw', key, 'Ed25519', false, ['verify']);
    await verifyRoutes(packet, {name, key:publicKey}, new Set(), clock());
  }

  const server = createServer({requestTimeout:8000, headersTimeout:5000, connectionsCheckingInterval:1000}, async (req, res) => {
    const reply = (status, body = Buffer.alloc(0)) => res.writeHead(status, {
      'Content-Type':packetType, 'Content-Length':body.length, 'Cache-Control':'no-store',
      'Access-Control-Allow-Origin':'*'
    }).end(body);
    const name = req.url.slice(1), key = decodeName(name);
    if (!key) { reply(404); return; }
    if (req.method !== 'GET' && req.method !== 'PUT') { reply(405); return; }
    if (req.method === 'PUT' && !approved.has(name)) { reply(403); return; }
    if (active >= 32) { reply(429); return; }
    active++;
    try {
      if (req.method === 'PUT') {
        const chunks = [];
        let length = 0;
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 72 + maxValueLength) { reply(413); return; }
          chunks.push(chunk);
        }
        const packet = Buffer.concat(chunks);
        try { await validate(packet, name, key); }
        catch (_) { reply(400); return; }
        const seq = Number(packet.readBigUInt64BE(64));
        const accepted = await new Promise((resolve, reject) => {
          dht.put({v:packet.subarray(72), seq, k:key, sig:packet.subarray(0, 64)}, (err, _target, stored) => {
            if (err) reject(err);
            else resolve(stored);
          });
        });
        reply(accepted > 0 ? 204 : 503);
      } else {
        const target = createHash('sha1').update(key).digest();
        const item = await new Promise((resolve, reject) => dht.get(target, {cache:false}, (err, record) => {
          if (err) reject(err);
          else resolve(record);
        }));
        if (!item?.k?.equals(key) || item.sig?.length !== 64 || !Number.isSafeInteger(item.seq) ||
            item.seq < 0 || !Buffer.isBuffer(item.v) || item.v.length > maxValueLength) { reply(404); return; }
        const sequence = Buffer.alloc(8);
        sequence.writeBigUInt64BE(BigInt(item.seq));
        const packet = Buffer.concat([item.sig, sequence, item.v]);
        try { await validate(packet, name, key); }
        catch (_) { reply(404); return; }
        reply(200, packet);
      }
    } catch (_) {
      if (!res.headersSent && !res.destroyed) reply(503);
    } finally {
      active--;
    }
  });
  dht.on('error', error => server.emit('error', error));
  server.once('close', () => dht.destroy());
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = Number(process.env.TTY_PKARR_PORT || 8080);
  const publishers = process.env.TTY_PKARR_PUBLISHERS?.split(',').map(value => value.trim()).filter(Boolean);
  pkarrRelay({publishers}).listen(port, '127.0.0.1');
}
