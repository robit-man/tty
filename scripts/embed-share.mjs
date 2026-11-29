import { readFile, writeFile } from 'node:fs/promises';

const index = new URL('../index.html', import.meta.url);
const module = new URL('../shared/tty-share.mjs', import.meta.url);
const start = '<script id="tty-share-transport">';
const end = '</script>';
const source = (await readFile(module, 'utf8')).replace(/^export /, '');
if (source.includes('</script')) throw new Error('The standalone share script contains a closing script tag');
const existing = await readFile(index, 'utf8');
const first = existing.indexOf(start);
const last = existing.indexOf(end, first);
if (first < 0 || last < 0) throw new Error('Standalone share script marker missing');
const rendered = existing.slice(0, first + start.length) + '\n' +
  '(() => {\n' + source +
  'window.TTYShare = createTTYShare(window.TTYShareVendor.connect, location);\n})();\n' +
  existing.slice(last);
if (process.argv.includes('--check')) {
  if (existing !== rendered) throw new Error('Run npm run build to refresh the standalone share script');
} else if (existing !== rendered) {
  await writeFile(index, rendered);
}
