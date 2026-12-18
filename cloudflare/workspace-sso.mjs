const defaultOrigin = 'https://tty.pointblankllc.com';
const namespace = '/v1/workspace-sso';
const hexAudience = /^[a-f0-9]{64}$/;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const flowPattern = /^[A-Za-z0-9_-]{22}$/;
const accessDomain = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/;
const subjectPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal:true});
let jwksCache;

function decode(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid base64url');
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));
}

function encode(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-')
    .replaceAll('/', '_').replace(/=+$/, '');
}

function configuration(env) {
  const {TTY_WORKSPACE_ACCESS_ISSUER:issuer, TTY_WORKSPACE_ACCESS_AUD:audience,
    TTY_WORKSPACE_SSO_KEY:master} = env;
  if (!accessDomain.test(issuer) || !hexAudience.test(audience) || !secretPattern.test(master)) return null;
  const key = decode(master);
  return key.length === 32 && encode(key) === master ? {issuer, audience, key} : null;
}

async function records(issuer) {
  if (jwksCache?.issuer === issuer && Date.now() < jwksCache.expires) return jwksCache.records;
  const records = (async () => {
    const response = await fetch(issuer + '/cdn-cgi/access/certs', {
      redirect:'error', signal:AbortSignal.timeout(3000)
    });
    if (!response.ok) throw new Error('Could not verify the Access session.');
    const {keys} = await response.json();
    if (!Array.isArray(keys) || keys.length > 16) throw new Error('Invalid Access signing keys.');
    return keys;
  })();
  const cached = jwksCache = {issuer, expires:Date.now() + 300000, records};
  try {
    return await records;
  } catch (error) {
    if (jwksCache === cached) jwksCache = null;
    throw error;
  }
}

async function accessSubject(request, {issuer, audience}) {
  const token = request.headers.get('Cf-Access-Jwt-Assertion') || '';
  if (!token || token.length > 8192) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, claims] = parts.slice(0, 2).map(part => JSON.parse(decoder.decode(decode(part))));
    const now = Math.floor(Date.now() / 1000);
    if (header.alg !== 'RS256' || !hexAudience.test(header.kid) || claims.iss !== issuer ||
        claims.type !== 'app' || !Array.isArray(claims.aud) || !claims.aud.includes(audience) ||
        !subjectPattern.test(claims.sub) || typeof claims.email !== 'string' || !claims.email ||
        !Number.isSafeInteger(claims.exp) || claims.exp <= now ||
        !Number.isSafeInteger(claims.nbf) || claims.nbf > now ||
        !Number.isSafeInteger(claims.iat) || claims.iat > now + 30 || claims.iat >= claims.exp) return null;
    const record = (await records(issuer)).find(key => key.kid === header.kid && key.kty === 'RSA' &&
      (!key.alg || key.alg === 'RS256') && (!key.use || key.use === 'sig'));
    if (!record) return null;
    const key = await crypto.subtle.importKey('jwk', record, {name:'RSASSA-PKCS1-v1_5', hash:'SHA-256'}, false, ['verify']);
    const verified = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decode(parts[2]),
      encoder.encode(parts[0] + '.' + parts[1]));
    return verified ? claims.sub : null;
  } catch (_) {
    return null;
  }
}

function reply(status, body, headers = {}) {
  return new Response(body, {status, headers:{
    'Cache-Control':'no-store', 'Cross-Origin-Resource-Policy':'same-origin',
    'Referrer-Policy':'no-referrer', 'X-Content-Type-Options':'nosniff', ...headers
  }});
}

export async function workspaceSSO(request, env) {
  const url = new URL(request.url);
  const origin = env.TTY_WORKSPACE_ORIGIN || defaultOrigin;
  if (url.protocol !== 'https:' || url.origin !== origin) return reply(404, 'Not found');
  const config = configuration(env);
  if (url.pathname === '/v1/workspace-sso-enabled') {
    // The probe answers 204 when workspace SSO is configured and 200 when it is
    // not, so a disabled probe stays a successful (quiet) fetch for the page.
    return request.method === 'GET' ? reply(config ? 204 : 200, config ? null : 'disabled') : reply(405, null);
  }
  if (!config) return reply(404, 'Not found');

  if (url.pathname === namespace + '/sign-in' && request.method === 'GET') {
    const flow = url.searchParams.get('flow');
    if (!flow || !flowPattern.test(flow)) return reply(400, 'Invalid sign-in request.');
    if (!await accessSubject(request, config)) return reply(401, 'Cloudflare Access authentication is required.');
    const nonce = encode(crypto.getRandomValues(new Uint8Array(16)));
    return reply(200, '<!doctype html><meta charset="utf-8"><title>TTY workspace</title>' +
      '<p>You can return to TTY.</p><script nonce="' + nonce + '">' +
      'const c = new BroadcastChannel("tty-workspace-sso:' + flow + '"); c.postMessage("ready"); c.close(); window.close();' +
      '</script>', {
      'Content-Type':'text/html; charset=utf-8',
      'Content-Security-Policy':"default-src 'none'; script-src 'nonce-" + nonce + "'; frame-ancestors 'none'; base-uri 'none'"
    });
  }

  if (url.pathname !== namespace + '/key') return reply(404, 'Not found');
  if (request.method !== 'POST') return reply(405, null);
  if (request.headers.get('Origin') !== origin) return reply(403, 'A same-origin request is required.');
  const salt = request.headers.get('X-TTY-Workspace-Salt');
  if (!secretPattern.test(salt) || encode(decode(salt)) !== salt) return reply(400, 'Invalid workspace salt.');
  const subject = await accessSubject(request, config);
  if (!subject) return reply(401, 'Cloudflare Access authentication is required.');
  const master = await crypto.subtle.importKey('raw', config.key, {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
  const binding = encoder.encode(JSON.stringify(['tty-workspace-sso-v1', origin, config.issuer, config.audience, subject, salt]));
  const key = await crypto.subtle.sign('HMAC', master, binding);
  return reply(200, JSON.stringify({share:encode(key)}), {'Content-Type':'application/json; charset=utf-8'});
}
