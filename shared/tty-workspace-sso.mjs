export function createWorkspaceSSO() {
  const supported = location.protocol === 'https:' &&
    window.isSecureContext && crypto.subtle && typeof BroadcastChannel === 'function' && typeof indexedDB !== 'undefined';
  const endpoint = '/v1/workspace-sso';
  const base64url = value => value.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  const noCache = {cache:'no-store', credentials:'same-origin', mode:'same-origin', redirect:'error'};

  async function available() {
    if (!supported) return false;
    try {
      return (await fetch(endpoint + '-enabled', {...noCache, signal:AbortSignal.timeout(4000)})).status === 204;
    } catch (_) {
      return false;
    }
  }

  function signIn(signal) {
    if (!supported) throw new Error('Workspace SSO is unavailable on this site.');
    signal.throwIfAborted();
    const flow = base64url(btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))));
    const channel = new BroadcastChannel('tty-workspace-sso:' + flow);
    const popup = window.open('about:blank', '_blank', 'popup,width=510,height=650');
    if (!popup) {
      channel.close();
      throw new Error('Allow the TTY sign-in window, then try again.');
    }
    // Use a same-origin BroadcastChannel so the identity provider has no opener.
    popup.opener = null;
    return new Promise((resolve, reject) => {
      function complete(problem) {
        clearTimeout(timer);
        signal.removeEventListener('abort', canceled);
        channel.close();
        try { popup.close(); } catch (_) {}
        if (problem) reject(problem);
        else resolve();
      }
      const canceled = () => complete(new Error('Workspace sign-in canceled.'));
      const timer = setTimeout(() => complete(new Error('Workspace sign-in expired. Try again.')), 65000);
      signal.addEventListener('abort', canceled, {once:true});
      channel.onmessage = ({data}) => { if (data === 'ready') complete(); };
      try { popup.location.replace(endpoint + '/sign-in?flow=' + flow); } catch (problem) { complete(problem); }
    });
  }

  async function deviceKey(create) {
    const candidate = create
      ? await crypto.subtle.generateKey({name:'HMAC', hash:'SHA-256', length:256}, false, ['sign'])
      : null;
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('tty-workspace-sso', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('device');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(new Error('Could not open the workspace device key store.'));
    });
    try {
      const result = await new Promise((resolve, reject) => {
        const transaction = db.transaction('device', create ? 'readwrite' : 'readonly');
        const store = transaction.objectStore('device');
        const request = store.get('key');
        let key;
        request.onsuccess = () => {
          key = request.result;
          if (!key && candidate) {
            store.add(candidate, 'key');
            key = candidate;
          }
        };
        transaction.oncomplete = () => resolve(key);
        transaction.onabort = () => reject(new Error('Could not read or save the workspace device key.'));
      });
      if (!result) throw new Error('This browser is missing the device key for the saved workspace.');
      return result;
    } finally {
      db.close();
    }
  }

  async function key(salt, signal, create = false) {
    await signIn(signal);
    let response;
    try {
      response = await fetch(endpoint + '/key', {...noCache, method:'POST', referrerPolicy:'same-origin',
        headers:{'X-TTY-Workspace-Salt':base64url(salt)},
        signal:AbortSignal.any([signal, AbortSignal.timeout(5000)])
      });
    } catch (_) {
      throw new Error('Could not reach workspace SSO. Check your connection and sign in again.');
    }
    if (!response.ok) throw new Error('Workspace SSO could not verify the signed-in account.');
    const {share} = await response.json();
    if (typeof share !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(share)) throw new Error('Invalid workspace key share.');
    const raw = Uint8Array.from(atob(share.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));
    let derived;
    try {
      const local = await deviceKey(create);
      signal.throwIfAborted();
      derived = new Uint8Array(await crypto.subtle.sign('HMAC', local, raw));
      return await crypto.subtle.importKey('raw', derived, {name:'AES-GCM'}, false, ['encrypt', 'decrypt']);
    } finally {
      raw.fill(0);
      derived?.fill(0);
    }
  }

  return {available, key};
}
