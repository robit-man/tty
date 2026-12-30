import { readFile, readdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import pako from 'pako';

const index = new URL('../index.html', import.meta.url);
const existing = await readFile(index, 'utf8');
let rendered = existing;
{
  // Trystero retires Nostr relays that reject with blocked/restricted/auth-required/pow
  // reasons, but Nostr relays report IP blocks as "rejected: your IP has been temporarily
  // blocked". Treat that prefix as terminal as well so a blocked relay is dropped for the
  // session rather than being retried into a longer block. See
  // https://trystero.dev/docs/signaling-strategies/ ("Nostr pool management").
  const terminalRejections = '/^(blocked|restricted|auth-required|pow):/';
  const patchedRejections = '/^(blocked|restricted|auth-required|pow|rejected):/';
  const patchTrysteroNostr = {
    name: 'tty-trystero-nostr-patch',
    setup(build) {
      build.onLoad({filter:/@trystero-p2p[\\/]nostr[\\/]/}, async args => {
        const source = await readFile(args.path, 'utf8');
        if (!source.includes(terminalRejections)) return;
        return {contents:source.replace(terminalRejections, patchedRejections), loader:'js'};
      });
    }
  };
  const { outputFiles } = await build({
    entryPoints:[new URL('../shared/tty-network-browser.mjs', import.meta.url).pathname],
    bundle:true, format:'iife', platform:'browser', target:'es2022', minify:true,
    legalComments:'inline', supported:{'template-literal':false}, plugins:[patchTrysteroNostr], write:false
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
  ['tty-noise', `window.TTYTerminalSocket = function (host, secret, desktop, activeCarrier, hostOnly, independent, preference) {
  const network = window.TTYNetwork;
  return network && host.startsWith('relay.')
    ? new RacingSocket(host, secret, desktop, network, activeCarrier, hostOnly, independent, preference) : new NoiseSocket(host, secret, desktop, null, network);
};`],
  ['tty-workspace-sso', 'window.TTYWorkspaceSSO = createWorkspaceSSO();'],
  ['tty-file-browser', 'window.TTYFileBrowser = {fileBreadcrumbs, fileEntry, fileMatches, compareFiles};'],
  ['tty-agent-wire', 'window.TTYAgentWire = {agentRuntimeNames, fetchAgentInventory, fetchAgentOptions, agentHelpOptions, agentTerminalMessages, createAgentTerminalSubmit};'],
  ['tty-agent-composer', 'window.TTYAgentComposer = {createAgentComposer, createAgentModelPicker, agentModelScreen, agentModelCommands};'],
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
  const licenses = await Promise.all(['highlight.js', 'three', 'markdown-it', 'papaparse', 'utif2'].map(name =>
    readFile(new URL('../node_modules/' + name + '/LICENSE', import.meta.url), 'utf8')));
  const source = ('/*\n' + licenses.join('\n') + '\n*/\n' + outputFiles[0].text).replace(/<\/script/gi, '<\\/script');
  rendered = rendered.slice(0, first + marker.length) + '\n' + source + rendered.slice(last);
}
{
  const pdf = new URL('../node_modules/pdfjs-dist/', import.meta.url);
  const compress = source => Buffer.from(pako.gzip(source, {level:9})).toString('base64');
  const packed = async file => compress((await readFile(new URL(file, pdf), 'utf8')).replace(/^\/\/# sourceMappingURL=.*$/gm, ''));
  const {outputFiles} = await build({
    entryPoints:[new URL('../shared/tty-tiff-worker.mjs', import.meta.url).pathname],
    bundle:true, format:'iife', platform:'browser', target:'es2022', minify:true, legalComments:'inline', write:false
  });
  const resources = {};
  const licenses = [await readFile(new URL('LICENSE', pdf), 'utf8')];
  for (const directory of ['cmaps', 'standard_fonts', 'wasm']) {
    const base = new URL(directory + '/', pdf);
    for (const file of (await readdir(base)).sort()) {
      if (file.startsWith('LICENSE')) licenses.push(await readFile(new URL(file, base), 'utf8'));
      else if (/\.(bcmap|pfb|ttf|wasm)$/.test(file) && file !== 'quickjs-eval.wasm') {
        resources[file] = (await readFile(new URL(file, base))).toString('base64');
      }
    }
  }
  const assets = {
    pdf:await packed('legacy/build/pdf.min.mjs'),
    pdfWorker:await packed('legacy/build/pdf.worker.min.mjs'),
    pdfResources:compress(JSON.stringify(resources)),
    tiffWorker:compress(outputFiles[0].text),
    licenses
  };
  const marker = '<script id="tty-document-preview-assets" type="application/json">';
  const first = rendered.indexOf(marker);
  const last = rendered.indexOf('</script>', first);
  if (first < 0 || last < 0) throw new Error('Missing TTY document preview assets');
  const source = JSON.stringify(assets).replaceAll('<', '\\u003c');
  rendered = rendered.slice(0, first + marker.length) + '\n' + source + '\n' + rendered.slice(last);
}
if (process.argv.includes('--check')) {
  if (existing !== rendered) throw new Error('Run npm run build to refresh the standalone transport scripts');
} else if (existing !== rendered) {
  await writeFile(index, rendered);
}
