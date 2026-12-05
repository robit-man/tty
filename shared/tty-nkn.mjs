const domain = new TextEncoder().encode('tty-nkn-host-v1');
const pkcs8 = Uint8Array.of(0x30, 0x2e, 0x02, 1, 0, 0x30, 5, 6, 3, 0x2b, 0x65, 0x70, 4, 0x22, 4, 0x20);
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const decode = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='), c => c.charCodeAt(0));

export async function nknSeed(token) {
  const key = await crypto.subtle.importKey('raw', decode(token), {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, domain));
}

export async function nknAddress(token) {
  const seed = await nknSeed(token);
  const secret = new Uint8Array(pkcs8.length + seed.length);
  secret.set(pkcs8);
  secret.set(seed, pkcs8.length);
  try {
    const key = await crypto.subtle.importKey('pkcs8', secret, 'Ed25519', true, ['sign']);
    return hex(decode((await crypto.subtle.exportKey('jwk', key)).x));
  } finally {
    seed.fill(0);
    secret.fill(0);
  }
}
