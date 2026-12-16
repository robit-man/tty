import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const {chromium, devices} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT));
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const mobile = process.env.TTY_TEST_MOBILE === '1';
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM,
  args:['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
try {
  const page = await browser.newPage(mobile ? devices['iPhone 15'] : {viewport:{width:1280, height:780}});
  page.setDefaultTimeout(10000);
  const errors = [];
  const external = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.url().includes('preview-external.invalid')) external.push(request.url());
  });
  if (!process.env.TTY_LIVE) await page.route(site, route => route.fulfill({path:resolve('index.html'), contentType:'text/html'}));
  await page.addInitScript(() => {
    const encode = text => new TextEncoder().encode(text).buffer;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 12;
    const painter = canvas.getContext('2d');
    painter.fillStyle = '#72adcc';
    painter.fillRect(0, 0, 12, 12);
    const png = Uint8Array.from(atob(canvas.toDataURL().split(',')[1]), character => character.charCodeAt(0)).buffer;
    const wave = new ArrayBuffer(44 + 8000);
    const header = new DataView(wave);
    for (const [index, word] of [[0,'RIFF'], [8,'WAVE'], [12,'fmt '], [36,'data']]) {
      for (let i = 0; i < word.length; i++) header.setUint8(index + i, word.charCodeAt(i));
    }
    for (const [index, value] of [[4, wave.byteLength - 8], [16, 16], [24, 8000], [28, 8000], [40, 8000]]) {
      header.setUint32(index, value, true);
    }
    for (const [index, value] of [[20, 1], [22, 1], [32, 1], [34, 8]]) header.setUint16(index, value, true);
    new Uint8Array(wave, 44).fill(128);
    const model = 'solid triangle\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid triangle';
    const malicious = {asset:{version:'2.0'}, buffers:[{uri:'https://preview-external.invalid/buffer.bin', byteLength:4}]};
    const triangle = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const mesh = {
      asset:{version:'2.0'}, scenes:[{nodes:[0]}], nodes:[{mesh:0}], scene:0,
      meshes:[{primitives:[{attributes:{POSITION:0}}]}],
      buffers:[{byteLength:triangle.byteLength}], bufferViews:[{buffer:0, byteLength:triangle.byteLength}],
      accessors:[{bufferView:0, componentType:5126, count:3, type:'VEC3', min:[0, 0, 0], max:[1, 1, 0]}]
    };
    const glbJSON = JSON.stringify(mesh);
    const json = encode(glbJSON.padEnd(Math.ceil(glbJSON.length / 4) * 4));
    const glb = new ArrayBuffer(28 + json.byteLength + triangle.byteLength);
    const glbHeader = new DataView(glb);
    for (const [index, value] of [[0, 0x46546c67], [4, 2], [8, glb.byteLength], [12, json.byteLength],
      [16, 0x4e4f534a], [20 + json.byteLength, triangle.byteLength], [24 + json.byteLength, 0x004e4942]]) {
      glbHeader.setUint32(index, value, true);
    }
    new Uint8Array(glb).set(new Uint8Array(json), 20);
    new Uint8Array(glb).set(new Uint8Array(triangle.buffer), 28 + json.byteLength);
    const encodedVertices = btoa(String.fromCharCode(...new Uint8Array(triangle.buffer)));
    mesh.buffers[0].uri = 'data:application/octet-stream;base64,' + encodedVertices;
    const samples = new Map([
      ['hello.py', encode('def hello():\n    return "<img src=x onerror=alert(1)>"\n')],
      ['photo.png', png], ['tone.wav', wave], ['model.stl', encode(model)],
      ['model.obj', encode('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n')],
      ['model.ply', encode('ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n')],
      ['model.gltf', encode(JSON.stringify(mesh))], ['model.glb', glb],
      ['external.gltf', encode(JSON.stringify(malicious))]
    ]);
    window.previewRequests = [];
    Object.defineProperty(window, 'showSaveFilePicker', {value:undefined});
    class FixtureSocket {
      readyState = WebSocket.CONNECTING;
      queue = Promise.resolve();
      constructor() {
        queueMicrotask(() => {
          this.readyState = WebSocket.OPEN;
          this.onopen?.();
        });
      }
      reply(value) {
        this.queue = this.queue.then(() => this.onmessage?.({data:value instanceof ArrayBuffer ? value : JSON.stringify(value)}));
      }
      close() {
        this.readyState = WebSocket.CLOSED;
        queueMicrotask(() => this.onclose?.({}));
      }
      send(data) {
        const request = JSON.parse(data);
        const ref = btoa('/preview');
        if (request.type === 'hello') this.reply({type:'ready', v:1, session:'1'.repeat(32), resume:'A'.repeat(43), files:true});
        if (request.type === 'ping') this.reply({type:'pong', in:0});
        if (request.type === 'files') this.reply({type:'files-ready', cwd:ref, folders:true});
        if (request.type === 'list') {
          this.reply({type:'directory', path:'/preview', ref, parent:btoa('/')});
          for (const [name, body] of samples) {
            this.reply({type:'entry', entry:{kind:'file', name, ref:btoa('/preview/' + name), size:body.byteLength}});
          }
          this.reply({type:'done'});
        }
        if (['info', 'preview', 'download'].includes(request.type)) {
          const path = atob(request.ref);
          const name = path.split('/').at(-1);
          const body = samples.get(name);
          window.previewRequests.push([request.type, name]);
          if (request.type === 'info') {
            this.reply({type:'info', path, entry:{kind:'file', size:body.byteLength, mode:0o100644}});
          } else {
            this.reply({type:'download', name, size:body.byteLength});
            this.reply(body);
          }
          this.reply({type:'done'});
        }
      }
    }
    Object.defineProperty(window, 'TTYTerminalSocket', {get:() => FixtureSocket, set() {}});
  });

  await page.goto(site);
  await page.locator('#endpoint').fill(site + '#tty=v3.' + 'a'.repeat(64) + '.' + 'A'.repeat(43));
  await page.locator('#username').fill('fixture');
  await page.locator('#connect').click();
  await page.getByRole('button', {name:/Browse files/}).click();
  const dialog = page.locator('#files-dialog');
  const pane = dialog.locator('#files-preview');
  const body = pane.locator('#files-preview-body');
  const close = pane.getByRole('button', {name:'Close preview'});
  const row = name => dialog.locator('#files-list').getByRole('button', {name, exact:true});
  const open = async name => {
    if (mobile) await row(name).tap();
    else if (await pane.isVisible()) await row(name).click();
    else await row(name).dblclick();
    await pane.getByRole('heading', {name, exact:true}).waitFor();
  };
  await open('hello.py');
  await body.locator('.hljs-keyword').first().waitFor();
  assert.match(await body.locator('code').textContent(), /<img src=x onerror=alert\(1\)>/);
  assert.equal(await body.locator('img').count(), 0);
  if (mobile) {
    assert.equal(await dialog.locator('.files-body').isVisible(), false);
    await close.click();
  } else {
    const [preview, list] = await Promise.all([pane.boundingBox(), dialog.locator('.files-body').boundingBox()]);
    assert(preview.x >= list.x + list.width - 1);
  }

  await open('photo.png');
  await page.waitForFunction(() => document.querySelector('.file-preview-image')?.naturalWidth === 12);
  if (mobile) await close.click();
  await open('tone.wav');
  await page.waitForFunction(() => document.querySelector('.file-preview-audio')?.duration === 1);
  if (mobile) await close.click();
  for (const extension of ['stl', 'obj', 'ply', 'gltf', 'glb']) {
    await open('model.' + extension);
    await pane.getByRole('button', {name:'Reset view'}).click();
    const canvas = body.locator('canvas');
    await canvas.waitFor();
    assert(await canvas.evaluate(element => element.width > 0 && element.height > 0));
    if (mobile) await close.click();
  }
  await open('external.gltf');
  await pane.getByText(/separate textures or buffers/).waitFor();
  assert.deepEqual(external, []);
  if (mobile) await close.click();

  await row('hello.py').click({button:'right'});
  await dialog.getByRole('menuitem', {name:'Info', exact:true}).click();
  await pane.getByText('644', {exact:true}).waitFor();
  await pane.getByRole('button', {name:'Preview', exact:true}).click();
  await body.locator('.hljs-keyword').first().waitFor();
  const [saved] = await Promise.all([
    page.waitForEvent('download'), pane.getByRole('button', {name:'Download', exact:true}).click()
  ]);
  assert.equal(saved.suggestedFilename(), 'hello.py');
  await page.locator('#files-transfer').getByRole('button', {name:'Done', exact:true}).click();
  const calls = await page.evaluate(() => window.previewRequests);
  assert(calls.some(([action, name]) => action === 'preview' && name === 'hello.py'));
  assert(calls.some(([action, name]) => action === 'download' && name === 'tone.wav'));
  assert.deepEqual(errors, []);
  console.log('PASS integrated code, image, audio, 3D, external model asset rejection, Info and file download');
} finally {
  await browser.close();
}
