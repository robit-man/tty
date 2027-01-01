const agentId = /^[a-f0-9]{32}$/;
const qttySession = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;
const resumeSecret = /^[A-Za-z0-9_-]{43}$/;
const maxReplyBytes = 12000;
const encoder = new TextEncoder();

export const agentRuntimeNames = Object.freeze({
  freehand: 'FreeHand',
  codex: 'Codex',
  'claude-code': 'Claude Code',
  hermes: 'Hermes',
  opencode: 'OpenCode',
  omnius: 'Omnius',
  pi: 'Pi',
  gemini: 'Gemini',
  aider: 'Aider',
  goose: 'Goose'
});

const agentErrors = new Set(['INVALID_ARGUMENT', 'UNSUPPORTED', 'AUTH_REQUIRED', 'BUSY', 'UNAVAILABLE', 'DISABLED']);

function record(value, required, optional = []) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

function matches(pattern, value) {
  return typeof value === 'string' && pattern.test(value);
}

export function agentInventoryRequest(resume, requestId) {
  if (!matches(agentId, resume?.id) || !matches(resumeSecret, resume.secret) || !matches(agentId, requestId)) {
    throw new Error('The terminal has no agent inventory session.');
  }
  return {type:'agent-control', v:1, requestId, session:resume.id, resume:resume.secret, method:'agent.inventory.get'};
}

function decodeAgentResponse(data, requestId, limit) {
  if (typeof data !== 'string' || data.length > limit || encoder.encode(data).length > limit) return null;
  let reply;
  try { reply = JSON.parse(data); } catch (_) { return null; }
  const fields = ['type', 'v', 'requestId', 'ok'];
  if (!reply || reply.type !== 'agent-response' || reply.v !== 1 ||
      !matches(agentId, requestId) || reply.requestId !== requestId) return null;
  if (reply.ok === false && record(reply, [...fields, 'error']) &&
      record(reply.error, ['code', 'message']) && typeof reply.error.code === 'string' &&
      agentErrors.has(reply.error.code) && typeof reply.error.message === 'string' &&
      reply.error.message.length > 0 && reply.error.message.length <= 120) {
    return {error:reply.error.code};
  }
  if (reply.ok !== true || !record(reply, [...fields, 'result'])) return null;
  return {result:reply.result};
}

export function decodeAgentInventory(data, requestId) {
  const reply = decodeAgentResponse(data, requestId, maxReplyBytes);
  if (!reply || reply.error) return reply;
  const inventory = reply.result;
  if (!record(inventory, ['runtimes', 'sessions', 'partial', 'observedAt']) ||
      !Number.isSafeInteger(inventory.observedAt) || inventory.observedAt < 1 || typeof inventory.partial !== 'boolean' ||
      !Array.isArray(inventory.runtimes) || inventory.runtimes.length > Object.keys(agentRuntimeNames).length ||
      !Array.isArray(inventory.sessions) || inventory.sessions.length > 16) return null;
  const known = runtime => typeof runtime === 'string' && Object.hasOwn(agentRuntimeNames, runtime);
  if (!inventory.runtimes.every(runtime => record(runtime, ['runtimeId', 'state']) &&
      known(runtime.runtimeId) && runtime.state === 'unverified')) return null;
  const validPath = path => path === undefined ||
    (matches(/^\/[^\p{Cc}\p{Cf}\p{Cs}]*$/u, path) && encoder.encode(path).length <= 256);
  if (!inventory.sessions.every(session => record(session, ['id', 'runtimeId', 'status', 'confidence'],
      ['cwd', 'worktree', 'qtty', 'tmux', 'terminalSource']) &&
      matches(agentId, session.id) && known(session.runtimeId) &&
      session.status === 'live' && session.confidence === 'unverified' &&
      validPath(session.cwd) && validPath(session.worktree) &&
      (session.terminalSource === undefined || ['screen', 'gnome-x11'].includes(session.terminalSource)) &&
      (session.qtty === undefined || matches(qttySession, session.qtty)) &&
      (session.tmux === undefined || (record(session.tmux, ['serverRef', 'paneId', 'sessionId']) &&
        matches(agentId, session.tmux.serverRef) && matches(/^%[0-9]{1,16}$/, session.tmux.paneId) &&
        matches(/^[$][0-9]{1,16}$/, session.tmux.sessionId))))) return null;
  if (new Set(inventory.sessions.map(session => session.id)).size !== inventory.sessions.length ||
      new Set(inventory.runtimes.map(runtime => runtime.runtimeId)).size !== inventory.runtimes.length) return null;
  return {inventory};
}

