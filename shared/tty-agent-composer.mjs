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
  let sending = false;
  let allowLineBreak = false;
  let softReturn;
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
  prompt.enterKeyHint = 'send';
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
  modelButton.title = 'Choose the live agent’s model';
  if (model) {
    modelButton.setAttribute('aria-haspopup', 'dialog');
    modelButton.setAttribute('aria-controls', `agent-model-picker-${id}`);
    modelButton.setAttribute('aria-expanded', 'false');
  }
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
    prompt.readOnly = sending;
    uploadButton.disabled = pathButton.disabled = sending || !canAttach || paths.size >= 8;
    menuButton.disabled = modelButton.disabled = sending || !connected;
    stop.disabled = !connected;
    send.disabled = sending || !connected || !draftReady();
    send.hidden = Boolean(Recognition && (!draftReady() || voiceMode));
    voice.hidden = !Recognition || (!voiceMode && draftReady());
    mic.disabled = sending || !connected || voiceMode;
    voice.disabled = !connected || (!voiceMode && (sending || Boolean(recognition)));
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

  async function deliver() {
    if (!connected || sending || !draftReady()) return;
    const text = prompt.value;
    const selectedPaths = [...paths.keys()];
    const selectedReply = reply;
    sending = true;
    notice.textContent = 'Sending to the terminal…';
    controls();
    let error;
    try {
      error = await submit(text, selectedPaths, selectedReply);
    } catch (_) {
      error = 'The terminal did not confirm the draft. The message is still here.';
    } finally {
      sending = false;
      controls();
    }
    if (error) {
      notice.textContent = error;
      return;
    }
    notice.textContent = '';
    for (const path of selectedPaths) paths.delete(path);
    if (reply === selectedReply) reply = null;
    if (prompt.value === text) prompt.value = '';
    else if (prompt.value.startsWith(text + ' ')) prompt.value = prompt.value.slice(text.length + 1);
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
  prompt.addEventListener('input', event => {
    if (softReturn && event.inputType === softReturn.type) {
      const {text, start, end} = softReturn;
      softReturn = undefined;
      prompt.value = text;
      prompt.setSelectionRange(start, end);
      void deliver();
    } else {
      softReturn = undefined;
      changeDraft();
    }
  }, {signal});
  for (const type of ['focus', 'select', 'focusout']) prompt.addEventListener(type, () => queueMicrotask(showMentions), {signal});
  prompt.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    allowLineBreak = event.key === 'Enter' && event.shiftKey;
    if (options.length && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      selected = (selected + (event.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length;
      showMentions();
    } else if (options.length && event.key === 'Tab' && !event.shiftKey) {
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
  prompt.addEventListener('beforeinput', event => {
    if (event.isComposing || !['insertLineBreak', 'insertParagraph'].includes(event.inputType)) return;
    const shifted = allowLineBreak;
    allowLineBreak = false;
    if (shifted) return;
    if (!event.cancelable) {
      softReturn = {type:event.inputType, text:prompt.value, start:prompt.selectionStart, end:prompt.selectionEnd};
      return;
    }
    event.preventDefault();
    void deliver();
  }, {signal});
  prompt.addEventListener('keyup', () => { allowLineBreak = false; softReturn = undefined; }, {signal});
  form.addEventListener('submit', event => { event.preventDefault(); deliver(); }, {signal});
  form.addEventListener('paste', event => {
    const files = [...(event.clipboardData?.files || [])].slice(0, 8 - paths.size);
    if (!files.length || !canAttach) return;
    event.preventDefault();
    uploadItems(files);
  }, {signal});
  stop.addEventListener('click', interrupt, {signal});
  modelButton.addEventListener('click', () => model?.(modelButton), {signal});
  mic.addEventListener('click', () => listen(false), {signal});
  voice.addEventListener('click', () => listen(true), {signal});
  let layoutFrame;
  const observer = new ResizeObserver(() => {
    if (!layoutFrame) layoutFrame = requestAnimationFrame(() => { layoutFrame = null; resize(); });
  });
  observer.observe(form);

  controls();
  return {
    form, box, prompt, uploadItems,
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
    dispose() { endVoice(); events.abort(); observer.disconnect(); cancelAnimationFrame(layoutFrame); }
  };
}

export const agentModelCommands = Object.freeze({
  codex:'/model', 'claude-code':'/model', pi:'/model', freehand:'/model',
  hermes:'/model', gemini:'/model', omnius:'/model', opencode:'/models'
});

const modelHeading = /^(?:Model|Model Picker(?:\s+[—–-]\s+.+)?|Select (?:a |the )?model(?: and (?:effort|reasoning))?|(?:Choose|Change) (?:a |the )?model|Select (?:a |the )?(?:reasoning|effort|variant)(?: level)?(?: for .+)?|More reasoning(?: for .+)?)\s*[:…]?$/i;
const modelOption = /^\s*([›❯>→●])?\s*\d+[.)]\s+(.+)$/;
const modelMarker = /^\s*([›❯>→▶])\s+(\S.*)$/;
const effortArrows = /←\s*\/\s*→/;
const modelFooter = /\b(?:enter|return)\s+(?:to )?(?:select|save|default|confirm)\b.*\b(?:esc|escape)\b/i;
const terminalBorder = /^\s*[│┃║▏] ?|\s*[│┃║]\s*$/g;
const promptPrefix = /^\s*[│┃║▏›❯>»➜→●◆]/;

function searchModelMenu(buffer, cursorRow, bottom) {
  // This popup is drawn over the terminal. The covered buffer rows can
  // retain the wrap flags of the underlying prompt and transcript.
  for (let index = cursorRow - 1; index >= Math.max(buffer.baseY, cursorRow - 5); index--) {
    const title = /^(\s*)(Select (?:model|variant))\s{2,}esc\s*$/i.exec(buffer.getLine(index)?.translateToString(true) || '');
    if (!title) continue;
    const left = title[1].length;
    const options = [];
    for (let rowIndex = cursorRow + 1; rowIndex < bottom; rowIndex++) {
      const row = buffer.getLine(rowIndex);
      if (!row) break;
      const text = row.translateToString(true, Math.max(0, left - 2));
      if (!text.trim() && !options.length) continue;
      const label = /^\s*(●\s+)?(\S.*)$/.exec(text);
      if (!label || /\s{3,}(?:ctrl|shift)\+/i.test(text) || !row.translateToString(false, left, left + 1).trim()) break;
      options.push({selected:Boolean(row.getCell?.(left)?.isBold()), text:label[2].trim(), current:Boolean(label[1])});
    }
    if (options.length) return {heading:title[2], options, details:[], sessionOnly:false, effort:''};
  }
  return null;
}

function framedModelMenu(buffer, rows) {
  const bottom = buffer.baseY + rows;
  for (let index = buffer.baseY; index < bottom; index++) {
    const text = buffer.getLine(index)?.translateToString(true) || '';
    const title = /^(\s*)([│┃║])\s*(\S.*?)\s+\2/.exec(text);
    if (!title || !modelHeading.test(title[3])) continue;
    const left = title[1].length;
    const right = title[0].length - 1;
    let end = index + 1;
    for (; end < bottom; end++) {
      const edge = buffer.getLine(end)?.translateToString(false, left, left + 1);
      if (edge === '└' || edge === '╰') break;
    }
    if (end < bottom) return {start:index, end, left:left + 1, right};
  }
  return null;
}

export function agentModelScreen(buffer, rows, modelCommand = '/model') {
  const lines = [];
  const physicalRows = [];
  let atCursor = '';
  const cursorRow = buffer.baseY + buffer.cursorY;
  const frame = framedModelMenu(buffer, rows);
  for (let index = buffer.baseY; index < buffer.baseY + rows; index++) {
    const line = buffer.getLine(index);
    if (!line) continue;
    const raw = line.translateToString(!buffer.getLine(index + 1)?.isWrapped);
    const wrapped = !frame && line.isWrapped && !promptPrefix.test(raw);
    if (index === cursorRow) {
      atCursor = (wrapped ? lines.at(-1) || '' : '') + line.translateToString(false, 0, buffer.cursorX);
      atCursor = atCursor.replace(terminalBorder, '').trim().replace(/^[›❯>»➜→●◆]\s*/, '').trim();
    }
    if (frame && (index < frame.start || index >= frame.end)) continue;
    const text = (frame ? line.translateToString(true, frame.left, frame.right) : raw).replace(terminalBorder, '');
    if (/^\s*[│┃║]\s*$/.test(raw) && index !== cursorRow) continue;
    if (wrapped && lines.length) lines[lines.length - 1] += text;
    else { lines.push(text); physicalRows.push(index); }
  }
  const command = atCursor === modelCommand;
  const completing = command && lines.some((line, index) => physicalRows[index] !== cursorRow &&
    line.trim().replace(/^[›❯>→▶]\s*/, '').startsWith(modelCommand + '  '));
  const state = {command, completing, draft:!command && Boolean(atCursor)};
  if (command) return state;
  if (modelCommand === agentModelCommands.opencode) return {...state, menu:searchModelMenu(buffer, cursorRow, buffer.baseY + rows)};
  let start = -1;
  let heading;
  for (let index = 0; index < lines.length; index++) {
    const text = lines[index].trim().replace(/^╭─+\s*/, '').replace(/\s+─+╮?\s*$/, '').replace(/^⚙\s*/, '');
    const title = text.replace(/\s{2,}esc$/i, '');
    if (modelHeading.test(title) || /^Only showing models from configured providers\./i.test(text)) {
      start = index;
      heading = title.startsWith('Only showing') ? 'Select model' : title;
    } else if (/^(?:Select|Choose|Change)\b/i.test(text)) {
      const wrapped = text + ' ' + (lines[index + 1]?.trim() || '');
      if (modelHeading.test(wrapped)) {
        start = ++index;
        heading = wrapped;
      }
    }
  }
  if (start < 0) return state;
  const options = [];
  const details = [];
  let canChoose = false;
  let sessionOnly = false;
  let effort = '';
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index];
    const text = line.trim();
    if (!text || /^[─━═╭╮╯╰┌┐└┘]+$/.test(text)) continue;
    const option = modelOption.exec(line);
    const footer = text + ' ' + (lines[index + 1]?.trim() || '');
    if (option) {
      options.push({selected:Boolean(option[1]), text:option[2].trim().replace(/\s{2,}/g, ' · ')});
    } else if (/\beffort\b/i.test(text) && effortArrows.test(footer)) {
      effort = footer.split(effortArrows)[0].replace(/^[^\p{L}]+/u, '').trimEnd();
      if (!effortArrows.test(text)) index++;
    } else if (modelFooter.test(footer)) {
      canChoose = true;
      sessionOnly = /(?:^|[·•,]\s*)s\s+(?:to use this |for (?:this |the )?)?session\b/i.test(footer);
      end = modelFooter.test(text) ? index : index + 1;
      break;
    } else if (options.length && /^\s{4,}\S/.test(line)) {
      options.at(-1).text += ' ' + text;
    } else details.push(text);
  }
  if (options.length && lines.slice(start + 1).some(line => /^\s*[›❯]\s+(?!\d+[.)]\s)/.test(line))) return state;
  if (options.length && (canChoose || options.some(option => option.selected))) {
    return {...state, menu:{heading, options, details, sessionOnly, effort}};
  }
  const choices = lines.slice(start + 1, end);
  const selected = choices.findIndex(line => modelMarker.test(line));
  if (selected < 0 || !canChoose && !/^Model Picker\b/i.test(heading)) return state;
  const grouped = choices[selected].trimStart().startsWith('▶ ');
  const indent = choices[selected].search(/\S/);
  const labelStart = indent + 2;
  const isChoice = line => line && line.slice(0, labelStart).trim() === '' && /^\S/.test(line.slice(labelStart)) &&
    !/^\s*(?:[─━═]+|(?:Model Name|Provider|Context Window):)/i.test(line);
  let first = grouped ? 0 : selected;
  let last = grouped ? choices.length - 1 : selected;
  while (!grouped && first > 0 && isChoice(choices[first - 1])) first--;
  while (!grouped && last + 1 < choices.length && isChoice(choices[last + 1])) last++;
  const plain = choices.slice(first, last + 1).flatMap((line, index) => {
    const active = index + first === selected;
    if (!active && !isChoice(line)) return [];
    const text = line.slice(labelStart).trim();
    return /^(?:─+|\d[\d,.]*[KMBT]?\s+(?:\S+\s+ago|uses?\b))/i.test(text) ? []
      : [{selected:active, text:text.replace(/\s{2,}/g, ' · ')}];
  });
  return {...state, menu:{heading, options:plain, details:[], sessionOnly, effort}};
}

