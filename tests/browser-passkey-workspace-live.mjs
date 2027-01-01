import {openDesktopMenu} from './desktop-menus-live.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const playwright = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const engine = process.env.TTY_BROWSER || 'chromium';
const roots = [process.env.TTY_AUTH_FIXTURE, process.env.TTY_AUTH_FIXTURE_SECOND].filter(Boolean);
assert.ok(roots.length, 'Set TTY_AUTH_FIXTURE to an SSH fixture directory');
const authCount = async root => (await readFile(root + '/auth-log', 'utf8').catch(() => ''))
  .split('\n').filter(line => line === 'roko accepted').length;
const hosts = await Promise.all(roots.map(async root => ({
  root, link:(await readFile(root + '/link', 'utf8')).trim(),
  password:await readFile(root + '/password', 'utf8'),
  before:await authCount(root)
})));
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const storageKey = 'tty-passkey-workspace';
const expires = Number(process.env.TTY_AUTH_EXPIRE_MS ?? 0);
const prf = process.env.TTY_TEST_NO_PRF !== '1';
const devicePasskey = !prf && Boolean(process.env.TTY_TEST_BROWSER_PASSKEY);
const directDevice = process.env.TTY_TEST_BROWSER_PASSKEY === 'direct';
const passphrase = 'fixture amber library frozen fern';
const passphraseFirst = process.env.TTY_TEST_PASSPHRASE === '1';
const passphraseFallback = process.env.TTY_TEST_PASSPHRASE === 'fallback';
const reusePasskey = process.env.TTY_TEST_REUSE_PASSKEY === '1';
const testOverlay = process.env.TTY_TEST_PASSKEY_OVERLAY === '1';
const save = prf || devicePasskey || passphraseFirst || passphraseFallback;
const native = !passphraseFirst;
const restoreDesktop = process.env.TTY_TEST_RESTORE_DESKTOP === '1';
assert.ok(!restoreDesktop || (save && hosts.length === 1), 'Desktop restore uses one enrolled SSH fixture');
assert.ok(engine === 'chromium' || !native, 'The native authenticator fixture uses Chromium DevTools');
const browser = await playwright[engine].launch(engine === 'chromium' ? {
  executablePath:process.env.TTY_CHROMIUM, args:['--no-sandbox', '--disable-quic']
} : {});

