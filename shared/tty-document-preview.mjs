import MarkdownIt from 'markdown-it';
import Papa from 'papaparse';
import hljs from 'highlight.js/lib/common';

const embeddedImage = /^data:image\/(png|jpeg|gif|webp|avif);base64,/i;

function createMarkdown(chat = false) {
  const markdown = new MarkdownIt({
    html:false,
    linkify:true,
    breaks:chat,
    highlight:(source, language) => (!chat || source.length <= 16000) && language && hljs.getLanguage(language)
      ? hljs.highlight(source, {language, ignoreIllegals:true}).value : ''
  });
  const allowLink = markdown.validateLink;
  markdown.validateLink = url => allowLink(url) && (/^(https?:\/\/|mailto:|#)/i.test(url) || !chat && embeddedImage.test(url));
  markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
    const token = tokens[index];
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
    return renderer.renderToken(tokens, index, options);
  };
  const renderImage = markdown.renderer.rules.image;
  markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
    const token = tokens[index];
    if (!chat && embeddedImage.test(token.attrGet('src') || '')) return renderImage(tokens, index, options, env, renderer);
    return '<span class="file-preview-image-label">' + markdown.utils.escapeHtml(token.content) + '</span>';
  };
  return markdown;
}

const markdown = createMarkdown();
const chatMarkdown = createMarkdown(true);

export function renderChatMarkdown(container, source) {
  const tokens = chatMarkdown.parse(source, {});
  for (const token of tokens) {
    // Markdown adds a final newline to a code block. Keep the original indentation.
    if (token.type === 'fence' || token.type === 'code_block') token.content = token.content.replace(/\n$/, '');
  }
  container.innerHTML = chatMarkdown.renderer.render(tokens, chatMarkdown.options, {});
  for (const pre of container.querySelectorAll('pre')) pre.className = 'agent-chat-code';
}

export function renderMarkdown(container, source) {
  const article = document.createElement('article');
  article.className = 'file-preview-markdown';
  article.innerHTML = markdown.render(source);
  container.replaceChildren(article);
}

export function renderTable(container, source, delimiter) {
  const {data} = Papa.parse(source, {delimiter, preview:501, skipEmptyLines:'greedy'});
  if (!data.length) {
    const empty = document.createElement('p');
    empty.className = 'file-preview-message';
    empty.textContent = 'This file is empty.';
    container.replaceChildren(empty);
    return '';
  }
  const table = document.createElement('table');
  table.className = 'file-preview-table';
  const heading = table.createTHead().insertRow();
  const body = table.createTBody();
  for (const column of data[0].slice(0, 64)) {
    const cell = document.createElement('th');
    cell.scope = 'col';
    cell.textContent = column;
    heading.append(cell);
  }
  for (const values of data.slice(1, 501)) {
    const row = body.insertRow();
    for (const value of values.slice(0, 64)) row.insertCell().textContent = value;
  }
  container.replaceChildren(table);
  return data.length >= 501 || data.some(row => row.length > 64) ? 'Showing up to 500 rows and 64 columns.' : '';
}

let assets;
let pdfEngine;
let pdfResources;
let tiffSource;

function packedAssets() {
  return assets ??= JSON.parse(document.getElementById('tty-document-preview-assets').textContent);
}

function base64Bytes(value) {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}

