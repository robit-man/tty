import {copyFile, mkdir} from 'node:fs/promises';

const assets = new URL('../cloudflare/assets/', import.meta.url);
await mkdir(assets, {recursive: true});
const output = new URL('index.html', assets);
if (process.env.TTY_PUBLIC_TRANSPORTS) {
  const {configureTransports} = await import('./configure-transports.mjs');
  await configureTransports(process.env.TTY_PUBLIC_TRANSPORTS, output);
} else {
  await copyFile(new URL('../index.html', import.meta.url), output);
}
