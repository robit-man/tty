import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import xterm from '@xterm/headless';
import {agentModelScreen} from '../shared/tty-agent-composer.mjs';
import {
  agentDraftAtCursor, agentHelpOptions, agentInventoryRequest, agentTerminalMessages, createAgentTerminalSubmit,
  decodeAgentInventory, fetchAgentInventory
} from '../shared/tty-agent-wire.mjs';

const protocol = new URL('../protocols/agent-control-v1/', import.meta.url);
const fixture = JSON.parse(readFileSync(new URL('fixtures.json', protocol), 'utf8'));
const requestId = fixture.request.requestId;
const parseReply = response => decodeAgentInventory(JSON.stringify(response), requestId);

function modelScreen(lines, cursorX = 0, cursorY = lines.length - 1, command) {
  return agentModelScreen({baseY:0, cursorX, cursorY, getLine:index => index < lines.length
    ? {translateToString:(_, start, end) => lines[index].slice(start, end)} : null}, lines.length, command);
}

test('recognizes a staged model command only on the live input row', () => {
  assert.equal(modelScreen(['  /model to change', '› /model', '› an unsent prompt'], 18).command, false);
  assert.equal(modelScreen(['❯ /model       Switch model', '❯ /model'], 8).command, true);
  assert.equal(modelScreen(['› /model      Keyboard hint'], 8).command, true);
  assert.equal(modelScreen(['› draft text/model'], 18).command, false);
  assert.equal(modelScreen(['› unsent draft'], 14).draft, true);
  assert.equal(modelScreen(['› Ask Codex to do anything'], 2).draft, false);
  assert.equal(modelScreen(['/model', '', '→ model    Select model'], 6, 0).command, true);
  assert.equal(modelScreen(['      ┃  /models'], 16, 0, '/models').command, true);
});

test('reads the live Codex reasoning menu when the title and shortcut footer wrap', () => {
  const {menu} = modelScreen([
    '  Select Reasoning Level for', '  GPT-6.2 Sol', '', '› 1. Low (default)       ', '  2. High', '',
    '  enter default · s session ·', '  esc back'
  ]);
  assert.deepEqual(menu, {heading:'Select Reasoning Level for GPT-6.2 Sol', sessionOnly:true, effort:'', details:[],
    options:[{selected:true, text:'Low (default)'}, {selected:false, text:'High'}]});
});

test('reads Claude Code model descriptions, inline effort, and the session-only shortcut', () => {
  const {menu} = modelScreen([
    '  Select model', '  Your pick is the default for new sessions.', '',
    '  ❯ 1. Default (recommended) ✔  Use the default model (currently Opus 5.6)',
    '    2. Haiku                    Haiku 5.5 · Fastest for quick answers',
    '                                ($0.50/$2.50 for prompts over 100k)',
    '', '  ◐ Medium effort (default) ', '  ←/→ to adjust ',
    '  s to use this session only', '  · enter to save · esc to ', '  cancel'
  ]);
  assert.equal(menu.effort, 'Medium effort (default)');
  assert.equal(menu.sessionOnly, true);
  assert.deepEqual(menu.details, ['Your pick is the default for new sessions.']);
  assert.match(menu.options[1].text, /for prompts over 100k/);
  assert.equal(menu.options[0].selected, true);
});

test('reads Pi provider models and the numbered Gemini radio menu', () => {
  const {menu:pi} = modelScreen([
    'Only showing models from configured providers. Use /login to add providers.', '', '> ', '',
    '  fixture-alpha [local] ✓', '→ fixture-beta [local]', '  fixture-gamma [local]', '',
    '  Model Name: fixture-beta', '', '  Enter to select · Ctrl+S to set as default · Esc to cancel'
  ], 2, 2);
  assert.deepEqual(pi.options.map(({selected, text}) => [selected, text]), [
    [false, 'fixture-alpha [local] ✓'], [true, 'fixture-beta [local]'], [false, 'fixture-gamma [local]']
  ]);
  const {menu:gemini} = modelScreen([
    '│ Select Model                    │', '', '│ ● 1. Auto                      │',
    '│      Choose a model automatically│', '│   2. Manual                    │',
    '│ > Use the --model flag at startup│', '│ (Press Esc to close)            │'
  ]);
  assert.deepEqual(gemini.options.map(({selected, text}) => [selected, text]), [
    [true, 'Auto Choose a model automatically'], [false, 'Manual']
  ]);
});

