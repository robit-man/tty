import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {EspGpio, espOptions} from './esp-gpio.mjs';

const pin = z.union([z.number().int().min(0).max(48), z.string().regex(/^(?:D(?:10|[0-9])|LED|(?:GPIO)?[0-9]{1,2})$/i)])
  .describe('Board pad such as D0 or LED, or raw ESP GPIO number.');
const name = z.string().regex(/^[a-z0-9_-]{1,15}$/i);
const level = z.number().int().min(0).max(255).describe('Digital output level 0 or 1, or PWM level from 0 to 255.');
const hex = z.string().regex(/^(?:[0-9a-f]{2}){1,64}$/i).describe('One to 64 bytes as hexadecimal pairs.');
const count = z.number().int().min(1).max(64);
const i2cAddress = z.number().int().min(0x08).max(0x77).describe('Seven-bit I²C device address.');
const gpio = new EspGpio(await espOptions());
const server = new McpServer({name:'esp-tty-gpio', version:'1.0.0'});
const result = (value, isError = false) => ({
  content:[{type:'text',text:JSON.stringify(value)}],
  structuredContent:value, ...(isError ? {isError:true} : {})
});
function tool(suffix, description, inputSchema, run, annotations) {
  server.registerTool('esp_gpio_' + suffix, {description,inputSchema,annotations},
    async (args, {signal}) => {
      try { return result(await run(args, signal)); }
      catch (error) { return result({error:error.message}, true); }
    });
}
function operation(suffix, op, description, schema, annotations) {
  tool(suffix, description, schema, args => gpio.request(op, args), annotations);
}
const readOnly = {readOnlyHint:true};
async function listPins() {
  const first = await gpio.request('list');
  const {next, ...result} = first;
  for (let cursor = next; Number.isInteger(cursor) && cursor === result.pins.length && cursor < 49;) {
    const page = await gpio.request('list', {start:cursor});
    if (!page.pins.length) throw new Error('The node returned an empty GPIO page.');
    result.pins.push(...page.pins);
    cursor = page.next;
  }
  return result;
}
tool('list','Identify the board and list pin names, modes, labels and current GPIO readings.',{},listPins,readOnly);
operation('read','read','Read one ESP-TTY GPIO.',{pin},readOnly);
operation('mode','mode','Set the pin mode, with an optional initial output level.',{
  pin, mode:z.enum(['off','in','pullup','pulldown','out','open-drain','analog','pwm']), value:level.optional()
});
operation('write','write','Set a digital output level or change a configured PWM duty or waveform peak.',{pin,value:level});
operation('osc','osc','Set a pin waveform, frequency in Hz, and optional 0–255 duty or peak level.',{
  pin,waveform:z.enum(['square','sine','triangle','saw']),
  frequencyHz:z.number().min(0.001).max(0xffffffff/1000),value:level.optional()
});
operation('i2c','i2c','Configure I²C pins or scan, read, write, or perform a repeated-start write/read (xfer).',{
  action:z.enum(['on','off','status','scan','read','write','xfer']),
  sda:pin.optional(),scl:pin.optional(),hz:z.number().int().min(10000).max(100000).optional(),
  address:i2cAddress.optional(),hex:hex.optional(),count:count.optional()
});
operation('spi','spi','Configure an SPI bus or exchange bytes with its active-low chip select (xfer).',{
  action:z.enum(['on','off','status','xfer']),
  sck:pin.optional(),mosi:pin.optional(),miso:pin.optional(),cs:pin.optional(),
  hz:z.number().int().min(1000).max(10000000).optional(),mode:z.number().int().min(0).max(3).optional(),
  hex:hex.optional()
});
operation('uart','uart','Configure an 8N1 UART or read and write bytes. Reads return immediately. Check written for the accepted byte count.',{
  action:z.enum(['on','off','status','read','write']),
  tx:pin.optional(),rx:pin.optional(),baud:z.number().int().min(1200).max(2000000).optional(),
  hex:hex.optional(),count:count.optional()
});
operation('usb','usb','Read or write bytes through the ESP USB CDC port. The physically attached computer enables the bridge by sending b.',{
  action:z.enum(['status','read','write']),hex:hex.optional(),count:count.optional()
});
operation('label','label','Label this pin in the live GPIO configuration. An empty label clears it.',{
  pin,label:z.string().max(16).regex(/^[ -~]*$/)
});
operation('reset','reset','Release the GPIOs and clear their live labels. Keep saved profiles.',{});
operation('profiles','profiles','List saved profiles and the selected boot profile.',{},readOnly);
operation('profile_save','profile-save','Save the current modes, levels and labels as a named profile.',{name});
operation('profile_use','profile-use','Apply a saved profile immediately. Output levels take effect.',{name});
operation('profile_delete','profile-delete','Delete a saved profile. The live configuration stays in place.',{name});
operation('profile_boot','profile-boot','Select a profile to apply on boot, or use off to disable auto-apply.',{name});
tool('watch','Collect a timed series of live readings from one pin or all pins.',{
  pin:pin.optional(),samples:z.number().int().min(1).max(10).default(5),
  intervalMs:z.number().int().min(250).max(2000).default(750)
},async ({pin,samples,intervalMs}, signal) => {
  await gpio.connect().ready;
  const start=performance.now(), readings=[];
  for (let i=0;i<samples;i++) {
    if (i) await delay(intervalMs, undefined, {signal});
    signal.throwIfAborted();
    const sample = pin === undefined ? await listPins() : await gpio.request('read',{pin});
    readings.push({elapsedMs:Math.round(performance.now()-start), sample});
  }
  return {readings};
},readOnly);

server.server.onclose = () => gpio.close();
await server.connect(new StdioServerTransport());
