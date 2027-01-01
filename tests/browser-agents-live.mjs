import assert from 'node:assert/strict';
import {createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const playwright = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const browserName = process.env.TTY_BROWSER || 'chromium';
const browser = await playwright[browserName].launch({executablePath:process.env.TTY_BROWSER_EXECUTABLE});
const site = process.env.TTY_SITE_URL || 'https://tty-fixture.test/';
const [pageHTML, fixtureText] = await Promise.all([
  readFile(resolve('index.html'), 'utf8'),
  readFile(new URL('../protocols/agent-control-v1/fixtures.json', import.meta.url), 'utf8')
]);
const fixture = JSON.parse(fixtureText).success;
const [codex, tmux] = fixture.result.sessions;
codex.cwd = '/home/fixture/work/projects/tty-agent-fixture/src';
codex.worktree = '/home/fixture/work/projects/tty-agent-fixture';
fixture.result.sessions.push(
  {...tmux, id:'e'.repeat(32), runtimeId:'pi', cwd:'/home/fixture/projects/pi-project'},
  {...tmux, id:'f'.repeat(32), runtimeId:'omnius', cwd:'/home/fixture/projects/omnius-project'},
  {...tmux, id:'2'.repeat(32), runtimeId:'hermes', cwd:'/home/fixture/projects/hermes-project'},
  {id:'1'.repeat(32), runtimeId:'hermes', cwd:'/home/fixture/projects/background-worker', status:'live', confidence:'unverified'}
);

async function testSavedAgentWorkspace() {
  const passphrase = 'agent fixture amber forest passphrase';
  const salt = randomBytes(32), iv = randomBytes(12);
  const key = pbkdf2Sync(passphrase, salt, 600000, 32, 'sha256');
  const aad = Buffer.from('tty passkey workspace v1');
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const hostKey = 'SHA256:' + 'B'.repeat(43);
  const parentSession = 'a'.repeat(32), agentSession = 'b'.repeat(32);
  const parentSecret = 'C'.repeat(43), agentSecret = 'D'.repeat(43);
  const pane = {id:'host-pane', profile:'host-profile', resume:{id:parentSession, secret:parentSecret}};
  const data = {profiles:[{id:pane.profile, link:'https://agent-vault-fixture.trycloudflare.com/#tty=v2.' + 'E'.repeat(43),
    user:'fixture', hostKey, password:'fixture password'}], panes:[pane], layout:pane.id, active:pane.id};
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final(), cipher.getAuthTag()]);
  const vault = JSON.stringify({version:2, count:1, salt:salt.toString('base64'), iv:iv.toString('base64'), data:ciphertext.toString('base64')});
  const page = await browser.newPage({viewport:{width:960, height:800}});
  const traffic = () => page.evaluate(() => JSON.parse(sessionStorage.getItem('test-agent-vault-traffic') || '[]'));
  async function readSavedPanes() {
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('tty-passkey-workspace')));
    const body = Buffer.from(saved.data, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(saved.iv, 'base64'));
    decipher.setAAD(aad);
    decipher.setAuthTag(body.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(body.subarray(0, -16)), decipher.final()]));
  }
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    if (!process.env.TTY_LIVE) await page.route(site, route => route.fulfill({body:pageHTML, contentType:'text/html'}));
    await page.addInitScript(({vault, hostKey, parentSession, agentSession, agentSecret, fixture}) => {
      const vaultKey = 'tty-passkey-workspace';
      const traceKey = 'test-agent-vault-traffic';
      if (!localStorage.getItem(vaultKey)) localStorage.setItem(vaultKey, vault);
      const capabilities = {agent_control_v1:true, agent_workspace_v1:true, agent_capture_v1:true};
      class Socket {
        readyState = WebSocket.CONNECTING;
        constructor() {
          queueMicrotask(() => { this.readyState = WebSocket.OPEN; this.onopen?.(); });
        }
        reply(payload) {
          const data = typeof payload === 'string' ? new TextEncoder().encode(payload).buffer : JSON.stringify(payload);
          queueMicrotask(() => this.onmessage?.({data}));
        }
        send(raw) {
          if (typeof raw !== 'string') return;
          const request = JSON.parse(raw);
          if (['hello', 'fork', 'resume', 'bye'].includes(request.type)) {
            const history = JSON.parse(sessionStorage.getItem(traceKey) || '[]');
            history.push([request.type, request.session ?? null]);
            sessionStorage.setItem(traceKey, JSON.stringify(history));
          }
          if (request.type === 'resume') {
            if (request.session === agentSession && sessionStorage.getItem('test-agent-resume-expired')) {
              this.reply({type:'error', code:'expired', message:'The terminal session is no longer available'});
              return;
            }
            this.reply({type:'resumed', v:1, in:0, offset:0, ...capabilities,
              ...(request.session === parentSession ? {auth:'password', hostKey, files:true} : {})});
            if (request.session === agentSession) {
              window.releaseTestReplay = () => this.reply('Assistant: Exact restored conversation\r\n');
            } else this.reply('Host anchor\r\n');
          } else if (request.type === 'fork') {
            this.reply({type:'ready', v:1, session:agentSession, resume:agentSecret, ...capabilities});
            this.reply('Assistant: Exact restored conversation\r\n');
          } else if (request.type === 'agent-control') this.reply({...fixture, requestId:request.requestId});
          else if (request.type === 'ping') this.reply({type:'pong', in:0});
        }
        close() { this.readyState = WebSocket.CLOSED; queueMicrotask(() => this.onclose?.({})); }
      }
      Object.defineProperty(window, 'TTYTerminalSocket', {get:() => Socket, set() {}});
    }, {vault, hostKey, parentSession, agentSession, agentSecret, fixture});
    const unlock = async () => {
      await page.locator('#unlock-workspace').click();
      await page.locator('#unlock-passphrase').fill(passphrase);
      await page.locator('#unlock-workspace').click();
      await page.locator('#connect-dialog').waitFor({state:'hidden'});
    };
    await page.goto(site);
    await unlock();
    await page.evaluate(() => new Promise(resolve => {
      void navigator.locks.request('tty-passkey-workspace', () => new Promise(release => {
        window.releaseTestSave = release;
        resolve();
      }));
    }));
    await page.getByTitle('Codex · ' + tmux.cwd, {exact:true}).click();
    const chat = page.locator('.terminal-panel[data-active="true"] .agent-chat-view');
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('test-agent-vault-traffic')).some(([type]) => type === 'fork'));
    await chat.getByText('Waiting for the agent session…').waitFor({timeout:3000});
    await assert.rejects(chat.getByText('Exact restored conversation').waitFor({timeout:600}), {name:'TimeoutError'});
    assert(await chat.getByLabel('Agent message').isDisabled());
    assert.equal(await chat.getByText('Exact restored conversation').count(), 0);
    assert.equal((await readSavedPanes()).panes.length, 1);
    await page.evaluate(() => window.releaseTestSave());
    await chat.getByText('Exact restored conversation').waitFor();
    const saved = await readSavedPanes();
    assert.equal(saved.panes.length, 2);
    const savedAgent = saved.panes.find(item => item.id === saved.active);
    assert.equal(savedAgent.agent.id, tmux.id);
    assert.deepEqual(savedAgent.resume, {id:agentSession, secret:agentSecret, agentFork:true});
    assert.deepEqual(await traffic(), [['resume', parentSession], ['fork', parentSession]]);
    const activePanel = page.locator('.terminal-panel[data-active="true"]');
    await activePanel.getByRole('button', {name:/Text size for session/}).click();
    await page.getByRole('button', {name:'Increase text size'}).click();
    const size = await page.locator('#pane-font-value').textContent();
    const chatFont = () => chat.getByLabel('Agent message').evaluate(input => getComputedStyle(input).fontSize);
    assert.equal(await chatFont(), size.replace(' ', ''));
    assert.equal(await chat.locator('.agent-chat-message p').first().evaluate(p => getComputedStyle(p).fontSize), await chatFont());

    await page.reload();
    await page.locator('#connect-dialog').waitFor();
    assert.deepEqual(await traffic(), [['resume', parentSession], ['fork', parentSession]]);
    await unlock();
    await chat.getByText('Waiting for the agent session…').waitFor();
    assert(await chat.getByLabel('Agent message').isDisabled());
    await page.waitForFunction(() => Boolean(window.releaseTestReplay));
    await page.evaluate(() => window.releaseTestReplay());
    await chat.getByText('Exact restored conversation').waitFor();
    assert.equal(await chat.getByLabel('Agent message').isEnabled(), true);
    assert.equal(await chatFont(), size.replace(' ', ''));
    assert.deepEqual(await traffic(), [['resume', parentSession], ['fork', parentSession], ['resume', parentSession], ['resume', agentSession]]);
    assert.equal(await page.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith('tty-agent-resume:'))), false);

    await page.evaluate(() => sessionStorage.setItem('test-agent-resume-expired', '1'));
    await page.reload();
    await unlock();
    await chat.getByText('Exact restored conversation').waitFor();
    assert.equal(await chat.getByLabel('Agent message').isEnabled(), true);
    const rows = await page.locator('#tabs .tab-row').evaluateAll(items => items.map(item => item.textContent));
    assert.equal(rows.length, 2, JSON.stringify({rows, traffic:await traffic(), ordinary:await page.evaluate(() =>
      JSON.parse(localStorage.getItem('tty-workspace') || '[]'))}));
    assert.deepEqual((await traffic()).slice(-3), [['resume', parentSession], ['resume', agentSession], ['fork', parentSession]]);

    const rail = page.locator('#session-sidebar');
    const grip = rail.getByRole('separator', {name:'Resize session sidebar'});
    const arrow = page.locator('#toggle-sessions');
    const railWidth = () => rail.evaluate(element => Math.round(element.getBoundingClientRect().width));
    const waitForRailWidth = width => page.waitForFunction(expected =>
      Math.round(document.getElementById('session-sidebar').getBoundingClientRect().width) === expected, width);
    const dragRail = async width => {
      const edge = await grip.boundingBox();
      const start = edge.x + edge.width / 2;
      const y = edge.y + edge.height / 2;
      const distance = width - await railWidth();
      await page.mouse.move(start, y);
      await page.mouse.down();
      await page.mouse.move(Math.max(0, start + distance), y, {steps:10});
      await page.mouse.up();
    };
    const namedAgent = rail.getByRole('button', {name:`Codex in ${tmux.cwd}, open agent`, exact:true});
    const longPath = rail.getByRole('button', {name:`Codex in ${codex.worktree}, open agent`, exact:true}).locator('.agent-prefix');
    const prefixWidth = (await longPath.boundingBox()).width;
    const sessionRow = rail.locator('#tabs .tab-row').first();
    assert.equal((await namedAgent.boundingBox()).height, (await sessionRow.boundingBox()).height);
    await dragRail(260);
    await waitForRailWidth(260);
    assert((await longPath.boundingBox()).width > prefixWidth);
    assert.equal(await longPath.textContent(), '/home/fixture/work/projects/');
    await dragRail(160);
    await waitForRailWidth(160);
    const [prefix, folder] = await longPath.locator('..').evaluate(path => [...path.children].map(part => ({
      overflow:part.scrollWidth > part.clientWidth, direction:getComputedStyle(part).direction
    })));
    assert.deepEqual(prefix, {overflow:true, direction:'rtl'});
    assert.deepEqual(folder, {overflow:false, direction:'rtl'});

    await dragRail(55);
    assert.equal(await rail.getAttribute('data-mode'), 'icons');
    await waitForRailWidth(46);
    assert(!(await longPath.isVisible()));
    const tooltip = page.getByRole('tooltip');
    const agentIcon = namedAgent.locator('.agent-mark');
    await agentIcon.hover();
    assert.equal(await tooltip.textContent(), 'Codex · ' + tmux.cwd);
    assert((await tooltip.boundingBox()).x > (await agentIcon.boundingBox()).x);
    await sessionRow.locator('.tab-mode svg').hover();
    assert.match(await tooltip.textContent(), /^fixture@agent-vault-fixture\.trycloudflare\.com/);

    const before = await traffic();
    const dragIcon = async (icon, target) => {
      const start = await icon.boundingBox();
      const end = await target.boundingBox();
      await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
      await page.mouse.down();
      await page.mouse.move(end.x + end.width * .9, end.y + end.height / 2, {steps:12});
      await page.locator('.dock-target[data-highlight="true"]').waitFor();
      await page.mouse.up();
    };
    const hostPanel = page.locator('#panes .terminal-panel').first();
    await dragIcon(agentIcon, hostPanel);
    await chat.getByText('Exact restored conversation').waitFor();
    await dragIcon(sessionRow.locator('.tab-mode svg'), activePanel);
    assert.equal(await activePanel.getAttribute('id'), 'terminal-1');
    assert.deepEqual(await traffic(), before);

    await dragRail(0);
    assert.equal(await arrow.getAttribute('aria-expanded'), 'false');
    await page.reload();
    await unlock();
    assert.equal(await arrow.getAttribute('aria-expanded'), 'false');
    await arrow.click();
    assert.equal(await rail.getAttribute('data-mode'), 'icons');
    await waitForRailWidth(46);
    await grip.press('ArrowRight');
    await waitForRailWidth(160);
    await arrow.click();
    await arrow.click();
    await waitForRailWidth(160);
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error('Saved agent workspace', await traffic(), await page.locator('.terminal-panel[data-active="true"] .agent-chat-view')
      .evaluateAll(views => views.map(view => ({hidden:view.hidden, status:view.querySelector('.agent-chat-compose [role="status"]')?.textContent}))));
    throw error;
  } finally {
    await page.close();
  }
}

