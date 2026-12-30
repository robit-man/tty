import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const playwright = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const browserName = process.env.TTY_BROWSER || 'chromium';
const browser = await playwright[browserName].launch({executablePath:process.env.TTY_BROWSER_EXECUTABLE});
const site = 'https://tty-fixture.test/';
const [pageHTML, fixtureText] = await Promise.all([
  readFile(resolve('index.html'), 'utf8'),
  readFile(new URL('../protocols/agent-control-v1/fixtures.json', import.meta.url), 'utf8')
]);
const fixture = JSON.parse(fixtureText).success;
try {
  for (const supported of [false, true]) {
    const page = await browser.newPage({viewport:{width:390, height:844}});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route(site, route => route.fulfill({body:pageHTML, contentType:'text/html'}));
    await page.addInitScript(({supported, fixture}) => {
      const state = window.agentFixture = {requests:[], terminalKeys:[]};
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
            state.terminalKeys.push(new TextDecoder().decode(raw));
            return;
          }
          const request = JSON.parse(raw);
          if (request.type === 'hello') {
            state.terminal = this;
            if (supported && request.agent_control_v1 !== true) throw new Error('Agent capability was not offered.');
            this.reply({type:'ready', v:1, session:'a'.repeat(32), resume:'A'.repeat(43),
              ...(supported ? {agent_control_v1:true} : {})});
            this.reply(new TextEncoder().encode('\x1b]5379;qtty;fixture\x07').buffer);
          }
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
    }, {supported, fixture});
    await page.goto(site);
    await page.locator('#endpoint').fill(site + '#tty=v3.' + 'a'.repeat(64) + '.' + 'A'.repeat(43));
    await page.locator('#username').fill('fixture');
    await page.locator('#connect').click();
    await page.getByRole('button', {name:'Terminal sharing for pane 1'}).waitFor();
    await page.locator('#connect-dialog').waitFor({state:'hidden'});
    const sidebarToggle = page.locator('#toggle-sessions');
    if (await sidebarToggle.getAttribute('aria-expanded') === 'false') await sidebarToggle.click();
    assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'true');

    const agents = page.getByRole('button', {name:'Agents', exact:true});
    if (supported) {
      await page.waitForFunction(() => window.agentFixture.requests.length === 1);
      await agents.waitFor();
      await agents.focus();
      assert.equal(await page.evaluate(() => document.activeElement.id), 'open-agents');
      await page.keyboard.press('Enter');
      const panel = page.getByRole('dialog', {name:'Agents'});
      await panel.waitFor({timeout:8000}).catch(error => {
        if (errors.length) throw new Error(errors.join('\n'));
        throw error;
      });
      await panel.getByText('Codex · QTTY fixture · /tmp/tty-agent-fixture').waitFor();
      await panel.getByText('Codex · tmux pane %1 · /tmp/tty-agent-tmux').waitFor();
      assert.equal(await panel.getByRole('listitem').count(), 2);
      const requests = await page.evaluate(() => window.agentFixture.requests);
      assert(requests.every(request => request.method === 'agent.inventory.get'));
      assert(requests.every(request => request.session === 'a'.repeat(32) && request.resume === 'A'.repeat(43)));
      await panel.getByRole('button', {name:'Show terminal 1'}).click();
      await panel.waitFor({state:'hidden'});
      await page.keyboard.type('fixture-input');
      assert.equal(await page.evaluate(() => window.agentFixture.terminalKeys.join('')), 'fixture-input');
      await agents.click();
      await panel.getByText('Codex · QTTY fixture · /tmp/tty-agent-fixture').waitFor();
      await page.evaluate(() => window.agentFixture.terminal.close());
      await panel.getByText('Host disconnected. Showing the last scan.', {exact:true}).waitFor();
      assert.equal(await panel.getByRole('button', {name:'Refresh'}).isDisabled(), true);
      assert.equal(await panel.getByRole('button', {name:'Show terminal 1'}).count(), 0);
    } else {
      await agents.click();
      const panel = page.getByRole('dialog', {name:'Agents'});
      await panel.getByText('Agent inventory requires a compatible Quick Tunnel host.', {exact:true}).waitFor();
      assert.equal(await panel.getByRole('button', {name:'Refresh'}).count(), 0);
      assert.deepEqual(await page.evaluate(() => window.agentFixture.requests), []);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(browserName + ' agent inventory UI fixture passed.');
} finally {
  await browser.close();
}
