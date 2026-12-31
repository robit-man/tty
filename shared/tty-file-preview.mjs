import hljs from 'highlight.js/lib/common';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import {Box3, DirectionalLight, Group, HemisphereLight, LoadingManager, Mesh,
  MeshStandardMaterial, PerspectiveCamera, Scene, Vector3, WebGLRenderer} from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {OBJLoader} from 'three/addons/loaders/OBJLoader.js';
import {PLYLoader} from 'three/addons/loaders/PLYLoader.js';
import {STLLoader} from 'three/addons/loaders/STLLoader.js';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {renderMarkdown, renderPagedDocument, renderTable} from './tty-document-preview.mjs';
export {renderChatMarkdown} from './tty-document-preview.mjs';

hljs.registerLanguage('dockerfile', dockerfile);

const images = new Map(Object.entries({
  apng:'image/png', avif:'image/avif', bmp:'image/bmp', gif:'image/gif', heic:'image/heic', heif:'image/heif',
  ico:'image/x-icon', jfif:'image/jpeg', jpeg:'image/jpeg', jpg:'image/jpeg', jxl:'image/jxl',
  png:'image/png', svg:'image/svg+xml', webp:'image/webp'
}));
const audio = new Map(Object.entries({
  aac:'audio/aac', aif:'audio/aiff', aiff:'audio/aiff', caf:'audio/x-caf', flac:'audio/flac', m4a:'audio/mp4',
  mp3:'audio/mpeg', oga:'audio/ogg', ogg:'audio/ogg', opus:'audio/ogg', wav:'audio/wav', weba:'audio/webm'
}));
const video = new Map(Object.entries({m4v:'video/mp4', mkv:'video/x-matroska', mov:'video/quicktime',
  mp4:'video/mp4', ogv:'video/ogg', webm:'video/webm'}));
const models = new Set(['glb', 'gltf', 'obj', 'ply', 'stl']);
const fileLanguages = new Map(Object.entries({
  dockerfile:'dockerfile', containerfile:'dockerfile', makefile:'makefile', gnumakefile:'makefile',
  '.bashrc':'bash', '.profile':'bash', '.zshrc':'bash'
}));
const extensions = new Map(Object.entries({
  c:'c', h:'c', cc:'cpp', cpp:'cpp', cxx:'cpp', hpp:'cpp', cs:'csharp', css:'css',
  diff:'diff', go:'go', html:'xml', htm:'xml', ini:'ini', toml:'ini', java:'java',
  js:'javascript', mjs:'javascript', cjs:'javascript', jsx:'javascript', json:'json',
  kt:'kotlin', lua:'lua', md:'markdown', markdown:'markdown', php:'php', pl:'perl',
  py:'python', rb:'ruby', rs:'rust', sh:'bash', bash:'bash', zsh:'bash', sql:'sql',
  swift:'swift', ts:'typescript', tsx:'typescript', xml:'xml', yaml:'yaml', yml:'yaml'
}));

const embeddedAsset = /^data:(?:application\/(?:octet-stream|gltf-buffer)|image\/(?:png|jpeg|webp|avif))(?:;base64)?,/i;
const textDecoder = new TextDecoder();
export const textLimit = 256 * 1024;
export const mediaLimit = 48 * 1024 * 1024;

export function previewFormat(item) {
  const name = item.name.toLowerCase();
  const ext = name.includes('.') ? name.split('.').at(-1) : '';
  if (ext === 'pdf') return {kind:'pdf'};
  if (ext === 'tif' || ext === 'tiff') return {kind:'tiff'};
  if (['md', 'markdown', 'mkd', 'mdown', 'mdx'].includes(ext)) return {kind:'markdown'};
  if (ext === 'csv' || ext === 'tsv') return {kind:'table', delimiter:ext === 'csv' ? ',' : '\t'};
  if (images.has(ext)) return {kind:'image', mime:images.get(ext)};
  if (audio.has(ext)) return {kind:'audio', mime:audio.get(ext)};
  if (video.has(ext)) return {kind:'video', mime:video.get(ext)};
  if (models.has(ext)) return {kind:'model', ext};
  return {kind:'text', language:fileLanguages.get(name) || extensions.get(ext)};
}

export function isTextPreview(format) {
  return ['text', 'markdown', 'table'].includes(format.kind);
}

