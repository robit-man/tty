import {openDesktopMenu} from './desktop-menus-live.mjs';
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

// Run against the enrolled X11 fixture and a dedicated PulseAudio-compatible sink.
const {chromium} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = 'https://tty.pointblankllc.com/';
const link = new URL((await readFile(process.env.TTY_TEST_RELAY_LINK_FILE, 'utf8')).trim());
const browser = await chromium.launch({
  executablePath:process.env.TTY_CHROMIUM,
  args:['--no-sandbox', '--mute-audio', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    '--use-file-for-fake-audio-capture=' + process.env.TTY_TEST_MIC_WAVE]
});

try {
  const page = await browser.newPage();
  if (process.env.TTY_STAGE) {
    await page.route(site, route => route.fulfill({path:process.env.TTY_STAGE, contentType:'text/html'}));
  }
  await page.routeWebSocket('wss://*.trycloudflare.com/ws/desktop', socket => socket.close());
  await page.addInitScript(() => {
    window.desktopPlaybackPeak = 0;
    const connections = [];
    window.WebSocket = class extends window.WebSocket {
      constructor(url, protocols) {
        super(url, protocols);
        if (new URL(url).pathname.startsWith('/v1/terminal/')) connections.push(this);
      }
    };
    window.disconnectTerminalForTest = () => {
      const original = connections.find(socket => socket.readyState === WebSocket.OPEN);
      if (!original) throw new Error('No TTY Relay terminal connection');
      original.close();
    };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.buffer?.sampleRate === 24000 && this.buffer.numberOfChannels === 2) {
        for (const value of this.buffer.getChannelData(0)) {
          window.desktopPlaybackPeak = Math.max(window.desktopPlaybackPeak, Math.abs(value));
        }
      }
      return start.apply(this, args);
    };
  });
  page.on('pageerror', error => console.error('Browser error:', error.message));
  const panel = page.locator('.terminal-panel[data-active="true"]');
  const label = panel.locator('.desktop-source-label');
  const open = async () => {
    await page.getByRole('button', {name:/Open desktop for terminal pane/}).click();
    await panel.locator('.desktop-screen').waitFor({timeout:17000}).catch(async error => {
      throw new Error('Desktop did not paint: ' + await panel.locator('.desktop-status').textContent(), {cause:error});
    });
  };
  const shut = async () => {
    await openDesktopMenu(panel, 'Session tools');
    await page.getByRole('button', {name:/Return to terminal pane/}).click();
  };
  async function connect() {
    await page.locator('#endpoint').fill(link.href);
    await page.locator('#username').fill('roko');
    await page.locator('#connect').click();
    await page.getByText('TTY_RELAY_SSH_READY', {exact:true}).waitFor();
  }
  await page.goto(site);
  await connect();
  await open();
  await openDesktopMenu(panel, 'Desktop controls');
  await panel.locator('.desktop-source').click();
  await panel.getByRole('button', {name:'Blue application', exact:true}).click();
  await panel.locator('.desktop-screen').waitFor();
  assert.equal(await label.textContent(), 'Blue application');
  await shut();
  await open();
  assert.equal(await label.textContent(), 'Blue application');
  await page.evaluate(() => window.disconnectTerminalForTest());
  await page.waitForFunction(() => {
    const display = document.querySelector('.desktop-screen');
    return document.querySelector('#announcement').textContent.includes('reconnected') &&
      display && !display.hidden && document.querySelector('.desktop-source-label').textContent === 'Blue application';
  });
  await page.reload();
  await connect();
  await open();
  assert.equal(await label.textContent(), 'Blue application');
  assert.equal(await panel.locator('.desktop-screen').evaluate(screen => screen.width), 450);
  console.log('PASS Chromium restored the selected X11 window after reopening, reconnecting and reloading.');

  await openDesktopMenu(panel, 'Desktop controls');
  const playback = panel.getByRole('button', {name:'Remote audio'});
  const microphone = panel.getByRole('button', {name:'Share microphone'});
  assert.equal(await playback.getAttribute('aria-pressed'), 'false');
  assert.equal(await microphone.getAttribute('aria-pressed'), 'false');
  await openDesktopMenu(panel, 'Desktop controls');
  await playback.click();
  const tone = Buffer.alloc(24000 * 4 * 2);
  for (let sample = 0; sample < tone.length / 4; sample++) {
    const value = Math.round(Math.sin(2 * Math.PI * 440 * sample / 24000) * 14000);
    tone.writeInt16LE(value, sample * 4);
    tone.writeInt16LE(value, sample * 4 + 2);
  }
  const output = spawn('pacat', ['--playback', '--raw', '--format=s16le', '--rate=24000', '--channels=2',
    '--device=' + process.env.TTY_TEST_AUDIO_SINK], {stdio:['pipe','ignore','inherit']});
  output.stdin.end(tone);
  try {
    await page.waitForFunction(() => window.desktopPlaybackPeak > .15);
  } finally {
    output.kill();
  }
  await openDesktopMenu(panel, 'Desktop controls');
  await playback.click();
  console.log('PASS remote PulseAudio samples reached the browser Web Audio output.');

  const sources = () => execFileSync('pactl', ['list','short','sources'], {encoding:'utf8'})
    .split('\n').map(line => line.split('\t')[1]).filter(name => name?.startsWith('tty_mic_'));
  const initial = new Set(sources());
  const defaultInput = () => execFileSync('pactl', ['get-default-source'], {encoding:'utf8'});
  const originalInput = defaultInput();
  await openDesktopMenu(panel, 'Desktop controls');
  await microphone.click();
  await panel.getByText('Select TTY Microphone on the remote desktop.', {exact:true}).waitFor();
  const added = sources().filter(name => !initial.has(name));
  const source = added.find(name => !name.endsWith('.monitor')) ?? added[0];
  assert(source, 'The host did not create a virtual microphone');
  assert.equal(defaultInput(), originalInput);
  const recorder = spawn('parec', ['--raw','--format=s16le','--rate=24000','--channels=1','--device=' + source]);
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('No browser microphone samples reached the host')), 10000);
      recorder.once('error', reject);
      recorder.stdout.on('data', bytes => {
        for (let offset = 0; offset + 1 < bytes.length; offset += 2) {
          if (Math.abs(bytes.readInt16LE(offset)) > 1000) {
            clearTimeout(timeout);
            resolve();
            break;
          }
        }
      });
    });
  } finally {
    recorder.kill();
  }
  await shut();
  for (let attempt = 0; attempt < 30 && sources().some(name => !initial.has(name)); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.deepEqual(sources().filter(name => !initial.has(name)), []);
  await open();
  assert.equal(await microphone.getAttribute('aria-pressed'), 'false');
  console.log('PASS Chromium microphone samples reached the host virtual microphone, and closing the desktop removed it.');
} finally {
  await browser.close();
}