test('reads the OpenCode model chooser over wrapped terminal cells', () => {
  const lines = [
    '           Select model                               esc', '', '           Search', '',
    '         ● Fixture Alpha', '           Fixture Beta', '           Fixture Gamma', '',
    '           View all integrations ctrl+a  Favorite ctrl+f'
  ];
  const buffer = {baseY:0, cursorX:11, cursorY:2, getLine:index => index >= 0 && index < lines.length ? {
    isWrapped:true, translateToString:(_, start, end) => lines[index].slice(start, end),
    getCell:column => ({isBold:() => index === 5 && column === 11})
  } : null};
  assert.deepEqual(agentModelScreen(buffer, lines.length, '/models').menu.options, [
    {text:'Fixture Alpha', selected:false, current:true},
    {text:'Fixture Beta', selected:true, current:false},
    {text:'Fixture Gamma', selected:false, current:false}
  ]);
});

test('reads FreeHand choices with a selection separate from the current model', () => {
  const staged = modelScreen([' ❯ /model   switch the model', '› /model'], 8);
  assert.equal(staged.command, true);
  assert.equal(staged.completing, true);

  const {menu} = modelScreen([
    ' › /model', ' Model', ' Used for this session and new ones · type',
    ' a name the list does not have to use it', '',
    '   tty-fixture-alpha  current', ' ❯ tty-fixture-beta', '   tty-fixture-gamma', '',
    ' ↑↓ move · enter select · esc cancel · typ…'
  ]);
  assert.equal(menu.heading, 'Model');
  assert.deepEqual(menu.options, [
    {selected:false, text:'tty-fixture-alpha · current'},
    {selected:true, text:'tty-fixture-beta'},
    {selected:false, text:'tty-fixture-gamma'}
  ]);
});

test('reads both Hermes picker stages when the panel borders wrap in a narrow pane', () => {
  const providers = modelScreen([
    '╭─ ⚙ Model Picker — Select Provider ────────', '─────╮',
    '│ Current: tty-fixture-alpha on custom:tty-f', '     │', '│', '     │',
    '│ ❯ TTY Fixture (3 models)  ← current', '     │', '│   Cancel', '     │',
    '╰───────────────────────────────────────────', '─────╯', '❯'
  ]).menu;
  assert.equal(providers.heading, 'Model Picker — Select Provider');
  assert.deepEqual(providers.options, [
    {selected:true, text:'TTY Fixture (3 models) · ← current'}, {selected:false, text:'Cancel'}
  ]);

  const models = modelScreen([
    '╭─ ⚙ Model Picker — TTY Fixture ────────────', '─────╮',
    '│ Select a model (3 available)', '     │', '│', '     │',
    '│   tty-fixture-alpha', '     │', '│ ❯ tty-fixture-beta', '     │',
    '│   tty-fixture-gamma', '     │', '│   ← Back', '     │', '│   Cancel', '     │',
    '╰───────────────────────────────────────────', '─────╯', '❯'
  ]).menu;
  assert.equal(models.heading, 'Model Picker — TTY Fixture');
  assert.deepEqual(models.options, [
    {selected:false, text:'tty-fixture-alpha'}, {selected:true, text:'tty-fixture-beta'},
    {selected:false, text:'tty-fixture-gamma'}, {selected:false, text:'← Back'}, {selected:false, text:'Cancel'}
  ]);
});

