import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

const {chromium} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM, args:['--no-sandbox']});
try {
  const page = await browser.newPage({viewport:{width:1280, height:800}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  if (!process.env.TTY_LIVE) await page.route(site, route => route.fulfill({path:resolve('index.html'), contentType:'text/html'}));
  await page.addInitScript(() => {
    const size = 256 * 1024;
    const transfer = window.bulkFixture = {chunks:new Map(), opens:[], acks:[], failed:false, committed:false};
    class FixtureSocket {
      readyState = WebSocket.CONNECTING;
      constructor(host, _token, _desktop, avoid, _hostOnly, independent, preference) {
        this.carrier = host.endsWith('.trycloudflare.com') ? 'Cloudflare Tunnel' :
          preference?.startsWith('bulk') && (independent || avoid === 'NATS' && preference === 'bulk-retry') ? 'MQTT' : 'NATS';
        this.route = this.carrier;
        queueMicrotask(() => { this.readyState = WebSocket.OPEN; this.onopen?.(); });
      }
      reply(message) {
        setTimeout(() => {
          if (this.readyState === WebSocket.OPEN) this.onmessage?.({data:JSON.stringify(message)});
        }, 3);
      }
      close() {
        if (this.readyState === WebSocket.CLOSED) return;
        this.readyState = WebSocket.CLOSED;
        queueMicrotask(() => this.onclose?.({}));
      }
      send(data) {
        if (this.readyState !== WebSocket.OPEN) return;
        if (typeof data !== 'string') {
          const chunk = this.chunk;
          if (!chunk) throw Error('Payload without upload chunk');
          chunk.data.set(data, chunk.offset);
          chunk.offset += data.byteLength;
          if (chunk.offset !== chunk.data.length) return;
          transfer.chunks.set(chunk.index, chunk.data);
          transfer.acks.push({index:chunk.index, carrier:this.carrier});
          this.chunk = null;
          if (this.carrier === 'NATS' && !transfer.failed) {
            transfer.failed = true;
            this.close(); // Lose one acknowledgement after the host saved the chunk.
          } else this.reply({type:'upload-chunk-done', index:chunk.index});
          return;
        }
        const request = JSON.parse(data);
        if (request.type === 'hello') this.reply({type:'ready', v:1, session:'a'.repeat(32), resume:'A'.repeat(43), files:true});
        if (request.type === 'ping') this.reply({type:'pong', in:0});
        if (request.type === 'files') this.reply({type:'files-ready', cwd:btoa('/tmp'), folders:true, uploadChunks:size, maxUpload:2 ** 36});
        if (request.type === 'list') {
          this.reply({type:'directory', path:'/tmp', ref:btoa('/tmp'), parent:btoa('/')});
          this.reply({type:'done'});
        }
        if (request.type === 'files-upgrade') this.reply({type:'files-offer', host:'fixture.trycloudflare.com', key:'B'.repeat(43)});
        if (request.type === 'upload-open') {
          if (transfer.id && transfer.id !== request.transfer) throw Error('Upload ID changed during retry');
          transfer.id = request.transfer;
          transfer.size = request.size;
          transfer.opens.push(this.carrier);
          const bitmap = new Uint8Array(Math.ceil(request.size / size / 8));
          for (const index of transfer.chunks.keys()) bitmap[index >> 3] |= 1 << (index & 7);
          this.reply({type:'upload-opened', chunk:size, bitmap:btoa(String.fromCharCode(...bitmap)), committed:transfer.committed});
        }
        if (request.type === 'upload-chunk') this.chunk = {index:request.index, offset:0,
          data:new Uint8Array(Math.min(size, transfer.size - request.index * size))};
        if (request.type === 'upload-finish') {
          if (transfer.chunks.size !== Math.ceil(transfer.size / size)) throw Error('Commit before every chunk arrived');
          transfer.committed = true;
          this.reply({type:'upload-committed'});
        }
      }
    }
    Object.defineProperty(window, 'TTYTerminalSocket', {get:() => FixtureSocket, set() {}});
  });
  const bytes = 8 * 1024 * 1024 + 19;
  await page.goto(site);
  await page.locator('#endpoint').fill('a'.repeat(64));
  await page.locator('#username').fill('fixture');
  await page.locator('#connect').click();
  await page.locator('#connect-dialog').waitFor({state:'hidden'});
  await page.locator('.terminal-content').evaluate((element, bytes) => {
    const data = new Uint8Array(bytes);
    for (let index = 0; index < data.length; index++) data[index] = index % 251;
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([data], 'parallel.bin'));
    element.dispatchEvent(new DragEvent('drop', {dataTransfer, bubbles:true, cancelable:true}));
  }, bytes);
  await page.getByRole('button', {name:'Upload to selected directory'}).click();
  await page.getByText('Upload complete.', {exact:true}).waitFor({timeout:20000});
  const result = await page.evaluate(bytes => {
    const fixture = window.bulkFixture;
    let valid = true;
    for (const [index, chunk] of fixture.chunks) {
      if (!chunk.every((byte, offset) => byte === (index * 256 * 1024 + offset) % 251)) valid = false;
    }
    return {valid, size:[...fixture.chunks.values()].reduce((n, chunk) => n + chunk.length, 0),
      failed:fixture.failed, committed:fixture.committed, carriers:[...new Set(fixture.acks.map(ack => ack.carrier))]};
  }, bytes);
  assert.equal(result.valid, true);
  assert.equal(result.size, bytes);
  assert.equal(result.failed, true);
  assert.equal(result.committed, true);
  assert(result.carriers.includes('NATS') && result.carriers.includes('MQTT') && result.carriers.includes('Cloudflare Tunnel'));
  assert.deepEqual(errors, []);
  console.log('PASS chunk upload survives a lost acknowledgement and reassembles exact bytes across three carriers');
} finally { await browser.close(); }