async function unpack(value) {
  const compressed = new Blob([base64Bytes(value)]);
  return new Response(compressed.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

async function loadPdfEngine() {
  const {pdf, pdfWorker} = packedAssets();
  const [module, worker] = await Promise.all([unpack(pdf), unpack(pdfWorker)]);
  const moduleUrl = URL.createObjectURL(new Blob([module], {type:'text/javascript'}));
  try {
    const engine = await import(moduleUrl);
    engine.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([worker], {type:'text/javascript'}));
    return engine;
  } finally {
    URL.revokeObjectURL(moduleUrl);
  }
}

class LocalPdfResources {
  async fetch({filename}) {
    pdfResources ??= unpack(packedAssets().pdfResources).then(buffer => JSON.parse(new TextDecoder().decode(buffer)));
    const resources = await pdfResources;
    if (!Object.hasOwn(resources, filename)) throw new Error('The PDF requested an unavailable resource.');
    return base64Bytes(resources[filename]);
  }
}

async function openPdf(data, signal) {
  const engine = await (pdfEngine ??= loadPdfEngine());
  signal.throwIfAborted();
  const task = engine.getDocument({
    data:new Uint8Array(data), useWorkerFetch:false, BinaryDataFactory:LocalPdfResources,
    cMapUrl:'embedded/', standardFontDataUrl:'embedded/', wasmUrl:'embedded/',
    enableXfa:false, isEvalSupported:false, disableWorkerRendering:true,
    maxImageSize:32_000_000, canvasMaxAreaInBytes:64_000_000
  });
  signal.addEventListener('abort', () => void task.destroy().catch(() => {}), {once:true});
  const pdf = await task.promise;
  return {
    count:pdf.numPages,
    async draw(index, width, canvas) {
      const page = await pdf.getPage(index);
      signal.throwIfAborted();
      const size = page.getViewport({scale:1});
      const viewport = page.getViewport({scale:width / size.width});
      const ratio = Math.min(devicePixelRatio, 2, Math.sqrt(8_000_000 / (viewport.width * viewport.height)));
      canvas.width = Math.max(1, Math.ceil(viewport.width * ratio));
      canvas.height = Math.max(1, Math.ceil(viewport.height * ratio));
      canvas.style.width = viewport.width + 'px';
      canvas.style.height = viewport.height + 'px';
      const render = page.render({canvas, viewport, transform:[ratio, 0, 0, ratio, 0, 0], annotationMode:0});
      const cancel = () => render.cancel();
      signal.addEventListener('abort', cancel, {once:true});
      try { await render.promise; }
      finally {
        signal.removeEventListener('abort', cancel);
        page.cleanup();
      }
    }
  };
}

async function openTiff(data, signal) {
  const script = await (tiffSource ??= unpack(packedAssets().tiffWorker));
  signal.throwIfAborted();
  const url = URL.createObjectURL(new Blob([script], {type:'text/javascript'}));
  let worker;
  try { worker = new Worker(url); }
  catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  let pending = null, timer;
  let stopped = false;
  function stop(reason) {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    worker.terminate();
    URL.revokeObjectURL(url);
    pending?.reject(reason);
    pending = null;
  }
  signal.addEventListener('abort', () => stop(signal.reason), {once:true});
  worker.onerror = () => stop(new Error('The TIFF decoder stopped.'));
  worker.onmessage = ({data}) => {
    clearTimeout(timer);
    if (data.error) pending?.reject(new Error(data.error));
    else pending?.resolve(data);
    pending = null;
  };
  function request(message, transfer = []) {
    signal.throwIfAborted();
    if (stopped) throw new Error('Reopen the TIFF preview to try again.');
    return new Promise((resolve, reject) => {
      pending = {resolve, reject};
      timer = setTimeout(() => stop(new Error('The TIFF page took too long to decode.')), 12000);
      worker.postMessage(message, transfer);
    });
  }
  let metadata;
  try { metadata = await request({type:'open', bytes:data}, [data]); }
  catch (error) {
    stop(error);
    throw error;
  }
  let last;
  return {
    count:metadata.count,
    async draw(index, width, canvas) {
      if (last?.index !== index) {
        const image = await request({type:'page', index});
        last = {...image, index};
      }
      const {width:originalWidth, height:originalHeight, pixels} = last;
      const height = width * originalHeight / originalWidth;
      const ratio = Math.min(devicePixelRatio, 2, Math.sqrt(8_000_000 / (width * height)));
      canvas.width = Math.max(1, Math.ceil(width * ratio));
      canvas.height = Math.max(1, Math.ceil(height * ratio));
      canvas.style.width = width + 'px';
      canvas.style.height = height + 'px';
      const bitmap = await createImageBitmap(new ImageData(new Uint8ClampedArray(pixels.buffer), originalWidth, originalHeight),
        {resizeWidth:canvas.width, resizeHeight:canvas.height, resizeQuality:'high'});
      canvas.getContext('2d').drawImage(bitmap, 0, 0);
      bitmap.close();
    }
  };
}

export async function renderPagedDocument(container, item, data, format, signal, onError) {
  let source;
  try {
    source = await (format.kind === 'pdf' ? openPdf(data, signal) : openTiff(data, signal));
  } catch (error) {
    if (error.name === 'PasswordException') throw new Error('This PDF is password protected. Download it to open it.');
    throw error;
  }
  if (signal.aborted) return;
  const viewer = document.createElement('div');
  viewer.className = 'file-document-viewer';
  const controls = document.createElement('div');
  controls.className = 'file-document-controls';
  const pageLabel = document.createElement('span');
  pageLabel.setAttribute('role', 'status');
  const stage = document.createElement('div');
  stage.className = 'file-document-stage';
  let index = 1, zoom = 1, fitWidth = 0;
  let revision = 0, busy = false;
  function addButton(label, text, activate) {
    const button = document.createElement('button');
    button.className = 'modal-button';
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.textContent = text;
    button.addEventListener('click', activate, {signal});
    controls.append(button);
    return button;
  }
  function go(nextIndex) {
    index = nextIndex;
    stage.scrollTop = 0;
    void draw();
  }
  const previous = addButton('Previous page', '‹', () => go(index - 1));
  controls.append(pageLabel);
  const next = addButton('Next page', '›', () => go(index + 1));
  const smaller = addButton('Zoom out', '−', () => { zoom = Math.max(.5, zoom / 1.25); void draw(); });
  addButton('Fit page width', 'Fit', () => { zoom = 1; stage.scrollLeft = 0; void draw(); });
  const larger = addButton('Zoom in', '+', () => { zoom = Math.min(3, zoom * 1.25); void draw(); });
  viewer.append(controls, stage);
  container.replaceChildren(viewer);
  async function draw() {
    revision++;
    pageLabel.textContent = 'Page ' + index + ' of ' + source.count;
    previous.disabled = index === 1;
    next.disabled = index === source.count;
    smaller.disabled = zoom <= .5;
    larger.disabled = zoom >= 3;
    if (!fitWidth || busy) return;
    busy = true;
    stage.setAttribute('aria-busy', 'true');
    let rendered;
    do {
      rendered = revision;
      const canvas = document.createElement('canvas');
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', item.name + ', page ' + index);
      try {
        await source.draw(index, Math.round(fitWidth * zoom), canvas);
        if (!signal.aborted && rendered === revision) stage.replaceChildren(canvas);
      } catch (error) {
        if (!signal.aborted && rendered === revision) onError(error.message || 'This page could not be displayed.');
      }
    } while (rendered !== revision && !signal.aborted);
    busy = false;
    stage.removeAttribute('aria-busy');
  }
  const observer = new ResizeObserver(() => {
    const width = Math.max(0, viewer.clientWidth - 28);
    if (width !== fitWidth) {
      fitWidth = width;
      void draw();
    }
  });
  observer.observe(viewer);
  signal.addEventListener('abort', () => observer.disconnect(), {once:true});
  void draw();
}
