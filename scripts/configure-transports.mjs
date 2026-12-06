import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {networkConfig} from '../shared/tty-network.mjs';

export function embedTransportConfig(source, config) {
  const marker = '<script type="application/json" id="tty-network-config">';
  const start = source.indexOf(marker);
  const end = source.indexOf('</script>', start);
  if (start < 0 || end < 0) throw new Error('Missing TTY transport configuration.');
  const payload = JSON.stringify(config).replaceAll('<', '\\u003c');
  return source.slice(0, start + marker.length) + payload + source.slice(end);
}

export async function configureTransports(registry, output) {
  const {routes, relay, providers, directory, iceServers, hostKeys} = networkConfig(JSON.parse(registry));
  const config = {routes, legacyRelay:relay, providers, iceServers, hostKeys:Object.fromEntries(hostKeys)};
  if (directory) config.directory = {...directory, allowOrigins:[...directory.allowOrigins]};
  const source = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  await writeFile(output, embedTransportConfig(source, config));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [registry, output] = process.argv.slice(2);
  if (!registry || !output) throw new Error('Usage: node scripts/configure-transports.mjs registry.json output.html');
  await configureTransports(registry === '-' ? process.env.TTY_PUBLIC_TRANSPORTS : await readFile(registry, 'utf8'), output);
}
