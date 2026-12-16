import { readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

const index = new URL('../index.html', import.meta.url);
const existing = await readFile(index, 'utf8');
let rendered = existing;
{
  const { outputFiles } = await build({
    entryPoints:[new URL('../shared/tty-network-browser.mjs', import.meta.url).pathname],
    bundle:true, format:'iife', platform:'browser', target:'es2022', minify:true,
    legalComments:'inline', supported:{'template-literal':false}, write:false
  });
  const marker = '<script id="tty-network-transport">';
  const first = rendered.indexOf(marker);
  const last = rendered.indexOf('</script>', first);
  if (first < 0 || last < 0) throw new Error('Missing TTY networking script');
  const source = outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  rendered = rendered.slice(0, first + marker.length) + '\n' + source + rendered.slice(last);
}
{
  const vendor = new URL('../shared/vendor/', import.meta.url);
  const parts = await Promise.all(['guacamole-LICENSE', 'guacamole-NOTICE', 'guacamole-1.6.0.js']
    .map(file => readFile(new URL(file, vendor), 'utf8')));
  const marker = '<script id="tty-desktop-guacamole">';
  const first = rendered.indexOf(marker);
  const last = rendered.indexOf('</script>', first);
  const source = '\n/*\n' + parts.slice(0, 2).join('\n') + '\n*/\n' + parts[2] + '\n';
  if (first < 0 || last < 0 || source.includes('</script')) throw new Error('Invalid standalone Guacamole script');
  rendered = rendered.slice(0, first + marker.length) + source + rendered.slice(last);
}
for (const [name, install] of [
  ['tty-share', 'window.TTYShare = createTTYShare(window.TTYShareVendor.connect, location, (...args) => window.TTYNetwork.shareRelay(...args));'],
  ['tty-noise', `window.TTYTerminalSocket = function (host, secret, desktop, activeCarrier) {
  const network = window.TTYNetwork;
  return network && host.startsWith('relay.')
    ? new RacingSocket(host, secret, desktop, network, activeCarrier) : new NoiseSocket(host, secret, desktop);
};`],
  ['tty-workspace-sso', 'window.TTYWorkspaceSSO = createWorkspaceSSO();'],
  ['tty-file-browser', 'window.TTYFileBrowser = {fileBreadcrumbs, fileEntry, fileMatches, compareFiles};'],
  ['tty-desktop', 'window.TTYDesktop = createTTYDesktop(window.TTYTerminalSocket);']
]) {
  const source = (await readFile(new URL('../shared/' + name + '.mjs', import.meta.url), 'utf8')).replace(/^export /gm, '');
  const start = '<script id="' + name + '-transport">';
  const first = rendered.indexOf(start);
  const last = rendered.indexOf('</script>', first);
  if (first < 0 || last < 0 || source.includes('</script')) throw new Error('Invalid standalone script: ' + name);
  rendered = rendered.slice(0, first + start.length) + '\n(() => {\n' + source + install + '\n})();\n' + rendered.slice(last);
}
{
  const {outputFiles} = await build({
    entryPoints:[new URL('../shared/tty-device-passkey.mjs', import.meta.url).pathname],
    bundle:true, format:'iife', globalName:'TTYDevicePasskey', platform:'browser', target:'es2022',
    minify:true, legalComments:'inline', write:false
  });
  const marker = '<script id="tty-device-passkey">';
  const first = rendered.indexOf(marker);
  const last = rendered.indexOf('</script>', first);
  if (first < 0 || last < 0) throw new Error('Missing TTY device passkey script');
  const source = outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  rendered = rendered.slice(0, first + marker.length) + '\n' + source + rendered.slice(last);
}
{
  const {outputFiles} = await build({
    entryPoints:[new URL('../shared/tty-file-preview.mjs', import.meta.url).pathname],
    bundle:true, format:'iife', globalName:'TTYFilePreview', platform:'browser', target:'es2022',
    minify:true, legalComments:'inline', supported:{'template-literal':false}, write:false
  });
  const marker = '<script id="tty-file-preview-engine">';
  const first = rendered.indexOf(marker);
  const last = rendered.indexOf('</script>', first);
  if (first < 0 || last < 0) throw new Error('Missing TTY file preview script');
  const licenses = await Promise.all(['highlight.js', 'three'].map(name =>
    readFile(new URL('../node_modules/' + name + '/LICENSE', import.meta.url), 'utf8')));
  const source = ('/*\n' + licenses.join('\n') + '\n*/\n' + outputFiles[0].text).replace(/<\/script/gi, '<\\/script');
  rendered = rendered.slice(0, first + marker.length) + '\n' + source + rendered.slice(last);
}
if (process.argv.includes('--check')) {
  if (existing !== rendered) throw new Error('Run npm run build to refresh the standalone transport scripts');
} else if (existing !== rendered) {
  await writeFile(index, rendered);
}
