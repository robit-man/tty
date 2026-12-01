import assert from 'node:assert/strict';
import test from 'node:test';
import {encode} from 'cborg';
import {registration, verify} from '../shared/tty-device-passkey.mjs';

test('extracts an ES256 public key from raw WebAuthn attestation', async () => {
  const algorithm = {name:'ECDSA', namedCurve:'P-256'};
  const {publicKey} = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
  const {x, y} = await crypto.subtle.exportKey('jwk', publicKey);
  const id = crypto.getRandomValues(new Uint8Array(32));
  const header = new Uint8Array(55);
  header[32] = 0x45;
  header[54] = id.length;
  const cose = encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
  const authData = Buffer.concat([header, id, cose]);
  const attestationObject = encode(new Map([['fmt', 'none'], ['authData', authData], ['attStmt', new Map()]]));
  const result = await registration({attestationObject}, id);
  assert.equal(result.algorithm, -7);
  assert.deepEqual(Buffer.from(result.publicKey, 'base64'), Buffer.from(await crypto.subtle.exportKey('spki', publicKey)));
  await assert.rejects(registration({attestationObject}, Uint8Array.of(1)), /Invalid attested passkey ID/);
});

for (const [code, algorithm] of [
  [-257, {name:'RSASSA-PKCS1-v1_5', hash:'SHA-256', modulusLength:2048, publicExponent:Uint8Array.of(1, 0, 1)}],
  [-8, {name:'Ed25519'}]
]) {
  test('verifies a standard WebAuthn signature and rejects invalid assertions for ' + algorithm.name, async () => {
    const site = {hostname:'tty.example', origin:'https://tty.example'};
    const authData = new Uint8Array(37);
    authData.set(new Uint8Array(await crypto.subtle.digest('SHA-256', Buffer.from(site.hostname))));
    authData[32] = 5;
    const id = crypto.getRandomValues(new Uint8Array(32));
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const clientDataJSON = Buffer.from(JSON.stringify({type:'webauthn.get', origin:site.origin,
      challenge:Buffer.from(challenge).toString('base64url')}));
    const signed = Buffer.concat([authData, Buffer.from(await crypto.subtle.digest('SHA-256', clientDataJSON))]);
    const {privateKey, publicKey} = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
    const signature = new Uint8Array(await crypto.subtle.sign(algorithm, privateKey, signed));
    const vault = {id:Buffer.from(id).toString('base64'), algorithm:code,
      publicKey:Buffer.from(await crypto.subtle.exportKey('spki', publicKey)).toString('base64')};
    const credential = {type:'public-key', rawId:id, response:{clientDataJSON, authenticatorData:authData, signature}};
    await verify(vault, credential, challenge, site);
    await assert.rejects(verify(vault, credential, Uint8Array.of(0), site), /verify this passkey request/);
    await assert.rejects(verify(vault, credential, challenge, {...site, origin:'https://other.example'}), /verify this passkey request/);
    authData[32] = 1;
    await assert.rejects(verify(vault, credential, challenge, site), /verify this passkey request/);
    authData[32] = 5;
    signature[0] ^= 1;
    await assert.rejects(verify(vault, credential, challenge, site), /verify the saved passkey signature/);
  });
}
