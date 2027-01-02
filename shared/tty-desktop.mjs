export function createTTYDesktop(TerminalSocket) {
  const template = document.getElementById('desktop-template');
  const panes = new WeakMap();
  const selections = new WeakMap();
  // peek reads the toolbar state; take snapshots and clears its one-shot modifiers.
  const hooks = {modifiers:null, screenChanged:null, sourceDrag:null};
  function show(session, source = null) {
    if (panes.has(session)) return true;
    if (session.state !== 'online' || !session.resume || !session.desktopAccess) return false;
    let selection = selections.get(session);
    if (!selection) {
      selection = sourcePreference(session);
      selections.set(session, selection);
    }
    if (source) selection.remember(source, false);
    panes.set(session, mountDesktop(TerminalSocket, template, session, selection, () => panes.delete(session), hooks, null, Boolean(source)));
    return true;
  }
  return {
    open(session) {
      const current = panes.get(session);
      if (current) {
        current.close();
        return false;
      }
      return show(session);
    },
    show,
    showShared(session, transport) {
      if (panes.has(session)) return false;
      panes.set(session, mountDesktop(TerminalSocket, template, session, {}, () => panes.delete(session), hooks, transport));
      return true;
    },
    share(session, permissions, transport) { return panes.get(session)?.share(permissions, transport); },
    receiveShared(session, data) { return panes.get(session)?.receiveShared(data); },
    endShared(session, message) { panes.get(session)?.endShared(message); },
    isOpen(session) { return panes.has(session); },
    route(session) { return panes.get(session)?.route; },
    onSignal(session, reply) { panes.get(session)?.onSignal(reply); },
    privacyChanged(session, enabled) { panes.get(session)?.privacyChanged(enabled); },
    suspend(session) { panes.get(session)?.suspend(); },
    restore(session) {
      const pane = panes.get(session);
      if (session.desktopAccess) pane?.resume();
      else pane?.close();
    },
    disconnect(session) { panes.get(session)?.close(); },
    focus(session) {
      const pane = panes.get(session);
      pane?.focus();
      return Boolean(pane);
    },
    isTyping(session) { return panes.get(session)?.isTyping() ?? false; },
    exitShortcuts(session) { return panes.get(session)?.exitShortcuts(); },
    sendKey(session, code, modifiers) { panes.get(session)?.sendKey(code, modifiers); },
    useModifiers(source) { hooks.modifiers = source; },
    useScreenSizing(callback) { hooks.screenChanged = callback; },
    useSourceDragging(callback) { hooks.sourceDrag = callback; },
    persistSource(session) { selections.get(session)?.persist(); },
    screenSize(session) { return panes.get(session)?.screenSize(); }
  };
}

function sourcePreference(session) {
  async function fingerprint(value) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  const storageKey = fingerprint(JSON.stringify([session.resume.key || session.resume.host, session.user]))
    .then(hash => 'tty-desktop-source-' + hash, () => null);
  const paneKey = key => session.quickPane?.id ? key + '-' + session.quickPane.id :
    session.qtty ? key + '-qtty-' + session.qtty : key;
  let saved = storageKey.then(key => {
    try { return key && JSON.parse(localStorage.getItem(paneKey(key)) ?? localStorage.getItem(key)); }
    catch (_) { return null; }
  });
  const identity = source => source.key || (source.id === 'desktop' ? 'desktop' :
    source.id.startsWith('screen.') ? 'display:' + source.title.replace(/ \(\d+ × \d+\)$/, '') : 'window:' + source.title);
  const settingsKey = storageKey.then(key => key && [paneKey(key) + '-settings', key + '-settings']);
  function saveChoice(current, global) {
    void Promise.all([storageKey, current]).then(([key, choice]) => {
      if (current !== saved || !key || !choice) return;
      try {
        const entry = JSON.stringify(choice);
        if (global) localStorage.setItem(key, entry);
        if (paneKey(key) !== key) localStorage.setItem(paneKey(key), entry);
      } catch (_) {}
    });
  }
  return {
    async loadSettings() {
      const keys = await settingsKey;
      try {
        const value = keys && JSON.parse(localStorage.getItem(keys[0]) ?? localStorage.getItem(keys[1]));
        return value && typeof value === 'object' ? value : {};
      } catch (_) { return {}; }
    },
    saveSettings(value) {
      void settingsKey.then(keys => {
        if (!keys) return;
        try { for (const key of new Set(keys)) localStorage.setItem(key, JSON.stringify(value)); } catch (_) {}
      });
    },
    async restore(sources) {
      const choice = await saved;
      if (!choice) return null;
      try {
        const matches = (await Promise.all(sources.map(async source =>
          await fingerprint(identity(source)) === choice.hash ? source : null))).filter(Boolean);
        return matches.find(source => source.id === choice.id) ?? (matches.length === 1 ? matches[0] : null);
      } catch (_) { return null; }
    },
    remember(source, global = true) {
      saved = fingerprint(identity(source)).then(hash => ({id:source.id, hash}), () => null);
      saveChoice(saved, global);
    },
    persist() { saveChoice(saved, false); }
  };
}

const desktopAudioRate = 24000;
const desktopMicFormat = 'audio/L16;rate=24000,channels=1';

function registerDesktopMicrophone() {
  class DesktopMicrophone extends AudioWorkletProcessor {
    samples = new Uint8Array(960);
    view = new DataView(this.samples.buffer);
    position = 0;
    phase = 0;

    process(inputs) {
      const input = inputs[0]?.[0];
      if (!input) return true;
      for (const sample of input) {
        this.phase += 24000;
        while (this.phase >= sampleRate) {
          this.phase -= sampleRate;
          this.view.setInt16(this.position, Math.max(-1, Math.min(1, sample)) * 32767, true);
          this.position += 2;
          if (this.position === this.samples.length) {
            this.port.postMessage(this.samples);
            this.position = 0;
          }
        }
      }
      return true;
    }
  }
  registerProcessor('tty-microphone', DesktopMicrophone);
}

function desktopAudio(playback, microphone, notice, activePeer, send) {
  const Audio = window.AudioContext || window.webkitAudioContext;
  let context, worklet, input, intent, hear = false, next = 0, noticeTimer;
  const queued = new Set();
  const toggle = (button, enabled) => button.setAttribute('aria-pressed', String(enabled));
  const request = (peer, direction, enabled) => send(peer, {type:'desktop-audio', direction, enabled});

  function feedback(message) {
    clearTimeout(noticeTimer);
    notice.textContent = message || '';
    notice.hidden = !message;
    if (message) noticeTimer = setTimeout(() => { notice.hidden = true; }, 6500);
  }

  function stopPlayback() {
    for (const node of queued) node.stop();
    queued.clear();
    next = 0;
  }

  function showMicrophone(peer) {
    microphone.hidden = !Audio || !navigator.mediaDevices?.getUserMedia || !(intent || peer?.microphone);
  }

  function detachMicrophone() {
    if (!input?.peer) return;
    const {peer, stream} = input;
    input.peer = input.stream = null;
    input.ready = false;
    for (const track of input.tracks) track.enabled = false;
    if (peer.socket.readyState === WebSocket.OPEN) stream?.sendEnd();
    request(peer, 'microphone', false);
  }

  function attachMicrophone(peer) {
    if (!input || input.peer === peer) return;
    detachMicrophone();
    if (!peer?.microphone) return;
    input.peer = peer;
    request(peer, 'microphone', true);
  }

  function stopMicrophone() {
    intent = null;
    detachMicrophone();
    input?.tracks.forEach(track => track.stop());
    input?.source.disconnect();
    input?.node.disconnect();
    input = null;
    toggle(microphone, false);
    showMicrophone(activePeer());
  }

  playback.addEventListener('click', async () => {
    const peer = activePeer();
    if (!peer?.audio) return;
    hear = !hear;
    toggle(playback, hear);
    if (!hear) {
      stopPlayback();
      request(peer, 'playback', false);
      return;
    }
    try {
      const sound = peer.guacamole ? window.Guacamole.AudioContextFactory.getAudioContext() : (context ??= new Audio());
      await sound.resume();
      if (hear && peer === activePeer()) request(peer, 'playback', true);
    } catch (_) {
      hear = false;
      toggle(playback, false);
      feedback('The browser could not start desktop audio.');
    }
  });

  microphone.addEventListener('click', async () => {
    if (intent) { stopMicrophone(); return; }
    if (!activePeer()?.microphone) return;
    const attempt = intent = {};
    toggle(microphone, true);
    let media;
    try {
      context ??= new Audio();
      const resumed = context.resume();
      void resumed.catch(() => {});
      media = await navigator.mediaDevices.getUserMedia({audio:{channelCount:1}, video:false});
      await resumed;
      if (intent !== attempt) return;
      if (!worklet) {
        const url = URL.createObjectURL(new Blob(['(', registerDesktopMicrophone.toString(), ')();'],
          {type:'text/javascript'}));
        worklet = context.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
      }
      await worklet;
      if (intent !== attempt) return;
      const tracks = media.getTracks(), source = context.createMediaStreamSource(media);
      const node = new AudioWorkletNode(context, 'tty-microphone', {numberOfOutputs:0});
      input = {tracks, source, node, peer:null, ready:false, stream:null};
      for (const track of tracks) {
        track.enabled = false;
        track.addEventListener('ended', () => {
          if (intent === attempt) stopMicrophone();
        }, {once:true});
      }
      if (tracks.some(track => track.readyState === 'ended')) { stopMicrophone(); return; }
      node.port.onmessage = ({data}) => {
        if (intent !== attempt || !input?.ready || input.peer !== activePeer()) return;
        const pcm = btoa(String.fromCharCode(...data));
        if (input.stream) input.stream.sendBlob(pcm);
        else send(input.peer, {type:'desktop-mic', data:pcm});
      };
      source.connect(node);
      attachMicrophone(activePeer());
    } catch (_) {
      if (intent === attempt) {
        stopMicrophone();
        feedback('The browser could not open the microphone.');
      }
    } finally {
      if (intent !== attempt) media?.getTracks().forEach(track => track.stop());
    }
  });

  return {
    attach(peer) {
      playback.hidden = !Audio || !peer?.audio;
      showMicrophone(peer);
      attachMicrophone(peer);
      stopPlayback();
      if (hear && peer?.audio) request(peer, 'playback', true);
    },
    guacamolePlayer(peer, stream, format) {
      const player = window.Guacamole.AudioPlayer.getInstance(stream, format);
      if (!player) return null;
      const receive = stream.onblob;
      stream.onblob = data => {
        if (hear && peer === activePeer()) receive(data);
        else stream.sendAck('Muted', 0);
      };
      return player;
    },
    receive(peer, reply) {
      if (peer !== activePeer()) return;
      if (reply.type === 'desktop-audio-status') {
        if (reply.direction === 'playback' && !reply.enabled && reply.message) {
          hear = false;
          toggle(playback, false);
          stopPlayback();
          feedback(reply.message);
        } else if (reply.direction === 'microphone' && input?.peer === peer) {
          if (!reply.enabled) {
            // A bare disabled status acknowledges our mute request, which may precede a reattach.
            if (reply.message) {
              stopMicrophone();
              feedback(reply.message);
            }
          } else if (!input.ready) {
            if (!peer.guacamole) feedback('Select TTY Microphone on the remote desktop.');
            else {
              const stream = input.stream = peer.guacamole.createAudioStream(desktopMicFormat);
              stream.onack = status => {
                if (input?.stream === stream && status.isError()) {
                  stopMicrophone();
                  feedback('The remote desktop declined microphone input.');
                }
              };
            }
            input.ready = true;
            for (const track of input.tracks) track.enabled = true;
          }
        }
        return;
      }
      if (!hear || context?.state !== 'running' || next > context.currentTime + .25 ||
          typeof reply.data !== 'string' || ![2560, 5120].includes(reply.data.length)) return;
      let pcm;
      try { pcm = Uint8Array.from(atob(reply.data), char => char.charCodeAt(0)); }
      catch (_) { return; }
      if (![1920, 3840].includes(pcm.length)) return;
      const samples = new DataView(pcm.buffer), buffer = context.createBuffer(2, pcm.length / 4, desktopAudioRate);
      for (let channel = 0; channel < 2; channel++) {
        const destination = buffer.getChannelData(channel);
        for (let i = 0; i < destination.length; i++) destination[i] = samples.getInt16(i * 4 + channel * 2, true) / 32768;
      }
      const node = context.createBufferSource();
      node.buffer = buffer;
      node.connect(context.destination);
      next = Math.max(next, context.currentTime + .035);
      node.start(next);
      next += buffer.duration;
      queued.add(node);
      node.onended = () => queued.delete(node);
    },
    close() {
      stopMicrophone();
      stopPlayback();
      clearTimeout(noticeTimer);
      void context?.close().catch(() => {});
    }
  };
}

