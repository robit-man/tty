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

function modelScreen(lines, cursorX = 0) {
  return agentModelScreen({baseY:0, cursorX, cursorY:lines.length - 1, getLine:index => index < lines.length
    ? {translateToString:() => lines[index]} : null}, lines.length);
}

test('recognizes a staged model command only on the live input row', () => {
  assert.equal(modelScreen(['  /model to change', '› /model', '› an unsent prompt']).command, false);
  assert.equal(modelScreen(['❯ /model       Switch model', '❯ /model']).command, true);
  assert.equal(modelScreen(['› draft text/model']).command, false);
  assert.equal(modelScreen(['› unsent draft'], 14).draft, true);
  assert.equal(modelScreen(['› Ask Codex to do anything'], 2).draft, false);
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
    {role:'assistant', text:'Agent reply\n  Hard-wrapped reply continuation'}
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