export function createAgentModelPicker({id, command, screen, writable, input, cursorMode, onClose}) {
  const panel = document.createElement('section');
  panel.className = 'agent-model-picker';
  panel.id = `agent-model-picker-${id}`;
  panel.hidden = true;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Model picker');
  const heading = document.createElement('h2');
  heading.tabIndex = -1;
  const body = document.createElement('div');
  body.className = 'agent-model-body';
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const options = document.createElement('ul');
  const controls = document.createElement('div');
  controls.className = 'agent-model-controls';
  body.append(status, options);
  panel.append(heading, body, controls);
  let timer;
  let attempts;
  let started;
  let completing;
  let trigger;
  let cancelPending;
  let menu;
  let lastMenuAt;
  let signature;
  let waitingFor;

  const finish = () => {
    clearTimeout(timer);
    if (panel.hidden) return;
    const restoreFocus = panel.contains(document.activeElement) || document.activeElement === trigger;
    panel.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    onClose(restoreFocus);
  };
  const key = (value, moves = 1) => {
    if (panel.hidden || !writable() || !menu || performance.now() < waitingFor) return;
    const arrow = {up:'A', down:'B', right:'C', left:'D'}[value];
    const sequence = arrow ? (cursorMode() ? '\x1bO' : '\x1b[') + arrow : value;
    if (!arrow) waitingFor = performance.now() + 700;
    input(sequence.repeat(moves));
  };
  const button = (label, activate, text = label) => {
    const element = document.createElement('button');
    element.className = 'agent-compose-button';
    element.type = 'button';
    element.textContent = text;
    element.setAttribute('aria-label', label);
    element.title = label;
    element.addEventListener('click', activate);
    controls.append(element);
    return element;
  };
  const previous = button('Previous option', () => key('up'), '↑');
  const next = button('Next option', () => key('down'), '↓');
  const lessEffort = button('Lower effort', () => key('left'), '−');
  const moreEffort = button('Higher effort', () => key('right'), '+');
  const select = button('Select', () => key('\r'));
  const only = button('Apply to this session', () => key('s'), 'This session');
  const requestClose = () => {
    if (menu) key('\x1b');
    else if (started !== null && !cancelPending) {
      cancelPending = true;
      status.textContent = 'Closing the agent’s model menu…';
    } else if (!cancelPending) {
      finish();
    }
  };
  button('Cancel', requestClose);
  panel.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      requestClose();
      return;
    }
    const navigation = {ArrowUp:'up', ArrowDown:'down', ...(menu?.effort ? {ArrowLeft:'left', ArrowRight:'right'} : {})}[event.key];
    if (navigation || event.key === 's' && menu?.sessionOnly) {
      event.preventDefault();
      key(navigation || 's');
    } else if (event.key === 'Enter' && event.target === heading) {
      event.preventDefault();
      key('\r');
    }
  });

  function update() {
    clearTimeout(timer);
    if (panel.hidden) return;
    if (!writable()) return finish();
    if (started === null) return;
    const current = screen();
    const now = performance.now();
    if (current.menu) {
      menu = current.menu;
      lastMenuAt = now;
      const updated = JSON.stringify(menu);
      if (updated !== signature) {
        signature = updated;
        waitingFor = null;
        heading.textContent = menu.heading;
        status.textContent = [...menu.details, menu.effort].filter(Boolean).join(' ');
        const selected = menu.options.findIndex(option => option.selected);
        if (options.contains(document.activeElement)) heading.focus({preventScroll:true});
        options.replaceChildren(...menu.options.map((option, index) => {
          const item = document.createElement('li');
          const choice = document.createElement('button');
          choice.type = 'button';
          choice.textContent = option.text;
          choice.disabled = selected < 0;
          if (option.current) choice.dataset.currentModel = 'true';
          if (option.selected) choice.setAttribute('aria-current', 'true');
          choice.addEventListener('click', () => {
            if (index === selected) key('\r');
            else key(index < selected ? 'up' : 'down', Math.abs(index - selected));
          });
          item.append(choice);
          return item;
        }));
        const active = options.querySelector('[aria-current]');
        if (active && active.offsetTop < body.scrollTop) body.scrollTop = active.offsetTop;
        else if (active && active.offsetTop + active.offsetHeight > body.scrollTop + body.clientHeight) {
          body.scrollTop = active.offsetTop + active.offsetHeight - body.clientHeight;
        }
        previous.hidden = next.hidden = select.hidden = false;
        only.hidden = !menu.sessionOnly;
        lessEffort.hidden = moreEffort.hidden = !menu.effort;
        if (cancelPending) key('\x1b');
      }
      return;
    }
    if (menu) {
      if (now - lastMenuAt >= 200) return finish();
      waitingFor = now + 200;
      timer = setTimeout(update, 200);
      return;
    }
    if (cancelPending && current.command && !attempts) {
      input('\x15');
      return finish();
    }
    if (now - started >= 7500) {
      if (cancelPending) return finish();
      status.textContent = 'The agent did not return a model list.';
      started = null;
      return;
    }
    // A second Return is safe only after the first one closed autocomplete
    // and the exact command is still at the cursor.
    if (current.command && !cancelPending && (!attempts || attempts === 1 && completing && !current.completing)) {
      attempts++;
      completing = current.completing;
      input('\r');
    }
    timer = setTimeout(update, 160);
  }

  return {
    panel, update, close:finish,
    get isOpen() { return !panel.hidden; },
    open(button) {
      if (!writable()) return;
      if (!panel.hidden) return requestClose();
      trigger = button;
      menu = signature = waitingFor = null;
      cancelPending = false;
      attempts = 0;
      completing = false;
      started = performance.now();
      previous.hidden = next.hidden = select.hidden = only.hidden = lessEffort.hidden = moreEffort.hidden = true;
      heading.textContent = 'Model';
      status.textContent = 'Waiting for the live agent’s model menu…';
      options.replaceChildren();
      body.scrollTop = 0;
      panel.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      heading.focus({preventScroll:true});
      const current = screen();
      if (current.draft && !current.menu) {
        started = null;
        status.textContent = 'The agent already has text in its terminal input. Clear it there before choosing a model.';
        return;
      }
      if (!current.command && !current.menu) input(command);
      update();
    }
  };
}
