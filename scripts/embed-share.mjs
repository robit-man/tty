import { readFile, writeFile } from 'node:fs/promises';

const index = new URL('../index.html', import.meta.url);
const existing = await readFile(index, 'utf8');
let rendered = existing;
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
