import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const {chromium, firefox, webkit, devices} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT));
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const mobile = process.env.TTY_TEST_MOBILE === '1';
const directory = '/projects/yearly-archive/client-accounts/approved-deliverables/previous-revisions/preview';
const engine = process.env.TTY_WEBKIT ? webkit : process.env.TTY_FIREFOX ? firefox : chromium;
const browser = await engine.launch({executablePath:process.env.TTY_WEBKIT || process.env.TTY_FIREFOX || process.env.TTY_CHROMIUM,
  ...(engine === chromium ? {args:['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']} : {})});
try {
  const page = await browser.newPage(mobile ? {...devices['iPhone 15'], isMobile:engine !== firefox} : {viewport:{width:1280, height:780}});
  page.setDefaultTimeout(10000);
  const errors = [];
  const external = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.url().includes('preview-external.invalid')) external.push(request.url());
  });
  if (!process.env.TTY_LIVE) await page.route(site, route => route.fulfill({path:resolve('index.html'), contentType:'text/html'}));
  await page.addInitScript(directory => {
    const encode = text => new TextEncoder().encode(text).buffer;
    const canvas = document.createElement('canvas');
    canvas.width = 1800;
    canvas.height = 1200;
    const painter = canvas.getContext('2d');
    painter.fillStyle = '#72adcc';
    painter.fillRect(0, 0, canvas.width, canvas.height);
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
    const pdfObjects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 5 0 R >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 6 0 R >>',
      ...['0 0 0 rg 10 10 180 80 re f', '1 0 0 rg 10 10 180 80 re f'].map(text =>
        '<< /Length ' + text.length + ' >>\nstream\n' + text + '\nendstream')
    ];
    let pdf = '%PDF-1.4\n';
    const positions = [];
    pdfObjects.forEach((object, index) => {
      positions.push(pdf.length);
      pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    });
    const xref = pdf.length;
    pdf += 'xref\n0 7\n0000000000 65535 f \n' +
      positions.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('') +
      'trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';

    const tiff = new ArrayBuffer(244);
    const tags = new DataView(tiff);
    tags.setUint16(0, 0x4949, true);
    tags.setUint16(2, 42, true);
    tags.setUint32(4, 8, true);
    function tiffPage(offset, next, imageOffset, value) {
      const fields = [[256, 3, 2], [257, 3, 2], [258, 3, 8], [259, 3, 1], [262, 3, 1],
        [273, 4, imageOffset], [277, 3, 1], [278, 4, 2], [279, 4, 4]];
      tags.setUint16(offset, fields.length, true);
      fields.forEach(([tag, type, data], index) => {
        const cursor = offset + 2 + index * 12;
        tags.setUint16(cursor, tag, true);
        tags.setUint16(cursor + 2, type, true);
        tags.setUint32(cursor + 4, 1, true);
        tags.setUint32(cursor + 8, data, true);
      });
      tags.setUint32(offset + 2 + fields.length * 12, next, true);
      new Uint8Array(tiff, imageOffset, 4).fill(value);
    }
    tiffPage(8, 122, 236, 32);
    tiffPage(122, 0, 240, 224);
    const samples = new Map([
      ['hello.py', encode('def hello():\n    return "<img src=x onerror=alert(1)>"\n' + '# ' + 'wide code '.repeat(80))],
      ['photo.png', png], ['tone.wav', wave], ['model.stl', encode(model)],
      ['model.obj', encode('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n')],
      ['model.ply', encode('ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n')],
      ['model.gltf', encode(JSON.stringify(mesh))], ['model.glb', glb],
      ['external.gltf', encode(JSON.stringify(malicious))],
      ['report.pdf', encode(pdf)], ['scan.tif', tiff],
      ['readme.md', encode('# Project notes\n\n**Ready** to share.\n\n| Item | Count |\n| --- | --- |\n| Files | 2 |\n\n```js\nconst value = 1;\n```\n\n![External](https://preview-external.invalid/photo.png)\n\n<img src="https://preview-external.invalid/raw.png">')],
      ['data.tsv', encode('Name\tStatus\tOwner\tTeam\tUpdated\tReview\tNotes\n"Build\tplanner"\tReady\tPat\tPlatform\tToday\tDone\tNone')]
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
        const ref = btoa(directory);
        if (request.type === 'hello') this.reply({type:'ready', v:1, session:'1'.repeat(32), resume:'A'.repeat(43), files:true});
        if (request.type === 'ping') this.reply({type:'pong', in:0});
        if (request.type === 'files') this.reply({type:'files-ready', cwd:ref, folders:true});
        if (request.type === 'list') {
          const path = atob(request.ref);
          this.reply({type:'directory', path, ref:request.ref, parent:btoa(path.slice(0, path.lastIndexOf('/')) || '/')});
          if (path === directory) {
            for (const [name, body] of samples) {
              this.reply({type:'entry', entry:{kind:'file', name, ref:btoa(path + '/' + name), size:body.byteLength}});
            }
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
  }, directory);

  await page.goto(site);
  await page.locator('#endpoint').fill(site + '#tty=v3.' + 'a'.repeat(64) + '.' + 'A'.repeat(43));
  await page.locator('#username').fill('fixture');
  await page.locator('#connect').click();
  await page.getByRole('button', {name:/Browse files/}).click();
  const dialog = page.locator('#files-dialog');
  const window = dialog.locator('.files-browser');
  const pane = dialog.locator('#files-preview');
  const body = pane.locator('#files-preview-body');
  const close = pane.getByRole('button', {name:'Close preview'});
  const row = name => dialog.locator('#files-list').getByRole('button', {name, exact:true});
  const assertInside = async (inner, outer) => {
    const [child, parent] = await Promise.all([inner.boundingBox(), outer.boundingBox()]);
    assert(child && parent && child.width > 0 && child.height > 0, 'Expected a visible element');
    assert(child.x >= parent.x - 1 && child.x + child.width <= parent.x + parent.width + 1 &&
      child.y >= parent.y - 1 && child.y + child.height <= parent.y + parent.height + 1,
    JSON.stringify({element:child, bounds:parent}));
  };
  if (mobile) {
    const portrait = page.viewportSize();
    await page.setViewportSize({width:272, height:portrait.height});
    const breadcrumbs = dialog.getByRole('navigation', {name:'Folder path'});
    const current = dialog.locator('#files-breadcrumbs [aria-current="location"]');
    await current.getByText('preview', {exact:true}).waitFor();
    const navbar = dialog.locator('#files-navbar');
    const closeFiles = dialog.getByRole('button', {name:'Close file explorer'});
    await assertInside(closeFiles, window);
    await assertInside(breadcrumbs, navbar);
    const {width:navWidth} = await navbar.boundingBox();
    const {width:crumbWidth} = await breadcrumbs.boundingBox();
    assert(crumbWidth >= navWidth - 12, 'Breadcrumbs should have their own row');
    const before = await breadcrumbs.evaluate(nav => {
      nav.scrollLeft = nav.scrollWidth;
      return nav.scrollLeft;
    });
    assert(before > 0, 'The folder path should scroll inside its row');
    await assertInside(current, breadcrumbs);
    if (engine === chromium) {
      const cdp = await page.context().newCDPSession(page);
      const {x, y, width, height} = await breadcrumbs.boundingBox();
      const point = offset => [{x:x + width * offset, y:y + height / 2}];
      try {
        await cdp.send('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:point(.2)});
        for (const offset of [.3, .4, .5, .6, .7, .8]) {
          await cdp.send('Input.dispatchTouchEvent', {type:'touchMove', touchPoints:point(offset)});
        }
        await cdp.send('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]});
        await page.waitForFunction(previous => document.getElementById('files-breadcrumbs').scrollLeft < previous - 20, before);
      } finally {
        await cdp.detach();
      }
    }
    await breadcrumbs.getByRole('button', {name:'projects', exact:true}).click();
    await current.getByText('projects', {exact:true}).waitFor();
    await dialog.getByRole('button', {name:'Back', exact:true}).click();
    await current.getByText('preview', {exact:true}).waitFor();
    const searchToggle = dialog.getByRole('button', {name:'Search files', exact:true});
    await searchToggle.click();
    const search = dialog.getByRole('search', {name:'Find files'});
    await search.getByLabel('Modified', {exact:true}).selectOption('range');
    await assertInside(search.getByLabel('Through', {exact:true}), search);
    await assertInside(breadcrumbs, navbar);
    await searchToggle.click();
    const options = dialog.getByLabel('View options');
    await options.click();
    await assertInside(dialog.locator('.files-options'), window);
    await options.click();
    await page.setViewportSize(portrait);
    console.log('PASS deep breadcrumbs scroll inside the mobile explorer with search and folder navigation');
  }
  const open = async name => {
    if (mobile) await row(name).tap();
    else if (await pane.isVisible()) await row(name).click();
    else await row(name).dblclick();
    await pane.getByRole('heading', {name, exact:true}).waitFor();
    await assertInside(pane, window);
    await assertInside(body, pane);
  };
  if (!mobile) {
    for (const edge of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']) {
      const handle = window.locator('[data-edge="' + edge + '"]');
      const before = await window.boundingBox();
      const target = await handle.boundingBox();
      const x = target.x + target.width / 2, y = target.y + target.height / 2;
      const dx = edge.includes('w') ? 20 : edge.includes('e') ? -20 : 0;
      const dy = edge.includes('n') ? 16 : edge.includes('s') ? -16 : 0;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + dx, y + dy);
      await page.mouse.up();
      const after = await window.boundingBox();
      assert(Math.abs(after.width - before.width + Math.abs(dx)) < 1, edge + ' changed width incorrectly');
      assert(Math.abs(after.height - before.height + Math.abs(dy)) < 1, edge + ' changed height incorrectly');
      assert(Math.abs(after.x - before.x - Math.max(0, dx)) < 1, edge + ' moved the opposite edge');
      assert(Math.abs(after.y - before.y - Math.max(0, dy)) < 1, edge + ' moved the opposite edge');
    }
    for (const [edge, x, y] of [['nw', 1, 1], ['se', 1279, 779]]) {
      const handle = await window.locator('[data-edge="' + edge + '"]').boundingBox();
      await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
      await page.mouse.down();
      await page.mouse.move(x, y);
      await page.mouse.up();
    }
    const largest = await window.boundingBox();
    assert.deepEqual(largest, {x:16, y:16, width:1248, height:748});
    await window.locator('[data-edge="se"]').dblclick();
    assert.equal(await window.getAttribute('data-positioned'), null);
  }
  await open('hello.py');
  await body.locator('.hljs-keyword').first().waitFor();
  assert(await body.evaluate(element => element.scrollWidth > element.clientWidth));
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
  await page.waitForFunction(() => document.querySelector('.file-preview-image')?.naturalWidth === 1800);
  await assertInside(body.locator('.file-preview-image'), body);
  if (mobile) {
    const portrait = page.viewportSize();
    await page.setViewportSize({width:portrait.height, height:portrait.width});
    await assertInside(window, dialog);
    await assertInside(pane, window);
    await assertInside(body.locator('.file-preview-image'), body);
    await page.setViewportSize({width:320, height:175});
    await page.waitForFunction(() => document.querySelector('#files-dialog').clientHeight <= 175);
    await assertInside(window, dialog);
    await assertInside(pane, window);
    await assertInside(body.locator('.file-preview-image'), body);
    await page.setViewportSize(portrait);
    await close.click();
  }
  await open('tone.wav');
  await page.waitForFunction(() => document.querySelector('.file-preview-audio')?.duration === 1);
  if (mobile) await close.click();
  const webGL = await page.evaluate(() => {
    const context = document.createElement('canvas').getContext('webgl2', {antialias:true, alpha:true});
    context?.getExtension('WEBGL_lose_context')?.loseContext();
    return Boolean(context);
  });
  for (const extension of ['stl', 'obj', 'ply', 'gltf', 'glb']) {
    await open('model.' + extension);
    if (webGL) {
      await pane.getByRole('button', {name:'Reset view'}).click();
      const canvas = body.locator('canvas');
      await canvas.waitFor();
      assert(await canvas.evaluate(element => element.width > 0 && element.height > 0));
    } else {
      await pane.getByText('This browser needs WebGL 2 enabled to preview 3D models.').waitFor();
    }
    if (mobile) await close.click();
  }
  await open('external.gltf');
  await pane.getByText(/separate textures or buffers/).waitFor();
  assert.deepEqual(external, []);
  if (mobile) await close.click();

  for (const [name, color] of [['report.pdf', [255, 0, 0]], ['scan.tif', [224, 224, 224]]]) {
    await open(name);
    await pane.getByRole('img', {name:name + ', page 1'}).waitFor();
    await pane.getByRole('button', {name:'Next page', exact:true}).click();
    const canvas = pane.getByRole('img', {name:name + ', page 2'});
    await canvas.waitFor();
    assert.deepEqual(await canvas.evaluate(element => {
      const pixels = element.getContext('2d').getImageData(Math.floor(element.width / 2), Math.floor(element.height / 2), 1, 1);
      return [...pixels.data.slice(0, 3)];
    }), color);
    await pane.getByRole('button', {name:'Zoom in', exact:true}).click();
    await pane.getByRole('button', {name:'Fit page width', exact:true}).click();
    if (mobile) await close.click();
  }
  await open('readme.md');
  await body.getByRole('heading', {name:'Project notes'}).waitFor();
  await body.getByRole('cell', {name:'Files', exact:true}).waitFor();
  assert.equal(await body.locator('strong').textContent(), 'Ready');
  assert.equal(await body.locator('img').count(), 0);
  assert.deepEqual(external, []);
  await pane.getByRole('button', {name:'Source', exact:true}).click();
  await body.locator('.file-preview-code').waitFor();
  assert.match(await body.locator('code').textContent(), /^# Project notes/);
  await pane.getByRole('button', {name:'Preview', exact:true}).click();
  await body.getByRole('heading', {name:'Project notes'}).waitFor();
  if (mobile) await close.click();
  await open('data.tsv');
  await body.getByRole('cell', {name:'Build planner', exact:true}).waitFor();
  if (mobile) {
    assert(await body.evaluate(element => element.scrollWidth > element.clientWidth));
    await assertInside(body, window);
  }
  await close.click();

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
  console.log('PASS code, media, PDF and TIFF pages, Markdown and table previews, Info and download');
  console.log(webGL ? 'PASS 3D model previews' : 'PASS 3D preview availability message in browser without WebGL 2');
} finally {
  await browser.close();
}
