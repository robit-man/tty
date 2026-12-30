import assert from 'node:assert/strict';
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
  {id:'e'.repeat(32), runtimeId:'pi', cwd:'/home/fixture/projects/pi-project', status:'live', confidence:'unverified'},
  {...tmux, id:'f'.repeat(32), runtimeId:'omnius', cwd:'/home/fixture/projects/omnius-project'}
);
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
      const state = window.agentFixture = {requests:[], terminalKeys:[], desktopRequests:[], forks:[]};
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
            state.terminalKeys.push(new TextDecoder().decode(raw));
            return;
          }
          const request = JSON.parse(raw);
          if (request.type === 'hello') {
            state.terminal = this;
            if (supported && request.agent_control_v1 !== true) throw new Error('Agent capability was not offered.');
            this.reply({type:'ready', v:1, session:'a'.repeat(32), resume:'A'.repeat(43),
              ...(supported ? {agent_control_v1:true} : {}), desktop});
            this.reply(new TextEncoder().encode('\x1b]5379;qtty;fixture\x07').buffer);
          }
          if (request.type === 'fork') state.forks.push(request);
          if (request.type.startsWith('desktop')) state.desktopRequests.push(request);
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
      const codexRow = list.getByTitle('Codex · ' + codex.worktree, {exact:true});
      const icon = codexRow.locator('.agent-mark');
      const [textBox, iconBox] = await Promise.all([codexRow.locator('.agent-path').boundingBox(), icon.boundingBox()]);
      assert(textBox.x + textBox.width <= iconBox.x);
      assert(await icon.locator('use').evaluate(use => use.getBBox().width > 0));
      const requests = await page.evaluate(() => window.agentFixture.requests);
      assert(requests.length > 0 && requests.every(request => request.method === 'agent.inventory.get'));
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
      const status = page.locator('#terminal-2');
      await status.getByRole('status').getByText('Running', {exact:true}).waitFor();
      await status.getByText('This running process has no attachable terminal.', {exact:false}).waitFor();
      const operations = await page.evaluate(() => ({desktop:window.agentFixture.desktopRequests, forks:window.agentFixture.forks}));
      assert.deepEqual(operations, {desktop:[], forks:[]});
      assert.equal(await status.locator('.desktop-screen, .desktop-source-menu').count(), 0);
      assert.equal(await page.locator('#panes > .pane-split[data-axis="row"]').count(), 1);
      assert.equal(await status.locator('.agent-status-view').getByText(/pi-project/).count(), 1);
      assert.equal(await status.locator('.terminal-with-padding').isVisible(), false);
      assert.equal(await page.locator('#panes .terminal-panel').count(), 2);

      await dragToWorkspace(await icon.boundingBox(), await status.boundingBox());
      await composer.waitFor();
      await mode.click();
      assert((await main.boundingBox()).x > (await status.boundingBox()).x);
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
        await page.locator('#terminal-3 .agent-status-view').getByText(/omnius-project/).waitFor();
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

      await agentOutput('Assistant: fixture answer\r\n');
      await main.locator('article[data-role="assistant"]').filter({hasText:'fixture answer'})
        .getByRole('button', {name:'Reply to the agent'}).click();
      await prompt.fill('follow-up');
      await send.click();
      const followUp = '\x1b[200~Replying to: "fixture answer"\rfollow-up\x1b[201~\r';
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
      await agentOutput('\r\n');

      const model = main.getByRole('button', {name:'Model', exact:true});
      const dialog = main.getByRole('dialog', {name:'Model picker'});
      await prompt.fill('Unsent browser draft');
      await model.click();
      await dialog.waitFor();
      assert(await composer.isVisible());
      await sent(softSend + '/model');
      await page.keyboard.press('Enter');
      await sent(softSend + '/model');
      await agentOutput('\x1b[2J\x1b[H› /model');
      await sent(softSend + '/model\r');
      await agentOutput('\x1b[2J\x1b[HSelect Model and Effort\r\n\r\n› 1. Installed model A (current)  Fast model\r\n  2. Installed model B\r\n  enter select · esc back');
      await dialog.getByRole('button', {name:/Installed model A/}).waitFor();
      assert.equal(await dialog.getByRole('button', {name:/Installed model A/}).getAttribute('aria-current'), 'true');
      await dialog.getByRole('button', {name:/Installed model B/}).click();
      await sent('/model\r\x1b[B');
      await agentOutput('\x1b[2J\x1b[HSelect Model and Effort\r\n\r\n  1. Installed model A (current)\r\n› 2. Installed model B\r\n  enter select · esc back');
      await dialog.getByRole('button', {name:/Installed model B/}).and(dialog.locator('[aria-current]')).waitFor();
      await dialog.getByRole('button', {name:'Select', exact:true}).click();
      await sent('/model\r\x1b[B\r');
      await agentOutput('\x1b[2J\x1b[HSelect Reasoning Level for Installed model B\r\n\r\n› 1. Low\r\n  2. High\r\n  enter default · s session · esc back');
      await dialog.getByRole('heading', {name:/Select Reasoning Level/}).waitFor();
      await dialog.getByRole('button', {name:'Apply to this session'}).click();
      await sent('/model\r\x1b[B\rs');
      await agentOutput('\x1b[2J\x1b[H› Ask Codex to do anything\x1b[1;3H');
      await dialog.waitFor({state:'hidden'});
      assert.equal(await prompt.inputValue(), 'Unsent browser draft');
      assert(await prompt.evaluate(input => document.activeElement === input));
      assert.equal(await mode.getAttribute('aria-pressed'), 'true');
      assert.equal(await main.locator('.agent-chat-log').getByText(/Installed model [AB]/).count(), 0);

      await prompt.fill('Draft preserved after disconnect');
      await model.click();
      await dialog.waitFor();
      await page.evaluate(() => window.agentFixture.terminal.reply(new TextEncoder().encode('\x1b]5379;qtty;\x07').buffer));
      await dialog.waitFor({state:'hidden'});
      await main.getByText('The attached agent terminal is unavailable.').waitFor();
      assert(await prompt.isDisabled());
      assert(await send.isDisabled());

      await page.evaluate(() => window.agentFixture.terminal.close());
      await list.waitFor({state:'hidden'});
      await status.getByRole('status').getByText('Host disconnected', {exact:true}).waitFor();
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
