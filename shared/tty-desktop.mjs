export function createTTYDesktop(TerminalSocket) {
  const $ = id => document.getElementById(id);
  const dialog = $('desktop-dialog');
  const canvas = $('desktop-screen');
  const context = canvas.getContext('2d', {alpha:false});
  const sources = $('desktop-source');
  const control = $('desktop-control');
  const right = $('desktop-right');
  const keyboard = $('desktop-keyboard');
  const field = $('desktop-keyboard-field');
  const status = $('desktop-status');
  const setup = $('desktop-setup');
  const profiles = [[640, 42], [960, 55], [1280, 65], [1920, 76], [2560, 86]];
  const quickHost = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/;
  const maxFrame = 4 * 1024 * 1024;
  let view = null;
  const fingers = new Map();
  let rightClick = false;
  let buttons = 0;

  function send(peer, message) {
    if (peer?.socket?.readyState === WebSocket.OPEN) peer.socket.send(JSON.stringify(message));
  }

  function closePeer(peer) {
    if (!peer) return;
    clearTimeout(peer.timer);
    clearTimeout(peer.deadline);
    peer.guacamole?.disconnect();
    peer.socket.onclose = null;
    peer.socket.close();
  }

  function close() {
    if (view) {
      send({socket:view.session.socket}, {type:'desktop-upgrade-cancel'});
      closePeer(view.peer);
      closePeer(view.candidate);
      clearTimeout(view.retryTimer);
    }
    view = null;
    fingers.clear();
    buttons = 0;
    rightClick = false;
    right.setAttribute('aria-pressed', 'false');
    field.value = '';
    canvas.width = canvas.height = 1;
    canvas.hidden = true;
    if (dialog.open) dialog.close();
  }

  function allowInput(enabled) {
    if (!view?.peer) return;
    view.control = enabled;
    canvas.style.cursor = enabled && view.peer.hostCursor ? 'none' : '';
    buttons = 0;
    rightClick = false;
    fingers.clear();
    send(view.peer, {type:'desktop-control', enabled});
    control.setAttribute('aria-pressed', String(enabled));
    control.textContent = enabled ? 'Control on' : 'Control';
    right.disabled = keyboard.disabled = !enabled;
    right.setAttribute('aria-pressed', 'false');
    if (!enabled) field.blur();
  }

  function selectSource(peer) {
    if (!peer?.ready || !sources.value) return;
    if (peer.guacamole) return;
    canvas.hidden = true;
    clearTimeout(peer.timer);
    peer.painted = false;
    peer.source = sources.value;
    send(peer, {type:'desktop-select', source:peer.source});
  }

  function sourceOptions(peer, list) {
    const saved = sources.value;
    sources.replaceChildren();
    for (const entry of list || []) {
      if (typeof entry.id !== 'string' || typeof entry.title !== 'string') continue;
      const option = document.createElement('option');
      option.value = entry.id;
      option.textContent = entry.title;
      sources.append(option);
    }
    if ([...sources.options].some(option => option.value === saved)) sources.value = saved;
    sources.disabled = !peer.ready;
    sources.hidden = sources.options.length < 2 && peer.backend !== 'x11';
  }

  function requestFrame(peer, wait = 25) {
    clearTimeout(peer.timer);
    peer.timer = setTimeout(() => {
      if ((view?.peer !== peer && view?.candidate !== peer) || peer.socket.readyState !== WebSocket.OPEN) return;
      const [width, quality] = profiles[peer.level];
      peer.requested = performance.now();
      send(peer, {type:'desktop-frame', width, quality});
      clearTimeout(peer.deadline);
      peer.deadline = setTimeout(() => channelLost(peer), 8000);
    }, document.hidden ? Math.max(wait, 750) : wait);
  }

  function frameFinished(peer, actual) {
    clearTimeout(peer.deadline);
    if (actual) {
      const millis = performance.now() - peer.requested;
      peer.avg = peer.avg * .72 + millis * .28;
      if (peer.avg > 250 && peer.level > 0) {
        peer.level--;
        peer.fast = 0;
      } else if (peer.avg < 120 && peer.level < profiles.length - 1 && ++peer.fast >= 4) {
        peer.level++;
        peer.fast = 0;
      } else if (peer.avg >= 120) {
        peer.fast = 0;
      }
    }
    requestFrame(peer, peer.painted && !actual ? 55 : 15);
  }

  function present(peer, picture, width, height) {
    if (view?.candidate === peer) {
      if (!peer.guacamole && sources.value && peer.source !== sources.value &&
          peer.sources.some(entry => entry.id === sources.value)) {
        peer.source = sources.value;
        send(peer, {type:'desktop-select', source:peer.source});
        return;
      }
      // A successful handshake can still end before the desktop sends pixels.
      // Keep the authenticated Relay viewer until the candidate paints.
      allowInput(false);
      closePeer(view.peer);
      view.peer = peer;
      view.candidate = null;
      sourceOptions(peer, peer.sources);
      control.disabled = !peer.canControl;
      allowInput(false);
    }
    if (view?.peer !== peer) return;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    context.drawImage(picture, 0, 0);
    peer.painted = true;
    canvas.hidden = false;
    const backend = peer.backend ? ' · ' + peer.backend.toUpperCase() : '';
    status.textContent = (peer.direct ? 'Cloudflare Tunnel' : 'TTY Relay') + backend + ' · ' + width + ' × ' + height;
  }

  async function pixels(peer, data) {
    if (!peer.frame || data.byteLength > peer.frame.length - peer.offset) {
      channelLost(peer);
      return;
    }
    peer.frame.set(new Uint8Array(data), peer.offset);
    peer.offset += data.byteLength;
    if (peer.offset !== peer.frame.length) return;
    const url = URL.createObjectURL(new Blob([peer.frame], {type:'image/jpeg'}));
    peer.frame = null;
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      present(peer, image, image.naturalWidth, image.naturalHeight);
      if (view?.peer === peer) frameFinished(peer, true);
    } catch (_) {
      channelLost(peer);
    } finally {
      URL.revokeObjectURL(url);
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
    const display = client.getDisplay();
    let paint = 0;
    client.onsync = () => {
      if (paint) return;
      paint = requestAnimationFrame(() => {
        paint = 0;
        display.flush(() => {
          if ((view?.peer !== peer && view?.candidate !== peer) ||
              display.getWidth() < 1 || display.getHeight() < 1) return;
          clearTimeout(peer.deadline);
          const picture = display.flatten();
          present(peer, picture, picture.width, picture.height);
        });
      });
    };
    client.onerror = () => channelLost(peer);
    client.connect();
    peer.deadline = setTimeout(() => channelLost(peer), 25000);
  }

  function channelLost(peer) {
    if (!view) return;
    closePeer(peer);
    if (view.candidate === peer) {
      view.candidate = null;
      const current = view;
      if (!peer.ready && current.attempts < 9 && current.offer) {
        current.retryTimer = setTimeout(() => {
          if (view === current) direct(current.offer);
        }, 900);
      }
      return;
    }
    if (view.peer !== peer) return;
    view.peer = null;
    sources.disabled = control.disabled = right.disabled = keyboard.disabled = true;
    if (!peer.problem && peer.direct && view.session.socket?.readyState === WebSocket.OPEN) {
      status.textContent = 'Returning to TTY Relay…';
      fallback();
    } else {
      canvas.hidden = true;
      context.clearRect(0, 0, canvas.width, canvas.height);
      if (!peer.problem) status.textContent = 'Desktop connection closed.';
    }
  }

  async function receive(peer, data) {
    if (view?.peer !== peer && view?.candidate !== peer) return;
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
      peer.hostCursor = reply.cursor === true;
      peer.backend = reply.backend;
      peer.sources = Array.isArray(reply.sources) ? reply.sources : [];
      peer.canControl = reply.control === true;
      const candidate = view.candidate === peer;
      if (!candidate) {
        setup.hidden = true;
        sourceOptions(peer, peer.sources);
        control.disabled = !peer.canControl;
        allowInput(false);
        status.textContent = 'Loading desktop…';
      }
      if (peer.backend === 'rdp' || peer.backend === 'vnc') openGuacamole(peer);
      else if (candidate) {
        peer.source = peer.sources.find(entry => entry.id === sources.value)?.id || peer.sources[0]?.id;
        if (!peer.source) { channelLost(peer); return; }
        send(peer, {type:'desktop-select', source:peer.source});
        peer.deadline = setTimeout(() => channelLost(peer), 8000);
      } else selectSource(peer);
      if (!peer.direct && !view.requestedUpgrade && view.session.resume.host.startsWith('relay.')) {
        view.requestedUpgrade = true;
        send({socket:view.session.socket}, {type:'desktop-upgrade'});
      }
    } else if (reply.type === 'desktop-sources') {
      const previous = sources.value;
      sourceOptions(peer, reply.sources);
      if (previous !== sources.value) selectSource(peer);
    } else if (reply.type === 'desktop-selected') {
      if (reply.source === peer.source) requestFrame(peer, 0);
    } else if (reply.type === 'desktop-frame') {
      if (!Number.isSafeInteger(reply.bytes) || reply.bytes < 1 || reply.bytes > maxFrame || peer.frame) {
        channelLost(peer);
        return;
      }
      peer.frame = new Uint8Array(reply.bytes);
      peer.offset = 0;
    } else if (reply.type === 'desktop-unchanged') {
      frameFinished(peer, false);
    } else if (reply.type === 'desktop-unavailable') {
      clearTimeout(peer.deadline);
      if (view.candidate === peer) { channelLost(peer); return; }
      canvas.hidden = true;
      status.textContent = reply.message;
      requestFrame(peer, 400);
    } else if (reply.type === 'desktop-error' || reply.type === 'error') {
      peer.problem = true;
      if (view.peer === peer) {
        status.textContent = reply.message;
        setup.hidden = !/enroll|guacd/.test(reply.message || '');
      }
      channelLost(peer);
    } else if (reply.type === 'desktop-input-error') {
      status.textContent = reply.message;
    }
  }

  function connect(host, key, direct = false) {
    const socket = new TerminalSocket(host, key, direct);
    const peer = {socket, direct, ready:false, level:direct ? 3 : 2, avg:130, fast:0};
    socket.onmessage = ({data}) => receive(peer, data);
    socket.onclose = () => channelLost(peer);
    peer.deadline = setTimeout(() => channelLost(peer), direct ? 5500 : 17000);
    socket.onopen = () => {
      clearTimeout(peer.deadline);
      peer.deadline = setTimeout(() => channelLost(peer), 25000);
    };
    return peer;
  }

  function fallback() {
    const resume = view.session.resume;
    const peer = view.peer = connect(resume.host, resume.key);
    const ready = peer.socket.onopen;
    peer.socket.onopen = () => {
      ready();
      send(peer, {type:'desktop', v:1, session:resume.id, resume:resume.secret});
    };
  }

  function direct(offer) {
    if (!view || view.candidate || view.peer?.direct) return;
    view.attempts++;
    view.candidate = connect(offer.host, offer.key, true);
  }

  function onSignal(session, reply) {
    if (view?.session !== session || reply?.type !== 'desktop-offer' ||
        !quickHost.test(reply.host || '') || !/^[A-Za-z0-9_-]{43}$/.test(reply.key || '')) return;
    view.offer = reply;
    direct(reply);
  }

  function open(session) {
    close();
    if (session.state !== 'online' || !session.resume || !session.desktopAccess) return;
    view = {session, peer:null, candidate:null, attempts:0, control:false};
    sources.replaceChildren();
    sources.disabled = control.disabled = right.disabled = keyboard.disabled = true;
    control.setAttribute('aria-pressed', 'false');
    control.textContent = 'Control';
    setup.hidden = true;
    status.textContent = 'Opening desktop…';
    dialog.showModal();
    fitViewport();
    fallback();
  }

  function fitViewport() {
    const height = window.visualViewport?.height ?? window.innerHeight;
    dialog.style.setProperty('--desktop-viewport', Math.max(90, height - $('desktop-tools').offsetHeight - 45) + 'px');
  }
  window.visualViewport?.addEventListener('resize', fitViewport);
  window.addEventListener('resize', fitViewport);

  function pointer(event, nextButtons = buttons, wheel = 0) {
    if (!view?.control || canvas.hidden) return;
    const rect = canvas.getBoundingClientRect();
    const clamp = value => Math.max(0, Math.min(1, value));
    const position = {x:clamp((event.clientX - rect.left) / rect.width), y:clamp((event.clientY - rect.top) / rect.height)};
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

  canvas.addEventListener('pointerdown', event => {
    if (!view?.control) return;
    event.preventDefault();
    canvas.focus({preventScroll:true});
    canvas.setPointerCapture(event.pointerId);
    if (event.pointerType === 'touch') {
      fingers.set(event.pointerId, event.clientY);
      pointer(event, fingers.size === 1 ? (rightClick ? 2 : 1) : 0);
    } else {
      pointer(event, event.buttons & 7);
    }
  });
  canvas.addEventListener('pointermove', event => {
    if (!view?.control) return;
    if (event.pointerType !== 'touch') {
      pointer(event, event.buttons & 7);
    } else if (fingers.has(event.pointerId)) {
      const dy = event.clientY - fingers.get(event.pointerId);
      if (fingers.size === 1 || Math.abs(dy) > 12) {
        fingers.set(event.pointerId, event.clientY);
        pointer(event, buttons, fingers.size > 1 ? (dy > 0 ? -1 : 1) : 0);
      }
    }
  });
  function releasePointer(event) {
    fingers.delete(event.pointerId);
    pointer(event, event.type === 'pointerup' && event.pointerType !== 'touch' ? event.buttons & 7 : 0);
    rightClick = false;
    right.setAttribute('aria-pressed', 'false');
  }
  canvas.addEventListener('pointerup', releasePointer);
  canvas.addEventListener('pointercancel', releasePointer);
  canvas.addEventListener('contextmenu', event => { if (view?.control) event.preventDefault(); });
  canvas.addEventListener('wheel', event => {
    if (!view?.control) return;
    event.preventDefault();
    pointer(event, buttons, Math.abs(event.deltaX) > Math.abs(event.deltaY) ? (event.deltaX < 0 ? -2 : 2)
      : event.deltaY < 0 ? -1 : 1);
  }, {passive:false});

  function key(event) {
    if (!view?.control || !event.code || view.peer.guacamole) return;
    event.preventDefault();
    send(view.peer, {type:'desktop-key', code:event.code, down:event.type === 'keydown'});
  }
  canvas.addEventListener('keydown', key);
  canvas.addEventListener('keyup', key);
  const guacKeyboard = new window.Guacamole.Keyboard(canvas);
  guacKeyboard.onkeydown = keysym => {
    if (!view?.control || !view.peer.guacamole) return true;
    view.peer.guacamole.sendKeyEvent(1, keysym);
    return false;
  };
  guacKeyboard.onkeyup = keysym => {
    if (view?.control) view.peer.guacamole?.sendKeyEvent(0, keysym);
  };
  function releaseInput() {
    if (!view?.control) return;
    buttons = 0;
    fingers.clear();
    send(view.peer, {type:'desktop-release'});
  }
  canvas.addEventListener('blur', releaseInput);
  field.addEventListener('blur', releaseInput);
  window.addEventListener('blur', releaseInput);
  field.addEventListener('input', event => {
    if (!view?.control || event.isComposing) return;
    if (field.value) {
      if (view.peer.guacamole) {
        for (const character of Array.from(field.value).slice(0, 512)) {
          const code = character.codePointAt(0);
          const keysym = code < 256 ? code : code | 0x01000000;
          view.peer.guacamole.sendKeyEvent(1, keysym);
          view.peer.guacamole.sendKeyEvent(0, keysym);
        }
      } else {
        for (const part of field.value.match(/[\s\S]{1,256}/gu) || []) send(view.peer, {type:'desktop-text', text:part});
      }
    }
    field.value = '';
  });
  field.addEventListener('keydown', event => {
    if (view?.control && !event.isComposing && ['Enter', 'Backspace', 'Tab', 'Escape'].includes(event.code)) {
      if (view.peer.guacamole) {
        event.preventDefault();
        const keysym = {Enter:0xff0d, Backspace:0xff08, Tab:0xff09, Escape:0xff1b}[event.code];
        view.peer.guacamole.sendKeyEvent(1, keysym);
        view.peer.guacamole.sendKeyEvent(0, keysym);
      } else {
        key(event);
        send(view.peer, {type:'desktop-key', code:event.code, down:false});
      }
    }
  });

  sources.addEventListener('change', () => {
    if (!view?.peer) return;
    allowInput(false);
    selectSource(view.peer);
  });
  control.addEventListener('click', () => {
    if (view?.peer?.ready) {
      allowInput(!view.control);
      if (view.control) canvas.focus();
    }
  });
  right.addEventListener('click', () => {
    rightClick = !rightClick;
    right.setAttribute('aria-pressed', String(rightClick));
  });
  keyboard.addEventListener('click', () => field.focus());
  $('desktop-refresh').addEventListener('click', () => {
    if (view?.peer?.ready) send(view.peer, {type:'desktop-list'});
    else if (view) fallback();
  });
  $('desktop-close').addEventListener('click', close);
  dialog.addEventListener('close', close);
  return {open, onSignal, disconnect:session => { if (view?.session === session) close(); }};
}
