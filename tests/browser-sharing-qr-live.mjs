import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const {chromium, webkit, devices} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const chromiumArgs = ['--no-sandbox'];
if (process.env.TTY_CERT_SPKI) chromiumArgs.push('--ignore-certificate-errors-spki-list=' + process.env.TTY_CERT_SPKI);
const browser = process.env.TTY_WEBKIT
  ? await webkit.launch({executablePath:process.env.TTY_WEBKIT})
  : await chromium.launch({executablePath:process.env.TTY_CHROMIUM, args:chromiumArgs});
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const marker = 'TTY_QR_SHARED_SCREEN';
const mobile = Boolean(process.env.TTY_TEST_MOBILE);

async function openPage() {
  const context = await browser.newContext(mobile ? devices['iPhone 15'] : {});
  await context.addInitScript(() => {
    window.cameraRequests = 0;
    window.torchCapability = true;
    window.torchRequests = [];
    const image = document.createElement('canvas');
    image.width = 800;
    image.height = 480;
    const context = image.getContext('2d');
    context.fillStyle = '#a0a0a0';
    context.fillRect(0, 0, 800, 480);
    Object.defineProperty(navigator, 'mediaDevices', {value:{getUserMedia:async () => {
      window.cameraRequests++;
      const stream = image.captureStream(30);
      window.cameraTrack = stream.getVideoTracks()[0];
      window.cameraTrack.getCapabilities = () => ({torch:window.torchCapability});
      window.cameraTrack.getConstraints = () => ({width:{ideal:960}});
      window.cameraTrack.applyConstraints = async constraints => { window.torchRequests.push(constraints); };
      return stream;
    }}});
    window.refreshCameraFrame = () => {
      window.cameraTrack.requestFrame?.();
      context.fillRect(0, 0, 800, 480);
    };
    window.showCameraQR = async (src, invert) => {
      const qr = new Image();
      qr.src = src;
      await qr.decode();
      context.fillRect(0, 0, 800, 480);
      context.save();
      context.imageSmoothingEnabled = false;
      context.filter = invert ? 'invert(1)' : 'none';
      context.drawImage(qr, 240, 80, 320, 320);
      context.restore();
      window.cameraTrack.requestFrame?.();
    };
    class TerminalFixture {
      readyState = WebSocket.CONNECTING;
      constructor() {
        queueMicrotask(() => {
          this.readyState = WebSocket.OPEN;
          this.onopen?.();
        });
      }
      send(data) {
        if (typeof data !== 'string') return;
        const request = JSON.parse(data);
        if (request.type === 'hello') queueMicrotask(() => {
          this.onmessage?.({data:JSON.stringify({type:'ready', v:1, session:'A'.repeat(32), resume:'A'.repeat(43)})});
          this.onmessage?.({data:new TextEncoder().encode('TTY_QR_SHARED_SCREEN\r\n').buffer});
        });
        if (request.type === 'ping') queueMicrotask(() => this.onmessage?.({data:'{"type":"pong","in":0}'}));
      }
      close() { this.readyState = WebSocket.CLOSED; }
    }
    Object.defineProperty(window, 'TTYTerminalSocket', {get:() => TerminalFixture, set() {}});
  });
  const page = await context.newPage();
  if (!process.env.TTY_LIVE) {
    await page.route(site, route => route.fulfill({path:resolve('index.html'), contentType:'text/html'}));
  }
  await page.goto(site);
  return page;
}

async function enterPIN(page, pin) {
  for (const [index, letter] of [...pin].entries()) await page.locator('.share-pin-cell').nth(index).fill(letter);
}

async function scan(page, src, invert, target = 'share') {
  const view = page.locator('#' + target + '-camera');
  const start = target === 'share' ? 'Start camera' : 'Scan QR';
  await page.getByRole('button', {name:start, exact:true}).click();
  await view.waitFor();
  await page.evaluate(() => window.refreshCameraFrame());
  const bounds = await view.boundingBox();
  assert(Math.abs(bounds.width - bounds.height) < 1);
  const flash = view.getByRole('button', {name:'Camera flash'});
  await flash.waitFor({timeout:11000});
  assert.equal(await flash.getAttribute('aria-pressed'), 'false');
  for (const enabled of [true, false, true]) {
    await flash.click();
    await view.getByRole('button', {name:'Camera flash', pressed:enabled}).waitFor();
    assert.deepEqual(await page.evaluate(() => window.torchRequests.at(-1)),
      {width:{ideal:960}, advanced:[{torch:enabled}]});
  }
  await page.evaluate(([src, invert]) => window.showCameraQR(src, invert), [src, invert]);
  const detected = page.locator('#' + target + '-camera[data-detected]');
  await detected.waitFor({timeout:8000});
  assert(await detected.locator('canvas').evaluate(canvas => {
    const context = canvas.getContext('2d');
    const outside = context.getImageData(2, 2, 1, 1).data[0];
    return canvas.width === canvas.height && outside < 100;
  }));
  await page.waitForFunction(() => window.cameraTrack.readyState === 'ended');
  assert.equal(await flash.isVisible(), false);
  await view.waitFor({state:'hidden'});
}

