import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

if (!process.env.ESP_TTY_KEY_FILE) throw new Error('Set ESP_TTY_KEY_FILE for the attached test node.');
const client = new Client({name:'esp-gpio-live-test', version:'1.0.0'});
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('ESP_TTY_')));
const transport = new StdioClientTransport({
  command:process.execPath, args:[fileURLToPath(new URL('../scripts/esp-mcp.mjs', import.meta.url))], env, stderr:'inherit'
});
async function call(tool, args = {}, errorPattern) {
  const result = await client.callTool({name:'esp_gpio_' + tool, arguments:args});
  if (errorPattern) {
    assert.equal(result.isError, true);
    assert.match(result.structuredContent.error, errorPattern);
  } else assert.ok(!result.isError, result.structuredContent?.error ?? JSON.stringify(result.content));
  return result.structuredContent;
}
async function restore(pin, settings) {
  const {mode, level, label} = settings;
  await call('mode',{pin, mode, ...(level === undefined ? {} : {value:level})});
  await call('label',{pin,label});
}
const profile = 'mcp-' + randomBytes(4).toString('hex');
let led, analog, saved = false, browser;
try {
  await client.connect(transport);
  assert.equal((await client.listTools()).tools.length,13);
  const {pins,board,chip} = await call('list');
  assert.equal(board,'XIAO_ESP32C6');
  assert.equal(chip,'ESP32-C6');
  assert.deepEqual(pins.map(({gpio}) => gpio),[0,1,2,21,22,23,16,17,19,20,18,15]);
  await call('read',{pin:'GPIO12'},/Unknown pin/);
  led = pins.find(({pin}) => pin === 'LED');
  analog = pins.find(({pin}) => pin === 'D0');
  await call('mode',{pin:'D0',mode:'analog'});
  const reading = (await call('read',{pin:'D0'})).value;
  assert.ok(Number.isInteger(reading) && reading >= 0 && reading <= 4095, 'Expected a real ADC reading');
  await call('mode',{pin:'LED',mode:'out',value:1});
  await call('label',{pin:'LED',label:'MCP live test'});
  assert.equal((await call('write',{pin:'LED',value:0})).value,0);
  assert.equal((await call('write',{pin:'LED',value:1})).value,1);
  assert.ok((await call('profile_save',{name:profile})).profiles.includes(profile));
  saved = true;
  await call('label',{pin:'LED',label:'changed'});
  await call('profile_use',{name:profile});
  assert.equal((await call('read',{pin:'LED'})).label,'MCP live test');
  const series = await call('watch',{pin:'LED',samples:3,intervalMs:350});
  assert.deepEqual(series.readings.map(({sample}) => sample.value),[1,1,1]);
  assert.ok(series.readings.at(-1).elapsedMs >= 700);
  await call('write',{pin:'LED',value:127},/Use level 0 or 1/);
  await call('mode',{pin:'LED',mode:'pwm',value:64});
  for (const level of [0,127,255]) {
    assert.equal((await call('write',{pin:'LED',value:level})).level,level);
    await delay(20);
    assert.equal((await call('read',{pin:'LED'})).value,level);
  }
  assert.equal((await call('osc',{pin:'LED',waveform:'square',frequencyHz:700,value:127})).frequencyHz,700);
  await call('osc',{pin:'LED',waveform:'sine',frequencyHz:101},/1-100 Hz/);
  for (const waveform of ['sine','triangle','saw']) {
    const configured = await call('osc',{pin:'LED',waveform,frequencyHz:7,value:192});
    assert.equal(configured.waveform,waveform);
    assert.equal(configured.frequencyHz,7);
    assert.equal(configured.level,192);
  }
  const waveSamples = await call('watch',{pin:'LED',samples:5,intervalMs:253});
  assert.ok(new Set(waveSamples.readings.map(({sample}) => sample.duty)).size > 1,
    'Expected the hardware PWM duty to vary for a saw wave.');
  await call('profile_save',{name:profile});
  await call('mode',{pin:'LED',mode:'out',value:1});
  await call('profile_use',{name:profile});
  const restored = await call('read',{pin:'LED'});
  assert.equal(restored.waveform,'saw');
  assert.equal(restored.frequencyHz,7);
  assert.equal(restored.level,192);
  await call('mode',{pin:'LED',mode:'out',value:1});
  console.log('PASS physical XIAO GPIO enumeration, reserved pins, ADC, output readback, labels, profiles, and MCP sampling');
  console.log('PASS LEDC duty readback, oscillator waveforms, changing hardware duty, and saved frequency and waveform');

  if (process.env.TTY_PLAYWRIGHT) {
    const {chromium} = await import(process.env.TTY_PLAYWRIGHT);
    browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM});
    const page = await browser.newPage();
    await page.goto(process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/');
    await page.locator('#endpoint').fill((await readFile(env.ESP_TTY_KEY_FILE,'utf8')).trim());
    await page.locator('#username').fill('gpio-test');
    await page.locator('#connect').click();
    const current = page.locator('.xterm-rows');
    const command = async input => {
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText(input);
      await page.keyboard.press('Enter');
    };
    if (env.ESP_TTY_PASSWORD_FILE) {
      await current.getByText(/Room password:/).waitFor({timeout:27000});
      await command((await readFile(env.ESP_TTY_PASSWORD_FILE,'utf8')).replace(/\r?\n$/,''));
    }
    await current.getByText(/ESP-TTY.*gpio watch/).waitFor({timeout:27000});
    await command('help');
    await current.getByText(/gpio profile list/).waitFor({timeout:10000});
    await current.getByText(/XIAO_ESP32C6.*ESP32-C6/).waitFor({timeout:10000});
    await current.getByText(/\+---USB-C---\+/).waitFor({timeout:10000});
    await command('clear');
    await current.getByText(/gpio profile list/).waitFor({state:'hidden',timeout:10000});
    await command('gpio watch 500');
    await current.getByText(/GPIO live/).waitFor({timeout:10000});
    await current.getByText(/LED\s+15\s+out\s+1\s+MCP live test/).waitFor({timeout:10000});
    await call('write',{pin:'LED',value:0});
    await current.getByText(/LED\s+15\s+out\s+0\s+MCP live test/).waitFor({timeout:10000});
    await page.keyboard.press('Control+c');
    await current.getByText(/GPIO live/).waitFor({state:'hidden',timeout:10000});
    await command('gpio read LED');
    await current.getByText(/LED \(GPIO15\).*out.*0.*MCP live test/).waitFor({timeout:10000});
    await command('pinmap');
    await current.getByText(/D0 \/ GPIO0 ADC.*5V/).waitFor({timeout:10000});
    const columns = await current.evaluate(rows => [...rows.children].map(row => row.textContent)
      .filter(line => /\+---USB-C---\+|o\||\+-----------\+/.test(line))
      .map(line => Math.max(line.indexOf('+'),line.indexOf('|'))));
    assert.ok(columns.length >= 9 && columns.every(column => column === columns[0]), 'Pin map borders must align');
    await command('pinmap --live');
    await current.getByText(/Pinmap live/).waitFor({timeout:10000});
    await call('osc',{pin:'LED',waveform:'triangle',frequencyHz:9,value:128});
    await current.getByText(/LED \/ GPIO15 triangle 128 9Hz/).waitFor({timeout:10000});
    await page.keyboard.press('Control+c');
    await current.getByText(/Pinmap live/).waitFor({state:'hidden',timeout:10000});
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    await current.getByText(/Pinmap live/).waitFor({timeout:10000});
    await page.keyboard.press('Control+c');
    await page.keyboard.insertText('pindraft');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.insertText('!');
    await current.getByText(/^> pindraf!t$/).waitFor({timeout:10000});
    await page.keyboard.press('Control+c');
    await page.keyboard.insertText('gpio rexyad D0');
    for (let i=0;i<7;i++) await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Delete');
    await current.getByText(/^> gpio read D0$/).waitFor({timeout:10000});
    await page.keyboard.press('Enter');
    await current.getByText(/D0 \(GPIO0\).*analog/).waitFor({timeout:10000});
    await command('gpio osc LED square 800 27');
    await current.getByText(/LED \(GPIO15\).*square.*800 Hz.*level 27/).waitFor({timeout:10000});
    console.log('PASS Chromium clear, GPIO watch, pinmap alignment, live waveforms, cursor editing, and command recall');
  }
} finally {
  await browser?.close();
  if (saved) await call('profile_delete',{name:profile}).catch(error => console.error(error.message));
  if (led) await restore('LED',led).catch(error => console.error(error.message));
  if (analog) await restore('D0',analog).catch(error => console.error(error.message));
  await client.close();
}
