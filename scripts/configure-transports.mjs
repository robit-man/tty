import {readFile, writeFile} from 'node:fs/promises';
import {networkConfig} from '../shared/tty-network.mjs';

const [registry, output] = process.argv.slice(2);
if (!registry || !output) throw new Error('Usage: node scripts/configure-transports.mjs registry.json output.html');
const input = JSON.parse(await readFile(registry, 'utf8'));
const {routes, relay, providers, directory, iceServers, hostKeys} = networkConfig(input);
const config = {routes, legacyRelay:relay, providers, iceServers, hostKeys:Object.fromEntries(hostKeys)};
if (directory) config.directory = {...directory, allowOrigins:[...directory.allowOrigins]};
const marker = '<script type="application/json" id="tty-network-config">';
const source = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const start = source.indexOf(marker);
const end = source.indexOf('</script>', start);
if (start < 0 || end < 0) throw new Error('Missing TTY transport configuration.');
const payload = JSON.stringify(config).replaceAll('<', '\\u003c');
await writeFile(output, source.slice(0, start + marker.length) + payload + source.slice(end));