function mountDesktop(TerminalSocket, template, session, selection, unmount, hooks = {}, shared = null, awaitingSource = false) {
  const fragment = template.content.cloneNode(true);
  const $ = name => fragment.querySelector('.desktop-' + name);
  const actions = $('actions'), surface = $('surface'), viewport = $('viewport');
  const canvas = $('screen');
  const context = canvas.getContext('2d', {alpha:false});
  const sources = $('source'), mode = $('mode'), control = $('control'), right = $('right'), keyboard = $('keyboard');
  const sourceLabel = $('source-label'), sourceMenu = $('source-menu'), touchMode = $('touch-mode');
  const field = $('typing'), notice = $('notice'), status = $('status'), setup = $('setup');
  const clipboardStatus = $('clipboard-status');
  const capture = $('capture');
  let shortcutsCaptured = false, capturePending = false;
  const frameWidth = 1920;
  const qualities = [34, 44, 55, 65, 76, 86];
  const quickHost = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/;
  const maxFrame = 4 * 1024 * 1024;
  const maxClipboard = 1024 * 1024, clipboardChunk = 2048;
  const view = {peer:null, candidate:null, standby:null, attempts:0, failures:0, control:false, wantsControl:true};
  const mirrors = new Set();
  let shareRevision = 0, latestFrame = null;
  const audio = desktopAudio($('audio'), $('microphone'), $('audio-status'), () => view.peer, send);
  const listeners = new AbortController();
  const observer = new ResizeObserver(() => layout());
  const fingers = new Map();
  const sourceItems = new Map();
  let selectedSource = '';
  let rightClick = false, buttons = 0, closed = false, suspended = false, cover = false;
  let panX = .5, panY = .5, zoom = 1;
  let relativeTouch = false, twoFinger = null, multiTouch = false, touchFrame = 0, touchWheelRemainder = 0;
  let holdTimer = 0;
  const touchSlop = 6, holdDelay = 500;
  // A finger rarely stays perfectly still for a long press.
  const holdSlop = 14;
  // A second touch soon after a tap, near it, presses and holds the left button.
  const doubleTapDelay = 350, doubleTapSlop = 32;
  // How long the second touch must stay down before a double tap becomes a press and drag.
  const dragHoldDelay = 200;
  let lastTap = null;
  const wheelStep = 48; // Three standard 16 CSS pixel lines per wheel notch.
  let clipboardNumber = 0, clipboardRequest = null, clipboardTimer = 0, inputEpoch = 0;
  let pasteIntent = null, pasteTimer = 0;
  const shortcutKeys = new Set();
  let composing = false, textCommitTimer;
  let cursor = {x:.5, y:.5};
  const clamp = value => Math.max(0, Math.min(1, value));
  const coverPan = fraction => clamp((fraction - .25) * 2);

  function layout(bounds = viewport.getBoundingClientRect()) {
    const width = bounds.width, height = bounds.height;
    if (canvas.hidden || !width || !height) return null;
    const scale = (cover ? Math.max : Math.min)(width / canvas.width, height / canvas.height);
    const w = canvas.width * scale * zoom, h = canvas.height * scale * zoom;
    const x = (width - w) * (w > width ? panX : .5), y = (height - h) * (h > height ? panY : .5);
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    canvas.style.transform = `translate(${x}px, ${y}px)`;
    return {x, y, w, h};
  }

  function send(peer, message) {
    if (peer?.socket?.readyState === WebSocket.OPEN) peer.socket.send(JSON.stringify(message));
  }

  function sharedReady() { return Boolean(view.peer?.painted && !canvas.hidden); }
  function desktopHidden() { return document.hidden && ![...mirrors].some(mirror => mirror.permissions.view); }

  function mirrorState(mirror) {
    const ready = sharedReady();
    const allowed = Boolean(ready && view.peer?.canControl && mirror.permissions.write);
    const state = `${ready}:${allowed}`;
    if (mirror.state === state) return;
    mirror.state = state;
    if (!ready) {
      mirror.revision = 0;
      mirror.source = null;
    }
    if (!allowed) releaseMirror(mirror);
    void mirror.transport.message({type:'desktop-shared-state', ready, control:allowed});
  }

  function updateMirrors() {
    for (const mirror of mirrors) mirrorState(mirror);
  }

  async function snapshotFrame() {
    const scale = Math.min(1, 2560 / Math.max(canvas.width, canvas.height));
    const size = [Math.max(1, Math.round(canvas.width * scale)), Math.max(1, Math.round(canvas.height * scale))];
    const snapshot = document.createElement('canvas');
    snapshot.width = size[0];
    snapshot.height = size[1];
    snapshot.getContext('2d', {alpha:false}).drawImage(canvas, 0, 0, ...size);
    const encode = (type, quality) => new Promise(resolve => snapshot.toBlob(resolve, type, quality));
    let blob = await encode('image/png');
    if (!blob || blob.size > 512 * 1024) blob = await encode('image/webp', .83);
    if (!blob || !['image/png', 'image/webp'].includes(blob.type) || blob.size > 512 * 1024) {
      blob = await encode('image/jpeg', .65);
      if (blob?.size > 512 * 1024) {
        const reduced = document.createElement('canvas');
        const ratio = Math.min(1, 1024 / Math.max(...size));
        reduced.width = Math.max(1, Math.round(size[0] * ratio));
        reduced.height = Math.max(1, Math.round(size[1] * ratio));
        reduced.getContext('2d', {alpha:false}).drawImage(snapshot, 0, 0, reduced.width, reduced.height);
        blob = await new Promise(resolve => reduced.toBlob(resolve, 'image/jpeg', .55));
      }
    }
    if (!blob || blob.size > maxFrame) throw new Error('Could not encode the shared desktop.');
    const codec = blob.type === 'image/webp' ? 'webp' : blob.type === 'image/png' ? 'png' : 'jpeg';
    return {reply:{type:'desktop-frame', base:0, size, codec, bytes:blob.size,
      ...(codec === 'jpeg' ? {overview:true} : {})}, bytes:new Uint8Array(await blob.arrayBuffer())};
  }

  async function pumpMirror(mirror) {
    if (!mirrors.has(mirror) || !mirror.permissions.view || mirror.busy || mirror.pending ||
        !sharedReady() || mirror.revision === shareRevision) return;
    mirror.busy = true;
    const revision = shareRevision, peer = view.peer, selection = peer.selection;
    try {
      // Forward the provider's already compressed native rectangles and copy
      // operations when the guest has their base. Slow guests rejoin using the
      // current canvas, without holding up the owner's desktop acknowledgments.
      const native = latestFrame && (!latestFrame.reply.base || mirror.revision === revision - 1);
      const frame = native ? latestFrame : await snapshotFrame();
      if (!mirrors.has(mirror) || !sharedReady() || view.peer !== peer || peer.selection !== selection) return;
      const reply = {...frame.reply, selection:1, seq:revision, base:frame.reply.base ? revision - 1 : 0};
      mirror.pending = {revision, peer, selection};
      await mirror.transport.frame(reply, frame.bytes);
      if (mirrors.has(mirror) && mirror.pending?.revision === revision) {
        mirror.timer = setTimeout(() => mirror.transport.end('The shared desktop stopped acknowledging frames.'), 30000);
      }
    } catch (_) {
      mirror.transport.end('The shared desktop frame could not be delivered.');
    } finally {
      mirror.busy = false;
      if (!mirror.pending && mirror.revision !== shareRevision && mirrors.has(mirror) && sharedReady()) queueMicrotask(() => pumpMirror(mirror));
    }
  }

  function publishSharedFrame(frame = null) {
    if (!mirrors.size) return;
    shareRevision++;
    // Large or legacy frames are recovered from the rendered canvas. Retain
    // native compressed data only for the current revision.
    latestFrame = frame && frame.bytes.length <= 512 * 1024 ? frame : null;
    for (const mirror of mirrors) {
      mirrorState(mirror);
      void pumpMirror(mirror);
    }
  }

  function mirrorPointer(peer, message) {
    if (peer.guacamole) {
      const state = {x:Math.round(message.x * (canvas.width - 1)), y:Math.round(message.y * (canvas.height - 1)),
        left:Boolean(message.buttons & 1), middle:Boolean(message.buttons & 4), right:Boolean(message.buttons & 2),
        up:message.wheel < 0, down:message.wheel > 0};
      peer.guacamole.sendMouseState(state);
      if (message.wheel) peer.guacamole.sendMouseState({...state, up:false, down:false});
    } else send(peer, message);
  }

  function mirrorKeySymbol(code, keys) {
    const shifted = keys.has('ShiftLeft') || keys.has('ShiftRight');
    if (/^Key[A-Z]$/.test(code)) return (shifted ? code[3] : code[3].toLowerCase()).charCodeAt(0);
    if (/^Digit[0-9]$/.test(code)) return (shifted ? shiftedDigits[Number(code[5])] : code[5]).charCodeAt(0);
    const character = Object.keys(shifted ? shiftedCodes : typedCodes).find(key => (shifted ? shiftedCodes : typedCodes)[key] === code);
    return character?.codePointAt(0) || (code === 'Space' ? 32 : keySymbol(code));
  }

  function releaseMirror(mirror) {
    const peer = mirror.inputPeer;
    if (peer) {
      if (mirror.pointer?.buttons) mirrorPointer(peer, {...mirror.pointer, buttons:0, wheel:0});
      for (const [code, symbol] of mirror.keys) emitKey(peer, code, false, symbol);
    }
    mirror.keys.clear();
    mirror.pointer = mirror.inputPeer = null;
  }

  function receiveMirror(mirror, message) {
    if (!mirrors.has(mirror) || !message || typeof message !== 'object') return;
    if (message.type === 'desktop-stream-ack') {
      if (message.seq !== mirror.pending?.revision) return;
      clearTimeout(mirror.timer);
      mirror.revision = message.resync || !sharedReady() || view.peer !== mirror.pending.peer ||
        view.peer.selection !== mirror.pending.selection ? 0 : message.seq;
      mirror.source = mirror.revision ? mirror.pending : null;
      mirror.pending = null;
      void pumpMirror(mirror);
      return;
    }
    if (!mirror.permissions.write) return;
    if (message.type === 'desktop-release' || (message.type === 'desktop-control' && message.enabled === false)) {
      releaseMirror(mirror);
      return;
    }
    const peer = view.peer;
    if (!peer?.canControl || !sharedReady() || (mirror.permissions.view &&
        (mirror.source?.peer !== peer || mirror.source.selection !== peer.selection))) return;
    if (mirror.inputPeer !== peer) releaseMirror(mirror);
    mirror.inputPeer = peer;
    if (message.type === 'desktop-pointer' && [message.x, message.y].every(value => Number.isFinite(value) && value >= 0 && value <= 1) &&
        Number.isInteger(message.buttons) && message.buttons >= 0 && message.buttons <= 7 && [-2, -1, 0, 1, 2].includes(message.wheel)) {
      mirror.pointer = {type:'desktop-pointer', x:message.x, y:message.y, buttons:message.buttons, wheel:message.wheel};
      mirrorPointer(peer, mirror.pointer);
    } else if (message.type === 'desktop-key' && typeof message.code === 'string' && /^[A-Za-z0-9]{1,32}$/.test(message.code) &&
        typeof message.down === 'boolean') {
      const code = message.code, symbol = mirror.keys.get(code) ?? mirrorKeySymbol(code, mirror.keys);
      if (message.tap === true && message.down) tapKey(peer, code, symbol);
      else if (message.down && mirror.keys.size < 32) {
        mirror.keys.set(code, symbol);
        emitKey(peer, code, true, symbol);
      } else if (!message.down && mirror.keys.delete(code)) emitKey(peer, code, false, symbol);
    } else if (message.type === 'desktop-text' && typeof message.text === 'string' && message.text.length <= 512) {
      if (peer.guacamole) {
        for (const character of message.text) {
          const code = character.codePointAt(0);
          tapKey(peer, undefined, code < 256 ? code : code | 0x01000000);
        }
      } else send(peer, {type:'desktop-text', text:message.text});
    }
  }

  function share(permissions, transport) {
    if (shared || closed) return;
    const mirror = {permissions, transport, keys:new Map(), revision:0};
    mirrors.add(mirror);
    if (!shareRevision) shareRevision = 1;
    allowInput();
    if (document.hidden && view.peer?.stream && !view.peer.selecting) acknowledgeFrame(view.peer, 0);
    mirrorState(mirror);
    void pumpMirror(mirror);
    return {
      receive:message => receiveMirror(mirror, message),
      close() {
        clearTimeout(mirror.timer);
        mirror.pending = null;
        mirrors.delete(mirror);
        releaseMirror(mirror);
        if (!mirrors.size) latestFrame = null;
        if (!closed) allowInput();
        if (!closed && document.hidden && view.peer?.stream && !view.peer.selecting) acknowledgeFrame(view.peer, 0);
      }
    };
  }

  function finishClipboard(error, text) {
    if (!clipboardRequest) return;
    const request = clipboardRequest;
    clipboardRequest = null;
    clearTimeout(request.timer);
    if (error) request.reject(new Error(error));
    else request.resolve(text);
  }

  function closeClipboard() {
    inputEpoch++;
    shortcutKeys.clear();
    if (view.peer) view.peer.inputTail = view.peer.pendingCopy = null;
    clearTimeout(clipboardTimer);
    clearPasteIntent();
    clipboardStatus.hidden = true;
    finishClipboard('Clipboard transfer cancelled.');
  }

  function collectClipboard(buffer, encoded) {
    if (typeof encoded !== 'string' || encoded.length > 8192) throw new Error('Invalid clipboard data.');
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    buffer.size += bytes.length;
    if (buffer.size > maxClipboard) throw new Error('Clipboard text exceeds 1 MiB.');
    buffer.text += buffer.decoder.decode(bytes, {stream:true});
  }

  function clipboardBuffer() {
    return {size:0, text:'', decoder:new TextDecoder('utf-8', {fatal:true, ignoreBOM:true})};
  }

  function receiveClipboard(peer, reply) {
    const request = clipboardRequest;
    if (request?.peer !== peer || request.id !== reply.id) return;
    if (reply.type === 'desktop-clipboard-result') {
      finishClipboard(reply.ok && !request.buffer ? null : reply.message || 'Desktop clipboard unavailable.');
    } else if (request.buffer) {
      try {
        collectClipboard(request.buffer, reply.data);
        if (!reply.more) finishClipboard(null, request.buffer.text + request.buffer.decoder.decode());
      } catch (error) {
        finishClipboard(error.message);
      }
    }
  }

  function nativeClipboard(peer, data) {
    return new Promise((resolve, reject) => {
      const id = (clipboardNumber++ % 0xffffffff) + 1;
      clipboardRequest = {peer, id, resolve, reject, buffer:data ? null : clipboardBuffer(),
        timer:setTimeout(() => finishClipboard('Desktop clipboard timed out.'), 12000)};
      if (data) {
        clipboardChunks(data, (part, more) => send(peer, {type:'desktop-clipboard-set', id, data:part, more}));
      } else send(peer, {type:'desktop-clipboard-get', id});
    });
  }

  function clipboardChunks(bytes, each) {
    for (let offset = 0; offset < Math.max(1, bytes.length); offset += clipboardChunk) {
      const data = btoa(String.fromCharCode(...bytes.subarray(offset, offset + clipboardChunk)));
      each(data, offset + clipboardChunk < bytes.length);
    }
  }

  function setClipboard(peer, text) {
    if (!text) throw new Error('Enter some clipboard text.');
    const data = new TextEncoder().encode(text);
    if (peer.guacamole && data.length > 256 * 1024) throw new Error('This desktop supports up to 256 KiB of clipboard text.');
    if (data.length > maxClipboard) throw new Error('Clipboard text exceeds 1 MiB.');
    if (text.includes('\0')) throw new Error('Clipboard text contains a null character.');
    if (!peer.guacamole) return nativeClipboard(peer, data);
    const stream = peer.guacamole.createClipboardStream('text/plain');
    if (data.length) clipboardChunks(data, part => stream.sendBlob(part));
    stream.sendEnd();
  }

  function inputActive(peer) {
    const epoch = inputEpoch;
    return () => view.control && view.peer === peer && inputEpoch === epoch;
  }

  function queueInput(peer, run) {
    const active = inputActive(peer);
    const work = (peer.inputTail ?? Promise.resolve()).then(() => active() ? run(active) : undefined);
    const tail = peer.inputTail = work.catch(() => {});
    void tail.then(() => { if (peer.inputTail === tail) peer.inputTail = null; });
    return work;
  }

  function inputNotice(message) {
    clipboardStatus.textContent = message;
    clipboardStatus.hidden = false;
    clearTimeout(clipboardTimer);
    clipboardTimer = setTimeout(() => { clipboardStatus.hidden = true; }, 2800);
  }

  function closePeer(peer) {
    if (!peer) return;
    clearTimeout(peer.timer);
    clearTimeout(peer.deadline);
    peer.socket.onclose = peer.socket.onopen = peer.socket.onmessage = null;
    if (peer.guacamole) {
      peer.guacamole.onerror = peer.guacamole.onsync = null;
      peer.guacamole.disconnect();
    }
    peer.socket.close();
  }

  function closeStandby() {
    const peer = view.standby;
    view.standby = null;
    closePeer(peer);
  }

  function dropPeer() {
    for (const mirror of mirrors) releaseMirror(mirror);
    releaseInput();
    closeClipboard();
    audio.attach(null);
    view.control = false;
    field.value = '';
    field.blur();
    closeSourceMenu();
    sources.disabled = control.disabled = right.disabled = keyboard.disabled = true;
    const peer = view.peer;
    view.peer = null;
    updateMirrors();
    closePeer(peer);
    if (peer?.width) hooks.screenChanged?.();
  }

  function desktopRank(peer) {
    if (peer?.direct || peer?.socket.route === 'Cloudflare Tunnel') return 4;
    if (peer?.socket.carrier === 'WebRTC' || peer?.socket.route?.endsWith(' / WebRTC')) return 3;
    return ['NATS', 'WebSocket relay', 'TTY Relay'].includes(peer?.socket.carrier || peer?.socket.route) ? 2 : 1;
  }

  function cancelUpgrade() {
    clearTimeout(view.upgradeTimer);
    clearTimeout(view.upgradeDeadline);
    view.offer = null;
    if (view.candidate?.direct) {
      const candidate = view.candidate;
      view.candidate = null;
      closePeer(candidate);
    }
  }

  function cancelAlternate() {
    clearTimeout(view.alternateTimer);
    view.alternateTimer = 0;
    if (view.candidate && !view.candidate.direct) {
      const candidate = view.candidate;
      view.candidate = null;
      closePeer(candidate);
    }
  }

  function scheduleAlternate(peer, wait = 1500) {
    if (closed || suspended || view.peer !== peer || !peer?.stream || !peer.socket.carrier ||
        view.candidate || view.standby || view.alternateTimer || !session.resume?.host.startsWith('relay.')) return;
    view.alternateTimer = setTimeout(() => {
      view.alternateTimer = 0;
      if (view.peer !== peer || view.candidate || view.standby || closed || suspended) return;
      try {
        view.candidate = connectRelay(peer.socket.carrier, true);
      } catch (_) {
        scheduleAlternate(peer, Math.min(60000, 5000 * 2 ** Math.min(view.alternateFailures = (view.alternateFailures || 0) + 1, 4)));
      }
    }, wait);
  }

  function requestUpgrade(peer) {
    if (window.TTYNetwork?.privacy || closed || suspended || view.peer !== peer || !peer?.ready || desktopRank(peer) >= 3 ||
        view.requestedUpgrade || !session.resume.host.startsWith('relay.')) return;
    const wait = (view.upgradeNotBefore || 0) - performance.now();
    if (wait > 0) {
      clearTimeout(view.upgradeTimer);
      view.upgradeTimer = setTimeout(() => requestUpgrade(view.peer), wait);
      return;
    }
    view.requestedUpgrade = true;
    send({socket:session.socket}, {type:'desktop-upgrade'});
    // An upgrade request can be lost when the terminal carrier changes. A
    // missing offer must not leave a broker desktop stuck in that state.
    view.upgradeDeadline = setTimeout(() => retryUpgrade(), 45000);
  }

  function retryUpgrade(retryAfter = 0) {
    if (closed || suspended) return;
    cancelUpgrade();
    view.requestedUpgrade = false;
    send({socket:session.socket}, {type:'desktop-upgrade-cancel'});
    const backoff = Math.min(300000, 10000 * 2 ** Math.min(view.upgradeFailures || 0, 5));
    const delay = Math.max(backoff, retryAfter);
    const now = performance.now();
    view.upgradeNotBefore = Math.max(view.upgradeNotBefore || 0, now + delay);
    view.upgradeFailures = (view.upgradeFailures || 0) + 1;
    view.upgradeTimer = setTimeout(() => requestUpgrade(view.peer), view.upgradeNotBefore - now);
    scheduleAlternate(view.peer, 0);
  }

  function close() {
    closed = true;
    for (const mirror of [...mirrors]) mirror.transport.end('Desktop sharing ended.');
    void exitShortcuts();
    send({socket:session.socket}, {type:'desktop-upgrade-cancel'});
    clearTimeout(view.retryTimer);
    cancelUpgrade();
    cancelAlternate();
    closeStandby();
    dropPeer();
    audio.close();
    listeners.abort();
    observer.disconnect();
    actions.remove();
    surface.remove();
    delete session.panel.dataset.desktop;
    delete session.panel.dataset.fullWindow;
    delete session.panel.dataset.barOpen;
    session.panel.querySelector?.('.pane-maximize')?.setAttribute('aria-pressed', 'false');
    session.frame.inert = false;
    session.desktopButton.setAttribute('aria-pressed', 'false');
    session.desktopButton.setAttribute('aria-label', 'Open desktop for terminal pane ' + session.id);
    session.desktopButton.title = 'Open remote desktop';
    session.setTabMode?.('terminal');
    unmount();
  }

  function allowInput() {
    const enabled = Boolean(view.wantsControl && view.peer?.canControl && view.peer.painted);
    if (view.control && !enabled) releaseInput();
    const peer = view.peer;
    const remoteEnabled = enabled || Boolean(peer?.canControl && peer.painted && [...mirrors].some(mirror => mirror.permissions.write));
    if (peer?.ready && peer.remoteControl !== remoteEnabled) {
      peer.remoteControl = remoteEnabled;
      send(peer, {type:'desktop-control', enabled:remoteEnabled});
    }
    if (view.control === enabled) { updateMirrors(); return; }
    if (enabled) guacKeyboard.reset?.();
    view.control = enabled;
    right.disabled = keyboard.disabled = !enabled;
    if (!enabled) {
      closeClipboard();
      delete view.peer?.clipboardText;
      field.value = '';
      field.blur();
    }
    updateMirrors();
  }

  function selectSource(peer) {
    if (!peer?.ready || !selectedSource) return;
    if (peer.guacamole) return;
    canvas.hidden = true;
    clearTimeout(peer.timer);
    peer.painted = false;
    if (view.peer === peer) allowInput();
    zoom = 1;
    cursor = {x:.5, y:.5};
    selectPeerSource(peer, selectedSource);
  }

  function selectPeerSource(peer, source) {
    clearTimeout(peer.deadline);
    peer.source = source;
    peer.selecting = true;
    peer.selection++;
    peer.sequence = 0;
    peer.resyncing = false;
    const request = {type:'desktop-select', source};
    if (peer.tileSize) request.selection = peer.selection;
    send(peer, request);
    peer.deadline = setTimeout(() => channelLost(peer), 8000);
  }

  function sourceList(list) {
    return Array.isArray(list) ? list.slice(0, 32).filter(entry =>
      typeof entry?.id === 'string' && typeof entry.title === 'string') : [];
  }

  function closeSourceMenu() {
    sourceMenu.hidden = true;
    sources.setAttribute('aria-expanded', 'false');
  }

  function updateSourceMenu(peer) {
    const current = peer.sources.find(entry => entry.id === selectedSource) ?? (awaitingSource ? null : peer.sources[0]);
    selectedSource = current?.id ?? '';
    sourceLabel.textContent = current?.title ?? (awaitingSource ? 'Choose desktop source' : 'Desktop');
    sources.title = 'Change desktop source · ' + sourceLabel.textContent;
    sources.setAttribute('aria-label', sources.title);
    sources.disabled = !peer.ready;
    sources.hidden = !awaitingSource && (!current || (peer.sources.length < 2 && peer.backend !== 'x11'));
    if (sources.hidden) closeSourceMenu();
    if (sourceMenu.hidden) return;

    // Keep existing buttons under the pointer when the host refreshes the list.
    for (const [id, item] of sourceItems) {
      if (!peer.sources.some(source => source.id === id)) {
        item.remove();
        sourceItems.delete(id);
      }
    }
    for (const source of peer.sources) {
      let item = sourceItems.get(source.id);
      if (!item) {
        item = document.createElement('button');
        item.type = 'button';
        item.title = 'Select this source, or drag it into the workspace to open a new pane';
        item.addEventListener('pointerdown', event => {
          const choice = view.peer?.sources.find(entry => entry.id === source.id);
          if (choice) hooks.sourceDrag?.(event, session, choice, sourceMenu, closeSourceMenu);
        });
        item.addEventListener('click', () => {
          const active = view.peer;
          if (!active?.ready) return;
          const choice = active.sources.find(entry => entry.id === source.id);
          if (!choice) return;
          selection.remember(choice);
          awaitingSource = false;
          control.disabled = !active.canControl;
          closeSourceMenu();
          if (selectedSource !== source.id) {
            selectedSource = source.id;
            updateSourceMenu(active);
            selectSource(active);
          }
          requestUpgrade(active);
          scheduleAlternate(active);
          focus();
        });
        sourceItems.set(source.id, item);
        sourceMenu.append(item);
      }
      if (item.textContent !== source.title) item.textContent = source.title;
      item.setAttribute('aria-pressed', String(source.id === selectedSource));
    }
  }

  function requestFrame(peer, wait = 25) {
    clearTimeout(peer.timer);
    peer.timer = setTimeout(() => {
      if ((view.peer !== peer && view.candidate !== peer) || peer.socket.readyState !== WebSocket.OPEN) return;
      peer.requested = performance.now();
      const request = {type:'desktop-frame', width:frameWidth, quality:qualities[peer.level]};
      if (peer.tileSize) request.base = peer.sequence;
      send(peer, request);
      clearTimeout(peer.deadline);
      peer.deadline = setTimeout(() => channelLost(peer), 8000);
    }, desktopHidden() ? Math.max(wait, 750) : wait);
  }

  function streamDeadline(peer, millis = 8000) {
    if (shared) return;
    clearTimeout(peer.deadline);
    peer.deadline = setTimeout(() => channelLost(peer), millis);
  }

  function startStream(peer) {
    const rank = desktopRank(peer), fastPath = rank >= 3, constrained = rank === 1;
    const optimized = peer.webp;
    const width = peer.content ? 2560 : optimized ? Math.min(constrained ? 1024 : fastPath ? frameWidth : 1440,
      Math.max(800, Math.round((viewport.clientWidth || frameWidth) * Math.min(globalThis.devicePixelRatio || 1, 1.5)))) : constrained ? 1280 : frameWidth;
    send(peer, {type:'desktop-stream', selection:peer.selection, width,
      quality:optimized ? (fastPath ? 68 : constrained ? 38 : 52) : fastPath ? qualities.at(-1) : constrained ? qualities[2] : qualities[peer.level],
      window:peer.motion ? (constrained ? 3 : 4) : optimized ? (fastPath ? 3 : 2) : fastPath ? 4 : constrained ? 1 : 2, hidden:desktopHidden(),
      ...(optimized ? {codec:'webp', maxBytes:constrained ? 48 * 1024 : fastPath ? 160 * 1024 : 96 * 1024} : {}),
      ...(peer.content ? {content:1, deflate:typeof DecompressionStream === 'function'} : {})});
    peer.lastAck = performance.now();
    streamDeadline(peer);
  }

  function acknowledgeFrame(peer, seq, resync = false) {
    send(peer, {type:'desktop-stream-ack', selection:peer.selection, seq, resync, hidden:desktopHidden()});
    peer.lastAck = performance.now();
    streamDeadline(peer);
  }

  function standbyKeepalive(peer) {
    clearTimeout(peer.timer);
    peer.timer = setTimeout(() => {
      if (view.standby !== peer) return;
      send(peer, {type:'desktop-list'});
      streamDeadline(peer);
    }, 15000);
  }

  document.addEventListener('visibilitychange', () => {
    for (const peer of [view.peer, view.candidate]) {
      if (peer?.stream && !peer.selecting) acknowledgeFrame(peer, 0);
    }
  }, {signal:listeners.signal});

  function frameFinished(peer, actual) {
    clearTimeout(peer.deadline);
    const now = performance.now();
    if (actual) {
      peer.lastUpdate = now;
      const millis = now - peer.requested;
      peer.avg = peer.avg * .72 + millis * .28;
      if (peer.avg > 250 && peer.level > 0) {
        peer.level--;
        peer.fast = 0;
      } else if (peer.avg < 120 && peer.level < qualities.length - 1 && ++peer.fast >= 4) {
        peer.level++;
        peer.fast = 0;
      } else if (peer.avg >= 120) {
        peer.fast = 0;
      }
    }
    const active = peer.tileSize && now - peer.lastUpdate < 250;
    const delay = actual ? (peer.tileSize ? 0 : 15) : active ? 8 : peer.painted ? 55 : 15;
    requestFrame(peer, delay);
  }

  function parkStandby(peer) {
    closeStandby();
    view.standby = peer;
    peer.painted = false;
    clearTimeout(peer.timer);
    send(peer, {type:'desktop-control', enabled:false});
    peer.remoteControl = false;
    if (peer.audio) send(peer, {type:'desktop-audio', direction:'playback', enabled:false});
    selectPeerSource(peer, peer.source);
  }

  function present(peer, picture, width, height) {
    if (view.candidate === peer) {
      if (!peer.guacamole && selectedSource && peer.source !== selectedSource &&
          peer.sources.some(entry => entry.id === selectedSource)) {
        selectPeerSource(peer, selectedSource);
        return false;
      }
      const previous = view.peer;
      // A slower authenticated candidate can still be a useful idle standby.
      // Only replace a healthy viewer when the new carrier has painted and is
      // suitable for higher-throughput desktop streaming.
      if (!peer.direct && previous?.painted && desktopRank(peer) <= desktopRank(previous)) {
        view.candidate = null;
        if (peer.stream) parkStandby(peer);
        else closePeer(peer);
        return false;
      }
      for (const mirror of mirrors) releaseMirror(mirror);
      releaseInput();
      closeClipboard();
      view.control = false;
      if (previous?.stream && previous.socket.readyState === WebSocket.OPEN) parkStandby(previous);
      else closePeer(previous);
      view.peer = peer;
      view.candidate = null;
      view.alternateFailures = 0;
      if (peer.direct) {
        view.upgradeFailures = 0;
        view.upgradeNotBefore = 0;
      }
      if (!peer.direct && desktopRank(peer) >= 3) {
        cancelUpgrade();
        view.requestedUpgrade = false;
        send({socket:session.socket}, {type:'desktop-upgrade-cancel'});
      }
      audio.attach(peer);
      updateSourceMenu(peer);
      control.disabled = !peer.canControl;
      control.setAttribute('aria-pressed', String(peer.canControl && view.wantsControl));
      right.disabled = keyboard.disabled = true;
      requestUpgrade(peer);
      scheduleAlternate(peer);
    }
    if (view.peer !== peer) return false;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const needsLayout = canvas.hidden || canvas.style.width === '' || peer.width !== width || peer.height !== height;
    peer.width = width;
    peer.height = height;
    context.drawImage(picture, 0, 0, width, height);
    peer.painted = true;
    canvas.hidden = false;
    view.failures = 0;
    if (needsLayout) {
      layout();
      hooks.screenChanged?.();
    }
    allowInput();
    notice.hidden = true;
    const backend = peer.backend ? ' · ' + peer.backend.toUpperCase() : '';
    const detail = (peer.direct ? 'Cloudflare Tunnel' : peer.socket.route || 'TTY Relay') + backend + ' · ' + width + ' × ' + height;
    if (status.textContent !== detail) {
      status.textContent = detail;
      session.desktopButton.title = 'Return to terminal · ' + detail;
    }
    return true;
  }

  function drawTiles(peer, image, width, height, tiles) {
    const size = peer.tileSize;
    const columns = Math.ceil(width / size), rows = Math.ceil(height / size);
    const atlasColumns = Math.min(8, tiles.length);
    if ((image.naturalWidth ?? image.width) !== atlasColumns * size ||
        (image.naturalHeight ?? image.height) !== Math.ceil(tiles.length / atlasColumns) * size ||
        new Set(tiles).size !== tiles.length ||
        tiles.some(tile => !Number.isSafeInteger(tile) || tile < 0 || tile >= columns * rows)) {
      throw new Error('Invalid desktop tile atlas');
    }
    for (const [index, tile] of tiles.entries()) {
      const x = tile % columns * size, y = Math.floor(tile / columns) * size;
      const w = Math.min(size, width - x), h = Math.min(size, height - y);
      context.drawImage(image, index % atlasColumns * size, Math.floor(index / atlasColumns) * size, w, h, x, y, w, h);
    }
  }

  function validContentFrame(reply) {
    const {base, size, codec, overview, atlasSize, rects, copies} = reply;
    const dimensions = value => Array.isArray(value) && value.length === 2 &&
      value.every(n => Number.isSafeInteger(n) && n > 0 && n <= 2560);
    const rectangle = (x, y, w, h, [width, height]) => w > 0 && h > 0 && x >= 0 && y >= 0 &&
      x + w <= width && y + h <= height;
    const entries = (value, limit, valid) => Array.isArray(value) && value.length > 0 && value.length <= limit &&
      value.every(entry => Array.isArray(entry) && entry.length === 6 && entry.every(Number.isSafeInteger) && valid(...entry));
    const compressed = codec === 'rgb-deflate' || codec === 'rgb-sub';
    const image = codec === 'webp' || compressed || (shared && !base && codec === 'png');
    if (!base) return rects === undefined && copies === undefined && reply.tiles === undefined &&
      (overview === true ? codec === 'jpeg' && atlasSize === undefined :
        image && (compressed ? dimensions(atlasSize) && atlasSize.every((n, i) => n === size[i]) : atlasSize === undefined));
    if (overview !== undefined || (!rects && !copies) || reply.tiles !== undefined) return false;
    if (copies !== undefined && !entries(copies, 64, (sx, sy, dx, dy, w, h) =>
      rectangle(sx, sy, w, h, size) && rectangle(dx, dy, w, h, size))) return false;
    if (rects === undefined) return codec === 'copy' && reply.bytes === 1 && atlasSize === undefined;
    return image && dimensions(atlasSize) && atlasSize[0] * atlasSize[1] <= 1024 * 1024 &&
      entries(rects, 128, (x, y, w, h, sx, sy) => rectangle(x, y, w, h, size) && rectangle(sx, sy, w, h, atlasSize));
  }

  async function decodeRaster(frame) {
    const [width, height] = frame.reply.atlasSize;
    const rgb = new Uint8Array(width * height * 3);
    const reader = new Blob([frame.bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
    let offset = 0;
    try {
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        if (value.length > rgb.length - offset) throw new Error('Oversized desktop raster');
        rgb.set(value, offset);
        offset += value.length;
      }
      if (offset !== rgb.length) throw new Error('Incomplete desktop raster');
    } finally {
      await reader.cancel();
    }
    if (frame.reply.codec === 'rgb-sub') {
      const stride = width * 3;
      for (let row = 0; row < rgb.length; row += stride) {
        for (let i = row + 3; i < row + stride; i++) rgb[i] += rgb[i - 3];
      }
    }
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
      rgba[j] = rgb[i]; rgba[j + 1] = rgb[i + 1]; rgba[j + 2] = rgb[i + 2]; rgba[j + 3] = 255;
    }
    const raster = document.createElement('canvas');
    raster.width = width; raster.height = height;
    raster.getContext('2d', {alpha:false}).putImageData(new ImageData(rgba, width, height), 0, 0);
    return raster;
  }

  function drawContent(image, reply) {
    if (reply.rects && (reply.atlasSize[0] !== (image.naturalWidth ?? image.width) ||
        reply.atlasSize[1] !== (image.naturalHeight ?? image.height))) throw new Error('Invalid desktop rectangle atlas');
    if (reply.copies) {
      // Every copy reads the same previous frame, including overlapping scrolls.
      const previous = document.createElement('canvas');
      previous.width = canvas.width; previous.height = canvas.height;
      previous.getContext('2d', {alpha:false}).drawImage(canvas, 0, 0);
      for (const [sx, sy, x, y, w, h] of reply.copies) context.drawImage(previous, sx, sy, w, h, x, y, w, h);
    }
    for (const [x, y, w, h, sx, sy] of reply.rects ?? []) context.drawImage(image, sx, sy, w, h, x, y, w, h);
  }

  async function pixels(peer, data) {
    const frame = peer.frame;
    if (!frame || data.byteLength > frame.bytes.length - frame.offset) {
      channelLost(peer);
      return;
    }
    frame.bytes.set(new Uint8Array(data), frame.offset);
    frame.offset += data.byteLength;
    if (frame.offset !== frame.bytes.length) {
      const remaining = 30000 - (performance.now() - frame.started);
      if (remaining <= 0) channelLost(peer);
      else if (view.standby !== peer) streamDeadline(peer, Math.min(8000, remaining));
      return;
    }
    peer.frame = null;
    if (frame.selection !== peer.selection || peer.selecting) return;
    const {seq, base, size, tiles} = frame.reply;
    const patch = Boolean(peer.tileSize && base);
    if (patch && (view.peer !== peer || !peer.painted || base !== peer.sequence ||
        size[0] !== peer.width || size[1] !== peer.height)) {
      peer.sequence = 0;
      if (peer.stream) {
        acknowledgeFrame(peer, seq, !peer.resyncing);
        peer.resyncing = true;
      } else frameFinished(peer, false);
      return;
    }
    let image, url;
    try {
      const codec = frame.reply.codec;
      if (peer.content && codec === 'copy') {
        if (frame.bytes[0] !== 0) throw new Error('Invalid desktop copy');
      } else if (peer.content && (codec === 'rgb-deflate' || codec === 'rgb-sub')) image = await decodeRaster(frame);
      else {
        const blob = new Blob([frame.bytes], {type:codec === 'webp' ? 'image/webp' : codec === 'png' ? 'image/png' : 'image/jpeg'});
        if (peer.stream && typeof createImageBitmap === 'function') image = await createImageBitmap(blob);
        else {
          url = URL.createObjectURL(blob);
          image = new Image();
          image.src = url;
          await image.decode();
        }
      }
      if (frame.selection !== peer.selection || (view.peer !== peer && view.candidate !== peer)) return;
      if (patch && peer.content) drawContent(image, frame.reply);
      else if (patch) drawTiles(peer, image, ...size, tiles);
      else {
        const width = image.naturalWidth ?? image.width, height = image.naturalHeight ?? image.height;
        const overview = peer.content && frame.reply.overview === true;
        if (overview ? width > size[0] || height > size[1] : peer.tileSize && (width !== size[0] || height !== size[1])) {
          throw new Error('Incorrect desktop frame dimensions');
        }
        if (!present(peer, image, ...(overview ? size : [width, height]))) return;
        peer.resyncing = false;
      }
      if (peer.tileSize) peer.sequence = seq;
      if (peer.stream) acknowledgeFrame(peer, seq);
      else frameFinished(peer, true);
      publishSharedFrame(peer.content && view.peer === peer ? frame : null);
    } catch (_) {
      if (frame.selection === peer.selection) channelLost(peer);
    } finally {
      image?.close?.();
      if (url) URL.revokeObjectURL(url);
    }
  }

  function openGuacamole(peer) {
    const guac = window.Guacamole;
    const tunnel = new guac.Tunnel();
    const parser = new guac.Parser();
    const decoder = new TextDecoder();
    tunnel.connect = () => tunnel.setState(guac.Tunnel.State.OPEN);
    tunnel.disconnect = () => tunnel.setState(guac.Tunnel.State.CLOSED);
    tunnel.sendMessage = (...parts) => send(peer, {type:'desktop-guac', parts:parts.map(String)});
    parser.oninstruction = (opcode, args) => tunnel.oninstruction(opcode, args);
    peer.readGuacamole = data => parser.receive(decoder.decode(data, {stream:true}));
    const client = peer.guacamole = new guac.Client(tunnel);
    if (peer.audio) client.onaudio = (stream, format) => audio.guacamolePlayer(peer, stream, format);
    client.onclipboard = (stream, mimetype) => {
      const buffer = clipboardBuffer();
      let valid = mimetype === 'text/plain' && view.wantsControl;
      stream.onblob = data => {
        try {
          if (valid) collectClipboard(buffer, data);
        } catch (_) {
          valid = false;
        }
        stream.sendAck(valid ? 'OK' : 'Clipboard data rejected', valid ? 0 : 0x030f);
      };
      stream.onend = () => {
        if (!valid || !view.wantsControl) return;
        try {
          peer.clipboardText = buffer.text + buffer.decoder.decode();
          peer.clipboardRevision = (peer.clipboardRevision || 0) + 1;
        } catch (_) {}
      };
    };
    const display = client.getDisplay();
    let paint = 0;
    client.onsync = () => {
      if (paint) return;
      paint = requestAnimationFrame(() => {
        paint = 0;
        display.flush(() => {
          if ((view.peer !== peer && view.candidate !== peer) ||
              display.getWidth() < 1 || display.getHeight() < 1) return;
          clearTimeout(peer.deadline);
          const picture = display.flatten();
          if (present(peer, picture, picture.width, picture.height)) publishSharedFrame();
        });
      });
    };
    client.onerror = () => channelLost(peer);
    client.connect();
    peer.deadline = setTimeout(() => channelLost(peer), 25000);
  }

  function reconnectNotice(message) {
    setup.hidden = true;
    status.textContent = message || 'Reconnecting desktop…';
    notice.hidden = false;
  }

  function scheduleReconnect() {
    const delay = Math.min(8000, 500 * 2 ** Math.min(view.failures++, 4));
    clearTimeout(view.retryTimer);
    view.retryTimer = setTimeout(() => {
      view.retryTimer = 0;
      fallback();
    }, delay);
  }

  function activateStandby() {
    const peer = view.standby;
    if (!peer || peer.socket.readyState !== WebSocket.OPEN) {
      closeStandby();
      return false;
    }
    view.standby = null;
    view.peer = peer;
    clearTimeout(peer.timer);
    peer.width = peer.height = 0;
    audio.attach(peer);
    control.disabled = !peer.canControl;
    if (peer.sources.some(source => source.id === selectedSource)) {
      updateSourceMenu(peer);
      selectPeerSource(peer, selectedSource);
    } else {
      // A new window may have appeared while the direct channel was active.
      peer.refreshSelection = true;
      streamDeadline(peer);
      send(peer, {type:'desktop-list'});
    }
    retryUpgrade();
    return true;
  }

  function channelLost(peer, problem = '') {
    if (closed || suspended) return;
    if (shared) {
      shared.end(problem || 'The shared desktop sent an invalid frame.');
      return;
    }
    if (view.standby === peer) {
      closeStandby();
      scheduleAlternate(view.peer, 3000);
      return;
    }
    if (view.candidate === peer) {
      view.candidate = null;
      closePeer(peer);
      if (!view.peer) {
        cancelUpgrade();
        view.requestedUpgrade = false;
        scheduleReconnect();
      } else if (peer.direct) {
        // A successfully authenticated one-use offer cannot be reused after
        // the desktop provider refused or closed the channel.
        if (!peer.authenticated && !problem && view.attempts < 9 && view.offer) {
          view.upgradeTimer = setTimeout(() => direct(view.offer), 900);
        } else retryUpgrade();
      } else {
        scheduleAlternate(view.peer, Math.min(60000, 5000 * 2 ** Math.min(view.alternateFailures = (view.alternateFailures || 0) + 1, 4)));
      }
      return;
    }
    if (view.peer !== peer) return;
    view.failedCarrier = peer.socket.carrier;
    dropPeer();
    if (problem) {
      reconnectNotice(problem);
      cancelUpgrade();
      cancelAlternate();
      view.requestedUpgrade = false;
      closeStandby();
      canvas.hidden = true;
      context.clearRect(0, 0, canvas.width, canvas.height);
      setup.hidden = !/enroll|guacd/i.test(problem);
    } else if (activateStandby()) {
      // Leave the last image visible while the authenticated standby repaints.
      notice.hidden = true;
    } else {
      reconnectNotice();
      if (!view.candidate) {
        cancelUpgrade();
        cancelAlternate();
        view.requestedUpgrade = false;
        if (peer.direct) fallback();
        else scheduleReconnect();
      }
    }
  }

  function suspend() {
    suspended = true;
    clearTimeout(view.retryTimer);
    view.retryTimer = 0;
    cancelUpgrade();
    cancelAlternate();
    closeStandby();
    dropPeer();
    reconnectNotice();
  }

  function resume() {
    if (!suspended) return;
    suspended = false;
    view.requestedUpgrade = false;
    view.attempts = view.failures = 0;
    fallback();
  }

  async function receive(peer, data) {
    if (view.peer !== peer && view.candidate !== peer && view.standby !== peer) return;
    if (data instanceof ArrayBuffer) {
      if (peer.readGuacamole) peer.readGuacamole(data);
      else await pixels(peer, data);
      return;
    }
    let reply;
    try { reply = JSON.parse(data); } catch (_) { channelLost(peer); return; }
    if (reply.type === 'desktop-ready') {
      clearTimeout(peer.deadline);
      peer.ready = true;
      peer.backend = reply.backend;
      peer.sources = sourceList(reply.sources);
      peer.canControl = reply.control === true;
      peer.keyboardTap = reply.keyboardTap === true;
      peer.clipboard = reply.clipboard === true;
      peer.audio = reply.audio === true;
      peer.microphone = reply.microphone === true;
      peer.tileSize = reply.tileSize === 96 ? reply.tileSize : 0;
      peer.stream = Boolean(peer.tileSize && reply.stream === 1);
      peer.webp = peer.stream && Array.isArray(reply.codecs) && reply.codecs.includes('webp');
      peer.content = peer.webp && reply.content === 1;
      peer.motion = peer.content && reply.motion === 1;
      peer.tileLimit = peer.webp && Number.isSafeInteger(reply.tileLimit) ? Math.min(512, reply.tileLimit) : 64;
      const candidate = view.candidate === peer;
      if (!candidate) {
        if (!peer.sources.some(source => source.id === selectedSource)) {
          const saved = await selection.restore(peer.sources);
          if (closed || view.peer !== peer) return;
          selectedSource = saved?.id ?? '';
          if (saved) awaitingSource = false;
        }
        audio.attach(peer);
        setup.hidden = true;
        updateSourceMenu(peer);
        control.disabled = !peer.canControl;
        control.setAttribute('aria-pressed', String(peer.canControl && view.wantsControl));
        if (awaitingSource) {
          status.textContent = 'The dropped desktop source is unavailable. Choose a source.';
          notice.hidden = false;
          control.disabled = true;
          return;
        }
        if (peer.sources.length && selectedSource) {
          const current = peer.sources.find(source => source.id === selectedSource);
          if (current) selection.remember(current, false);
        }
        if (status.textContent === 'Opening desktop…') status.textContent = 'Loading desktop…';
      }
      if (peer.backend === 'rdp' || peer.backend === 'vnc') openGuacamole(peer);
      else {
        const source = peer.sources.find(entry => entry.id === selectedSource)?.id || peer.sources[0]?.id;
        if (!source) { channelLost(peer); return; }
        selectPeerSource(peer, source);
      }
      // The dedicated Quick Tunnel is the desktop's fast path on the broker and
      // relay routes; a won P2P room stays as the selected peer transport.
      if (!candidate) {
        requestUpgrade(peer);
        scheduleAlternate(peer);
      }
    } else if (reply.type === 'desktop-audio-status' || reply.type === 'desktop-audio-pcm') {
      audio.receive(peer, reply);
    } else if (reply.type === 'desktop-clipboard-data' || reply.type === 'desktop-clipboard-result') {
      receiveClipboard(peer, reply);
    } else if (reply.type === 'desktop-sources' && view.standby === peer) {
      peer.sources = sourceList(reply.sources);
      clearTimeout(peer.deadline);
      standbyKeepalive(peer);
    } else if (reply.type === 'desktop-sources' && view.peer === peer) {
      const previous = selectedSource;
      peer.sources = sourceList(reply.sources);
      if (awaitingSource) {
        const saved = await selection.restore(peer.sources);
        if (closed || view.peer !== peer) return;
        if (saved) {
          selectedSource = saved.id;
          awaitingSource = false;
          control.disabled = !peer.canControl;
          updateSourceMenu(peer);
          selectSource(peer);
          requestUpgrade(peer);
          scheduleAlternate(peer);
        } else updateSourceMenu(peer);
        return;
      }
      updateSourceMenu(peer);
      if (peer.refreshSelection) {
        peer.refreshSelection = false;
        selectPeerSource(peer, selectedSource);
      } else if (previous !== selectedSource) selectSource(peer);
    } else if (reply.type === 'desktop-selected') {
      if (reply.source === peer.source && (!peer.tileSize || reply.selection === peer.selection)) {
        peer.selecting = false;
        if (view.standby === peer) {
          clearTimeout(peer.deadline);
          standbyKeepalive(peer);
        }
        else if (peer.stream) startStream(peer);
        else requestFrame(peer, 0);
      }
    } else if (reply.type === 'desktop-frame') {
      const validRevision = !peer.tileSize ||
        (Number.isSafeInteger(reply.base) && reply.base >= 0 && Number.isSafeInteger(reply.seq) && reply.seq > reply.base &&
         (!peer.stream || Number.isSafeInteger(reply.selection)) &&
         Array.isArray(reply.size) && reply.size.length === 2 &&
         reply.size.every(value => Number.isSafeInteger(value) && value >= 1 && value <= 2560) &&
         (peer.content ? validContentFrame(reply) : reply.base === 0 ? reply.tiles === undefined :
           Array.isArray(reply.tiles) && reply.tiles.length >= 1 && reply.tiles.length <= (peer.tileLimit || 64)));
      if (!validRevision || !Number.isSafeInteger(reply.bytes) || reply.bytes < 1 || reply.bytes > maxFrame || peer.frame) {
        channelLost(peer);
        return;
      }
      peer.frame = {bytes:new Uint8Array(reply.bytes), offset:0, started:performance.now(), reply,
        selection:peer.stream ? reply.selection : peer.selection};
      if (view.standby !== peer) streamDeadline(peer);
    } else if (reply.type === 'desktop-stream-idle') {
      if (view.standby !== peer && peer.stream && !peer.selecting && reply.selection === peer.selection) {
        if (performance.now() - peer.lastAck >= 30000) acknowledgeFrame(peer, 0);
        else streamDeadline(peer);
      }
    } else if (reply.type === 'desktop-unchanged') {
      if (!peer.stream && !peer.selecting) frameFinished(peer, false);
    } else if (reply.type === 'desktop-unavailable') {
      if (peer.selecting || (peer.stream && reply.selection !== peer.selection)) return;
      clearTimeout(peer.deadline);
      if (view.candidate === peer) { channelLost(peer); return; }
      canvas.hidden = true;
      if (peer.painted) hooks.screenChanged?.();
      peer.painted = false;
      peer.sequence = 0;
      allowInput();
      notice.hidden = false;
      status.textContent = reply.message;
      if (peer.stream) streamDeadline(peer);
      else requestFrame(peer, 400);
    } else if (reply.type === 'desktop-error' || reply.type === 'error') {
      const message = typeof reply.message === 'string' ? reply.message : '';
      const blocked = ['desktop', 'bad_request'].includes(reply.code) ||
        /sharing (?:is disabled|was stopped)|no desktop provider has been enrolled|re-enroll/i.test(message);
      channelLost(peer, blocked ? message || 'Desktop sharing is unavailable.' : '');
    } else if (reply.type === 'desktop-input-error') {
      status.textContent = reply.message;
    }
  }

  function connect(host, key, direct = false, avoidCarrier, independent = false) {
    const socket = new TerminalSocket(host, key, direct, avoidCarrier, true, independent, 'desktop');
    const peer = {socket, direct, ready:false, level:direct ? 4 : 3, avg:130, fast:0, sequence:0, selection:0};
    let received = Promise.resolve();
    socket.onmessage = ({data}) => {
      received = received.then(() => receive(peer, data)).catch(() => channelLost(peer));
      return received;
    };
    socket.onclose = () => channelLost(peer);
    peer.deadline = setTimeout(() => channelLost(peer), direct ? 5500 : 17000);
    socket.onopen = () => {
      peer.authenticated = true;
      clearTimeout(peer.deadline);
      peer.deadline = setTimeout(() => channelLost(peer), 25000);
    };
    return peer;
  }

  function connectRelay(avoidCarrier, independent = false) {
    const resume = session.resume;
    const peer = connect(resume.host, resume.key, false, avoidCarrier, independent);
    const ready = peer.socket.onopen;
    peer.socket.onopen = () => {
      ready();
      send(peer, {type:'desktop', v:1, session:resume.id, resume:resume.secret});
    };
    return peer;
  }

  function fallback() {
    if (shared || closed || suspended || view.peer || session.state !== 'online' || !session.resume) return;
    try { view.peer = connectRelay(view.failedCarrier); }
    catch (_) { reconnectNotice(); scheduleReconnect(); }
  }

  function direct(offer) {
    if (window.TTYNetwork?.privacy || closed || suspended || !offer || !view.peer?.ready || view.peer.direct || view.candidate?.direct) return;
    if (desktopRank(view.peer) >= 3) {
      cancelUpgrade();
      view.requestedUpgrade = false;
      send({socket:session.socket}, {type:'desktop-upgrade-cancel'});
      return;
    }
    // At most two desktop helpers can exist under one SSH attachment.
    // Release the speculative relay candidate before presenting the direct offer.
    cancelAlternate();
    closeStandby();
    view.attempts++;
    view.candidate = connect(offer.host, offer.key, true);
  }

  function onSignal(reply) {
    if (window.TTYNetwork?.privacy) return;
    if (reply?.type === 'desktop-upgrade-unavailable' && view.requestedUpgrade && !view.peer?.direct) {
      const delay = Number.isSafeInteger(reply.retryAfter) && reply.retryAfter > 0 ? Math.min(300, reply.retryAfter) * 1000 : 0;
      retryUpgrade(delay);
      return;
    }
    if (reply?.type !== 'desktop-offer' ||
        !quickHost.test(reply.host || '') || !/^[A-Za-z0-9_-]{43}$/.test(reply.key || '')) return;
    view.offer = reply;
    view.attempts = 0;
    clearTimeout(view.upgradeTimer);
    clearTimeout(view.upgradeDeadline);
    direct(reply);
  }

  function privacyChanged(enabled) {
    if (shared || closed) return;
    if (enabled) {
      cancelUpgrade();
      view.requestedUpgrade = false;
      send({socket:session.socket}, {type:'desktop-upgrade-cancel'});
    } else requestUpgrade(view.peer);
  }

  function pointer(event, nextButtons = buttons, wheel = 0, requireHit = false, takeFocus = false) {
    if (canvas.hidden) return false;
    const bounds = viewport.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return false;
    const localX = event.clientX - bounds.left, localY = event.clientY - bounds.top;
    if (cover && zoom === 1) {
      // Keep each screen edge flush throughout the corresponding outer quarter.
      panX = coverPan(localX / bounds.width);
      panY = coverPan(localY / bounds.height);
    }
    const picture = layout(bounds);
    if (!view.control) return false;
    const x = (localX - picture.x) / picture.w, y = (localY - picture.y) / picture.h;
    const inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
    if (requireHit && !inside) return false;
    if (takeFocus) focus();
    movePointer({x:clamp(x), y:clamp(y)}, nextButtons, wheel);
    return true;
  }

  function movePointer(position, nextButtons, wheel = 0) {
    cursor = position;
    buttons = nextButtons;
    const client = view.peer.guacamole;
    if (client) {
      const state = {x:Math.round(position.x * (canvas.width - 1)), y:Math.round(position.y * (canvas.height - 1)),
        left:!!(buttons & 1), middle:!!(buttons & 4), right:!!(buttons & 2),
        up:wheel < 0, down:wheel > 0};
      client.sendMouseState(state);
      if (wheel) client.sendMouseState({...state, up:false, down:false});
    } else {
      send(view.peer, {type:'desktop-pointer', ...position, buttons, wheel});
    }
  }

  function touchPoint(a, b) {
    return {x:(a.x + b.x) / 2, y:(a.y + b.y) / 2, distance:Math.max(1, Math.hypot(a.x - b.x, a.y - b.y))};
  }

  function beginTwoFinger() {
    multiTouch = true;
    cancelHold();
    if (buttons && view.control) movePointer(cursor, 0);
    const bounds = viewport.getBoundingClientRect(), image = layout(bounds);
    if (!image) return;
    const [a, b] = Array.from(fingers.values(), ({x, y}) => ({x, y}));
    const start = touchPoint(a, b);
    twoFinger = {start, a, b, zoom, mode:null, scrollY:start.y,
      x:clamp((start.x - bounds.left - image.x) / image.w),
      y:clamp((start.y - bounds.top - image.y) / image.h)};
  }

  function updateTwoFinger() {
    const gesture = twoFinger;
    if (!gesture || fingers.size !== 2) return;
    const [a, b] = fingers.values();
    const point = touchPoint(a, b), {start} = gesture;
    if (!gesture.mode) {
      const dyA = a.y - gesture.a.y, dyB = b.y - gesture.b.y;
      const dxA = a.x - gesture.a.x, dxB = b.x - gesture.b.x;
      const vertical = Math.abs(dyA + dyB), horizontal = Math.abs(dxA) + Math.abs(dxB);
      if (dyA * dyB > 0 && Math.min(Math.abs(dyA), Math.abs(dyB)) >= touchSlop && vertical > horizontal) {
        gesture.mode = 'scroll';
      } else {
        // A delayed update from one finger can change the apparent spacing.
        // Require both contacts to contribute to a pinch along their original axis.
        const axisX = (gesture.b.x - gesture.a.x) / start.distance;
        const axisY = (gesture.b.y - gesture.a.y) / start.distance;
        const alongA = dxA * axisX + dyA * axisY, alongB = dxB * axisX + dyB * axisY;
        if (alongA * alongB >= 0 || Math.min(Math.abs(alongA), Math.abs(alongB)) < touchSlop ||
            Math.abs(point.distance - start.distance) < 2 * touchSlop) return;
        gesture.mode = 'zoom';
      }
    }
    if (gesture.mode === 'scroll') {
      if (!view.control) return;
      // Keep sub-notch distance so small moves and large moves scroll at the
      // same rate. An upward swipe scrolls down through the remote content.
      touchWheelRemainder += gesture.scrollY - point.y;
      gesture.scrollY = point.y;
      const steps = Math.trunc(touchWheelRemainder / wheelStep);
      touchWheelRemainder -= steps * wheelStep;
      const wheel = Math.sign(steps);
      for (let i = 0; i < Math.abs(steps); i++) {
        if (relativeTouch) movePointer(cursor, 0, wheel);
        else if (!pointer({clientX:start.x, clientY:start.y}, 0, wheel, true)) break;
      }
      return;
    }
    const bounds = viewport.getBoundingClientRect();
    zoom = Math.max(1, Math.min(4, gesture.zoom * point.distance / start.distance));
    const image = layout(bounds);
    if (!image) return;
    panX = image.w > bounds.width ? clamp((point.x - bounds.left - gesture.x * image.w) / (bounds.width - image.w)) : .5;
    panY = image.h > bounds.height ? clamp((point.y - bounds.top - gesture.y * image.h) / (bounds.height - image.h)) : .5;
    layout(bounds);
  }

  function cancelTouchFrame() {
    if (touchFrame) cancelAnimationFrame(touchFrame);
    touchFrame = 0;
  }

  function cancelHold() {
    clearTimeout(holdTimer);
    holdTimer = 0;
  }

  function clickTouch(point, button) {
    if (!view.control) return;
    if (relativeTouch) movePointer(cursor, button);
    else if (!pointer(point, button, 0, true)) return;
    movePointer(cursor, 0);
  }

  function moveRelative(dx, dy) {
    const bounds = viewport.getBoundingClientRect(), image = layout(bounds);
    if (!image) return;
    const next = {x:clamp(cursor.x + dx / image.w), y:clamp(cursor.y + dy / image.h)};
    const x = next.x * image.w + image.x, y = next.y * image.h + image.y;
    const visible = (pos, total, offset, size, pan) => {
      if (size <= total || (pos >= 12 && pos <= total - 12)) return pan;
      const edge = Math.max(12, Math.min(total - 12, pos));
      return clamp((offset + edge - pos) / (total - size));
    };
    panX = visible(x, bounds.width, image.x, image.w, panX);
    panY = visible(y, bounds.height, image.y, image.h, panY);
    layout(bounds);
    movePointer(next, buttons);
  }

  // Browser touch defaults (double-tap word selection, drag selection, double-tap zoom)
  // fight the remote mouse. Pointer events still arrive after touchstart is cancelled.
  viewport.addEventListener('touchstart', event => { if (event.cancelable) event.preventDefault(); }, {passive:false});
  for (const type of ['selectstart', 'dblclick']) {
    surface.addEventListener(type, event => { if (event.target !== field) event.preventDefault(); });
  }
  viewport.addEventListener('pointerdown', event => {
    if (event.pointerType === 'touch') {
      if (canvas.hidden) return;
      event.preventDefault();
      const selection = globalThis.getSelection?.();
      if (selection && !selection.isCollapsed && !field.contains(selection.anchorNode)) selection.removeAllRanges();
      focus();
      viewport.setPointerCapture(event.pointerId);
      const {clientX:x, clientY:y} = event;
      const finger = {x, y, startX:x, startY:y, dragging:false, held:false, pressed:false, second:null};
      fingers.set(event.pointerId, finger);
      const tap = lastTap;
      lastTap = null;
      if (fingers.size === 2) beginTwoFinger();
      else if (fingers.size === 1 && view.control) {
        if (tap && event.timeStamp - tap.time <= doubleTapDelay &&
            Math.hypot(x - tap.x, y - tap.y) <= doubleTapSlop) {
          // Second tap of a double tap. A quick release is a double-click; holding or
          // moving presses the left button and drags until the finger lifts.
          finger.second = {x:tap.x, y:tap.y};
          holdTimer = setTimeout(() => {
            holdTimer = 0;
            pressSecondTap(finger);
          }, dragHoldDelay);
          return;
        }
        holdTimer = setTimeout(() => {
          holdTimer = 0;
          finger.held = true;
          navigator.vibrate?.(15);
          clickTouch({clientX:x, clientY:y}, 2);
        }, holdDelay);
      }
      return;
    }
    const button = [1, 4, 2][event.button] || 0;
    if (!pointer(event, (event.buttons | button) & 7, 0, true, true)) return;
    event.preventDefault();
    viewport.setPointerCapture(event.pointerId);
  });
  function pressSecondTap(finger) {
    if (finger.pressed || !view.control) return;
    finger.pressed = true;
    navigator.vibrate?.(10);
    // Press under the finger rather than at the first tap's spot: the two taps of
    // a double tap can be up to doubleTapSlop apart, so pressing the earlier spot
    // snapped the remote pointer back before the drag pulled it forward again.
    if (relativeTouch) movePointer(cursor, 1);
    else if (!pointer({clientX:finger.x, clientY:finger.y}, 1, 0, true)) finger.pressed = false;
  }

  viewport.addEventListener('pointermove', event => {
    if (event.pointerType !== 'touch') {
      const captured = viewport.hasPointerCapture(event.pointerId);
      pointer(event, captured ? event.buttons & 7 : 0, 0, !captured);
      return;
    }
    const finger = fingers.get(event.pointerId);
    if (!finger) return;
    const previous = {x:finger.x, y:finger.y};
    finger.x = event.clientX;
    finger.y = event.clientY;
    if (fingers.size === 2 && !touchFrame) {
      // Browsers deliver each finger's move separately. Read the pair together.
      touchFrame = requestAnimationFrame(() => {
        touchFrame = 0;
        updateTwoFinger();
      });
    }
    if (multiTouch || finger.held || !view.control) return;
    if (finger.second && !finger.pressed) {
      if (Math.hypot(finger.x - finger.startX, finger.y - finger.startY) < touchSlop) return;
      cancelHold();
      pressSecondTap(finger);
      if (!finger.pressed) return;
    }
    if (finger.pressed) {
      finger.dragging = true;
      if (relativeTouch) moveRelative(finger.x - previous.x, finger.y - previous.y);
      else pointer(event, buttons | 1);
      return;
    }
    if (!finger.dragging &&
        Math.hypot(finger.x - finger.startX, finger.y - finger.startY) < (holdTimer ? holdSlop : touchSlop)) return;
    cancelHold();
    if (relativeTouch) moveRelative(finger.x - previous.x, finger.y - previous.y);
    else {
      if (!finger.dragging) {
        pointer({clientX:finger.startX, clientY:finger.startY}, rightClick ? 2 : 1, 0, true);
      }
      if (buttons) pointer(event, buttons);
    }
    finger.dragging = true;
  });

  function endTouch(event, canceled = false) {
    const finger = fingers.get(event.pointerId);
    if (!finger) return;
    cancelHold();
    if (touchFrame) {
      cancelTouchFrame();
      if (!canceled) updateTwoFinger();
    }
    fingers.delete(event.pointerId);
    twoFinger = null;
    if (fingers.size === 2) beginTwoFinger();
    if (view.control && !multiTouch) {
      if (buttons) movePointer(cursor, 0);
      else if (finger.second && !canceled) {
        // Quick second tap: click again on the first tap's spot to form a double-click.
        clickTouch({clientX:finger.second.x, clientY:finger.second.y}, 1);
      } else if (!finger.dragging && !finger.held && !canceled) {
        clickTouch(event, rightClick ? 2 : 1);
        if (!rightClick && !fingers.size) lastTap = {time:event.timeStamp, x:event.clientX, y:event.clientY};
      }
    }
    if (!fingers.size) {
      multiTouch = false;
      resetRightClick();
    }
  }

  viewport.addEventListener('pointerup', event => {
    if (event.pointerType === 'touch') endTouch(event);
    else if (viewport.hasPointerCapture(event.pointerId)) pointer(event, event.buttons & 7);
  });
  viewport.addEventListener('pointercancel', event => {
    if (event.pointerType === 'touch') endTouch(event, true);
    else releaseInput();
  });
  viewport.addEventListener('lostpointercapture', event => {
    if (event.pointerType === 'touch') endTouch(event, true);
    else if (buttons) releaseInput();
  });
  viewport.addEventListener('contextmenu', event => { if (view.control) event.preventDefault(); });
  viewport.addEventListener('wheel', event => {
    if (!event.deltaX && !event.deltaY) return;
    const wheel = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? (event.deltaX < 0 ? -2 : 2) : event.deltaY < 0 ? -1 : 1;
    if (pointer(event, buttons, wheel, true)) event.preventDefault();
  }, {passive:false});

  function key(event) {
    if (shortcutsCaptured) event.preventDefault();
    if (!view.control || !event.code || view.peer.guacamole) return;
    event.preventDefault();
    const peer = view.peer, code = event.code, down = event.type === 'keydown';
    const keys = peer.pressedKeys ??= new Set();
    if (down) {
      if (Boolean(event.repeat) !== keys.has(code)) return;
      keys.add(code);
    } else if (!keys.delete(code)) return;
    if (modifierNames.has(code)) {
      if (!event.repeat) void queueInput(peer, () => physicalKey(peer, code, down));
    } else if (down) void queueInput(peer, () => tapKey(peer, code));
  }
  viewport.addEventListener('keydown', key);
  viewport.addEventListener('keyup', key);
  // Guacamole also listens in capture phase. Clipboard chords go through once.
  for (const target of [viewport, field]) {
    target.addEventListener('keydown', clipboardKey, true);
    target.addEventListener('keyup', clipboardKey, true);
    target.addEventListener('paste', clipboardPaste);
  }
  viewport.addEventListener('keydown', handleShortcut, true);
  const guacKeyboard = new window.Guacamole.Keyboard(viewport);
  guacKeyboard.onkeydown = keysym => {
    if (!view.control || !view.peer.guacamole) return true;
    const peer = view.peer;
    const code = modifierSymbols.get(keysym);
    void queueInput(peer, () => code ? physicalKey(peer, code, true, keysym) : tapKey(peer, code, keysym));
    return false;
  };
  guacKeyboard.onkeyup = keysym => {
    const peer = view.peer, code = modifierSymbols.get(keysym);
    if (code && view.control && peer.guacamole) {
      void queueInput(peer, () => physicalKey(peer, code, false, keysym));
    }
  };

  function resetRightClick() {
    rightClick = false;
    right.setAttribute('aria-pressed', 'false');
  }

  function releaseInput() {
    inputEpoch++;
    if (view.control) send(view.peer, {type:'desktop-release'});
    view.peer?.heldModifiers?.clear();
    view.peer?.pressedKeys?.clear();
    guacKeyboard.reset?.();
    shortcutKeys.clear();
    clearTimeout(textCommitTimer);
    composing = false;
    field.value = '';
    buttons = 0;
    fingers.clear();
    cancelHold();
    cancelTouchFrame();
    twoFinger = null;
    multiTouch = false;
    touchWheelRemainder = 0;
    resetRightClick();
  }
  function leaveDesktopInput(event) {
    if (event.relatedTarget === viewport || event.relatedTarget === field) return;
    clearPasteIntent();
    releaseInput();
  }
  viewport.addEventListener('blur', leaveDesktopInput);
  field.addEventListener('blur', leaveDesktopInput);
  window.addEventListener('blur', releaseInput, {signal:listeners.signal});

  const typedCodes = {' ':'Space', '-':'Minus', '=':'Equal', '[':'BracketLeft', ']':'BracketRight',
    '\\':'Backslash', ';':'Semicolon', "'":'Quote', '`':'Backquote', ',':'Comma', '.':'Period', '/':'Slash'};
  const shiftedCodes = Object.fromEntries(Array.from('_+{}|:"~<>?', (character, index) =>
    [character, ['Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash', 'Semicolon', 'Quote',
      'Backquote', 'Comma', 'Period', 'Slash'][index]]));
  const shiftedDigits = ')!@#$%^&*(';
  function typedKey(character) {
    if (!character || character.length !== 1) return null;
    if (/^[a-z]$/i.test(character)) {
      return {code:'Key' + character.toUpperCase(), shift:character !== character.toLowerCase()};
    }
    if (/^[0-9]$/.test(character)) return {code:'Digit' + character, shift:false};
    if (shiftedDigits.includes(character)) return {code:'Digit' + shiftedDigits.indexOf(character), shift:true};
    if (typedCodes[character]) return {code:typedCodes[character], shift:false};
    if (shiftedCodes[character]) return {code:shiftedCodes[character], shift:true};
    return null;
  }
  function flushText() {
    clearTimeout(textCommitTimer);
    if (!view.control || composing || !field.value) return;
    const peer = view.peer;
    let value = field.value;
    field.value = '';

    // Virtual keyboards may commit multiple characters in a single edit.
    // Apply the toolbar to the first character and forward the rest in order.
    const [character] = value;
    const source = hooks.modifiers, latched = source?.peek();
    const selected = latched && (latched.Ctrl || latched.Shift || latched.Alt) ? source.take() : null;
    const key = selected && typedKey(character);
    if (key) value = value.slice(character.length);
    else if (selected?.Shift && !selected.Ctrl && !selected.Alt) {
      value = character.toUpperCase() + value.slice(character.length);
    }
    void queueInput(peer, () => {
      if (key) {
        const modifiers = {...selected, Shift:selected.Shift || key.shift};
        const symbol = key.code.startsWith('Key') ? undefined : character.codePointAt(0);
        chord(peer, key.code, modifiers, symbol);
      }
      if (peer.guacamole) {
        for (const character of Array.from(value)) {
          const code = character.codePointAt(0);
          const keysym = code < 256 ? code : code | 0x01000000;
          tapKey(peer, undefined, keysym);
        }
      } else {
        for (const part of value.match(/[\s\S]{1,256}/gu) || []) send(peer, {type:'desktop-text', text:part});
      }
    });
  }
  field.addEventListener('input', event => { if (!event.isComposing) flushText(); });
  field.addEventListener('compositionstart', () => {
    flushText();
    composing = true;
  });
  field.addEventListener('compositionend', () => {
    composing = false;
    clearTimeout(textCommitTimer);
    // Some keyboards finalize the textarea value after compositionend.
    textCommitTimer = setTimeout(flushText, 0);
  });

  const special = {
    Backspace:0xff08, Tab:0xff09, Enter:0xff0d, Escape:0xff1b, Home:0xff50, ArrowLeft:0xff51,
    ArrowUp:0xff52, ArrowRight:0xff53, ArrowDown:0xff54, PageUp:0xff55, PageDown:0xff56,
    End:0xff57, Insert:0xff63, Delete:0xffff,
    ShiftLeft:0xffe1, ShiftRight:0xffe2, ControlLeft:0xffe3, ControlRight:0xffe4,
    AltLeft:0xffe9, AltRight:0xffea, MetaLeft:0xffeb, MetaRight:0xffec
  };

  const modifierCodes = {
    Ctrl:['ControlLeft', 'ControlRight'], Shift:['ShiftLeft', 'ShiftRight'],
    Alt:['AltLeft', 'AltRight'], Meta:['MetaLeft', 'MetaRight']
  };
  const modifierNames = new Map(Object.entries(modifierCodes).flatMap(([name, codes]) => codes.map(code => [code, name])));
  const modifierSymbols = new Map([...modifierNames.keys()].map(code => [special[code], code]));
  modifierSymbols.set(0xffe7, 'MetaLeft');
  modifierSymbols.set(0xffe8, 'MetaRight');
  modifierSymbols.set(0xfe03, 'AltRight'); // ISO_Level3_Shift (AltGr)

  const keySymbol = (code, symbol) => symbol ?? special[code] ??
    (code?.startsWith('F') ? 0xffbd + Number(code.slice(1)) : 0);

  function emitKey(peer, code, down, symbol) {
    if (peer.guacamole) {
      const keysym = keySymbol(code, symbol);
      if (keysym) peer.guacamole.sendKeyEvent(Number(down), keysym);
    } else send(peer, {type:'desktop-key', code, down});
  }

  function tapKey(peer, code, symbol) {
    // Deliver both edges together so a lost connection can't strand a typing key down.
    if (!peer.keyboardTap) {
      emitKey(peer, code, true, symbol);
      emitKey(peer, code, false, symbol);
    } else if (peer.guacamole) {
      const keysym = keySymbol(code, symbol);
      if (keysym) send(peer, {type:'desktop-guac', parts:['key', String(keysym), '1'], tap:true});
    } else send(peer, {type:'desktop-key', code, down:true, tap:true});
  }

  function physicalKey(peer, code, down, symbol) {
    if (modifierNames.has(code)) {
      const held = peer.heldModifiers ??= new Map();
      if (down) held.set(code, symbol);
      else held.delete(code);
    }
    emitKey(peer, code, down, symbol);
  }

  function chord(peer, code, modifiers, typed) {
    const held = peer.heldModifiers ?? new Map();
    const released = [...held].filter(([key]) => !modifiers[modifierNames.get(key)]);
    const added = Object.entries(modifierCodes).filter(([name, codes]) =>
      modifiers[name] && !codes.some(key => held.has(key))).map(([, codes]) => codes[0]);
    for (const [key, symbol] of released) emitKey(peer, key, false, symbol);
    for (const key of added) emitKey(peer, key, true);
    const letter = code.startsWith('Key') ? code[3] : '';
    const symbol = letter ? (modifiers.Shift ? letter : letter.toLowerCase()).charCodeAt(0) :
      typed ?? (code === 'Space' ? 0x20 : undefined);
    tapKey(peer, code, symbol);
    for (const key of added.reverse()) emitKey(peer, key, false);
    for (const [key, symbol] of released) emitKey(peer, key, true, symbol);
  }

  function sendKey(code, modifiers = {}, symbol) {
    if (view.control) {
      const peer = view.peer;
      void queueInput(peer, () => chord(peer, code, modifiers, symbol));
    }
  }
  function handleShortcut(event) {
    const typing = event.currentTarget === field;
    if (!view.control || composing || event.isComposing || event.keyCode === 229) return;
    const code = Object.hasOwn(special, event.code) ? event.code : event.key;
    const controlKey = Object.hasOwn(special, code) && !modifierNames.has(code);
    // Browser modifiers can suppress editable text. Use the event's modifier
    // state even when the modifier went down before the desktop gained focus.
    const modified = (event.ctrlKey || event.altKey || event.metaKey) && !event.getModifierState?.('AltGraph');
    if (!typing && !modified) return;
    const typed = modified && (typedKey(event.key) || (/^(Key[A-Z]|Digit[0-9])$/.test(event.code) && {code:event.code}));
    if (!controlKey && !typed) return;
    event.preventDefault();
    event.stopImmediatePropagation?.();
    const selected = hooks.modifiers?.take() ?? {};
    const modifiers = {Ctrl:event.ctrlKey || selected.Ctrl, Shift:event.shiftKey || selected.Shift || typed?.shift,
      Alt:event.altKey || selected.Alt, Meta:event.metaKey};
    sendKey(controlKey ? code : typed.code, modifiers, typed && event.key?.length === 1 ? event.key.codePointAt(0) : undefined);
  }
  field.addEventListener('keydown', handleShortcut, true);
  // A pane control can hold focus while fullscreen capture is still active.
  session.panel.addEventListener('keydown', event => {
    // Menu controls use the browser's keyboard navigation even while capturing shortcuts.
    if (!event.ctrlKey && !event.altKey && !event.metaKey && event.target.closest?.('.pane-bar')) return;
    if (shortcutsCaptured && !event.defaultPrevented &&
        !event.target.closest?.('input, textarea, select, [contenteditable]')) handleShortcut(event);
  }, {signal:listeners.signal});

  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  async function readDesktopCopy(peer, code, modifiers, active) {
    if (peer.guacamole) {
      const revision = peer.clipboardRevision;
      chord(peer, code, modifiers);
      for (let elapsed = 0; active() && elapsed < 2400; elapsed += 60) {
        await wait(60);
        if (peer.clipboardRevision !== revision) return peer.clipboardText;
      }
      return;
    }
    // A Ctrl+C that interrupts a terminal should leave the browser clipboard alone.
    const baseline = nativeClipboard(peer).catch(() => undefined);
    chord(peer, code, modifiers);
    const previous = await baseline;
    for (const delay of [90, 150, 240]) {
      await wait(delay);
      if (!active()) return;
      const text = await nativeClipboard(peer).catch(() => undefined);
      if (text && text !== previous) return text;
    }
  }

  function copyShortcut(peer, code, modifiers) {
    const active = inputActive(peer);
    const previous = peer.pendingCopy;
    const copied = queueInput(peer, async current => {
      if (previous) await previous;
      if (current()) return {text:readDesktopCopy(peer, code, modifiers, current)};
    }).then(result => result?.text)
      .catch(error => { if (active()) inputNotice(error.message); });
    peer.pendingCopy = copied;
    void copied.then(() => { if (peer.pendingCopy === copied) peer.pendingCopy = null; });
    const data = copied.then(text => {
      if (!text || !active()) throw new DOMException('No new desktop clipboard text.', 'AbortError');
      return new Blob([text], {type:'text/plain'});
    });
    void data.catch(() => {});
    let write;
    try {
      // Use the key press for browser permission, then resolve the item after the remote copy.
      write = navigator.clipboard.write([new ClipboardItem({'text/plain':data})]).then(() => true, () => false);
    } catch (_) {
      write = Promise.resolve(false);
    }
    void copied.then(async text => {
      if (text && !await write && active()) inputNotice('Browser blocked clipboard copy.');
    });
  }

  function pasteShortcut(peer, code, modifiers, text, preferCopy) {
    const active = inputActive(peer);
    const pendingCopy = peer.pendingCopy;
    void queueInput(peer, async current => {
      const copied = await pendingCopy;
      const value = (preferCopy && copied) || text;
      if (!current()) return;
      if (!value) {
        inputNotice('Clipboard has no text.');
        return;
      }
      await setClipboard(peer, value);
      if (current()) chord(peer, code, modifiers);
    }).catch(error => { if (active()) inputNotice(error.message); });
  }

  function clearPasteIntent(restoreFocus = false) {
    const intent = pasteIntent;
    pasteIntent = null;
    clearTimeout(pasteTimer);
    if (restoreFocus && intent?.restore && document.activeElement === field) focus();
    return intent;
  }

  function clipboardKey(event) {
    const peer = view.peer;
    if (!event.isTrusted || event.isComposing || !view.control || !peer?.clipboard || event.altKey) return;
    const code = event.code;
    if (event.type === 'keyup') {
      if (shortcutKeys.delete(code)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      return;
    }
    const command = event.ctrlKey || event.metaKey;
    const copy = (command && code === 'KeyC') || (event.ctrlKey && code === 'Insert' && !event.shiftKey);
    const paste = (command && code === 'KeyV') || (event.shiftKey && code === 'Insert' && !event.ctrlKey);
    if (!copy && !paste) return;
    event.stopImmediatePropagation();
    shortcutKeys.add(code);
    const modifiers = {Ctrl:event.ctrlKey, Shift:event.shiftKey, Meta:event.metaKey};
    if (copy) {
      event.preventDefault();
      if (!event.repeat) copyShortcut(peer, code, modifiers);
    } else {
      // Firefox only dispatches paste-without-formatting to an editable target.
      const prior = clearPasteIntent();
      const restore = document.activeElement === viewport || prior?.restore;
      if (restore && document.activeElement !== field) field.focus({preventScroll:true});
      pasteIntent = {peer, code, modifiers, restore};
      clearTimeout(pasteTimer);
      pasteTimer = setTimeout(() => clearPasteIntent(true), 1000);
    }
  }

  function clipboardPaste(event) {
    const peer = view.peer;
    if (!event.isTrusted || !view.control || !peer?.clipboard) return;
    event.preventDefault();
    const intent = clearPasteIntent(true);
    const shortcut = intent?.peer === peer ? intent : null;
    pasteShortcut(peer, shortcut?.code ?? 'KeyV', shortcut?.modifiers ?? {Ctrl:true},
      event.clipboardData?.getData('text/plain'), Boolean(shortcut));
  }

  sourceMenu.id = 'desktop-source-menu-' + session.id;
  sources.setAttribute('aria-controls', sourceMenu.id);
  sources.addEventListener('click', () => {
    const peer = view.peer;
    if (!peer?.ready) return;
    if (!sourceMenu.hidden) {
      closeSourceMenu();
      return;
    }
    sourceMenu.hidden = false;
    sources.setAttribute('aria-expanded', 'true');
    updateSourceMenu(peer);
    sourceItems.get(selectedSource)?.focus({preventScroll:true});
    if (!peer.guacamole) send(peer, {type:'desktop-list'});
  });
  sourceMenu.addEventListener('keydown', event => {
    const directions = {ArrowDown:1, ArrowUp:-1, Home:0, End:0};
    if (!Object.hasOwn(directions, event.key)) return;
    const items = [...sourceMenu.children];
    const step = directions[event.key];
    const next = step ? (items.indexOf(event.target) + step + items.length) % items.length
      : event.key === 'Home' ? 0 : items.length - 1;
    event.preventDefault();
    items[next]?.focus();
  });
  document.addEventListener('pointerdown', event => {
    if (sourceMenu.hidden || sources.contains(event.target) || sourceMenu.contains(event.target)) return;
    closeSourceMenu();
    if (viewport.contains(event.target)) {
      // The press dismissing the menu belongs to TTY, even over the desktop.
      event.preventDefault();
      event.stopPropagation();
    }
  }, {capture:true, signal:listeners.signal});
  document.addEventListener('focusin', event => {
    if (!sourceMenu.hidden && !sources.contains(event.target) && !sourceMenu.contains(event.target)) closeSourceMenu();
  }, {signal:listeners.signal});
  document.addEventListener('keydown', event => {
    if (sourceMenu.hidden || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closeSourceMenu();
    sources.focus({preventScroll:true});
  }, {capture:true, signal:listeners.signal});
  function saveSettings() {
    selection.saveSettings?.({cover, control:view.wantsControl, relativeTouch});
  }
  function setCover(value) {
    cover = value;
    zoom = 1;
    panX = panY = .5;
    mode.setAttribute('aria-pressed', String(cover));
    mode.title = 'Viewport mode: ' + (cover ? 'Cover' : 'Fit');
    mode.setAttribute('aria-label', mode.title);
    layout();
  }
  function setControl(value) {
    view.wantsControl = value;
    if (!value) void exitShortcuts();
    control.title = 'Desktop input: ' + (view.wantsControl ? 'Control' : 'View only');
    control.setAttribute('aria-label', control.title);
    control.setAttribute('aria-pressed', String(view.wantsControl));
    allowInput();
  }
  function setRelativeTouch(value) {
    releaseInput();
    relativeTouch = value;
    touchMode.setAttribute('aria-pressed', String(relativeTouch));
    touchMode.title = 'Touch mode: ' + (relativeTouch ? 'Relative' : 'Direct');
    touchMode.setAttribute('aria-label', touchMode.title);
  }
  mode.addEventListener('click', () => {
    setCover(!cover);
    saveSettings();
    focus();
  });
  control.addEventListener('click', () => {
    setControl(!view.wantsControl);
    saveSettings();
    focus();
  });
  touchMode.addEventListener('click', () => {
    setRelativeTouch(!relativeTouch);
    saveSettings();
    focus();
  });
  void selection.loadSettings?.().then(saved => {
    if (closed || !saved) return;
    if (typeof saved.cover === 'boolean' && saved.cover !== cover) setCover(saved.cover);
    if (typeof saved.control === 'boolean' && saved.control !== view.wantsControl) setControl(saved.control);
    if (typeof saved.relativeTouch === 'boolean' && saved.relativeTouch !== relativeTouch) setRelativeTouch(saved.relativeTouch);
  });
  right.addEventListener('click', () => {
    rightClick = !rightClick;
    right.setAttribute('aria-pressed', String(rightClick));
  });
  keyboard.addEventListener('click', () => field.focus({preventScroll:true}));
  function setShortcutCapture(active) {
    shortcutsCaptured = active;
    capture.setAttribute('aria-pressed', String(active));
    capture.title = active ? 'Release keyboard capture (hold Esc)' : 'Capture browser shortcuts in fullscreen';
  }

  async function exitShortcuts() {
    if (document.fullscreenElement !== session.panel) return;
    if (shortcutsCaptured) navigator.keyboard?.unlock?.();
    setShortcutCapture(false);
    releaseInput();
    await document.exitFullscreen().catch(() => {});
  }

  async function captureShortcuts() {
    if (closed || capturePending || shortcutsCaptured || !view.wantsControl || capture?.hidden !== false) return;
    capturePending = capture.disabled = true;
    try {
      let fullscreenLocksKeyboard = false;
      await session.panel.requestFullscreen({
        navigationUI:'hide',
        get keyboardLock() {
          fullscreenLocksKeyboard = true;
          return 'browser';
        }
      });
      if (closed || !view.wantsControl || document.fullscreenElement !== session.panel) {
        await exitShortcuts();
        return;
      }
      // Firefox and Safari read the fullscreen option. Chromium currently
      // requests its separate permission after entering fullscreen.
      if (!fullscreenLocksKeyboard) {
        if (!navigator.keyboard?.lock) throw new Error('Keyboard capture unsupported');
        await navigator.keyboard.lock();
      }
      if (closed || !view.wantsControl || document.fullscreenElement !== session.panel) {
        await exitShortcuts();
        return;
      }
      setShortcutCapture(true);
    } catch (_) {
      await exitShortcuts();
      if (!closed) inputNotice('Browser shortcut capture is unavailable. Use Desktop keyboard for shortcuts.');
    } finally {
      capturePending = capture.disabled = false;
      if (!closed) focus();
    }
  }

  if (capture && document.fullscreenEnabled !== false && session.panel.requestFullscreen) {
    capture.hidden = false;
    capture.addEventListener('click', () => {
      if (shortcutsCaptured) void exitShortcuts();
      else void captureShortcuts();
    });
    document.addEventListener('fullscreenchange', () => {
      if (shortcutsCaptured && document.fullscreenElement !== session.panel) {
        if (!document.fullscreenElement) navigator.keyboard?.unlock?.();
        setShortcutCapture(false);
        releaseInput();
      }
      layout();
    }, {signal:listeners.signal});
  }
  window.addEventListener('online', () => {
    if (!view.retryTimer) return;
    clearTimeout(view.retryTimer);
    view.retryTimer = 0;
    fallback();
  }, {signal:listeners.signal});

  function focus() { viewport.focus({preventScroll:true}); }

  function receiveShared(data) {
    const peer = view.peer;
    if (!shared || closed || suspended || !peer) return;
    if (typeof data === 'string') {
      const message = JSON.parse(data);
      if (message.type === 'desktop-shared-state') {
        peer.canControl = shared.permissions.write && message.control === true;
        control.disabled = !peer.canControl;
        if (message.ready !== true) {
          canvas.hidden = true;
          peer.painted = false;
          peer.sequence = 0;
          status.textContent = 'Waiting for the shared desktop…';
          notice.hidden = false;
          hooks.screenChanged?.();
        } else if (!shared.permissions.view) {
          peer.painted = true;
          status.textContent = 'Write-only desktop. Screen sharing is disabled.';
        }
        allowInput();
        return;
      }
      if (message.type !== 'desktop-frame') return;
    }
    if (!shared.permissions.view) return;
    return receive(peer, data);
  }

  function endShared(message) {
    if (!shared || suspended) return;
    suspended = true;
    dropPeer();
    void exitShortcuts();
    status.textContent = message || 'Desktop sharing ended.';
    notice.hidden = false;
    setup.hidden = true;
  }

  session.paneActions.prepend(actions);
  session.body.append(surface);
  session.panel.dataset.desktop = 'true';
  session.frame.inert = true;
  session.desktopButton.setAttribute('aria-pressed', 'true');
  session.desktopButton.setAttribute('aria-label', 'Return to terminal pane ' + session.id);
  session.desktopButton.title = 'Return to terminal';
  session.setTabMode?.('desktop');
  actions.closest?.('[popover]')?.addEventListener('beforetoggle', event => {
    if (event.newState === 'closed') closeSourceMenu();
  }, {signal:listeners.signal});
  sources.disabled = control.disabled = right.disabled = keyboard.disabled = true;
  status.textContent = 'Opening desktop…';
  observer.observe(viewport);
  if (session.panel.dataset.active !== 'false') focus();
  if (shared) {
    const socket = {readyState:WebSocket.OPEN, route:shared.route,
      send:data => shared.send(JSON.parse(data)), close() { this.readyState = WebSocket.CLOSED; }};
    view.peer = {socket, ready:true, canControl:false, tileSize:96, stream:true, webp:true, content:true,
      keyboardTap:true, selection:1, sequence:0, backend:'shared', painted:false};
    sources.hidden = true;
    setControl(shared.permissions.write);
    if (!shared.permissions.write) capture.hidden = true;
  } else fallback();
  return {close, share, receiveShared, endShared, focus, exitShortcuts, isTyping:() => view.control && document.activeElement === field, onSignal, privacyChanged, sendKey, suspend, resume,
    screenSize() {
      const peer = view.peer;
      if (peer?.painted && !canvas.hidden && peer.width > 0 && peer.height > 0) {
        return {width:peer.width, height:peer.height};
      }
    },
    get route() {
      const peer = view.peer;
      return peer?.ready && peer.socket.readyState === WebSocket.OPEN ? peer.socket.route : undefined;
    }};
}
