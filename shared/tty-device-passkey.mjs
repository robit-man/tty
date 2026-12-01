import {decode, decodeFirst} from 'cborg';

const algorithms = new Map([
  [-7, {name:'ECDSA', namedCurve:'P-256', hash:'SHA-256'}],
  [-257, {name:'RSASSA-PKCS1-v1_5', hash:'SHA-256'}],
  [-8, {name:'Ed25519'}]
]);
const cbor = {useMaps:true, rejectDuplicateMapKeys:true, allowIndefinite:false};
const binary = value => btoa(String.fromCharCode(...new Uint8Array(value)));
const base64url = value => binary(value).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const fromBase64 = text => Uint8Array.from(atob(text), char => char.charCodeAt(0));
const equal = (a, b) => a.length === b.length && a.every((byte, index) => byte === b[index]);

export async function registration(response, id) {
  const spki = response.getPublicKey?.();
  const algorithm = response.getPublicKeyAlgorithm?.();
  if (spki && algorithms.has(algorithm)) return {algorithm, publicKey:binary(spki)};

  // In-page password-manager integrations can expose only the raw attestation.
  const attestation = new Uint8Array(response.attestationObject);
  if (!attestation.length || attestation.length > 65536) throw new Error('Invalid passkey attestation.');
  const data = decode(attestation, cbor).get('authData');
  if (!(data instanceof Uint8Array) || data.length <= 55 || !(data[32] & 0x40)) {
    throw new Error('Missing attested passkey data.');
  }
  const end = 55 + (data[53] << 8 | data[54]);
  if (end >= data.length || !equal(data.subarray(55, end), new Uint8Array(id))) {
    throw new Error('Invalid attested passkey ID.');
  }
  const [key] = decodeFirst(data.subarray(end), cbor);
  const alg = key.get(3);
  const a = key.get(-1), b = key.get(-2), c = key.get(-3);
  let jwk;
  if (alg === -7 && key.get(1) === 2 && a === 1) {
    jwk = {kty:'EC', crv:'P-256', x:base64url(b), y:base64url(c)};
  } else if (alg === -257 && key.get(1) === 3) {
    jwk = {kty:'RSA', n:base64url(a), e:base64url(b)};
  } else if (alg === -8 && key.get(1) === 1 && a === 6) {
    jwk = {kty:'OKP', crv:'Ed25519', x:base64url(b)};
  } else throw new Error('Unsupported passkey public key.');
  const imported = await crypto.subtle.importKey('jwk', jwk, algorithms.get(alg), true, ['verify']);
  return {algorithm:alg, publicKey:binary(await crypto.subtle.exportKey('spki', imported))};
}

function ecdsaSignature(bytes) {
  // Authenticators return DER. Web Crypto expects the two unsigned 32-byte integers.
  if (bytes.length < 8 || bytes.length > 72 || bytes[0] !== 0x30 || bytes[1] !== bytes.length - 2) {
    throw new Error('Invalid passkey signature.');
  }
  const result = new Uint8Array(64);
  let offset = 2;
  for (let end of [32, 64]) {
    const tag = bytes[offset++], length = bytes[offset++];
    let value = bytes.subarray(offset, offset + length);
    if (tag !== 2 || !length || value.length !== length || value[0] & 128) throw new Error('Invalid passkey signature.');
    offset += length;
    if (value.length > 1 && !value[0]) {
      if (!(value[1] & 128)) throw new Error('Invalid passkey signature.');
      value = value.subarray(1);
    }
    if (value.length > 32) throw new Error('Invalid passkey signature.');
    result.set(value, end - value.length);
  }
  if (offset !== bytes.length) throw new Error('Invalid passkey signature.');
  return result;
}

export async function verify(vault, credential, challenge, site = location) {
  const algorithm = algorithms.get(vault.algorithm);
  if (!algorithm || credential?.type !== 'public-key' || !credential.rawId ||
      binary(credential.rawId) !== vault.id) throw new Error('The saved passkey did not match.');
  const response = credential.response;
  const client = JSON.parse(new TextDecoder().decode(response.clientDataJSON));
  const data = new Uint8Array(response.authenticatorData);
  const rpHash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(site.hostname)));
  if (client.type !== 'webauthn.get' || client.challenge !== base64url(challenge) || client.origin !== site.origin ||
      client.crossOrigin || (client.topOrigin && client.topOrigin !== site.origin) ||
      data.length < 37 || !equal(data.subarray(0, 32), rpHash) || (data[32] & 5) !== 5) {
    throw new Error('Could not verify this passkey request.');
  }
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', response.clientDataJSON));
  const signed = new Uint8Array(data.length + hash.length);
  signed.set(data);
  signed.set(hash, data.length);
  const signature = new Uint8Array(response.signature);
  const key = await crypto.subtle.importKey('spki', fromBase64(vault.publicKey), algorithm, false, ['verify']);
  if (!await crypto.subtle.verify(algorithm, key, vault.algorithm === -7 ? ecdsaSignature(signature) : signature, signed)) {
    throw new Error('Could not verify the saved passkey signature.');
  }
}

async function storeKey(mode, run) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('tty-workspace-passkey', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('keys');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('This browser could not open its workspace encryption key store.'));
    request.onblocked = () => reject(new Error('Close other TTY tabs and try again.'));
  });
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction('keys', mode);
      const request = run(transaction.objectStore('keys'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(new Error('This browser could not read or save its workspace encryption key.'));
    });
  } finally {
    db.close();
  }
}

export async function key(vault, create = false) {
  const {id, algorithm, publicKey, salt} = vault;
  if (create) {
    const key = await crypto.subtle.generateKey({name:'AES-GCM', length:256}, false, ['encrypt', 'decrypt']);
    await storeKey('readwrite', store => store.add({id, algorithm, publicKey, key}, salt));
    return key;
  }
  const record = await storeKey('readonly', store => store.get(salt));
  if (!record || record.id !== id || record.algorithm !== algorithm || record.publicKey !== publicKey ||
      record.key?.algorithm?.name !== 'AES-GCM' || record.key.extractable) {
    throw new Error('This browser is missing its matching workspace encryption key.');
  }
  return record.key;
}

export function remove(salt) {
  return storeKey('readwrite', store => store.delete(salt));
}
