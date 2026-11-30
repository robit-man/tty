import { readFile, writeFile } from 'node:fs/promises';

const index = new URL('../index.html', import.meta.url);
const existing = await readFile(index, 'utf8');
let rendered = existing;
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
  ['tty-share', 'window.TTYShare = createTTYShare(window.TTYShareVendor.connect, location);'],
  ['tty-desktop', 'window.TTYDesktop = createTTYDesktop(window.TTYTerminalSocket);']
]) {
  const source = (await readFile(new URL('../shared/' + name + '.mjs', import.meta.url), 'utf8')).replace(/^export /, '');
  const start = '<script id="' + name + '-transport">';
  const first = rendered.indexOf(start);
  const last = rendered.indexOf('</script>', first);
  if (first < 0 || last < 0 || source.includes('</script')) throw new Error('Invalid standalone script: ' + name);
  rendered = rendered.slice(0, first + start.length) + '\n(() => {\n' + source + install + '\n})();\n' + rendered.slice(last);
}
if (process.argv.includes('--check')) {
  if (existing !== rendered) throw new Error('Run npm run build to refresh the standalone transport scripts');
} else if (existing !== rendered) {
  await writeFile(index, rendered);
}