test('reads Omnius models without treating status, filter, or catalog metadata as choices', () => {
  const staged = modelScreen([
    ' ▶ /model', '   /models', '❯ /model                             ENHANCE'
  ], 8);
  assert.equal(staged.command, true);
  assert.equal(staged.draft, false);

  const {menu} = modelScreen([
    '         ┌────                ────┐', '         │ Select Model           │',
    '         │ Filter…                │',
    '              tty-fixture-alpha', '              1B  NaNmo ago',
    '            ▶ tty-fixture-beta', '              1B  NaNmo ago',
    '              tty-fixture-gamma', '              1B  NaNmo ago',
    '         │ ↑ ↓ select · Enter     │', '         │ confirm · Esc return   │',
    '         └────                ────┘', '', '3 models loaded', '❯'
  ]);
  assert.equal(menu.heading, 'Select Model');
  assert.deepEqual(menu.options, [
    {selected:false, text:'tty-fixture-alpha'}, {selected:true, text:'tty-fixture-beta'},
    {selected:false, text:'tty-fixture-gamma'}
  ]);

  const reopened = modelScreen([
    '         │ Select Model           │', '         │ Filter…                │',
    '              ── Recent', '',
    '            ▶ tty-fixture-beta', '              1 uses',
    '              ── Available', '',
    '              tty-fixture-alpha', '              1B  1w ago',
    '              tty-fixture-gamma', '              1B  1w ago',
    '         │ ↑ ↓ select · Enter     │', '         │ confirm · Esc return   │',
    '         └────                ────┘', '', '❯'
  ]).menu;
  assert.deepEqual(reopened.options, [
    {selected:true, text:'tty-fixture-beta'}, {selected:false, text:'tty-fixture-alpha'},
    {selected:false, text:'tty-fixture-gamma'}
  ]);

  const wide = modelScreen([
    ['┌────                ────┐', 'CTX TOK.................................               ~0/--'],
    ['│ Select Model           │', 'CTX LOAD..................................     [........] --'],
    ['│ Filter…                │', 'STATE...........................................       READY'],
    ['   ▶ tty-fixture-alpha', '+ SESSION / AGENTS'],
    ['     1B  1w ago', '+ FILES / FOLDERS'],
    ['     tty-fixture-beta', '›'],
    ['     1B  1w ago', ''],
    ['     tty-fixture-gamma', ''],
    ['     1B  1w ago', ''],
    ['│ ↑ ↓ select · Enter     │', ''],
    ['│ confirm · Esc return   │', ''],
    ['└────                ────┘', '']
  ].map(([modal, sidebar]) => ' '.repeat(70) + modal.padEnd(34) + sidebar), 72, 2).menu;
  assert.equal(wide.heading, 'Select Model');
  assert.deepEqual(wide.options, [
    {selected:true, text:'tty-fixture-alpha'}, {selected:false, text:'tty-fixture-beta'},
    {selected:false, text:'tty-fixture-gamma'}
  ]);
});

test('agent inventory protocol and fixture digests match the tracked manifest', () => {
  const manifest = readFileSync(new URL('SHA256SUMS', protocol), 'utf8').trim();
  for (const line of manifest.split('\n')) {
    const [digest, filename] = line.split(/\s+/);
    assert.equal(createHash('sha256').update(readFileSync(new URL(filename, protocol))).digest('hex'), digest);
  }
});

test('matches the host request and accepts versioned replies for the same request', () => {
  const {session:id, resume:secret} = fixture.request;
  assert.deepEqual(agentInventoryRequest({id, secret}, requestId), fixture.request);
  assert.deepEqual(parseReply(fixture.success), {inventory:fixture.success.result});
  assert.deepEqual(parseReply(fixture.failure), {error:'AUTH_REQUIRED'});
  assert.equal(parseReply({...fixture.success, requestId:'a'.repeat(32)}), null);
  assert.equal(parseReply({...fixture.success, v:2}), null);
  assert.throws(() => agentInventoryRequest({id, secret:'bad'}, requestId));
});