export function highlightCode(code, language) {
  if (!language || !hljs.getLanguage(language)) return;
  code.className = 'hljs language-' + language;
  hljs.highlightElement(code);
}

function decodePreviewText(data, truncated) {
  let source;
  try {
    const decoder = new TextDecoder('utf-8', {fatal:true});
    source = decoder.decode(data, {stream:truncated});
  } catch (_) {
    throw new Error('A preview is unavailable for this file type. Download it to open it.');
  }
  if (source.includes('\0')) throw new Error('A preview is unavailable for this file type. Download it to open it.');
  return source;
}

function textPreview(container, source, format) {
  if (!source) {
    const empty = document.createElement('p');
    empty.className = 'file-preview-message';
    empty.textContent = 'This file is empty.';
    container.replaceChildren(empty);
    return;
  }
  const pre = document.createElement('pre');
  const code = document.createElement('code');
  pre.className = 'file-preview-code';
  code.textContent = source;
  highlightCode(code, format.language);
  pre.append(code);
  if (format.language) {
    const lines = document.createElement('span');
    lines.className = 'file-preview-lines';
    lines.setAttribute('aria-hidden', 'true');
    const count = source.split('\n').length;
    lines.textContent = Array.from({length:count}, (_, index) => index + 1).join('\n');
    pre.prepend(lines);
  }
  container.replaceChildren(pre);
}

function mediaPreview(container, item, data, format, signal, onError) {
  const element = document.createElement(format.kind === 'image' ? 'img' : format.kind);
  element.className = 'file-preview-' + format.kind;
  if (format.kind === 'image') {
    element.alt = item.name;
    element.decoding = 'async';
  } else {
    element.controls = true;
    element.preload = 'metadata';
    element.setAttribute('aria-label', item.name);
    if (format.kind === 'video') element.playsInline = true;
  }
  const url = URL.createObjectURL(new Blob([data], {type:format.mime}));
  element.addEventListener('error', () => onError('This browser could not open the ' + format.kind + '. Download it to open it locally.'),
    {signal, once:true});
  signal.addEventListener('abort', () => {
    if (format.kind !== 'image') element.pause();
    element.removeAttribute('src');
    if (format.kind !== 'image') element.load();
    URL.revokeObjectURL(url);
  }, {once:true});
  element.src = url;
  container.replaceChildren(element);
}

export function validateEmbeddedModel(data, extension) {
  let file = data;
  if (extension === 'glb') {
    if (data.byteLength < 20) throw new Error('The GLB model is incomplete.');
    const header = new DataView(data);
    const length = header.getUint32(12, true);
    if (header.getUint32(0, true) !== 0x46546c67 || header.getUint32(4, true) !== 2 ||
        header.getUint32(8, true) !== data.byteLength || header.getUint32(16, true) !== 0x4e4f534a ||
        length > data.byteLength - 20) throw new Error('This GLB model has an invalid header.');
    file = new Uint8Array(data, 20, length);
  }
  const manifest = textDecoder.decode(file);
  const parsed = JSON.parse(manifest);
  for (const resource of [...(parsed.buffers || []), ...(parsed.images || [])]) {
    if (resource.uri !== undefined && (typeof resource.uri !== 'string' || !embeddedAsset.test(resource.uri))) {
      throw new Error('This model uses separate textures or buffers. Export a self-contained GLB to preview it here.');
    }
  }
  return extension === 'glb' ? data : manifest;
}

async function readModel(data, extension) {
  if (extension === 'gltf' || extension === 'glb') {
    const input = validateEmbeddedModel(data, extension);
    const manager = new LoadingManager();
    manager.setURLModifier(url => {
      if (url.startsWith('blob:') || embeddedAsset.test(url)) return url;
      throw new Error('The preview can only open resources embedded in this model.');
    });
    const result = await new GLTFLoader(manager).parseAsync(input, '');
    return result.scene;
  }
  if (extension === 'obj') return new OBJLoader().parse(textDecoder.decode(data));
  const geometry = extension === 'stl' ? new STLLoader().parse(data) : new PLYLoader().parse(data);
  if (!geometry.attributes.normal) geometry.computeVertexNormals();
  const vertexColors = Boolean(geometry.attributes.color);
  return new Mesh(geometry, new MeshStandardMaterial({color:vertexColors ? 0xffffff : 0x9cbfe1, vertexColors}));
}

