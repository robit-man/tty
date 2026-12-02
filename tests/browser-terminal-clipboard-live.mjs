import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

// The controlled SSH fixture needs an interactive shell with Python 3.
const {chromium, webkit} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const engine = process.env.TTY_WEBKIT ? webkit : chromium;
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const browser = await engine.launch({executablePath:process.env.TTY_WEBKIT || process.env.TTY_CHROMIUM,
  ...(engine === chromium ? {args:['--no-sandbox', '--disable-quic']} : {})});

const program = String.raw`
import base64, os, termios, time, tty
fd = 0
settings = termios.tcgetattr(fd)
try:
    tty.setraw(fd)
    os.write(1, b'\r\nTTY_CLIPBOARD_READY\r\n')
    while (key := os.read(fd, 1)) != b'x':
        if key == b'y':
            data = base64.b64encode('Yanked naïve 日本語\nSecond line'.encode())
            os.write(1, b'\x1b]52;c;' + data + b'\x07')
        elif key == b'p':
            data = base64.b64encode(b'Primary selection')
            os.write(1, b'\x1b]52;p;' + data + b'\x1b\\')
        elif key == b'q':
            os.write(1, b'\x1b]52;c;?\x07\x1b]52;c;not!base64\x07\r\nQUERY_HANDLED\r\n')
        elif key == b'b':
            time.sleep(.5)
            data = base64.b64encode(b'Unfocused copy')
            os.write(1, b'\x1b]52;c;' + data + b'\x07\r\nBACKGROUND_HANDLED\r\n')
        elif key == b'\x1b':
            os.write(1, b'\r\nUNEXPECTED_CLIPBOARD_REPLY\r\n')
finally:
    termios.tcsetattr(fd, termios.TCSANOW, settings)
`;

try {
  const page = await browser.newPage();
  if (engine === chromium) await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {origin:new URL(site).origin});
  if (process.env.TTY_STAGE) await page.route(site, route => route.fulfill({path:process.env.TTY_STAGE, contentType:'text/html'}));
  await page.goto(site);
  const fixture = process.env.TTY_AUTH_FIXTURE;
  await page.locator('#endpoint').fill((await readFile(fixture + '/link','utf8')).trim());
  await page.locator('#username').fill('roko');
  await page.locator('#connect').click();
  await page.locator('#quick-password').fill(await readFile(fixture + '/password','utf8'));
  await page.locator('#quick-sign-in-once').click();
  await page.locator('#connect-dialog').waitFor({state:'hidden'});
  await page.evaluate(() => {
    window.clipboardWrites = [];
    const writeText = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = async text => {
      if (window.blockNextClipboardWrite) {
        window.blockNextClipboardWrite = false;
        throw new DOMException('Clipboard requires another gesture', 'NotAllowedError');
      }
      await writeText(text);
      window.clipboardWrites.push(text);
    };
  });

  const terminal = page.locator('.xterm-helper-textarea');
  await terminal.focus();
  const encoded = Buffer.from(program).toString('base64');
  await page.keyboard.insertText(`python3 -c "import base64;exec(base64.b64decode('${encoded}'))"`);
  await terminal.press('Enter');
  await page.getByText('TTY_CLIPBOARD_READY', {exact:true}).waitFor();

  async function copy(key, value, needsGesture = false) {
    if (needsGesture) await page.evaluate(() => { window.blockNextClipboardWrite = true; });
    await terminal.press(key);
    await page.waitForFunction(expected => window.clipboardWrites.includes(expected) || !document.querySelector('#term-menu').hidden, value);
    const showCopy = await page.locator('#term-menu').isVisible();
    if (needsGesture) assert(showCopy);
    if (showCopy) await page.getByRole('menuitem', {name:'Copy', exact:true}).click();
    await page.waitForFunction(expected => window.clipboardWrites.at(-1) === expected, value);
    if (engine === chromium) assert.equal(await page.evaluate(() => navigator.clipboard.readText()), value);
  }
  await copy('y', 'Yanked naïve 日本語\nSecond line');
  await copy('p', 'Primary selection', true);
  await terminal.press('q');
  await page.getByText('QUERY_HANDLED', {exact:true}).waitFor();
  await page.waitForTimeout(300);
  assert.equal(await page.getByText('UNEXPECTED_CLIPBOARD_REPLY', {exact:true}).count(), 0);
  await terminal.press('b');
  await page.locator('#session-status').focus();
  await page.getByText('BACKGROUND_HANDLED', {exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(() => window.clipboardWrites), ['Yanked naïve 日本語\nSecond line', 'Primary selection']);
  await terminal.press('x');
  console.log('PASS', engine.name(), 'terminal app copy and Copy-menu fallback reached the system clipboard. Queries, malformed requests and unfocused output were ignored.');
} finally {
  await browser.close();
}