try {
  for (const mode of ['legacy', 'inventory', 'desktop']) {
    const supported = mode !== 'legacy';
    const desktop = mode === 'desktop';
    const page = await browser.newPage({viewport:{width:390, height:844}});
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    if (!process.env.TTY_LIVE) await page.route(site, route => route.fulfill({body:pageHTML, contentType:'text/html'}));
    await page.addInitScript(({supported, desktop, fixture}) => {
      const state = window.agentFixture = {requests:[], terminalKeys:[], agentKeys:[], desktopRequests:[], forks:[], attached:[]};
      const capabilities = {agent_control_v1:true, agent_workspace_v1:true, agent_capture_v1:true};
      window.SpeechRecognition = class {
        start() { state.voice = this; }
        abort() { if (state.voice === this) state.voice = null; }
      };
      class Socket {
        readyState = WebSocket.CONNECTING;

        constructor() {
          queueMicrotask(() => {
            this.readyState = WebSocket.OPEN;
            this.onopen?.();
          });
        }

        reply(payload) {
          queueMicrotask(() => this.onmessage?.({
            data:payload instanceof ArrayBuffer ? payload : JSON.stringify(payload)
          }));
        }

        send(raw) {
          if (typeof raw !== 'string') {
            (this.agent ? state.agentKeys : state.terminalKeys).push(new TextDecoder().decode(raw));
            return;
          }
          const request = JSON.parse(raw);
          if (request.type === 'hello') {
            state.terminal = this;
            if (supported && request.agent_control_v1 !== true) throw new Error('Agent capability was not offered.');
            this.reply({type:'ready', v:1, session:'a'.repeat(32), resume:'A'.repeat(43),
              ...(supported ? capabilities : {}), desktop});
            this.reply(new TextEncoder().encode('\x1b]5379;qtty;fixture\x07').buffer);
          }
          if (request.type === 'fork') {
            state.forks.push(request);
            state.attached.push(this);
            this.viewport = {cols:request.cols, rows:request.rows};
            const item = fixture.result.sessions.find(item => item.id === request.agent?.id);
            this.agent = item?.runtimeId;
            this.reply({type:'ready', v:1, session:request.agent.id, resume:'B'.repeat(43), ...capabilities});
            const text = `Assistant: ${this.agent} live Chat\r\n\r\n`;
            const viewport = this.agent === 'pi' ? '\x1b]5379;snapshot;120;94\x07' + text + '\x1b[94;1H┃ ' : text;
            this.reply(new TextEncoder().encode(viewport).buffer);
          }
          if (request.type.startsWith('desktop')) state.desktopRequests.push(request);
          if (request.type === 'resize') this.viewport = {cols:request.cols, rows:request.rows};
          if (request.type === 'ping') this.reply({type:'pong', in:0});
          if (request.type === 'agent-control') {
            state.requests.push(request);
            this.reply({...fixture, requestId:request.requestId});
          }
        }

        close() {
          this.readyState = WebSocket.CLOSED;
          queueMicrotask(() => this.onclose?.({}));
        }
      }
      Object.defineProperty(window, 'TTYTerminalSocket', {get:() => Socket, set() {}});
    }, {supported, desktop, fixture});
    await page.goto(site);
    await page.locator('#endpoint').fill(site + '#tty=v3.' + 'a'.repeat(64) + '.' + 'A'.repeat(43));
    await page.locator('#username').fill('fixture');
    await page.locator('#connect').click();
    await page.getByRole('button', {name:'Terminal sharing for pane 1'}).waitFor();
    await page.locator('#connect-dialog').waitFor({state:'hidden'});
    const sidebarToggle = page.locator('#toggle-sessions');
    if (await sidebarToggle.getAttribute('aria-expanded') === 'false') await sidebarToggle.click();
    assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'true');

    const list = page.locator('.sidebar-content > #sidebar-agents');
    if (supported) {
      await list.waitFor();
      assert.equal(await list.getByRole('listitem').count(), 5);
      assert.equal(await list.getByRole('button', {name:/background-worker/}).count(), 0);
      for (const width of [960, 390]) {
        await page.setViewportSize({width, height:844});
        const edges = await list.evaluate(agents => {
          const sidebar = agents.parentElement;
          const divider = agents.getBoundingClientRect();
          const add = sidebar.querySelector('.sidebar-sessions > #add-sidebar-session').getBoundingClientRect();
          const row = agents.querySelector('.agent-row').getBoundingClientRect();
          return {
            fullWidth: divider.left === sidebar.getBoundingClientRect().left && divider.width === sidebar.clientWidth,
            border: getComputedStyle(agents).borderTopWidth,
            rowsAligned: row.left === add.left && row.right === add.right,
            inset: row.left - divider.left
          };
        });
        assert.deepEqual(edges, {fullWidth:true, border:'1px', rowsAligned:true, inset:width < 560 ? 4 : 7});
      }
      assert.equal(await list.locator('.agent-folder').first().textContent(), 'tty-agent-fixture');
      assert.equal(await list.locator('.agent-prefix').first().textContent(), '/home/fixture/work/projects/');
      assert(await list.locator('.agent-prefix').first().evaluate(element => element.scrollWidth > element.clientWidth));
      assert.equal(await list.locator('use[href="#agent-mark-pi"]').count(), 1);
      assert.equal(await list.locator('use[href="#agent-mark-omnius"]').count(), 1);
      const hermes = list.locator('use[href="#agent-mark-hermes"]');
      const offset = await hermes.evaluate(use => {
        const glyph = use.getBBox();
        const icon = use.ownerSVGElement;
        return Math.hypot(glyph.x + glyph.width / 2 - icon.clientWidth / 2,
          glyph.y + glyph.height / 2 - icon.clientHeight / 2);
      });
      assert(offset < 1.5, 'The Hermes mark must be centered within its icon');
      assert.equal(await page.getByRole('button', {name:'Agents', exact:true}).count(), 0);
      const codexRow = list.getByTitle('Codex · ' + codex.worktree, {exact:true});
      const icon = codexRow.locator('.agent-mark');
      const [textBox, iconBox] = await Promise.all([codexRow.locator('.agent-path').boundingBox(), icon.boundingBox()]);
      assert(textBox.x + textBox.width <= iconBox.x);
      assert(await icon.locator('use').evaluate(use => use.getBBox().width > 0));
      const requests = await page.evaluate(() => window.agentFixture.requests);
      assert(requests.length > 0 && requests.every(request => request.method === 'agent.capture.inventory'));
      assert(requests.every(request => request.session === 'a'.repeat(32) && request.resume === 'A'.repeat(43)));
      await codexRow.press('Enter');
      const main = page.locator('#terminal-1');
      const mode = main.getByRole('button', {name:'Agent chat view'});
      const composer = main.locator('.agent-compose-box');
      const prompt = main.getByLabel('Agent message');
      await composer.waitFor();
      assert.equal(await mode.getAttribute('aria-pressed'), 'true');
      await mode.click();
      await page.keyboard.type('fixture-input');
      assert.equal(await page.evaluate(() => window.agentFixture.terminalKeys.join('')), 'fixture-input');

      const source = await icon.boundingBox();
      const bounds = await main.boundingBox();
      const dragToWorkspace = async (box, target) => {
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(target.x + target.width * .9, target.y + target.height / 2, {steps:10});
        await page.locator('.dock-target[data-highlight="true"]').waitFor();
        await page.mouse.up();
      };
      await dragToWorkspace(source, bounds);
      assert.equal(await page.locator('#panes .terminal-panel').count(), 1);
      const pi = list.getByRole('button', {name:/Pi in .*pi-project, open agent/});
      await dragToWorkspace(await pi.locator('.agent-folder').boundingBox(), await main.boundingBox());
      const attached = page.locator('#terminal-2');
      await attached.getByLabel('Live agent conversation').getByText('pi live Chat').waitFor();
      const piPrompt = attached.getByLabel('Agent message');
      await piPrompt.fill('message for Pi');
      await piPrompt.press('Enter');
      await page.waitForFunction(() => window.agentFixture.agentKeys.join('') === 'message for Pi');
      await page.evaluate(() => window.agentFixture.attached[0].reply(new TextEncoder().encode(
        '\x1b[94;1H┃ message for Pi').buffer));
      await page.waitForFunction(() => window.agentFixture.agentKeys.join('') === 'message for Pi\r');
      assert.equal(await piPrompt.inputValue(), '');
      const operations = await page.evaluate(() => ({desktop:window.agentFixture.desktopRequests, forks:window.agentFixture.forks}));
      assert.deepEqual(operations.desktop, []);
      assert.deepEqual(operations.forks.map(fork => fork.agent), [{id:'e'.repeat(32)}]);
      assert.equal(await attached.locator('.desktop-screen, .desktop-source-menu').count(), 0);
      assert.equal(await page.locator('#panes > .pane-split[data-axis="row"]').count(), 1);
      assert.equal(await page.locator('#panes .terminal-panel').count(), 2);

      await dragToWorkspace(await icon.boundingBox(), await attached.boundingBox());
      await composer.waitFor();
      await mode.click();
      assert((await main.boundingBox()).x > (await attached.boundingBox()).x);
      await page.keyboard.type('-after-dock');
      assert.equal(await page.evaluate(() => window.agentFixture.terminalKeys.join('')), 'fixture-input-after-dock');
      await codexRow.press('Enter');
      await composer.waitFor();

      if (browserName === 'chromium') {
        const cdp = await page.context().newCDPSession(page);
        const omnius = await list.getByRole('button', {name:/Omnius in .*omnius-project, open agent/}).boundingBox();
        const destination = await main.boundingBox();
        const touch = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints});
        await touch('touchStart', [{x:omnius.x + omnius.width / 2, y:omnius.y + omnius.height / 2}]);
        await touch('touchMove', [{x:destination.x + destination.width * .7, y:destination.y + destination.height * .1}]);
        await page.locator('.dock-target[data-highlight="true"]').waitFor();
        await touch('touchEnd', []);
        await page.locator('#terminal-3').getByLabel('Live agent conversation').getByText('omnius live Chat').waitFor();
        const mobileChat = page.locator('#terminal-3');
        const divider = mobileChat.locator('..').getByRole('separator', {name:'Resize terminal panes'});
        const before = await mobileChat.boundingBox();
        const sibling = await main.boundingBox();
        assert(before.y + before.height <= sibling.y + 1, 'The active Chat must stay above its sibling');
        const viewport = await page.evaluate(() => window.agentFixture.attached.at(-1).viewport);
        assert(viewport.cols >= 80 && viewport.rows >= 24, 'A narrow Chat must retain a usable terminal viewport');
        const grip = await divider.boundingBox();
        const point = {x:grip.x + grip.width / 2, y:grip.y + grip.height / 2};
        await touch('touchStart', [point]);
        await touch('touchMove', [{...point, y:point.y + 45}]);
        await touch('touchEnd', []);
        const after = await mobileChat.boundingBox();
        assert(after.height > before.height + 30, 'Touch resizing must change the Chat height');
        assert(after.y + after.height <= (await main.boundingBox()).y + 1);
      }

      if (desktop) {
        await page.setViewportSize({width:960, height:844});
        await main.getByRole('button', {name:'Open desktop for terminal pane 1'}).click();
        await page.locator('#terminal-1[data-desktop]').waitFor();
        await codexRow.press('Enter');
        await page.locator('#terminal-1[data-desktop]').waitFor({state:'detached'});
      }

      const send = main.getByRole('button', {name:'Send', exact:true});
      const agentOutput = output => page.evaluate(text => {
        window.agentFixture.terminal.reply(new TextEncoder().encode(text).buffer);
      }, output);
      const sent = suffix => page.waitForFunction(value => window.agentFixture.terminalKeys.join('').endsWith(value), suffix);
      await prompt.fill('first line\nsecond line');
      assert.equal(await composer.getAttribute('data-multiline'), 'true');
      await main.getByRole('button', {name:'Expand message box'}).click();
      assert.equal(await composer.getAttribute('data-expanded'), 'true');
      await prompt.press('Escape');
      assert.equal(await composer.getAttribute('data-expanded'), 'false');
      assert.equal(await prompt.inputValue(), 'first line\nsecond line');
      await prompt.fill('');
      await main.getByRole('button', {name:'Add to message'}).click();
      await main.getByRole('menuitem', {name:'Mention the agent'}).click();
      await main.getByRole('option', {name:'@agent'}).waitFor();
      await prompt.press('Tab');
      assert.equal(await prompt.inputValue(), '@agent ');
      await prompt.fill('queued for the attached qtty');
      await prompt.press('Enter');
      await sent('queued for the attached qtty');
      assert.equal(await prompt.inputValue(), 'queued for the attached qtty');
      assert.equal(await page.evaluate(() => window.agentFixture.terminalKeys.join('')),
        'fixture-input-after-dockqueued for the attached qtty');
      await agentOutput('queued for the attached qtty');
      await sent('queued for the attached qtty\r');
      await page.waitForFunction(() => document.querySelector('.agent-compose-input').value === '');
      await agentOutput('\r\n\x1b[?2004h');

      const speak = text => page.evaluate(text => {
        const result = [{transcript:text}];
        result.isFinal = true;
        window.agentFixture.voice.onresult({resultIndex:0, results:[result]});
      }, text);
      await main.getByRole('button', {name:'Dictate', exact:true}).click();
      await speak('draft from dictation');
      assert.equal(await prompt.inputValue(), 'draft from dictation');
      await main.getByRole('button', {name:'Stop dictation'}).click();
      await prompt.fill('');
      await main.getByRole('button', {name:'Start voice mode'}).click();
      await speak('voice message');
      await sent('\x1b[200~voice message\x1b[201~\r');
      assert.equal(await page.evaluate(() => window.agentFixture.terminalKeys.join('')),
        'fixture-input-after-dockqueued for the attached qtty\r\x1b[200~voice message\x1b[201~\r');
      await main.getByRole('button', {name:'End voice mode'}).click();

      await agentOutput('Assistant: **fixture answer**\r\n');
      await main.locator('article[data-role="assistant"]').filter({hasText:'fixture answer'})
        .getByRole('button', {name:'Reply to the agent'}).click();
      await prompt.fill('follow-up');
      await send.click();
      const followUp = '\x1b[200~Replying to: "**fixture answer**"\rfollow-up\x1b[201~\r';
      await sent(followUp);
      assert.equal(await page.evaluate(() => window.agentFixture.terminalKeys.join('')),
        'fixture-input-after-dockqueued for the attached qtty\r\x1b[200~voice message\x1b[201~\r' + followUp);

      await prompt.fill('multiline');
      await prompt.press('End');
      await prompt.press('Shift+Enter');
      await prompt.press('x');
      assert.equal(await prompt.inputValue(), 'multiline\nx');
      await prompt.press('Enter');
      await sent('\x1b[200~multiline\rx\x1b[201~\r');

      await prompt.fill('@co');
      await main.getByRole('option', {name:'@codex'}).waitFor();
      await prompt.press('Enter');
      await sent('\x1b[200~@co\x1b[201~\r');

      await prompt.fill('Mobile soft keyboard');
      await prompt.evaluate(input => input.dispatchEvent(new InputEvent('beforeinput', {
        inputType:'insertLineBreak', cancelable:true, bubbles:true
      })));
      const softSend = '\x1b[200~Mobile soft keyboard\x1b[201~\r';
      await sent(softSend);

      await prompt.fill('Keep this draft separate from output');
      await agentOutput('\x1b[2J\x1b[H› Historical question\r\n▸ Explored files · ran 1 command\r\n'
        + '• Live answer belongs in Chat\r\n\r\n› Draft still in the terminal');
      await main.locator('article[data-role="assistant"]').getByText('Live answer belongs in Chat').waitFor();
      assert.equal(await main.locator('article[data-role="user"]').getByText('Historical question').count(), 1);
      assert.equal(await main.locator('article[data-role="user"]').getByText(/Explored files|Draft still/).count(), 0);
      assert.equal(await prompt.inputValue(), 'Keep this draft separate from output');
      const sourceCode = 'const text = "' + 'a'.repeat(90) + ' <img src=x onerror=alert(1)>";';
      await agentOutput('\x1b[2J\x1b[H• Example code\r\n\r\n```js\r\n' + sourceCode + '\r\n```\r\n\r\n› ');
      const code = main.locator('.agent-chat-code');
      await code.waitFor();
      assert.equal(await code.locator('code').textContent(), sourceCode);
      assert.equal(await code.locator('img').count(), 0);
      assert.equal(await code.locator('.hljs-keyword').textContent(), 'const');
      assert(await code.evaluate(element => getComputedStyle(element).whiteSpace === 'pre-wrap' &&
        element.scrollWidth <= element.clientWidth));
      assert.equal(await code.locator('..').evaluate(message => getComputedStyle(message).backgroundColor), 'rgb(34, 34, 34)');

      const log = main.getByLabel('Live agent conversation');
      const jump = main.getByRole('button', {name:'Jump to bottom'});
      await agentOutput('\x1b[3J\x1b[2J\x1b[H' + Array.from({length:36}, (_, index) =>
        'Assistant: Scroll fixture ' + (index + 1)).join('\r\n') + '\r\n› ');
      await log.getByText('Scroll fixture 36').waitFor();
      assert.equal(await jump.count(), 0);
      assert.equal(await log.evaluate(element => getComputedStyle(element).scrollbarColor), 'rgb(80, 80, 80) rgb(27, 27, 27)');
      await log.evaluate(element => { element.scrollTop = 0; });
      await jump.waitFor();
      const [buttonBox, logBox] = await Promise.all([jump.boundingBox(), log.boundingBox()]);
      assert(Math.abs(buttonBox.x + buttonBox.width / 2 - logBox.x - logBox.width / 2) < 2);
      await agentOutput('\r\nAssistant: Arrived while reading\r\n› ');
      await log.getByText('Arrived while reading').waitFor();
      assert.equal(await log.evaluate(element => element.scrollTop), 0);
      await jump.click();
      await jump.waitFor({state:'hidden'});
      await agentOutput('\r\nAssistant: Arrived while following\r\n› ');
      await log.getByText('Arrived while following').waitFor();
      assert(await log.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight <= 1));
      await agentOutput('\x1b[3J\x1b[2J\x1b[H› ');

      const model = main.getByRole('button', {name:'Model', exact:true});
      const dialog = main.getByRole('dialog', {name:'Model picker'});
      await prompt.fill('Unsent browser draft');
      await model.click();
      await dialog.waitFor();
      assert(await composer.isVisible());
      assert(await dialog.evaluate(element => element.parentElement.matches('.agent-compose-box') &&
        element.getBoundingClientRect().bottom < element.parentElement.getBoundingClientRect().top && !element.closest('dialog')));
      assert.equal(await model.getAttribute('aria-expanded'), 'true');
      await sent(softSend + '/model');
      await page.keyboard.press('Enter');
      await sent(softSend + '/model');
      await agentOutput('\x1b[2J\x1b[H› /model   Keyboard hint\r\n  /model    Switch model\x1b[1;9H');
      await sent(softSend + '/model\r');
      await agentOutput('\x1b[2J\x1b[H› /model');
      await sent(softSend + '/model\r\r');
      await agentOutput('\x1b[2J\x1b[HSelect Model and Effort\r\n\r\n› 1. Installed model A (current)  Fast model\r\n  2. Installed model B\r\n  enter select · esc back');
      await dialog.getByRole('button', {name:/Installed model A/}).waitFor();
      assert.equal(await dialog.getByRole('button', {name:/Installed model A/}).getAttribute('aria-current'), 'true');
      await dialog.getByRole('button', {name:/Installed model B/}).click();
      await sent('/model\r\r\x1b[B');
      await agentOutput('\x1b[2J\x1b[HSelect Model and Effort\r\n\r\n  1. Installed model A (current)\r\n› 2. Installed model B\r\n  enter select · esc back');
      await dialog.getByRole('button', {name:/Installed model B/}).and(dialog.locator('[aria-current]')).waitFor();
      await dialog.getByRole('button', {name:'Select', exact:true}).click();
      await sent('/model\r\r\x1b[B\r');
      await agentOutput('\x1b[2J\x1b[HSelect Reasoning Level for Installed model B\r\n\r\n› 1. Low\r\n  2. High\r\n  enter default · s session · esc back');
      await dialog.getByRole('heading', {name:/Select Reasoning Level/}).waitFor();
      await dialog.getByRole('button', {name:'Apply to this session'}).click();
      await sent('/model\r\r\x1b[B\rs');
      await agentOutput('\x1b[2J\x1b[H› Ask Codex to do anything\x1b[1;3H');
      await dialog.waitFor({state:'hidden'});
      assert.equal(await model.getAttribute('aria-expanded'), 'false');
      assert.equal(await prompt.inputValue(), 'Unsent browser draft');
      assert(await prompt.evaluate(input => document.activeElement === input));
      assert.equal(await mode.getAttribute('aria-pressed'), 'true');
      assert.equal(await main.locator('.agent-chat-log').getByText(/Installed model [AB]/).count(), 0);

      const markdown = '**TTY now sends multiline drafts.** [Open TTY](https://tty.pointblankllc.com/)\n\n'
        + 'Quick Tunnel is on `latest`.\n\n- One\n- Two\n\n| Platform | Build |\n| --- | --- |\n| Linux | 2.13.7 |\n\n'
        + '![Remote](https://preview-external.invalid/image.png) [Bad](javascript:alert(1)) <img src=x onerror=alert(1)>';
      const history = [{role:'user', text:'*Render this*'}, {role:'assistant', text:markdown}];
      await agentOutput('\x1b]5379;transcript;' + JSON.stringify(history) + '\x07');
      const answer = log.locator('article[data-role="assistant"]');
      await answer.getByRole('link', {name:'Open TTY'}).waitFor();
      assert.equal(await log.locator('article[data-role="user"] em').textContent(), 'Render this');
      assert.equal(await answer.locator('strong').textContent(), 'TTY now sends multiline drafts.');
      assert.equal(await answer.locator('code').textContent(), 'latest');
      assert.equal(await answer.locator('li').count(), 2);
      assert.equal(await answer.locator('td').last().textContent(), '2.13.7');
      assert.equal(await answer.locator('img, script, [onerror]').count(), 0);
      assert.equal(await answer.locator('a').count(), 1);
      assert.equal(await answer.locator('a').getAttribute('href'), 'https://tty.pointblankllc.com/');
      assert.equal(await answer.locator('a').getAttribute('rel'), 'noopener noreferrer');
      assert.equal(await answer.locator('a').getAttribute('target'), '_blank');
      assert.equal(await prompt.inputValue(), 'Unsent browser draft');
      await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
        configurable:true, value:{writeText:async text => { window.copiedMessage = text; }}
      }));
      await answer.getByRole('button', {name:'Copy message'}).click();
      assert.equal(await page.evaluate(() => window.copiedMessage), markdown);

      await prompt.fill('Draft preserved after disconnect');
      await model.click();
      await dialog.waitFor();
      await page.evaluate(() => window.agentFixture.terminal.reply(new TextEncoder().encode('\x1b]5379;qtty;\x07').buffer));
      await dialog.waitFor({state:'hidden'});
      await main.getByText('The attached agent terminal is unavailable.').waitFor();
      assert(await prompt.isDisabled());
      assert(await send.isDisabled());

      await page.evaluate(() => {
        window.agentFixture.terminal.close();
        for (const socket of window.agentFixture.attached) socket.close();
      });
      await list.waitFor({state:'hidden'});
    } else {
      await list.waitFor({state:'hidden'});
      assert.deepEqual(await page.evaluate(() => window.agentFixture.requests), []);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  await testSavedAgentWorkspace();
  console.log(browserName + ' agent inventory and encrypted agent resume fixtures passed.');
} finally {
  await browser.close();
}