function disposeModel(model) {
  const resources = new Set();
  model.traverse(node => {
    if (node.geometry) resources.add(node.geometry);
    if (node.skeleton) resources.add(node.skeleton);
    const materials = Array.isArray(node.material) ? node.material : node.material ? [node.material] : [];
    for (const material of materials) {
      resources.add(material);
      for (const value of Object.values(material)) if (value?.isTexture) resources.add(value);
    }
  });
  for (const resource of resources) {
    resource.dispose();
    if (resource.isTexture) resource.image?.close?.();
  }
}

async function modelPreview(container, item, data, format, signal, onError) {
  const model = await readModel(data, format.ext);
  if (!model) throw new Error('This model has no scene to display.');
  if (signal.aborted) {
    disposeModel(model);
    return;
  }
  let renderer, controls, observer;
  const dispose = () => {
    observer?.disconnect();
    controls?.dispose();
    renderer?.dispose();
    renderer?.forceContextLoss();
    disposeModel(model);
  };
  try {
    const bounds = new Box3().setFromObject(model);
    const center = bounds.getCenter(new Vector3());
    const size = bounds.getSize(new Vector3()).length();
    if (!size || !Number.isFinite(size)) throw new Error('This model has no geometry to display.');
    const frame = document.createElement('div');
    frame.className = 'file-preview-model';
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-label', '3D preview of ' + item.name);
    canvas.setAttribute('role', 'img');
    const context = canvas.getContext('webgl2', {antialias:true, alpha:true});
    if (!context) throw new Error('This browser needs WebGL 2 enabled to preview 3D models.');
    renderer = new WebGLRenderer({canvas, context, alpha:true});
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    const scene = new Scene();
    const group = new Group();
    model.position.sub(center);
    group.scale.setScalar(2 / size);
    group.add(model);
    scene.add(group, new HemisphereLight(0xffffff, 0x7e8b9c, 2));
    const light = new DirectionalLight(0xffffff, 2);
    light.position.set(3, 5, 4);
    scene.add(light);
    const camera = new PerspectiveCamera(36, 1, .01, 100);
    controls = new OrbitControls(camera, canvas);
    controls.minDistance = .15;
    controls.maxDistance = 25;
    const render = () => renderer.render(scene, camera);
    controls.addEventListener('change', render);
    function reset() {
      const distance = 3.6 / Math.min(1, camera.aspect);
      camera.position.set(1, .7, 1.2).normalize().multiplyScalar(distance);
      controls.target.set(0, 0, 0);
      controls.update();
      render();
    }
    const resetButton = document.createElement('button');
    resetButton.type = 'button';
    resetButton.textContent = 'Reset view';
    resetButton.className = 'modal-button';
    resetButton.addEventListener('click', reset, {signal});
    const tools = document.createElement('div');
    tools.className = 'file-preview-model-actions';
    const hint = document.createElement('span');
    hint.textContent = 'Drag to rotate · Scroll or pinch to zoom';
    tools.append(hint, resetButton);
    frame.append(canvas, tools);
    container.replaceChildren(frame);
    let fitted = false;
    observer = new ResizeObserver(() => {
      const width = frame.clientWidth, height = frame.clientHeight - tools.offsetHeight;
      if (!width || !height) return;
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height, false);
      if (!fitted) {
        fitted = true;
        reset();
      } else render();
    });
    observer.observe(frame);
    canvas.addEventListener('webglcontextlost', () => {
      if (!signal.aborted) onError('The browser lost its graphics context. Reopen the preview to try again.');
    }, {signal, once:true});
    signal.addEventListener('abort', dispose, {once:true});
  } catch (error) {
    dispose();
    throw error;
  }
}

export async function renderPreview(container, item, data, format, {signal, truncated, onError}) {
  if (signal.aborted) return;
  if (isTextPreview(format)) {
    const source = decodePreviewText(data, truncated);
    if (format.kind === 'markdown') renderMarkdown(container, source);
    else if (format.kind === 'table') return renderTable(container, source, format.delimiter);
    else textPreview(container, source, format);
  }
  else if (format.kind === 'pdf' || format.kind === 'tiff') await renderPagedDocument(container, item, data, format, signal, onError);
  else if (format.kind === 'model') await modelPreview(container, item, data, format, signal, onError);
  else mediaPreview(container, item, data, format, signal, onError);
}
