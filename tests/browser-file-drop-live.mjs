import {openDesktopMenu} from './desktop-menus-live.mjs';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

const {chromium, devices} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM, args:['--no-sandbox']});
const touch = Boolean(process.env.TTY_TEST_MOBILE);
try {
  const page = await browser.newPage(touch ? devices['iPhone 15'] : {viewport:{width:1280, height:780}});
  const errors = [];
  let filePickers = 0;
  page.on('filechooser', () => filePickers++);
  page.on('pageerror', error => errors.push(error.message));
  if (!process.env.TTY_LIVE) {
    await page.route(site, route => route.fulfill({path:resolve('index.html'), contentType:'text/html'}));
  }
  await page.addInitScript(() => {
    let terminalCount = 0;
    const directories = [];
    window.uploads = [];
    window.folderUploads = [];
    window.downloads = [];
    window.agentLaunches = [];
    Object.defineProperty(document, 'fullscreenEnabled', {value:false});
    Object.defineProperty(window, 'showSaveFilePicker', {value:undefined});
    const ready = () => ({
      type:'ready', v:1, session:String(++terminalCount).repeat(32), resume:'A'.repeat(43), files:true, desktop:true,
      agent_control_v1:true, agent_workspace_v1:true
    });
    class FixtureSocket {
      readyState = WebSocket.CONNECTING;
      route = 'TTY Relay';
      queue = Promise.resolve();
      constructor() {
        queueMicrotask(() => {
          this.readyState = WebSocket.OPEN;
          this.onopen?.();
        });
      }
      reply(value) {
        this.queue = this.queue.then(() => this.onmessage?.({data:typeof value === 'object' && !(value instanceof ArrayBuffer)
          ? JSON.stringify(value) : value}));
      }
      finishUpload(type) {
        const claim = window.holdUpload;
        window.holdUpload = false;
        if (claim) window.releaseUpload = () => this.reply({type});
        else this.reply({type});
      }
      close() {
        this.readyState = WebSocket.CLOSED;
        queueMicrotask(() => this.onclose?.({}));
      }
      send(data) {
        if (typeof data !== 'string') {
          const file = this.treeFile || window.uploads.at(-1);
          file.bytes.push(...data);
          this.finishUpload(this.treeFile ? 'tree-entry-done' : 'done');
          this.treeFile = null;
          return;
        }
        const request = JSON.parse(data);
        if (request.type === 'hello' || request.type === 'fork') this.reply(ready());
        if (request.type === 'fork' && request.agent) {
          window.agentLaunches.push(request.agent);
          this.reply(new TextEncoder().encode('\x1b]5379;qtty;agent-fixture\x07').buffer);
        }
        if (request.type === 'agent-control') {
          const result = request.method === 'agent.launch.options' ? {help:'Usage: codex [OPTIONS]'}
            : {sessions:[], runtimes:[{runtimeId:'codex', state:'unverified'}], observedAt:1, partial:false};
          this.reply({type:'agent-response', v:1, requestId:request.requestId, ok:true, result});
        }
        if (request.type === 'ping') this.reply({type:'pong', in:0});
        if (request.type === 'files') {
          if (window.fileConnectionFailures > 0) {
            window.fileConnectionFailures--;
            this.readyState = WebSocket.CLOSED;
            queueMicrotask(() => this.onclose?.({secureError:'The encrypted terminal connection was interrupted.'}));
            return;
          }
          this.destination = request.session;
          this.ref = btoa('/pane/' + request.session[0]);
          this.reply({type:'files-ready', cwd:this.ref, folders:true});
        }
        if (request.type === 'list') {
          const path = atob(request.ref);
          const parent = path.slice(0, path.lastIndexOf('/')) || '/';
          const recent = Math.floor(Date.now() / 1000) - 2 * 86400;
          this.reply({type:'directory', path, ref:request.ref, parent:btoa(parent)});
          if (path === atob(this.ref)) {
            this.reply({type:'entry', entry:{kind:'folder', name:'target', ref:btoa(path + '/target')}});
            this.reply({type:'entry', entry:{kind:'file', name:'existing.txt', ref:btoa(path + '/existing.txt'), size:7, modified:1000}});
            this.reply({type:'entry', entry:{kind:'file', name:'scan-12.png', ref:btoa(path + '/scan-12.png'), size:100, modified:recent}});
            this.reply({type:'entry', entry:{kind:'file', name:'scan-2.png', ref:btoa(path + '/scan-2.png'), size:200, modified:recent - 3600}});
            this.reply({type:'entry', entry:{kind:'file', name:'.hidden', ref:btoa(path + '/.hidden')}});
          }
          if (path === atob(this.ref) + '/target') {
            this.reply({type:'entry', entry:{kind:'file', name:'nested.txt', ref:btoa(path + '/nested.txt'), size:7}});
            this.reply({type:'entry', entry:{kind:'folder', name:'deep', ref:btoa(path + '/deep')}});
          }
          if (path === atob(this.ref) + '/target/deep') {
            this.reply({type:'entry', entry:{kind:'file', name:'Annual report.pdf', ref:btoa(path + '/Annual report.pdf'), modified:recent}});
          }
          for (const folder of directories.filter(folder => folder.ref === request.ref)) {
            this.reply({type:'entry', entry:{kind:'folder', name:folder.name, ref:btoa(path + '/' + folder.name)}});
          }
          this.reply({type:'done'});
        }
        if (request.type === 'upload') {
          window.uploads.push({session:this.destination, ref:request.ref, name:request.name, bytes:[]});
          this.reply({type:'upload-ready'});
        }
        if (request.type === 'upload-tree') {
          this.tree = {ref:request.ref, name:request.name, entries:[]};
          this.reply({type:'tree-ready'});
        }
        if (request.type === 'tree-entry') {
          const entry = {path:request.path.join('/'), kind:request.kind};
          this.tree.entries.push(entry);
          if (request.kind === 'file' && request.size) {
            this.treeFile = entry;
            entry.bytes = [];
            this.reply({type:'upload-ready'});
          } else this.reply({type:'tree-entry-done'});
        }
        if (request.type === 'tree-finish') {
          directories.push(this.tree);
          window.folderUploads.push(this.tree);
          this.reply({type:'done'});
        }
        if (request.type === 'download') {
          window.downloads.push(request.ref);
          const basename = atob(request.ref).split('/').at(-1);
          const folder = !basename.endsWith('.txt');
          const name = folder ? basename + '.zip' : basename;
          if (folder) this.reply({type:'preparing'});
          const contents = new TextEncoder().encode('payload');
          window.beginDownload = () => {
            this.reply({type:'download', name, size:contents.length});
            this.reply(contents.slice(0, 3).buffer);
          };
          window.finishDownload = () => {
            this.reply(contents.slice(3).buffer);
            this.reply({type:'done'});
          };
        }
        if (request.type === 'desktop') this.reply({type:'desktop-ready', backend:'x11', control:true,
          sources:[{id:'desktop', title:'Full desktop'}]});
        if (request.type === 'desktop-select') this.reply({type:'desktop-selected', source:request.source});
        if (request.type === 'desktop-frame') {
          if (this.sentFrame) {
            this.reply({type:'desktop-unchanged'});
            return;
          }
          this.sentFrame = true;
          const image = atob(document.createElement('canvas').toDataURL('image/jpeg').split(',')[1]);
          const bytes = Uint8Array.from(image, character => character.charCodeAt(0)).buffer;
          this.reply({type:'desktop-frame', bytes:bytes.byteLength});
          this.reply(bytes);
        }
      }
    }
    Object.defineProperty(window, 'TTYTerminalSocket', {configurable:true, get:() => FixtureSocket, set() {}});
  });
  await page.goto(site);
  await page.locator('#endpoint').fill(site + '#tty=v3.' + 'a'.repeat(64) + '.' + 'A'.repeat(43));
  await page.locator('#username').fill('fixture');
  await page.locator('#connect').click();
  const first = page.getByRole('button', {name:'Fork terminal pane 1'});
  await first.click({timeout:8000}).catch(async error => {
    throw new Error(JSON.stringify({errors, connect:await page.locator('#connect-error').textContent(),
      panes:await page.locator('.terminal-panel').count()}), {cause:error});
  });
  const desktop = page.getByRole('button', {name:'Open desktop for terminal pane 2'});
  await desktop.click();
  await page.locator('.desktop-screen').waitFor();
  const terminal = page.locator('.terminal-panel').nth(0);
  const desktopPane = page.locator('.terminal-panel').nth(1);
  const screen = page.locator('.desktop-viewport');
  await openDesktopMenu(desktopPane, 'Desktop controls');
  await desktopPane.getByRole('button', {name:'Viewport mode: Fit'}).click();
  const cover = desktopPane.getByRole('button', {name:'Viewport mode: Cover'});
  assert.equal((await cover.textContent()).trim(), '');
  await cover.locator('.desktop-icon-on').waitFor();
  await cover.click();
  await desktopPane.getByRole('button', {name:'Desktop input: Control'}).click();
  await desktopPane.getByRole('button', {name:'Desktop input: View only'}).locator('.desktop-icon-off').waitFor();
  await desktopPane.getByRole('button', {name:'Desktop input: View only'}).click();
  const drag = (target, type, files = ['drop.txt']) => target.evaluate((element, {type, files}) => {
    const dataTransfer = new DataTransfer();
    if (files) for (const file of files) dataTransfer.items.add(new File(['payload'], file));
    else dataTransfer.setData('text/plain', 'ordinary text');
    const event = new DragEvent(type, {dataTransfer, bubbles:true, cancelable:true});
    element.dispatchEvent(event);
    return event.defaultPrevented;
  }, {type, files});
  assert.equal(await drag(terminal, 'dragover', false), false);
  assert.equal(await page.locator('[data-file-drop]').count(), 0);
  assert.equal(await drag(terminal, 'dragover'), true);
  assert.equal(await terminal.getAttribute('data-file-drop'), '');
  await drag(screen, 'dragenter');
  assert.equal(await terminal.getAttribute('data-file-drop'), null);
  const outlined = page.locator('.terminal-panel[data-file-drop]');
  assert.equal(await outlined.count(), 1);
  assert.equal(await outlined.evaluate(el => getComputedStyle(el, '::after').borderTopWidth), '2px');
  await drag(screen, 'dragleave');
  await outlined.waitFor({state:'detached'});
  await drag(screen, 'dragover');
  await page.evaluate(() => { window.fileConnectionFailures = 3; });
  assert.equal(await drag(screen, 'drop'), true);
  const dialog = page.locator('#files-dialog');
  const rows = dialog.locator('#files-list');
  const menu = dialog.getByRole('menu');
  const transfer = page.locator('#files-transfer');
  const ring = id => page.locator('#tab-' + id + ' ~ .tab-transfer');
  const done = transfer.getByRole('button', {name:'Done', exact:true});
  const upload = dialog.getByRole('button', {name:'Upload to selected directory'});
  const cancel = dialog.getByRole('button', {name:'Cancel'});
  const path = value => dialog.getByText(value, {exact:true}).waitFor();
  const uploads = () => page.evaluate(() => window.uploads);
  await dialog.waitFor();
  await path('/pane/2');
  assert.equal(await page.evaluate(() => window.fileConnectionFailures), 0);
  await dialog.locator('#files-drop-summary').getByText('drop.txt', {exact:true}).waitFor();
  assert(await upload.isEnabled());
  assert(await cancel.isVisible());
  assert.equal(await dialog.getByRole('button', {name:'Upload', exact:true}).count(), 0);
  assert.equal(await dialog.getByRole('button', {name:'Download', exact:true}).count(), 0);
  assert.equal(await dialog.getByText('existing.txt').count(), 0);
  assert.deepEqual(await uploads(), []);
  assert.equal(await outlined.count(), 0);
  await cancel.click();
  await dialog.waitFor({state:'hidden'});
  assert.deepEqual(await uploads(), []);
  assert.equal(filePickers, 0);

  // A cancelled drop must stop its retry loop even while every route is failing.
  await page.evaluate(() => { window.fileConnectionFailures = 1000; });
  await drag(screen, 'drop');
  await dialog.getByText('Reconnecting file access…', {exact:true}).waitFor();
  await cancel.click();
  await dialog.waitFor({state:'hidden'});
  const remainingFailures = await page.evaluate(() => window.fileConnectionFailures);
  await page.waitForTimeout(650);
  assert.equal(await page.evaluate(() => window.fileConnectionFailures), remainingFailures);
  await page.evaluate(() => { window.fileConnectionFailures = 0; });

  const payload = Array.from(new TextEncoder().encode('payload'));
  await page.evaluate(() => { window.holdUpload = true; });
  await drag(screen, 'drop');
  await upload.click();
  await dialog.waitFor({state:'hidden'});
  await page.waitForFunction(() => typeof window.releaseUpload === 'function');
  await transfer.getByText('Waiting for the host to confirm drop.txt…', {exact:true}).waitFor();
  assert.equal(await transfer.getByRole('progressbar').getAttribute('value'), '0');
  await page.mouse.click(4, 4);
  await transfer.waitFor({state:'hidden'});
  assert.match(await ring(2).getAttribute('aria-label'), /Upload progress for session 2/);
  assert.equal(await ring(1).count(), 0);
  assert(await ring(2).evaluate(button => Boolean(button.previousElementSibling?.querySelector('.tab-mode'))));
  await ring(2).click();
  await transfer.getByText('0 B / 7 B', {exact:true}).waitFor();
  await transfer.getByRole('button', {name:'Continue in background'}).click();
  await transfer.waitFor({state:'hidden'});
  await page.evaluate(() => window.releaseUpload());
  await page.getByRole('button', {name:'Upload complete for session 2'}).click();
  await transfer.getByText('Upload complete.', {exact:true}).waitFor();
  await done.click();
  await transfer.waitFor({state:'hidden'});
  assert.deepEqual(await uploads(), [{session:'2'.repeat(32), ref:btoa('/pane/2'), name:'drop.txt', bytes:payload}]);
  assert.equal(filePickers, 0);

  await drag(terminal, 'drop', ['one.txt', 'two.txt']);
  await dialog.getByText('2 files', {exact:true}).waitFor();
  await rows.getByRole('button', {name:'target', exact:true}).click();
  await path('/pane/1/target');
  assert.equal((await uploads()).length, 1);
  await dialog.getByRole('button', {name:'Up', exact:true}).click();
  await path('/pane/1');
  await rows.getByRole('button', {name:'target', exact:true}).click();
  await path('/pane/1/target');
  await dialog.getByRole('button', {name:'New folder', exact:true}).click();
  await dialog.getByRole('textbox', {name:'Folder name'}).fill('destination');
  await dialog.getByRole('button', {name:'Create folder', exact:true}).click();
  await rows.getByRole('button', {name:'destination', exact:true}).click();
  await path('/pane/1/target/destination');
  await upload.click();
  await done.click();
  await transfer.waitFor({state:'hidden'});
  assert.deepEqual((await uploads()).slice(1), ['one.txt', 'two.txt'].map(name => ({
    session:'1'.repeat(32), ref:btoa('/pane/1/target/destination'), name, bytes:payload
  })));
  assert.equal(filePickers, 0);

  const remote = desktopPane.getByRole('button', {name:/Browse files/});
  const target = () => rows.getByRole('button', {name:'target', exact:true});
  await openDesktopMenu(desktopPane, 'Session tools');
  await remote.click();
  await dialog.getByText('existing.txt', {exact:true}).waitFor();
  await target().click({button:'right'});
  await menu.getByRole('menuitem', {name:'Zip and download'}).waitFor();
  assert(await menu.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const dialog = element.closest('dialog').getBoundingClientRect();
    return bounds.top >= dialog.top && bounds.right <= dialog.right && bounds.bottom <= dialog.bottom;
  }));
  const [picker] = await Promise.all([
    page.waitForEvent('filechooser'), menu.getByRole('menuitem', {name:'Upload', exact:true}).click()
  ]);
  await picker.setFiles({name:'picked.txt', mimeType:'text/plain', buffer:Buffer.from('picker')});
  await page.waitForFunction(() => window.uploads.at(-1)?.bytes.length === 6);
  assert.equal((await uploads()).at(-1).ref, btoa('/pane/2/target'));
  assert.equal(filePickers, 1);
  await done.click();
  await transfer.waitFor({state:'hidden'});

  await openDesktopMenu(desktopPane, 'Session tools');
  await remote.click();
  await dialog.getByRole('button', {name:'Expand target', exact:true}).click();
  const nested = dialog.getByRole('button', {name:'nested.txt', exact:true});
  await nested.press('Shift+F10');
  await menu.getByRole('menuitem', {name:'Download', exact:true}).waitFor();
  await page.keyboard.press('Escape');
  await menu.waitFor({state:'hidden'});
  assert(await nested.evaluate(element => element === document.activeElement));
  await path('/pane/2');
  await nested.click({button:'right'});
  const [nestedPicker] = await Promise.all([
    page.waitForEvent('filechooser'), menu.getByRole('menuitem', {name:'Upload to folder'}).click()
  ]);
  await nestedPicker.setFiles({name:'sibling.txt', mimeType:'text/plain', buffer:Buffer.from('sibling')});
  await done.click();
  assert.equal((await uploads()).at(-1).ref, btoa('/pane/2/target'));
  await transfer.waitFor({state:'hidden'});

  await openDesktopMenu(desktopPane, 'Session tools');
  await remote.click();
  await target().click({button:'right'});
  await menu.getByRole('menuitem', {name:'Zip and download', exact:true}).click();
  await transfer.getByText('Preparing ZIP…', {exact:true}).waitFor();
  assert.equal(await transfer.getByRole('progressbar').getAttribute('value'), null);
  await page.evaluate(() => window.beginDownload());
  await transfer.getByText('3 B / 7 B', {exact:true}).waitFor();
  await page.mouse.click(4, 4);
  await transfer.waitFor({state:'hidden'});
  await ring(2).click();
  await transfer.getByText('3 B / 7 B', {exact:true}).waitFor();
  await transfer.getByRole('button', {name:'Continue in background'}).click();
  await transfer.waitFor({state:'hidden'});
  const [saved] = await Promise.all([
    page.waitForEvent('download'), page.evaluate(() => window.finishDownload())
  ]);
  assert.equal(saved.suggestedFilename(), 'target.zip');
  const received = [];
  for await (const bytes of await saved.createReadStream()) received.push(...bytes);
  assert.deepEqual(received, payload);
  await page.getByRole('button', {name:'Download complete for session 2'}).click();
  await transfer.getByRole('link', {name:'Save file'}).waitFor();
  await done.click();
  await transfer.waitFor({state:'hidden'});
  assert.equal(await ring(2).count(), 0);

  async function finishDownload(name) {
    await page.evaluate(() => window.beginDownload());
    const [saved] = await Promise.all([page.waitForEvent('download'), page.evaluate(() => window.finishDownload())]);
    assert.equal(saved.suggestedFilename(), name);
    await done.click();
    await transfer.waitFor({state:'hidden'});
  }

  await openDesktopMenu(desktopPane, 'Session tools');
  await remote.click();
  await dialog.getByRole('button', {name:'existing.txt', exact:true}).click({button:'right'});
  await menu.getByRole('menuitem', {name:'Download', exact:true}).click();
  await finishDownload('existing.txt');

  await openDesktopMenu(desktopPane, 'Session tools');
  await remote.click();
  await target().dblclick();
  await path('/pane/2/target');
  await dialog.getByRole('button', {name:'Download', exact:true}).click();
  await transfer.getByText('Preparing ZIP…', {exact:true}).waitFor();
  await finishDownload('target.zip');
  assert.deepEqual(await page.evaluate(() => window.downloads), [
    btoa('/pane/2/target'), btoa('/pane/2/existing.txt'), btoa('/pane/2/target')
  ]);

  await openDesktopMenu(desktopPane, 'Session tools');
  await remote.click();
  const names = () => rows.locator('.file-title > span:first-child').allTextContents();
  await target().waitFor();
  assert.deepEqual(await names(), ['target', 'existing.txt', 'scan-2.png', 'scan-12.png']);
  const scan = rows.getByRole('button', {name:'scan-12.png', exact:true});
  assert.equal(await scan.locator('use').getAttribute('href'), '#file-type-image');
  await dialog.getByRole('button', {name:'Date modified', exact:true}).click();
  assert.deepEqual(await names(), ['target', 'scan-12.png', 'scan-2.png', 'existing.txt']);
  await dialog.getByRole('button', {name:'Size', exact:true}).click();
  assert.deepEqual(await names(), ['target', 'existing.txt', 'scan-12.png', 'scan-2.png']);
  await dialog.getByRole('button', {name:'Switch to grid view'}).click();
  const options = dialog.getByLabel('View options');
  await options.click();
  const iconSize = dialog.getByLabel('Icon size');
  await iconSize.selectOption('small');
  const small = await scan.locator('svg').evaluate(icon => icon.getBoundingClientRect().width);
  await iconSize.selectOption('extra-large');
  assert(await scan.locator('svg').evaluate(icon => icon.getBoundingClientRect().width) > small);
  await dialog.getByLabel('Show hidden files').check();
  await rows.getByRole('button', {name:'.hidden', exact:true}).waitFor();
  await dialog.getByLabel('Show hidden files').uncheck();
  await options.click();
  await target().click();
  await path('/pane/2');
  await target().dblclick();
  await path('/pane/2/target');
  await dialog.getByRole('button', {name:'Back', exact:true}).click();
  await path('/pane/2');
  await dialog.getByRole('button', {name:'Forward', exact:true}).click();
  await path('/pane/2/target');
  const breadcrumbs = dialog.getByRole('navigation', {name:'Folder path'});
  await breadcrumbs.getByRole('button', {name:'2', exact:true}).click();
  await path('/pane/2');
  await dialog.getByRole('button', {name:'Switch to list view'}).click();
  if (process.env.TTY_FILES_SCREENSHOT) await page.screenshot({path:process.env.TTY_FILES_SCREENSHOT});
  await dialog.getByRole('button', {name:'Search files'}).click();
  const search = dialog.getByRole('search', {name:'Find files'});
  const query = search.getByRole('searchbox', {name:'Search by name'});
  await query.fill('REPORT annual');
  const report = rows.getByRole('button', {name:'Annual report.pdf', exact:true});
  await report.waitFor();
  assert.equal(await report.locator('use').getAttribute('href'), '#file-type-pdf');
  await search.getByLabel('Include subfolders').uncheck();
  await report.waitFor({state:'hidden'});
  await query.clear();
  await search.getByLabel('Type', {exact:true}).selectOption('image');
  assert.deepEqual(await names(), ['scan-12.png', 'scan-2.png']);
  await search.getByLabel('Type', {exact:true}).selectOption('');
  await search.getByLabel('Modified', {exact:true}).selectOption('7');
  assert.deepEqual(await names(), ['scan-12.png', 'scan-2.png']);
  await search.getByLabel('Modified', {exact:true}).selectOption('range');
  await search.getByLabel('Through', {exact:true}).fill('1970-01-02');
  assert.deepEqual(await names(), ['existing.txt']);
  await dialog.getByRole('button', {name:'Close file explorer'}).click();
  await dialog.waitFor({state:'hidden'});
  await openDesktopMenu(desktopPane, 'Session tools');
  await remote.click();
  await options.click();
  assert.equal(await dialog.getByLabel('Sort by').inputValue(), 'size');
  await dialog.getByRole('button', {name:'Close file explorer'}).click();
  await dialog.waitFor({state:'hidden'});

  const folder = await mkdtemp(tmpdir() + '/tty-drop-tree-');
  try {
    await mkdir(folder + '/nested/empty', {recursive:true});
    await writeFile(folder + '/nested/source.txt', 'payload');
    const cdp = await page.context().newCDPSession(page);
    const {x, y} = await terminal.boundingBox();
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await cdp.send('Input.dispatchDragEvent', {type, x:x + 35, y:y + 80,
        data:{items:[], files:[folder], dragOperationsMask:1}});
    }
    await dialog.getByText(folder.split('/').pop(), {exact:true}).waitFor();
    await dialog.getByText('1 file · 3 folders · 7 B', {exact:true}).waitFor();
    await dialog.getByText('source.txt', {exact:true}).waitFor();
    await dialog.getByText('empty/', {exact:true}).waitFor();
    assert.deepEqual(await page.evaluate(() => window.folderUploads), [
      {ref:btoa('/pane/1/target'), name:'destination', entries:[]}
    ]);
    await upload.click();
    await transfer.getByText('source.txt', {exact:true}).waitFor();
    await done.click();
    await transfer.waitFor({state:'hidden'});
    assert.deepEqual(await page.evaluate(() => window.folderUploads.slice(1).map(tree => ({
      ...tree, entries:tree.entries.sort((a, b) => a.path.localeCompare(b.path))
    }))), [{
      ref:btoa('/pane/1'), name:folder.split('/').pop(), entries:[
        {path:'nested', kind:'folder'}, {path:'nested/empty', kind:'folder'},
        {path:'nested/source.txt', kind:'file', bytes:payload}
      ]
    }]);
    assert.equal(filePickers, 2);
  } finally {
    await rm(folder, {recursive:true, force:true});
  }
  const launchPicker = async () => {
    await page.getByRole('button', {name:'Launch agent', exact:true}).click();
    await page.getByLabel('Framework').selectOption('codex');
    await page.getByRole('button', {name:'Choose folder'}).click();
    await dialog.getByRole('button', {name:'target', exact:true}).waitFor();
  };
  const activate = button => touch ? button.tap({position:{x:16,y:16}}) : button.dblclick();
  const showActions = async button => {
    if (!touch) return button.click({button:'right'});
    await button.scrollIntoViewIfNeeded();
    const cdp = await page.context().newCDPSession(page);
    try {
      const {x,y,width,height} = await button.boundingBox();
      await cdp.send('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[{x:x+width/2, y:y+height/2}]});
      await menu.waitFor({timeout:1800});
    } finally {
      await cdp.send('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]});
      await cdp.detach();
    }
  };
  const currentFolder = name => dialog.getByRole('navigation', {name:'Folder path'})
    .getByRole('button', {name, exact:true}).and(dialog.locator('[aria-current="location"]')).waitFor();
  await launchPicker();
  if (touch) {
    // Exercise a compatibility click with the touch pointer known only from pointerdown.
    await target().evaluate(button => button.addEventListener('click', event => {
      Object.defineProperty(event, 'pointerType', {value:undefined});
    }, {capture:true, once:true}));
    const {x,y,width,height} = await target().boundingBox();
    const tap = () => page.touchscreen.tap(x+width/2, y+height/2);
    await tap();
    await tap();
  } else await activate(target());
  await currentFolder('target');
  await activate(rows.getByRole('button', {name:'deep', exact:true}));
  await currentFolder('deep');
  await dialog.getByRole('button', {name:'Close file explorer'}).click();
  await dialog.waitFor({state:'hidden'});

  await launchPicker();
  await dialog.getByRole('button', {name:'Expand target', exact:true}).click();
  const deep = rows.getByRole('button', {name:'deep', exact:true});
  await showActions(deep);
  await menu.getByRole('menuitem', {name:'Open folder', exact:true}).click();
  await currentFolder('deep');
  await dialog.getByRole('button', {name:'Close file explorer'}).click();
  await dialog.waitFor({state:'hidden'});

  await launchPicker();
  await dialog.getByRole('button', {name:'Expand target', exact:true}).click();
  const launchFolder = await deep.getAttribute('title');
  await showActions(deep);
  await menu.getByRole('menuitem', {name:'Launch agent here', exact:true}).click();
  await dialog.waitFor({state:'hidden'});
  await page.waitForFunction(() => window.agentLaunches.length === 1);
  const launch = await page.evaluate(() => window.agentLaunches[0]);
  assert.equal(atob(launch.folder), launchFolder);
  assert.equal(launch.runtimeId, 'codex');
  assert.deepEqual(errors, []);
  console.log('PASS agent folder navigation and launch from ' + (touch ? 'touch hold' : 'right-click') + ' menu.');
  console.log('PASS Chromium file and folder context actions, toolbar ZIP download, nested uploads, and background transfers.');
} finally {
  await browser.close();
}
