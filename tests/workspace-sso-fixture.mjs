import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';

export const origin = 'https://tty.pointblankllc.com';
export const app = origin + '/v1/workspace-sso';
export const alice = '336c17b4-d815-4d46-b057-4524404291f3';
export const bob = 'fb88e431-d413-4f7e-b179-159967d173ed';
const kid = 'a'.repeat(64);
const audience = 'b'.repeat(64);
const issuer = 'https://test-sso.cloudflareaccess.com';
const pair = generateKeyPairSync('rsa', {modulusLength:2048});
export const env = {
  TTY_WORKSPACE_ACCESS_ISSUER:issuer, TTY_WORKSPACE_ACCESS_AUD:audience,
  TTY_WORKSPACE_SSO_KEY:randomBytes(32).toString('base64url')
};
export function accessToken(subject = alice, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const json = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = json({alg:'RS256', kid});
  const claims = json({iss:issuer, aud:[audience], sub:subject, type:'app', email:'fixture@example.com',
    iat:now - 10, nbf:now - 10, exp:now + 600, ...overrides});
  const payload = header + '.' + claims;
  return payload + '.' + sign('sha256', Buffer.from(payload), pair.privateKey).toString('base64url');
}
export function interceptSigningKeys() {
  const native = globalThis.fetch;
  globalThis.fetch = (input, options) => {
    if (input === issuer + '/cdn-cgi/access/certs') {
      return Promise.resolve(Response.json({keys:[{...pair.publicKey.export({format:'jwk'}), kid, use:'sig'}]}));
    }
    return native(input, options);
  };
  return () => { globalThis.fetch = native; };
}