function fetchAgentResponse(TerminalSocket, resume, carrier, signal, requestFields, decode) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte =>
      byte.toString(16).padStart(2, '0')).join('');
    const request = {...agentInventoryRequest(resume, requestId), ...requestFields};
    const socket = new TerminalSocket(resume.host, resume.key, false, carrier, true);
    const abort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(new Error('Inventory request timed out.')), 22000);
    function finish(error, reply) {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      socket.onopen = socket.onclose = socket.onmessage = null;
      socket.close();
      if (error) reject(error);
      else resolve(reply);
    }
    signal.addEventListener('abort', abort, {once:true});
    socket.onopen = () => socket.send(JSON.stringify(request));
    socket.onclose = () => finish(new Error('Inventory connection closed.'));
    socket.onmessage = ({data}) => {
      const reply = decode(data, requestId);
      if (!reply) finish(new Error('Invalid agent inventory response.'));
      else finish(null, reply);
    };
  });
}

export function fetchAgentInventory(TerminalSocket, resume, carrier, signal, workspace = false, capture = false, gnome = false) {
  const method = gnome ? 'agent.capture.inventory.v2' : capture ? 'agent.capture.inventory'
    : workspace ? 'agent.workspace.inventory' : 'agent.inventory.get';
  return fetchAgentResponse(TerminalSocket, resume, carrier, signal, {method}, decodeAgentInventory);
}

