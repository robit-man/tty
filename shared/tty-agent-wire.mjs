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
  opencode: 'OpenCode'
});

export const agentErrors = Object.freeze({
  INVALID_ARGUMENT: 'The host rejected the inventory request.',
  UNSUPPORTED: 'Agent inventory is unavailable on this host.',
  AUTH_REQUIRED: 'Finish signing in to the terminal, then refresh.',
  BUSY: 'The host is still scanning. Try again shortly.',
  UNAVAILABLE: 'The host inventory could not be retrieved.',
  DISABLED: 'Agent inventory is disabled for this account.'
});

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

export function decodeAgentInventory(data, requestId) {
  if (typeof data !== 'string' || data.length > maxReplyBytes || encoder.encode(data).length > maxReplyBytes) return null;
  let reply;
  try { reply = JSON.parse(data); } catch (_) { return null; }
  const fields = ['type', 'v', 'requestId', 'ok'];
  if (!reply || reply.type !== 'agent-response' || reply.v !== 1 ||
      !matches(agentId, requestId) || reply.requestId !== requestId) return null;
  if (reply.ok === false && record(reply, [...fields, 'error']) &&
      record(reply.error, ['code', 'message']) && typeof reply.error.code === 'string' &&
      Object.hasOwn(agentErrors, reply.error.code) && typeof reply.error.message === 'string' &&
      reply.error.message.length > 0 && reply.error.message.length <= 120) {
    return {error:reply.error.code};
  }
  if (reply.ok !== true || !record(reply, [...fields, 'result'])) return null;
  const inventory = reply.result;
  if (!record(inventory, ['runtimes', 'sessions', 'partial', 'observedAt']) ||
      !Number.isSafeInteger(inventory.observedAt) || inventory.observedAt < 1 || typeof inventory.partial !== 'boolean' ||
      !Array.isArray(inventory.runtimes) || inventory.runtimes.length > 5 ||
      !Array.isArray(inventory.sessions) || inventory.sessions.length > 16) return null;
  const known = runtime => typeof runtime === 'string' && Object.hasOwn(agentRuntimeNames, runtime);
  if (!inventory.runtimes.every(runtime => record(runtime, ['runtimeId', 'state']) &&
      known(runtime.runtimeId) && runtime.state === 'unverified')) return null;
  if (!inventory.sessions.every(session => record(session, ['id', 'runtimeId', 'status', 'confidence'], ['cwd', 'qtty', 'tmux']) &&
      matches(agentId, session.id) && known(session.runtimeId) &&
      session.status === 'live' && session.confidence === 'unverified' &&
      (session.cwd === undefined || (matches(/^\/[^\p{Cc}\p{Cf}\p{Cs}]*$/u, session.cwd) &&
        encoder.encode(session.cwd).length <= 256)) &&
      (session.qtty === undefined || matches(qttySession, session.qtty)) &&
      (session.tmux === undefined || (record(session.tmux, ['serverRef', 'paneId', 'sessionId']) &&
        matches(agentId, session.tmux.serverRef) && matches(/^%[0-9]{1,16}$/, session.tmux.paneId) &&
        matches(/^[$][0-9]{1,16}$/, session.tmux.sessionId))))) return null;
  if (new Set(inventory.sessions.map(session => session.id)).size !== inventory.sessions.length ||
      new Set(inventory.runtimes.map(runtime => runtime.runtimeId)).size !== inventory.runtimes.length) return null;
  return {inventory};
}

export function fetchAgentInventory(TerminalSocket, resume, carrier, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte =>
      byte.toString(16).padStart(2, '0')).join('');
    const request = agentInventoryRequest(resume, requestId);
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
      const reply = decodeAgentInventory(data, requestId);
      if (!reply) finish(new Error('Invalid agent inventory response.'));
      else finish(null, reply);
    };
  });
}
