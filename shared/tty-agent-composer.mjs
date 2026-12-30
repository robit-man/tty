// The composer holds presentation state. The owning pane authorizes terminal input and files.
export function createAgentComposer({id, runtimeId, icon, submit, interrupt, model, attach, upload}) {
  const node = (tag, className = '') => {
    const element = document.createElement(tag);
    element.className = className;
    return element;
  };
  const button = (label, symbol, className = 'agent-compose-button') => {
    const element = node('button', className);
    element.type = 'button';
    element.title = label;
    element.setAttribute('aria-label', label);
    if (symbol) element.append(icon(symbol));
    else element.textContent = label;
    return element;
  };
  const form = node('form', 'agent-chat-compose');
  const connection = node('small', 'agent-compose-status');
  const details = node('div', 'agent-compose-details');
  const suggestions = node('div', 'agent-compose-mentions');
  const notice = node('small', 'agent-compose-status');
  const box = node('div', 'agent-compose-box');
  const plus = node('div', 'agent-compose-add');
  const menuButton = button('Add to message', 'plus');
  const menu = node('div', 'agent-compose-menu');
  const filePicker = node('input');
  const uploadButton = button('Upload documents');
  const pathButton = button('Attach host path');
  const mentionButton = button('Mention the agent');
  const prompt = node('textarea', 'agent-compose-input');
  const tools = node('div', 'agent-compose-tools');
  const modelButton = button('Model');
  const mic = button('Dictate', 'chat-mic');
  const voice = button('Start voice mode', 'chat-wave');
  const stop = button('Interrupt the live agent', 'chat-stop');
  stop.title = 'Send Ctrl+C to the live terminal';
  const send = button('Send', 'up', 'agent-compose-button agent-compose-send');
  const expand = button('Expand message box', 'expand', 'agent-compose-button agent-compose-expand');
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const mentions = ['agent', runtimeId].filter((value, index, values) => values.indexOf(value) === index);
  const measure = document.createElement('canvas').getContext('2d');
  const paths = new Map();
  let reply = null;
  let connected = false;
  let canAttach = false;
  let expanded = false;
  let multiline = false;
  let pillWidth = 0;
  let dismissed = false;
  let selected = 0;
  let options = [];
  let recognition = null;
  let voiceMode = false;
  const events = new AbortController();
  const signal = events.signal;

  connection.setAttribute('role', 'status');
  notice.setAttribute('role', 'status');
  menuButton.setAttribute('aria-haspopup', 'menu');
  menuButton.setAttribute('aria-expanded', 'false');
  menu.id = `agent-compose-menu-${id}`;
  menuButton.setAttribute('aria-controls', menu.id);
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Add to message');
  menu.hidden = true;
  for (const action of [uploadButton, pathButton, mentionButton]) action.setAttribute('role', 'menuitem');
  menu.append(uploadButton, pathButton, mentionButton);
  plus.append(menuButton, menu);
  filePicker.type = 'file';
  filePicker.multiple = filePicker.hidden = true;
  prompt.rows = 1;
  prompt.maxLength = 12000;
  prompt.placeholder = 'Message the agent…';
  prompt.setAttribute('aria-label', 'Agent message');
  prompt.setAttribute('role', 'combobox');
  prompt.setAttribute('aria-autocomplete', 'list');
  suggestions.id = `agent-mentions-${id}`;
  suggestions.setAttribute('role', 'listbox');
  suggestions.setAttribute('aria-label', 'Mention an agent');
  prompt.setAttribute('aria-controls', suggestions.id);
  prompt.setAttribute('aria-expanded', 'false');
  suggestions.hidden = true;
  send.type = 'submit';
  modelButton.hidden = !model;
  modelButton.title = 'Open the live agent’s model command';
  mic.hidden = voice.hidden = !Recognition;
  mic.setAttribute('aria-pressed', 'false');
  voice.setAttribute('aria-pressed', 'false');
  expand.setAttribute('aria-expanded', 'false');
  tools.append(modelButton, mic, stop, voice, send);
  box.append(plus, prompt, tools, expand);
  form.append(connection, details, suggestions, notice, box, filePicker);

  function draftReady() {
    return Boolean(prompt.value.trim() || paths.size);
  }

  function resize() {
    if (!prompt.clientWidth) return;
    const style = getComputedStyle(prompt);
    const width = prompt.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    if (!multiline && !expanded) pillWidth = width;
    if (measure) measure.font = style.font;
    multiline = Boolean(prompt.value && (prompt.value.includes('\n') ||
      measure && measure.measureText(prompt.value).width > (pillWidth || width) - 2));
    box.dataset.multiline = String(multiline || expanded);
    box.dataset.expanded = String(expanded);
    expand.hidden = !(multiline || expanded);
    prompt.style.height = 'auto';
    prompt.style.height = Math.min(prompt.scrollHeight, Math.max(50, innerHeight * (expanded ? .48 : .27))) + 'px';
  }

  function controls() {
    prompt.disabled = !connected;
    uploadButton.disabled = pathButton.disabled = !canAttach || paths.size >= 8;
    for (const control of [menuButton, stop, modelButton]) control.disabled = !connected;
    send.disabled = !connected || !draftReady();
    send.hidden = Boolean(Recognition && (!draftReady() || voiceMode));
    voice.hidden = !Recognition || (!voiceMode && draftReady());
    mic.disabled = !connected || voiceMode;
    voice.disabled = !connected || Boolean(recognition && !voiceMode);
  }

  function mentionAtCaret() {
    const end = prompt.selectionStart;
    const match = /(?:^|\s)@([a-z0-9-]*)$/i.exec(prompt.value.slice(0, end));
    return match ? {query:match[1], start:end - match[1].length - 1, end} : null;
  }

  function showMentions() {
    const mention = mentionAtCaret();
    options = connected && mention && !dismissed && document.activeElement === prompt
      ? mentions.filter(value => value.startsWith(mention.query.toLowerCase())) : [];
    selected = Math.min(selected, Math.max(0, options.length - 1));
    suggestions.replaceChildren(...options.map((name, index) => {
      const item = button('@' + name, null, 'agent-compose-chip');
      item.id = `${suggestions.id}-${index}`;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(index === selected));
      item.addEventListener('pointerdown', e => e.preventDefault());
      item.addEventListener('click', () => completeMention(name));
      return item;
    }));
    suggestions.hidden = !options.length;
    prompt.setAttribute('aria-expanded', String(options.length > 0));
    if (options.length) prompt.setAttribute('aria-activedescendant', `${suggestions.id}-${selected}`);
    else prompt.removeAttribute('aria-activedescendant');
  }

  function changeDraft() {
    dismissed = false;
    selected = 0;
    resize();
    controls();
    showMentions();
  }

  function completeMention(name) {
    const mention = mentionAtCaret();
    if (!mention) return;
    prompt.focus();
    prompt.setRangeText('@' + name + ' ', mention.start, mention.end, 'end');
    changeDraft();
    dismissed = true;
    showMentions();
  }

  function setMenu(open) {
    menu.hidden = !open;
    menuButton.setAttribute('aria-expanded', String(open));
  }

  function showDetails() {
    details.replaceChildren();
    if (reply) {
      const chip = button('Cancel reply', 'close', 'agent-compose-chip');
      chip.prepend(document.createTextNode(reply.role === 'user' ? 'Replying to your message' : 'Replying to the agent'));
      chip.addEventListener('click', () => { reply = null; showDetails(); });
      details.append(chip);
    }
    for (const [path, name] of paths) {
      const chip = button('Remove attachment ' + name, 'close', 'agent-compose-chip');
      chip.prepend(document.createTextNode(name));
      chip.title = path;
      chip.addEventListener('click', () => { paths.delete(path); showDetails(); });
      details.append(chip);
    }
    controls();
  }

  function deliver() {
    if (!connected || !draftReady()) return;
    const error = submit(prompt.value, [...paths.keys()], reply);
    if (error) {
      notice.textContent = error;
      return;
    }
    notice.textContent = '';
    paths.clear();
    reply = null;
    prompt.value = '';
    showDetails();
    changeDraft();
    if (!voiceMode) prompt.focus({preventScroll:true});
  }

  function endVoice() {
    const listening = recognition;
    recognition = null;
    voiceMode = false;
    if (listening) listening.abort();
    mic.setAttribute('aria-pressed', 'false');
    voice.setAttribute('aria-pressed', 'false');
    mic.setAttribute('aria-label', 'Dictate');
    voice.setAttribute('aria-label', 'Start voice mode');
    notice.textContent = '';
    controls();
  }

  function listen(sendSpoken) {
    if (recognition) return endVoice();
    if (!Recognition || !connected) return;
    const listener = new Recognition();
    recognition = listener;
    voiceMode = sendSpoken;
    listener.continuous = true;
    listener.interimResults = true;
    if (document.documentElement.lang) listener.lang = document.documentElement.lang;
    listener.onresult = event => {
      if (recognition !== listener || !connected) return;
      const interim = [];
      const finalized = [];
      for (let index = event.resultIndex; index < event.results.length; index++) {
        const result = event.results[index];
        (result.isFinal ? finalized : interim).push(result[0].transcript.trim());
      }
      if (finalized.some(Boolean)) {
        prompt.value = [prompt.value.trimEnd(), ...finalized].filter(Boolean).join(' ').slice(0, prompt.maxLength);
        changeDraft();
        if (voiceMode) deliver();
      }
      if (interim.some(Boolean)) notice.textContent = interim.filter(Boolean).join(' ');
      else if (!notice.textContent) notice.textContent = 'Listening…';
    };
    listener.onerror = event => {
      if (recognition !== listener) return;
      endVoice();
      notice.textContent = event.error === 'not-allowed' ? 'Microphone access was denied.' : 'Speech input is unavailable.';
    };
    listener.onend = () => { if (recognition === listener) endVoice(); };
    try {
      listener.start();
      mic.setAttribute('aria-pressed', String(!sendSpoken));
      voice.setAttribute('aria-pressed', String(sendSpoken));
      (sendSpoken ? voice : mic).setAttribute('aria-label', sendSpoken ? 'End voice mode' : 'Stop dictation');
      notice.textContent = 'Listening…';
      controls();
    } catch (_) {
      endVoice();
      notice.textContent = 'Speech input is unavailable.';
    }
  }

  menuButton.addEventListener('click', () => setMenu(menu.hidden), {signal});
  document.addEventListener('pointerdown', event => { if (!plus.contains(event.target)) setMenu(false); }, {signal});
  plus.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !menu.hidden) {
      event.preventDefault();
      setMenu(false);
      menuButton.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setMenu(true);
      const items = [...menu.querySelectorAll('button:not(:disabled)')];
      const index = items.indexOf(document.activeElement);
      const next = event.key === 'ArrowDown' ? index + 1 : index < 0 ? items.length - 1 : index - 1;
      items[(next + items.length) % items.length]?.focus();
    }
  }, {signal});
  function uploadItems(items) {
    const files = items.slice(0, 8 - paths.size);
    if (canAttach && files.length) upload(files, menuButton);
  }

  uploadButton.addEventListener('click', () => { setMenu(false); filePicker.click(); }, {signal});
  filePicker.addEventListener('change', () => {
    const files = [...filePicker.files];
    filePicker.value = '';
    uploadItems(files);
  }, {signal});
  pathButton.addEventListener('click', () => { setMenu(false); attach(menuButton); }, {signal});
  mentionButton.addEventListener('click', () => {
    setMenu(false);
    prompt.focus();
    const prefix = /\S$/.test(prompt.value.slice(0, prompt.selectionStart)) ? ' @' : '@';
    prompt.setRangeText(prefix, prompt.selectionStart, prompt.selectionEnd, 'end');
    changeDraft();
  }, {signal});
  expand.addEventListener('click', () => {
    expanded = !expanded;
    const label = expanded ? 'Collapse message box' : 'Expand message box';
    expand.setAttribute('aria-expanded', String(expanded));
    expand.setAttribute('aria-label', label);
    expand.title = label;
    expand.replaceChildren(icon(expanded ? 'collapse' : 'expand'));
    resize();
    prompt.focus({preventScroll:true});
  }, {signal});
  prompt.addEventListener('input', changeDraft, {signal});
  for (const type of ['focus', 'select', 'focusout']) prompt.addEventListener(type, () => queueMicrotask(showMentions), {signal});
  prompt.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (options.length && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      selected = (selected + (event.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length;
      showMentions();
    } else if (options.length && ['Tab', 'Enter'].includes(event.key) && !event.shiftKey) {
      event.preventDefault();
      completeMention(options[selected]);
    } else if (event.key === 'Escape' && options.length) {
      dismissed = true;
      showMentions();
    } else if (event.key === 'Escape' && expanded) {
      expand.click();
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      deliver();
    }
  }, {signal});
  form.addEventListener('submit', event => { event.preventDefault(); deliver(); }, {signal});
  form.addEventListener('paste', event => {
    const files = [...(event.clipboardData?.files || [])].slice(0, 8 - paths.size);
    if (!files.length || !canAttach) return;
    event.preventDefault();
    uploadItems(files);
  }, {signal});
  stop.addEventListener('click', interrupt, {signal});
  modelButton.addEventListener('click', () => model?.(), {signal});
  mic.addEventListener('click', () => listen(false), {signal});
  voice.addEventListener('click', () => listen(true), {signal});
  const observer = new ResizeObserver(resize);
  observer.observe(form);

  controls();
  return {
    form, prompt, uploadItems,
    update(online, files, status) {
      connected = online;
      canAttach = online && files;
      connection.textContent = status;
      connection.hidden = !status;
      if (!online && recognition) endVoice();
      controls();
      resize();
    },
    addPaths(items) {
      for (const {path, name} of items) {
        if (paths.size >= 8) break;
        paths.set(path, name);
      }
      showDetails();
    },
    replyTo(message) { reply = message; showDetails(); prompt.focus(); },
    hide() { setMenu(false); dismissed = true; endVoice(); },
    dispose() { endVoice(); events.abort(); observer.disconnect(); }
  };
}