export function fetchAgentOptions(TerminalSocket, resume, carrier, signal, runtimeId) {
  return fetchAgentResponse(TerminalSocket, resume, carrier, signal, {method:'agent.launch.options', runtimeId},
    (data, id) => {
      const reply = decodeAgentResponse(data, id, 65536);
      if (!reply || reply.error) return reply;
      if (!record(reply.result, ['help']) || typeof reply.result.help !== 'string') return null;
      return {help:reply.result.help.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')};
    });
}

export function agentHelpOptions(help) {
  const options = new Map();
  let current;
  for (const line of help.split('\n')) {
    const indent = line.length - line.trimStart().length;
    const [usage, description = ''] = line.trim().split(/(?: {2,}|\t+)/, 2);
    const aliases = usage.split(/(?:,\s*|\s+\|\s+)(?=--?[\w?])/)
      .map(part => part.match(/^(--[A-Za-z0-9][\w-]*|-[A-Za-z0-9?]+)(?=[ =\[<]|$)(.*)$/))
      .filter(Boolean);
    if (aliases.length === 0) {
      if (usage && current && indent > current.indent) current.description += ' ' + line.trim();
      else if (usage) current = null;
      continue;
    }
    const [, name, suffix] = aliases.findLast(match => match[1].startsWith('--')) || aliases.at(-1);
    if (options.has(name)) {
      current = null;
      continue;
    }
    current = {name, usage, description, value:suffix.trim(), indent};
    options.set(name, current);
  }
  return [...options.values()].map(({indent, ...option}) => ({
    ...option, repeatable:/\brepeatable\b|multiple times|can be repeated/i.test(option.description)
  }));
}

const terminalMarkers = {
  codex: {user:/^\s*›\s+(.*)$/, assistant:/^\s*•\s+(.*)$/},
  'claude-code': {user:/^\s*❯\s+(.*)$/, assistant:/^\s*⏺\s+(.*)$/},
  freehand: {user:/^\s*›\s+(.*)$/, assistant:/^\s*●\s+(.*)$/},
  hermes: {user:/^\s*●\s+(?:You:\s+)?(.*)$/, assistant:/^\s*◆ Hermes:\s*(.*)$/}
};

const emptyAgentPrompt = /^\s*(?:[│┃║▏]\s*)?[›❯>»➜→●◆]?\s*$/u;

function cursorText(buffer) {
  return buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true, 0, buffer.cursorX);
}

export function agentDraftAtCursor(buffer, value, prefix = '', pasted = false) {
  const compact = text => text.replace(/\s+/gu, '');
  const match = compact(prefix + value);
  if (!match || !Number.isInteger(buffer.cursorX) || !Number.isInteger(buffer.cursorY)) return false;
  // Some editors collapse a long paste to a length receipt at the caret.
  if (pasted) {
    const caret = cursorText(buffer)?.trim();
    const receipt = caret?.startsWith(prefix.trim()) ? caret.slice(prefix.trim().length).trim() : '';
    if (receipt === '[Pasted Content ' + Array.from(value).length + ' chars]') return true;
    const lines = /^\[pasted ~?(\d+) lines?\]$/i.exec(receipt);
    if (lines && Number(lines[1]) === value.split('\n').length) return true;
  }
  const cursor = buffer.baseY + buffer.cursorY;
  let beforeCursor = '';
  for (let index = cursor; index >= buffer.baseY; index--) {
    const line = buffer.getLine(index);
    if (!line) break;
    const part = line.translateToString(true, 0, index === cursor ? buffer.cursorX : undefined);
    if (index < cursor && !part.trim() && !value.includes('\n')) break;
    // Some line editors display a literal tab as caret notation.
    const visible = compact(value.includes('\t') ? part.replaceAll('^I', '\t') : part);
    if (visible + beforeCursor === match) return true;
    // A multiline editor can draw a right-aligned action on its first row.
    // Only ignore it when the remaining rows still match the entire draft.
    if (index < cursor && prefix.trim() && visible.startsWith(compact(prefix))) {
      const content = part.replace(/\s{2,}\S+\s*$/, '');
      if (compact(content) + beforeCursor === match) return true;
    }
    beforeCursor = (/[│┃║▏]/u.test(prefix) ? visible.replace(/^[│┃║▏]/u, '') : visible) + beforeCursor;
    if (beforeCursor.length >= match.length) return beforeCursor === match;
  }
  return false;
}

export function createAgentTerminalSubmit({terminal, writable, write, nativePaste = () => false}) {
  let staged;
  let settle;

  return {
    async submit(text) {
      if (!writable()) return 'The attached agent terminal is unavailable.';
      if (staged && staged.text !== text) return 'Check the terminal’s previous draft before sending a different message.';
      const prefix = staged?.prefix ?? cursorText(terminal.buffer.active);
      if (!staged && (prefix === undefined || !emptyAgentPrompt.test(prefix))) {
        return 'The terminal already has input at its cursor. Finish that input before sending this draft.';
      }
      if (!staged && terminal.modes.bracketedPasteMode) {
        // One write preserves the paste boundary even when the PTY coalesces
        // input. A plain Return outside that boundary is a separate key event.
        write('\x1b[200~' + text.replace(/\n/g, '\r') + '\x1b[201~\r');
        return '';
      }
      const paste = /[\n\t]/.test(text);
      if (paste && !nativePaste()) return 'This terminal does not advertise paste support for newlines and tabs.';
      if (settle) return 'Waiting for the terminal to display the draft.';
      const confirmed = () => writable() && agentDraftAtCursor(terminal.buffer.active, text, prefix, paste);
      const echoed = await new Promise(resolve => {
        function finish(result) {
          clearTimeout(timeout);
          output.dispose();
          settle = null;
          resolve(result);
        }
        const check = () => {
          if (!writable()) finish(false);
          else if (confirmed()) finish(true);
        };
        const output = terminal.onWriteParsed(check);
        const timeout = setTimeout(() => finish(false), 4500);
        settle = () => finish(false);
        if (!staged) {
          staged = {text, prefix};
          write(paste ? '\x1b[200~' + text + '\x1b[201~' : text);
        }
        check();
      });
      if (!echoed || !confirmed()) {
        return 'The terminal did not confirm the draft. The message is still here.';
      }
      write('\r');
      staged = undefined;
      return '';
    },
    close() { settle?.(); }
  };
}

export function agentTerminalMessages(buffer, runtimeId, transcript) {
  const messages = [];
  const lines = [];
  const markers = Object.hasOwn(terminalMarkers, runtimeId) ? terminalMarkers[runtimeId] : null;
  const end = buffer.length;
  const cursor = buffer.baseY + buffer.cursorY;
  let promptStart = -1;
  let margin = 0;
  for (let index = Math.max(0, end - 500); index < end; index++) {
    const line = buffer.getLine(index);
    if (!line) continue;
    const wrapped = buffer.getLine(index + 1)?.isWrapped;
    const text = line.translateToString(!wrapped);
    if (line.isWrapped && lines.length) {
      lines.at(-1).text += text;
      lines.at(-1).end = index;
    } else lines.push({text, start:index, end:index});
  }
  const omnius = runtimeId === 'omnius' && lines.some(({text}) => /^(?:╎ |\s*■?\s*OMNIUS\s+\d)/.test(text));
  if (Number.isInteger(cursor)) {
    // A live prompt is also drawn with the user marker. Cursor movement or a
    // multiline edit can leave the cursor several rows below that marker.
    for (let index = lines.findLastIndex(line => line.start <= cursor); index >= 0; index--) {
      const {text, start, end: last} = lines[index];
      const prompt = text.replace(/^\s*[│┃║▏] ?/, '');
      if (markers?.user.test(prompt) || /^\s*[›❯]\s*$/.test(prompt) || omnius && /^❯ /.test(prompt) ||
          (!markers && last >= cursor && emptyAgentPrompt.test(cursorText(buffer)) && /[›❯>»➜→●◆│┃║▏]/u.test(text))) {
        promptStart = start;
        break;
      }
      if (markers?.assistant.test(prompt) || !text.trim() && last < cursor || last < buffer.baseY) break;
    }
  }
  for (const {text:original, start} of lines) {
    // The editable region includes the status bar and shortcuts below the caret.
    if (promptStart >= 0 && start >= promptStart) break;
    if (omnius) {
      // Omnius marks authored prompts with a left rail. The banner and tab
      // strip precede the first prompt, and the response is plain text.
      if (/^╎ /.test(original)) {
        const text = original.slice(2).trimEnd();
        if (messages.at(-1)?.role === 'user') messages.at(-1).text += '\n' + text;
        else messages.push({role:'user', text});
      } else if (messages.length && original.trim()) {
        if (messages.at(-1).role === 'user') messages.push({role:'assistant', text:''});
        const reply = messages.at(-1);
        reply.text += (reply.text ? '\n' : '') + original.trimEnd();
      }
      continue;
    }
    if (runtimeId === 'freehand' && !messages.length && !markers.user.test(original) && !markers.assistant.test(original)) continue;
    if (runtimeId === 'opencode' && !messages.length && /^\s*[▄█▀ ]+$/.test(original)) continue;
    if (runtimeId === 'codex' && /^\s*▸?\s*Worked for [\d <hms]+[·•]\s*\d{1,2}:\d{2}(?:\s*[AP]M)?\s*$/i.test(original)) continue;
    if (runtimeId === 'hermes' && /^\s*╭─+\s*☤\s+Hermes.*╮\s*$/.test(original)) {
      messages.push({role:'assistant', text:''});
      continue;
    }
    if (/^\s*[─━═┌┐└┘╭╮╰╯╔╗╚╝┏┓┗┛]{3,}\s*$/.test(original)) continue;
    const line = original.replace(/^\s*[│┃║] ?|\s*[│┃║]\s*$/g, '');
    const role = line.match(/^\s*(User|You|Assistant|Agent|Tool):\s*(.*)$/i);
    const userPrompt = markers?.user.exec(line);
    const assistant = markers?.assistant.exec(line);
    if (role) {
      margin = 0;
      const kind = role[1].toLowerCase();
      messages.push({role:kind === 'you' ? 'user' : kind === 'agent' ? 'assistant' : kind, text:role[2]});
    } else if (userPrompt) {
      margin = 0;
      if (userPrompt[1].trim()) messages.push({role:'user', text:userPrompt[1]});
    } else if (assistant) {
      margin = line.length - assistant[1].length;
      const action = /^(?:(?:Ran|Running|Explored|Called|Edited)\b|\w+\()/.test(assistant[1]);
      messages.push({role:action ? 'tool' : 'assistant', text:assistant[1]});
    } else if (markers && /^\s*▸\s+/.test(line) && messages.at(-1)?.role === 'assistant') {
      margin = 0;
      messages.push({role:'tool', text:line.trimStart()});
    } else if (!line.trim() && (!messages.length || messages.at(-1).role === 'user')) {
      continue;
    } else if (messages.length && messages.at(-1).role !== 'user') {
      const current = messages.at(-1);
      const continuation = margin && line.startsWith(' '.repeat(margin)) ? line.slice(margin) : line;
      current.text += (current.text ? '\n' : '') + continuation;
    } else {
      messages.push({role:'output', text:line});
    }
  }
  const visible = messages.map(message => ({...message, text:message.text.trimEnd()})).filter(message => message.text);
  if (!transcript?.length) return visible;
  // Persisted turns retain their original whitespace. Only append live turns
  // after the last matching entry while the harness is still writing its log.
  const last = transcript.at(-1);
  const compact = text => text.replace(/\s+/gu, '');
  const prefix = compact(last.text).slice(0, 96);
  const anchor = visible.findLastIndex(({role, text}) => role === last.role && compact(text).startsWith(prefix));
  if (anchor < 0) return transcript;
  return [...transcript, ...visible.slice(anchor + 1).filter(message => message.role === 'user' || message.role === 'assistant')];
}
