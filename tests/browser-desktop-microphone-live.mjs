import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {openDesktopMenu} from './desktop-menus-live.mjs';

const {chromium} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM, args:[
  '--no-sandbox', '--mute-audio', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'
]});
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  if (!process.env.TTY_LIVE) await page.route(site, route => route.fulfill({path:resolve('index.html'), contentType:'text/html'}));
  await page.addInitScript(() => {
    const session = 'a'.repeat(32), resume = 'B'.repeat(43);
    const fixture = window.micFixture = {peers:[], streams:[]};
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async options => {
      const stream = await getUserMedia(options);
      fixture.streams.push(stream);
      return stream;
    };
    const screen = document.createElement('canvas');
    screen.width = screen.height = 64;
    const image = Uint8Array.from(atob(screen.toDataURL('image/jpeg').split(',')[1]), char => char.charCodeAt(0)).buffer;
    class FixtureSocket {
      readyState = WebSocket.CONNECTING;
      route = 'TTY Relay';
      queue = Promise.resolve();
      audioRequests = [];
      packets = 0;
      packetsBeforeAck = 0;
      acknowledge = () => this.reply({type:'desktop-audio-status', direction:'microphone', enabled:this.acknowledged = true});
      ready = () => this.reply({type:'desktop-ready', backend:'x11', control:true, microphone:true,
        sources:[{id:'desktop', title:'Full desktop'}]});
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
        if (this.readyState === WebSocket.CLOSED) return;
        this.readyState = WebSocket.CLOSED;
        queueMicrotask(() => this.onclose?.({}));
      }
      send(payload) {
        if (typeof payload !== 'string') return;
        const message = JSON.parse(payload);
        if (message.type === 'hello') {
          fixture.terminal = this;
          this.reply({type:'ready', v:1, session, resume, desktop:true});
          this.reply(new TextEncoder().encode('Microphone fixture ready\r\n').buffer);
        } else if (message.type === 'resume') {
          fixture.terminal = this;
          this.reply({type:'resumed', v:1, offset:0, in:0, desktop:true});
        } else if (message.type === 'desktop') {
          fixture.peers.push(this);
          if (!fixture.holdReady) this.ready();
        } else if (message.type === 'desktop-select') {
          this.reply({type:'desktop-selected', source:message.source});
        } else if (message.type === 'desktop-frame' && !this.painted) {
          this.painted = true;
          this.reply({type:'desktop-frame', bytes:image.byteLength});
          this.reply(image);
        } else if (message.type === 'desktop-frame') {
          this.reply({type:'desktop-unchanged'});
        } else if (message.type === 'desktop-audio' && message.direction === 'microphone') {
          this.audioRequests.push(message.enabled);
          if (!message.enabled) this.acknowledged = false;
        } else if (message.type === 'desktop-mic' && atob(message.data).length === 960) {
          this.packets++;
          if (!this.acknowledged) this.packetsBeforeAck++;
        } else if (message.type === 'ping') {
          this.reply({type:'pong', in:0});
        }
      }
    }
    Object.defineProperty(window, 'TTYTerminalSocket', {get:() => FixtureSocket, set() {}});
  });
  await page.goto(site);
  const link = new URL(site);
  link.hash = 'tty=v3.' + 'a'.repeat(64) + '.' + 'A'.repeat(43);
  await page.locator('#endpoint').fill(link.href);
  await page.locator('#username').fill('fixture');
  await page.locator('#connect').click();
  await page.getByText('Microphone fixture ready', {exact:true}).waitFor();
  await page.locator('#connect-dialog').waitFor({state:'hidden'});
  const panel = page.locator('.terminal-panel[data-active="true"]');
  const open = async () => {
    await panel.getByRole('button', {name:/Open desktop for terminal pane/}).click();
    await panel.locator('.desktop-screen').waitFor();
    await openDesktopMenu(panel, 'Desktop controls');
  };
  const mic = panel.locator('.desktop-microphone');
  const requestOn = index => page.waitForFunction(index => window.micFixture.peers[index]?.audioRequests.includes(true), index);
  const receiveSamples = async index => {
    await page.evaluate(index => window.micFixture.peers[index].acknowledge(), index);
    await page.waitForFunction(index => window.micFixture.peers[index]?.packets >= 3, index);
  };
  const drop = async (index, terminal = false) => {
    await page.evaluate(({index, terminal}) => {
      const fixture = window.micFixture;
      fixture.holdReady = true;
      (terminal ? fixture.terminal : fixture.peers[index]).close();
    }, {index, terminal});
    await page.waitForFunction(index => window.micFixture.peers.length > index + 1, index);
  };
  const ready = index => page.evaluate(index => window.micFixture.peers[index].ready(), index);
  const trackState = () => page.evaluate(() => window.micFixture.streams.map(stream =>
    stream.getAudioTracks().map(track => [track.readyState, track.enabled])));
  await open();
  await mic.click();
  await requestOn(0);
  await receiveSamples(0);

  await drop(0);
  assert.equal(await mic.getAttribute('aria-pressed'), 'true');
  assert.equal(await mic.isVisible(), true);
  assert.deepEqual(await trackState(), [[['live', false]]]);
  await ready(1);
  await requestOn(1);
  await receiveSamples(1);
  assert.deepEqual(await trackState(), [[['live', true]]]);

  await drop(1, true);
  await ready(2);
  await requestOn(2);
  await receiveSamples(2);
  assert.equal(await mic.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await trackState(), [[['live', true]]]);
  assert.deepEqual(await page.evaluate(() => window.micFixture.peers.map(peer => peer.packetsBeforeAck)), [0, 0, 0]);
  console.log('PASS microphone samples resumed after desktop transport and SSH reconnects with one capture');

  await drop(2);
  await mic.click();
  assert.equal(await mic.getAttribute('aria-pressed'), 'false');
  assert.equal((await trackState())[0][0][0], 'ended');
  await ready(3);
  await panel.locator('.desktop-screen').waitFor();
  assert.deepEqual(await page.evaluate(() => window.micFixture.peers[3].audioRequests), []);

  await mic.click();
  await requestOn(3);
  await receiveSamples(3);
  await openDesktopMenu(panel, 'Session tools');
  await panel.getByRole('button', {name:/Return to terminal pane/}).click();
  assert.equal((await trackState())[1][0][0], 'ended');
  await page.evaluate(() => { window.micFixture.holdReady = false; });
  await open();
  assert.equal(await mic.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(await page.evaluate(() => window.micFixture.peers[4].audioRequests), []);
  assert.deepEqual(errors, []);
  console.log('PASS muting during reconnect and closing a desktop release the microphone');
} finally {
  await browser.close();
}
