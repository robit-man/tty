import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import worker from '../cloudflare/worker.mjs';
import {accessToken, alice, app, bob, env, interceptSigningKeys, origin} from './workspace-sso-fixture.mjs';

test('workspace SSO uses a signed Access subject with origin isolation and stable per-workspace keys', async () => {
  const restore = interceptSigningKeys();
  try {
    const salt = randomBytes(32).toString('base64url');
    const key = (token, fields = {}, host = app) => worker.fetch(new Request(host + '/key', {
      method:'POST', headers:{Origin:origin, 'X-TTY-Workspace-Salt':salt,
        ...(token ? {'Cf-Access-Jwt-Assertion':token} : {}), ...fields}
    }), env);
    assert.equal((await worker.fetch(new Request(app + '-enabled'), {})).status, 404);
    assert.equal((await worker.fetch(new Request(app + '-enabled'), env)).status, 204);
    assert.equal((await key(null)).status, 401);
    assert.equal((await key(accessToken(alice), {Origin:'https://other.example'})).status, 403);
    assert.equal((await key(accessToken(alice), {}, 'https://worker-preview.example/v1/workspace-sso')).status, 404);
    assert.equal((await key(accessToken(alice), {'X-TTY-Workspace-Salt':'invalid'})).status, 400);
    assert.equal((await key(accessToken(alice, {aud:['wrong']}))).status, 401);
    assert.equal((await key(accessToken(alice, {iss:'https://other.cloudflareaccess.com'}))).status, 401);
    assert.equal((await key(accessToken(alice, {type:'org'}))).status, 401);
    assert.equal((await key(accessToken(alice, {email:undefined}))).status, 401);
    assert.equal((await key(accessToken(alice, {exp:1}))).status, 401);
    const signed = accessToken(alice);
    const [header, payload, signature] = signed.split('.');
    const forged = [header, payload, (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1)].join('.');
    assert.equal((await key(forged)).status, 401);
    const first = await key(signed);
    assert.equal(first.headers.get('Cache-Control'), 'no-store');
    assert.equal(first.headers.get('Access-Control-Allow-Origin'), null);
    const actual = (await first.json()).share;
    assert.match(actual, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(actual, (await (await key(accessToken(alice, {email:'changed@example.com'}))).json()).share);
    assert.notEqual(actual, (await (await key(accessToken(bob))).json()).share);
    const other = randomBytes(32).toString('base64url');
    assert.notEqual(actual, (await (await key(signed, {'X-TTY-Workspace-Salt':other})).json()).share);

    const popup = new Request(app + '/sign-in?flow=' + 'x'.repeat(22),
      {headers:{'Cf-Access-Jwt-Assertion':signed}});
    const completed = await worker.fetch(popup, env);
    assert.equal(completed.status, 200);
    assert.match(completed.headers.get('Content-Security-Policy'), /nonce-/);
    assert.match(await completed.text(), /BroadcastChannel/);
    assert.equal((await worker.fetch(new Request(app + '/sign-in?flow=' + 'x'.repeat(22)), env)).status, 401);
  } finally { restore(); }
});