try {
  const page = await browser.newPage(process.env.TTY_DEVICE ? playwright.devices[process.env.TTY_DEVICE] : {});
  if (restoreDesktop) {
    await page.routeWebSocket('wss://*.trycloudflare.com/ws/desktop', socket => socket.close());
    await page.addInitScript(() => {
      const sockets = [];
      let blocked = 0;
      window.WebSocket = class extends window.WebSocket {
        constructor(url, protocols) {
          super(url, protocols);
          if (!new URL(url).pathname.startsWith('/v1/terminal/')) return;
          sockets.push(this);
          if (blocked > 0) {
            blocked--;
            queueMicrotask(() => this.close());
          }
        }
      };
      window.interruptDesktop = () => {
        window.retainedDesktop = document.querySelector('.desktop-screen');
        blocked = 2;
        sockets.findLast(socket => socket.readyState === WebSocket.OPEN).close();
      };
      window.interruptTerminal = () => sockets.find(socket => socket.readyState === WebSocket.OPEN).close();
    });
  }
  if (process.env.TTY_TEST_RAW_ATTESTATION === '1') {
    await page.addInitScript(() => {
      delete AuthenticatorAttestationResponse.prototype.getPublicKey;
      delete AuthenticatorAttestationResponse.prototype.getPublicKeyAlgorithm;
    });
  }
  if (testOverlay) {
    await page.addInitScript(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);
      navigator.credentials.get = options => {
        if (!window.showTestPasskeyPrompt) return get(options);
        window.showTestPasskeyPrompt = false;
        if (!navigator.userActivation.isActive) throw new Error('Passkey request lost user activation');
        return new Promise((resolve, reject) => {
          const approve = document.createElement('button');
          approve.type = 'button';
          approve.textContent = 'Approve in test password manager';
          approve.style = 'position:fixed;top:12px;right:12px;z-index:2147483647';
          document.querySelector('#app').append(approve);
          options.signal?.addEventListener('abort', () => {
            approve.remove();
          }, {once:true});
          approve.addEventListener('click', () => {
            approve.remove();
            get(options).then(resolve, reject);
          }, {once:true});
        });
      };
    });
  }
  let artifact = process.env.TTY_LEGACY_PAGE || process.env.TTY_STAGE;
  if (artifact) {
    await page.route(site, route => artifact
      ? route.fulfill({path:artifact, contentType:'text/html'}) : route.continue());
  }
  const browserErrors = [];
  page.on('pageerror', error => {
    browserErrors.push(error.message);
    console.error('Browser error:', error.message);
  });
  let assertions = 0;
  let registrations = 0;
  if (native) {
    const devtools = await page.context().newCDPSession(page);
    await devtools.send('WebAuthn.enable');
    await devtools.send('WebAuthn.addVirtualAuthenticator', {options:{
      protocol:'ctap2', ctap2Version:'ctap2_1', transport:process.env.TTY_AUTH_TRANSPORT || 'internal',
      hasResidentKey:true, hasUserVerification:true, isUserVerified:true,
      automaticPresenceSimulation:true, hasPrf:prf
    }});
    devtools.on('WebAuthn.credentialAsserted', () => assertions++);
    devtools.on('WebAuthn.credentialAdded', () => registrations++);
  }
  let ratio;
  await page.goto(site);

  if (reusePasskey) {
    const host = hosts[0];
    await page.locator('#endpoint').fill(host.link);
    await page.locator('#username').fill('roko');
    await page.locator('#connect').click();
    await page.getByRole('button', {name:'Save password with Face ID', exact:true}).click({timeout:20000});
    await page.getByLabel('SSH password for roko').fill(host.password);
    await page.getByRole('button', {name:'Save and sign in', exact:true}).click();
    await page.getByText('TTY_AUTH_OK', {exact:true}).waitFor();
    assert.equal(registrations, 1);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), storageKey), null);
    host.before = await authCount(host.root);
    await page.reload();
  }

  for (const [index, host] of hosts.entries()) {
    if (index > 0) {
      const button = await page.locator('#add-session').boundingBox();
      const pane = await page.locator('#terminals').boundingBox();
      await page.mouse.move(button.x + button.width / 2, button.y + button.height / 2);
      await page.mouse.down();
      await page.mouse.move(pane.x + pane.width * .9, pane.y + pane.height / 2, {steps:12});
      await page.mouse.up();
    }
    await page.locator('#endpoint').fill(host.link);
    await page.locator('#username').fill('roko');
    assert.equal(await page.locator('#quick-remember').isChecked(), false);
    await page.locator('#quick-remember').check();
    await page.locator('#connect').click();
    await page.locator('#quick-password').waitFor({timeout:18000}).catch(async error => {
      throw new Error('Missing SSH challenge. ' + await page.locator('#connect-error').textContent(), {cause:error});
    });
    assert.match(await page.locator('#quick-host-key').textContent(), /SHA256:/);
    await page.locator('#quick-password').fill(host.password);
    const submit = page.locator('#quick-sign-in');
    if (native || index > 0) await submit.click();
    if (index === 0 && native && !process.env.TTY_LEGACY_PAGE && !reusePasskey) {
      await page.getByRole('button', {name:'Confirm passkey', exact:true}).waitFor();
      assert.equal(assertions, 0);
      assert.equal(await authCount(host.root), host.before);
      assert.equal(await page.evaluate(key => localStorage.getItem(key), storageKey), null);
      if (directDevice) {
        await page.getByRole('button', {name:'Use passkey on this browser'}).click();
      } else if (testOverlay) {
        const provider = page.getByRole('button', {name:'Approve in test password manager'});
        const dialog = page.locator('#connect-dialog');
        const wait = page.locator('#connect-passkey-wait');
        async function showProvider() {
          await page.evaluate(() => { window.showTestPasskeyPrompt = true; });
          await submit.click();
          await provider.waitFor();
          assert.equal(await dialog.evaluate(el => el.open), false);
          assert.equal(await wait.isVisible(), true);
        }
        await showProvider();
        await page.getByRole('button', {name:'Cancel passkey'}).click();
        await dialog.waitFor();
        await provider.waitFor({state:'detached'});
        assert.equal(await page.locator('#quick-password').inputValue(), host.password);
        assert.equal(await authCount(host.root), host.before);
        assert.equal(assertions, 0);
        await showProvider();
        await page.mouse.click(20, Math.floor(page.viewportSize().height / 2));
        assert.equal(await wait.isVisible(), true);
        assert.equal(await dialog.evaluate(el => el.open), false);
        await provider.click();
        await wait.waitFor({state:'hidden'});
        console.log('PASS in-page password-manager prompt was clickable and cancel preserved the SSH sign-in');
      } else await submit.click();
    }
    if (index === 0 && native && !prf && !directDevice) {
      await page.waitForFunction(() => document.querySelector('#quick-sign-in').hidden &&
        !document.querySelector('#quick-device-sign-in').hidden);
      assert.equal(registrations, 1);
      assert.equal(await page.locator('#quick-password').inputValue(), host.password);
      assert.equal(await page.evaluate(key => localStorage.getItem(key), storageKey), null);
      if (devicePasskey) {
        assert.equal(assertions, 1);
        await page.getByRole('button', {name:'Use passkey on this browser'}).click();
      } else if (!passphraseFallback) {
        await page.locator('#quick-sign-in-once').click();
        await page.getByText('TTY_AUTH_OK',{exact:true}).waitFor();
        assert.equal(await page.evaluate(key => localStorage.getItem(key), storageKey), null);
        assert.equal(await authCount(host.root), host.before + 1);
        console.log('PASS Chromium passkey without PRF can sign in without saving');
        break;
      }
    }
    if (index === 0 && (passphraseFirst || passphraseFallback)) {
      await page.locator('#quick-switch-key').click();
      await page.locator('#quick-passphrase').fill(passphrase);
      await page.locator('#quick-passphrase-confirm').fill('different fixture passphrase');
      await submit.click();
      await page.getByText('The workspace passphrases do not match.', {exact:true}).waitFor();
      assert.equal(await authCount(host.root), host.before);
      await page.locator('#quick-passphrase-confirm').fill(passphrase);
      await submit.click();
    }
    await page.waitForFunction(count => [...document.querySelectorAll('.xterm-rows > div')]
      .filter(row => row.textContent.trim() === 'TTY_AUTH_OK').length === count, index + 1, {timeout:20000}).catch(async error => {
      throw new Error('SSH login or passkey enrollment failed. ' + await page.locator('#connect-error').textContent(), {cause:error});
    });
    await page.waitForFunction(([key, count]) => JSON.parse(localStorage.getItem(key) || '{}').count === count,
      [storageKey, index + 1]);
    assert.equal(registrations, native ? 1 : 0);
    if (devicePasskey) assert.equal(assertions, 1);
    await page.locator('#connect-dialog').waitFor({state:'hidden'});
    assert.equal(await authCount(host.root), host.before + 1);
  }

  if (save && hosts.length === 2) {
    const separator = page.getByRole('separator', {name:'Resize terminal panes'});
    await separator.press('ArrowRight');
    ratio = await separator.getAttribute('aria-valuenow');
    assert.equal(ratio, '54');
    await page.waitForTimeout(250);
  }

  const desktopButton = page.getByRole('button', {name:/Return to terminal pane/});
  const desktopReady = () => page.waitForFunction(() => {
    const canvas = document.querySelector('.desktop-screen');
    return canvas?.width === 450 && !canvas.hidden &&
      document.querySelector('.desktop-status').textContent.startsWith('TTY Relay') &&
      document.querySelector('.desktop-source-label').textContent === 'Blue application';
  }, null, {timeout:25000});
  const holdWorkspaceEncryption = () => page.evaluate(() => {
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    crypto.subtle.encrypt = (algorithm, ...args) => {
      if (algorithm.additionalData && new TextDecoder().decode(algorithm.additionalData) === 'tty passkey workspace v1') {
        return new Promise(() => {});
      }
      return encrypt(algorithm, ...args);
    };
  });
  if (restoreDesktop) {
    await page.getByRole('button', {name:/Open desktop for terminal pane/}).click();
    await page.locator('.desktop-screen').waitFor();
    await openDesktopMenu(page.locator('.terminal-panel[data-desktop]'), 'Desktop controls');
    await page.locator('.desktop-source').click();
    await page.getByRole('button', {name:'Blue application', exact:true}).click();
    await desktopReady();
    const previousVault = await page.evaluate(key => localStorage.getItem(key), storageKey);
    await openDesktopMenu(page.locator('.terminal-panel[data-desktop]'), 'Session tools');
    await desktopButton.click();
    await page.waitForFunction(([key, previous]) => localStorage.getItem(key) !== previous, [storageKey, previousVault]);
    const terminalVault = await page.evaluate(key => localStorage.getItem(key), storageKey);
    await holdWorkspaceEncryption();
    await page.getByRole('button', {name:/Open desktop for terminal pane/}).click();
    await desktopReady();
    assert.equal(await page.evaluate(key => localStorage.getItem(key), storageKey), terminalVault);
  }

  const stored = await page.evaluate(() => JSON.stringify(Object.fromEntries(Object.entries(localStorage))));
  assert.equal(stored.includes(passphrase), false);
  for (const host of hosts) {
    assert.equal(stored.includes(host.password), false);
    assert.equal(stored.includes(host.link.split('#')[1]), false);
  }

  const usePassphrase = passphraseFirst || passphraseFallback;
  if (save) {
    const envelope = JSON.parse(JSON.parse(stored)[storageKey]);
    assert.equal(envelope.version, devicePasskey ? 4 : usePassphrase ? 2 : 1);
    assert.equal(Object.hasOwn(envelope, 'id'), !usePassphrase);
  }
  artifact = process.env.TTY_STAGE;
  for (const [index, action] of (save ? ['reload', 'lock'] : []).entries()) {
    const count = assertions;
    if (action === 'reload') {
      await page.reload();
      await page.locator('#unlock-workspace').waitFor();
      for (const host of hosts) assert.equal(await authCount(host.root), host.before + 1);
      if (expires) await page.waitForTimeout(expires);
      if (process.env.TTY_LEGACY_PAGE) await page.locator('#unlock-workspace').click();
      else {
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'unlock-workspace');
        await page.keyboard.press('Enter');
      }
    } else {
      const status = page.locator('#session-status');
      await status.click();
      await page.locator('#stats-workspace').click();
      await page.getByText('Workspace locked.', {exact:true}).first().waitFor();
      if (expires) await page.waitForTimeout(expires);
      await page.locator('.terminal-panel[data-active="true"] .xterm-helper-textarea').press('Enter');
    }
    if (usePassphrase) {
      const field = page.locator('#unlock-passphrase');
      await field.fill('this is the wrong passphrase');
      await field.press('Enter');
      await page.getByText('Could not unlock the workspace with that passphrase.', {exact:true}).waitFor();
      assert.equal(await page.getByText('TTY_AUTH_OK', {exact:true}).count(), 0);
      await field.fill(passphrase);
      await field.press('Enter');
    }
    await page.waitForFunction(count => [...document.querySelectorAll('.xterm-rows > div')]
      .filter(row => row.textContent.trim() === 'TTY_AUTH_OK').length === count, hosts.length, {timeout:24000});
    await page.locator('#connect-dialog').waitFor({state:'hidden'});
    if (restoreDesktop) {
      await desktopReady();
      assert(await desktopButton.isVisible());
      console.log('PASS restored the desktop and selected window after workspace ' + action + ' and unlock');
    }
    assert.equal(assertions, count + (usePassphrase ? 0 : 1));
    for (const host of hosts) {
      assert.equal(await authCount(host.root), host.before + (expires ? index + 2 : 1));
    }
    if (ratio) {
      const split = page.locator('.pane-split').first();
      assert.equal(await split.getByRole('separator').getAttribute('aria-valuenow'), ratio);
      assert.equal(await split.locator('.terminal-panel').count(), 2);
    }
  }
  if (restoreDesktop) {
    async function reloadAndUnlock() {
      await page.reload();
      await page.locator('#unlock-workspace').click();
      if (usePassphrase) {
        const field = page.locator('#unlock-passphrase');
        await field.fill(passphrase);
        await field.press('Enter');
      }
    }
    await openDesktopMenu(page.locator('.terminal-panel[data-desktop]'), 'Desktop controls');
    await page.getByRole('button', {name:'Viewport mode: Fit'}).click();
    await page.getByRole('button', {name:'Desktop input: Control'}).click();
    await page.evaluate(() => window.interruptDesktop());
    await page.getByText('Reconnecting desktop…', {exact:true}).waitFor();
    assert.equal(await page.getByRole('button', {name:/retry|reconnect/i}).count(), 0);
    assert(await page.locator('.desktop-screen').isVisible());
    await desktopReady();
    await page.evaluate(() => window.interruptTerminal());
    await page.waitForFunction(() => document.querySelector('#announcement').textContent.includes('reconnected'));
    await desktopReady();
    assert(await page.evaluate(() => window.retainedDesktop === document.querySelector('.desktop-screen')));
    await openDesktopMenu(page.locator('.terminal-panel[data-desktop]'), 'Desktop controls');
    assert(await page.getByRole('button', {name:'Viewport mode: Cover'}).isVisible());
    assert(await page.getByRole('button', {name:'Desktop input: View only'}).isVisible());
    console.log('PASS desktop and SSH outages restored the selected window and retained the desktop pane and controls');

    await holdWorkspaceEncryption();
    await openDesktopMenu(page.locator('.terminal-panel[data-desktop]'), 'Session tools');
    await desktopButton.click();
    await reloadAndUnlock();
    await page.getByRole('button', {name:/Open desktop for terminal pane/}).waitFor();
    assert.equal(await page.locator('.desktop-surface').count(), 0);
    console.log('PASS switching back to terminal survived refresh with the vault write paused');

    await page.getByRole('button', {name:/Fork terminal pane/}).click();
    const panels = page.locator('.terminal-panel');
    const second = panels.nth(1);
    await second.getByRole('button', {name:/Open desktop for terminal pane/}).click();
    await second.locator('.desktop-screen').waitFor();
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)).count === 2, storageKey);
    await reloadAndUnlock();
    await desktopReady();
    assert.equal(await panels.count(), 2);
    assert.equal(await second.locator('.desktop-surface').count(), 1);
    assert.equal(await panels.first().locator('.desktop-surface').count(), 0);
    console.log('PASS a forked pane restored its desktop independently of the parent terminal');
  }
  assert.deepEqual(browserErrors, []);
  if (save) console.log('PASS', engine, browser.version(), process.env.TTY_DEVICE || 'desktop',
    usePassphrase ? 'Web Crypto passphrase (including wrong passphrase rejection)'
      : devicePasskey ? 'native WebAuthn without PRF and a browser-held encryption key'
      : 'native WebAuthn PRF via virtual ' + (process.env.TTY_AUTH_TRANSPORT || 'internal') + ' authenticator',
    'with OpenSSH, encrypted storage, workspace lock and reconnect for', hosts.length,
    'host(s), restored layout, and', expires ? 'fresh password login after expiry' : 'PTY resume');
} finally {
  await browser.close();
}