async function qrFrom(page) {
  await page.locator('#share-qr').waitFor({timeout:12000});
  return {src:await page.locator('#share-qr').getAttribute('src'), pin:await page.locator('#share-pin').textContent()};
}

try {
  const receiver = await openPage();
  await receiver.getByRole('button', {name:'Join share', exact:true}).click();
  await receiver.getByRole('tab', {name:'Scan QR', selected:true}).waitFor();
  assert.equal(await receiver.evaluate(() => window.cameraRequests), 0);
  await receiver.getByRole('tab', {name:'Show QR'}).click();
  await receiver.getByRole('button', {name:'Receive a terminal'}).click();
  const receive = await qrFrom(receiver);
  assert.equal(await receiver.evaluate(() => window.cameraRequests), 0);

  const owner = await openPage();
  await owner.locator('#endpoint').fill(site + '#tty=v3.' + 'a'.repeat(64) + '.' + 'A'.repeat(43));
  await owner.locator('#username').fill('owner');
  await owner.locator('#connect').click();
  await owner.getByText(marker, {exact:true}).waitFor();
  await owner.getByRole('button', {name:/Terminal sharing for pane/}).click();
  await owner.getByRole('tab', {name:'Scan QR'}).click();
  assert.equal(await owner.evaluate(() => window.cameraRequests), 0);
  await owner.evaluate(() => { window.torchCapability = false; });
  await owner.getByRole('button', {name:'Start camera'}).click();
  await owner.locator('#share-camera').waitFor();
  assert.equal(await owner.locator('#share-camera .qr-torch').isVisible(), false);
  await owner.getByRole('tab', {name:'Show QR'}).click();
  await owner.waitForFunction(() => window.cameraTrack.readyState === 'ended');
  await owner.getByRole('tab', {name:'Scan QR'}).click();
  assert.equal(await owner.evaluate(() => window.cameraRequests), 1);
  await owner.evaluate(() => { window.torchCapability = [false, true]; });
  await scan(owner, receive.src, true);
  assert.equal(await owner.locator('#share-mode').inputValue(), 'give');
  assert.equal(await owner.getByRole('button', {name:'Verify PIN and offer terminal'}).isDisabled(), true);
  assert.equal(await receiver.locator('#share-approval').isVisible(), false);
  await enterPIN(owner, receive.pin);
  await owner.getByRole('button', {name:'Verify PIN and offer terminal'}).click();
  await receiver.getByRole('button', {name:'Accept terminal'}).click();
  await receiver.getByText(marker, {exact:true}).waitFor();
  console.log('PASS scanned an inverted receive QR, verified PIN and approval, and shared the scanner’s terminal.');

  await owner.getByRole('button', {name:'Invite to my terminal'}).click();
  const offer = await qrFrom(owner);
  const guest = await openPage();
  await guest.getByRole('button', {name:'Join share', exact:true}).click();
  await scan(guest, offer.src, false);
  assert.equal(await guest.locator('#share-mode').inputValue(), 'request');
  await enterPIN(guest, offer.pin);
  await guest.getByRole('button', {name:'Verify PIN', exact:true}).click();
  await owner.locator('#share-approval-permissions').getByRole('button', {name:'Write', pressed:false}).click();
  await owner.getByRole('button', {name:'Approve and share'}).click();
  await guest.getByText(marker, {exact:true}).waitFor();
  const guestInput = guest.locator('[data-guest=true] .xterm-helper-textarea');
  assert.equal(await guestInput.isEditable(), true);
  await guest.locator('#share-dialog').waitFor({state:'hidden'});
  await guest.locator('#session-status').click();
  const detail = guest.locator('#connection-menu .stats-session-detail');
  assert.match(await detail.textContent(), / · NATS$/);
  await owner.locator('#share-peers').getByRole('button', {name:/End sharing with peer/}).last().click();
  await guest.getByText('Terminal sharing ended.', {exact:true}).waitFor();
  assert.equal(await guestInput.isEditable(), false);
  assert.doesNotMatch(await detail.textContent(), / · NATS$/);
  console.log('PASS scanned an invite, shared the terminal, and revoked guest input.');

  const connect = await openPage();
  const key = 'b'.repeat(64);
  const relayQR = await connect.evaluate(key => {
    const qr = qrcodegen.QrCode.encodeText(key, qrcodegen.QrCode.Ecc.MEDIUM);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = (qr.size + 8) * 8;
    const drawing = canvas.getContext('2d');
    drawing.fillStyle = '#fff';
    drawing.fillRect(0, 0, canvas.width, canvas.height);
    drawing.fillStyle = '#000';
    for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) {
      if (qr.getModule(x, y)) drawing.fillRect((x + 4) * 8, (y + 4) * 8, 8, 8);
    }
    return canvas.toDataURL();
  }, key);
  await scan(connect, relayQR, true, 'connect');
  assert.equal(await connect.locator('#endpoint').inputValue(), key);
  assert.equal(await connect.locator('#connect-dialog').isVisible(), true);
  console.log('PASS both QR camera previews toggle the torch and release the stream after detection.');
} finally {
  await browser.close();
}
