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
const [codex, tmux] = fixture.result.sessions;
codex.cwd = '/home/fixture/work/projects/tty-agent-fixture/src';
codex.worktree = '/home/fixture/work/projects/tty-agent-fixture';
fixture.result.sessions.push(
  {...tmux, id:'e'.repeat(32), runtimeId:'pi', cwd:'/home/fixture/projects/pi-project'},
  {...tmux, id:'f'.repeat(32), runtimeId:'omnius', cwd:'/home/fixture/projects/omnius-project'}
);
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

    const list = page.locator('.sidebar-content > #sidebar-agents');
    if (supported) {
      await list.waitFor();
      assert.equal(await list.getByRole('listitem').count(), 4);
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
      assert.equal(await list.locator('.agent-prefix').first().textContent(), '…/projects/');
      assert.equal(await list.locator('use[href="#agent-mark-pi"]').count(), 1);
      assert.equal(await list.locator('use[href="#agent-mark-omnius"]').count(), 1);
      assert.equal(await page.getByRole('button', {name:'Agents', exact:true}).count(), 0);
      const codexRow = list.getByRole('button', {name:/Codex in .*tty-agent-fixture, show terminal/});
      const icon = codexRow.locator('.agent-mark');
      const [textBox, iconBox] = await Promise.all([codexRow.locator('.agent-path').boundingBox(), icon.boundingBox()]);
      assert(textBox.x + textBox.width <= iconBox.x);
      assert(await icon.locator('use').evaluate(use => use.getBBox().width > 0));
      const requests = await page.evaluate(() => window.agentFixture.requests);
      assert(requests.length > 0 && requests.every(request => request.method === 'agent.inventory.get'));
      assert(requests.every(request => request.session === 'a'.repeat(32) && request.resume === 'A'.repeat(43)));
      await codexRow.press('Enter');
      await page.keyboard.type('fixture-input');
      assert.equal(await page.evaluate(() => window.agentFixture.terminalKeys.join('')), 'fixture-input');
      await page.evaluate(() => window.agentFixture.terminal.close());
      await list.waitFor({state:'hidden'});
    } else {
      await list.waitFor({state:'hidden'});
      assert.deepEqual(await page.evaluate(() => window.agentFixture.requests), []);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(browserName + ' agent inventory UI fixture passed.');
} finally {
  await browser.close();
}
