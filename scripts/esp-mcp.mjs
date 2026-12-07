import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {EspGpio, espOptions} from './esp-gpio.mjs';

const pin = z.union([z.number().int().min(0).max(30), z.string().regex(/^(?:D(?:10|[0-9])|LED|(?:GPIO)?[0-9]{1,2})$/i)])
  .describe('Board pad such as D0 or LED, or raw ESP GPIO number.');
const name = z.string().regex(/^[a-z0-9_-]{1,15}$/i);
const level = z.union([z.literal(0), z.literal(1)]);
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
operation('list','list','List pin names, modes, labels and current GPIO readings.',{},readOnly);
operation('read','read','Read one ESP-TTY GPIO.',{pin},readOnly);
operation('mode','mode','Set the pin mode, with an optional initial output level.',{
  pin, mode:z.enum(['off','in','pullup','pulldown','out','open-drain','analog']), value:level.optional()
});
operation('write','write','Drive a configured output low or high.',{pin,value:level});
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
    const sample = pin === undefined ? await gpio.request('list') : await gpio.request('read',{pin});
    readings.push({elapsedMs:Math.round(performance.now()-start), sample});
  }
  return {readings};
},readOnly);

server.server.onclose = () => gpio.close();
await server.connect(new StdioServerTransport());