test('rejects unsafe paths, unsupported fields, duplicates and oversized snapshots', () => {
  for (const fields of fixture.invalidObservationFields) {
    const reply = structuredClone(fixture.success);
    Object.assign(reply.result.sessions[0], fields);
    assert.equal(parseReply(reply), null);
  }
  const reply = structuredClone(fixture.success);
  reply.result.sessions.push(reply.result.sessions[0]);
  assert.equal(parseReply(reply), null);
  assert.equal(decodeAgentInventory(' '.repeat(12001), requestId), null);
  assert.equal(parseReply({...fixture.failure, error:{code:'toString', message:'invalid'}}), null);
});

test('reads inventory over a separate host-only socket and releases it after a reply or abort', async () => {
  const connection = {id:fixture.request.session, secret:fixture.request.resume, host:'relay.fixture', key:'fixture'};
  const sockets = [];
  class Socket {
    constructor(...args) {
      this.args = args;
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(payload) {
      const request = JSON.parse(payload);
      assert.equal(request.method, 'agent.inventory.get');
      assert.equal(request.resume, connection.secret);
      this.onmessage({data:JSON.stringify({...fixture.success, requestId:request.requestId})});
    }
    close() { this.closed = true; }
  }

  const signals = new AbortController();
  const {inventory} = await fetchAgentInventory(Socket, connection, 'existing-carrier', signals.signal);
  assert.deepEqual(inventory, fixture.success.result);
  assert.deepEqual(sockets[0].args, ['relay.fixture', 'fixture', false, 'existing-carrier', true]);
  assert.equal(sockets[0].closed, true);

  const cancelled = fetchAgentInventory(Socket, connection, null, signals.signal);
  signals.abort();
  await assert.rejects(cancelled, {name:'AbortError'});
  assert.equal(sockets[1].closed, true);
});

test('reads switch, value, and repeatable forms from CLI help', () => {
  const help = [
    'Options:',
    '  --dry-run                 Validate without writing',
    '  -m, --model <name>        Model name',
    '      --enable <FEATURE>',
    '          Enable a feature (repeatable)',
    '  -p TASK, --print TASK',
    '          Print a response and exit',
    '  --colors[=<WHEN>]         Color mode'
  ].join('\n');
  assert.deepEqual(agentHelpOptions(help).map(({name, value, repeatable}) => [name, value, repeatable]), [
    ['--dry-run', '', false], ['--model', '<name>', false], ['--enable', '<FEATURE>', true],
    ['--print', 'TASK', false], ['--colors', '[=<WHEN>]', false]
  ]);
});

test('groups visible terminal turns and preserves wrapped output', () => {
  const lines = ['╭────╮', '› Explain this', '• First part ', 'second part', '• Ran a check', ''];
  const buffer = {
    length:lines.length,
    getLine:index => ({isWrapped:index === 3, translateToString:() => lines[index]})
  };
  assert.deepEqual(agentTerminalMessages(buffer, 'codex'), [
    {role:'user', text:'Explain this'}, {role:'assistant', text:'First part second part'},
    {role:'tool', text:'Ran a check'}
  ]);
});

const writeScreen = (terminal, text) => new Promise(resolve => terminal.write(text, resolve));
const terminalInput = terminal => ({
  get buffer() { return terminal.buffer; },
  get modes() { return terminal.modes; },
  onWriteParsed:listener => terminal._core.onWriteParsed(listener)
});

test('separates editable prompts and unexplained output from historical user messages', async t => {
  const terminal = new xterm.Terminal({cols:55, rows:20, allowProposedApi:true});
  t.after(() => terminal.dispose());
  await writeScreen(terminal, '› Previously submitted  \r\n'
    + '   \r\n▸ Explored files · ran 1 command\r\n'
    + '• Agent reply\r\n  Hard-wrapped reply continuation\r\n\r\n› Unsent text');
  assert.deepEqual(agentTerminalMessages(terminal.buffer.active, 'codex'), [
    {role:'user', text:'Previously submitted'},
    {role:'output', text:'▸ Explored files · ran 1 command'},
    {role:'assistant', text:'Agent reply\nHard-wrapped reply continuation'}
  ]);
});

test('sends one bracketed multiline paste with Return outside the paste', async t => {
  const terminal = new xterm.Terminal({allowProposedApi:true});
  t.after(() => terminal.dispose());
  await writeScreen(terminal, '\x1b[?2004h› ');
  const sent = [];
  const input = createAgentTerminalSubmit({terminal:terminalInput(terminal), writable:() => true, write:value => sent.push(value)});
  assert.equal(await input.submit('first line\n\tsecond line  '), '');
  assert.deepEqual(sent, ['\x1b[200~first line\r\tsecond line  \x1b[201~\r']);
});

test('stages native multiline paste until the terminal confirms the whole draft or its length', async t => {
  const terminal = new xterm.Terminal({allowProposedApi:true, cols:80, rows:12});
  t.after(() => terminal.dispose());
  const sent = [];
  const input = createAgentTerminalSubmit({terminal:terminalInput(terminal), writable:() => true,
    nativePaste:() => true, write:value => sent.push(value)});
  t.after(() => input.close());
  await writeScreen(terminal, '› ');
  const text = 'first line\n\tsecond line\n\nlast line';
  const delivery = input.submit(text);
  assert.deepEqual(sent, ['\x1b[200~' + text + '\x1b[201~']);
  await writeScreen(terminal, '[Pasted Content 1 chars]');
  assert.equal(sent.length, 1);
  await writeScreen(terminal, '\x1b[2J\x1b[H› first line\r\n  second line\r\n\r\n  last line');
  assert.equal(await delivery, '');
  assert.equal(sent.at(-1), '\r');
  await writeScreen(terminal, '\x1b[2J\x1b[H› ');
  const long = text.repeat(100);
  const pending = input.submit(long);
  await writeScreen(terminal, `[Pasted Content ${long.length} chars]`);
  assert.equal(await pending, '');
  assert.deepEqual(sent.slice(2), ['\x1b[200~' + long + '\x1b[201~', '\r']);
});

test('confirms a multiline draft with a gutter, tab, or right-aligned action', async t => {
  const terminal = new xterm.Terminal({allowProposedApi:true, cols:84, rows:12});
  t.after(() => terminal.dispose());
  const text = 'first line\n\tsecond line\n\nlast line';
  const check = async (screen, prefix, draft = text) => {
    await writeScreen(terminal, '\x1b[2J\x1b[H' + screen);
    return agentDraftAtCursor(terminal.buffer.active, draft, prefix, true);
  };
  assert(await check('┃ [Pasted ~4 lines]', '┃ '));
  assert(!await check('┃ [Pasted ~3 lines]', '┃ '));
  assert(await check('› first line\r\n  ^Isecond line\r\n\r\n  last line', '› '));
  assert(await check('┃ first line\r\n┃ second line\r\n┃\r\n┃ last line', '┃ '));
  const screen = '❯ first line             ENHANCE\r\n    second line\r\n  last line';
  assert(await check(screen, '❯ '));
  assert(!await check(screen, '❯ ', text + ' more'));
});

test('keeps the Omnius toolbar and editor out of the visible conversation', async t => {
  const terminal = new xterm.Terminal({allowProposedApi:true, cols:84, rows:12});
  t.after(() => terminal.dispose());
  await writeScreen(terminal, '■ OMNIUS\r\n  New session ×    + NEW SESSIONS\r\n'
    + '╎ Question\r\nAnswer\r\n❯ Draft    ENHANCE\r\n  remaining text\r\nF1 HELP\x1b[6;17H');
  assert.deepEqual(agentTerminalMessages(terminal.buffer.active, 'omnius'), [
    {role:'user', text:'Question'}, {role:'assistant', text:'Answer'}
  ]);
});

test('terminal chrome ends at the live prompt and JSON messages keep their original layout', async t => {
  const terminal = new xterm.Terminal({allowProposedApi:true, cols:120, rows:15});
  t.after(() => terminal.dispose());
  await writeScreen(terminal, '› Previous question\r\n• Last answer\r\n  wrapped prose\r\n'
    + '  Worked for <1s • 17:20\r\n\r\n› Ask Codex to do anything\r\n'
    + '  GPT-6.2 Sol xhigh · ~/Projects/tty · Main [default]\r\n'
    + '  ← for agents · ? for shortcuts   ⚠ 4 warnings · f2 to view\x1b[6;3H');
  const buffer = terminal.buffer.active;
  assert.deepEqual(agentTerminalMessages(buffer, 'codex'), [
    {role:'user', text:'Previous question'}, {role:'assistant', text:'Last answer\nwrapped prose'}
  ]);
  const history = [{role:'user', text:'Previous question'},
    {role:'assistant', text:'Last answer wrapped prose\n\n```js\n    example()\n```'}];
  assert.deepEqual(agentTerminalMessages(buffer, 'codex', history), history);
});

test('waits for the whole draft at the live cursor before sending one Return in a copied viewport', async t => {
  const terminal = new xterm.Terminal({allowProposedApi:true, cols:16, rows:10});
  t.after(() => terminal.dispose());
  await writeScreen(terminal, '› ');
  const draft = 'a wrapped message with exact input';
  const sent = [];
  const input = createAgentTerminalSubmit({terminal:terminalInput(terminal), writable:() => true, write:value => sent.push(value)});
  t.after(() => input.close());
  const delivery = input.submit(draft);
  assert.deepEqual(sent, [draft]);
  await writeScreen(terminal, 'partly rendered');
  assert.deepEqual(sent, [draft]);
  await writeScreen(terminal, '\x1b[2J\x1b[H› old ' + draft);
  assert.equal(agentDraftAtCursor(terminal.buffer.active, draft, '› '), false);
  assert.deepEqual(sent, [draft]);
  await writeScreen(terminal, '\x1b[2J\x1b[H› ' + draft);
  assert.equal(await delivery, '');
  assert.deepEqual(sent, [draft, '\r']);
  await writeScreen(terminal, '\r\nAssistant: acknowledged');
  assert.deepEqual(sent, [draft, '\r']);
});

test('preserves the draft after a lost attachment and never pastes it twice', async t => {
  const terminal = new xterm.Terminal({allowProposedApi:true});
  t.after(() => terminal.dispose());
  await writeScreen(terminal, '❯ previous native draft');
  const sent = [];
  let online = true;
  const input = createAgentTerminalSubmit({terminal:terminalInput(terminal), writable:() => online, write:value => sent.push(value)});
  t.after(() => input.close());
  assert.match(await input.submit('browser draft'), /already has input/);
  assert.deepEqual(sent, []);
  await writeScreen(terminal, '\x1b[2J\x1b[H❯ ');
  const delivery = input.submit('browser draft');
  online = false;
  input.close();
  assert.match(await delivery, /still here/);
  online = true;
  assert.match(await input.submit('a different draft'), /previous draft/);
  const retry = input.submit('browser draft');
  await writeScreen(terminal, '\x1b[2J\x1b[H❯ browser draft');
  assert.equal(await retry, '');
  assert.deepEqual(sent, ['browser draft', '\r']);
});

test('groups FreeHand markers and Hermes response panels', () => {
  const parse = (runtime, lines) => agentTerminalMessages({
    length:lines.length, getLine:index => index < lines.length
      ? {isWrapped:false, translateToString:() => lines[index]} : null
  }, runtime);
  const conversation = [{role:'user', text:'A question'}, {role:'assistant', text:'An answer'}];
  assert.deepEqual(parse('freehand', [' › A question', ' ● An answer']), conversation);
  assert.deepEqual(parse('hermes', ['● A question', '╭─☤ Hermes─╮', '│ An answer │', '╰──────────╯']), conversation);
  assert.deepEqual(parse('omnius', ['You: A question', 'Assistant: An answer']), conversation);
  assert.deepEqual(parse('pi', ['Unlabeled live output']), [{role:'output', text:'Unlabeled live output'}]);
});
