import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

// The private SSH fixture runs a raw PTY reader that appends received bytes to
// paste-bytes. Ctrl+B enables bracketed paste and prints TTY_BRACKETED_READY.
const {chromium, devices} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const fixture = process.env.TTY_PASTE_FIXTURE;
const key = (await readFile(fixture + '/relay-key', 'utf8')).trim();
const user = (await readFile(fixture + '/ssh-user', 'utf8')).trim();
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM,
  args:['--no-sandbox', '--allow-insecure-localhost']});
const received = () => readFile(fixture + '/paste-bytes').catch(error => {
  if (error.code === 'ENOENT') return Buffer.alloc(0);
  throw error;
});

try {
  for (const [label,device] of [
    ['desktop Chromium',{}],
    ['touch-enabled desktop Chromium',{viewport:{width:1440,height:900},hasTouch:true}],
    ['phone Chromium',devices['iPhone 15']]
  ]) {
    const context = await browser.newContext({...device,
      ignoreHTTPSErrors:true, permissions:['clipboard-read','clipboard-write']});
    try {
      const page = await context.newPage();
      if (process.env.TTY_STAGE) await page.route(site, route => route.fulfill({path:process.env.TTY_STAGE, contentType:'text/html'}));
      await page.goto(site);
      await page.locator('#endpoint').fill(key);
      await page.locator('#username').fill(user);
      await page.locator('#connect').click();
      await page.getByText('TTY_PASTE_READY',{exact:true}).waitFor({timeout:30000});
      await page.locator('#connect-dialog').waitFor({state:'hidden'});
      const input = page.locator('.xterm-helper-textarea');
      await input.focus();
      let offset = (await received()).length;
      async function expectInput(expected, action) {
        const bytes = Buffer.from(expected);
        await action();
        for (let attempt=0; attempt<100; attempt++) {
          if ((await received()).length >= offset+bytes.length) break;
          await page.waitForTimeout(100);
        }
        // A second browser input event may reach the PTY in a separate frame.
        await page.waitForTimeout(300);
        const actual = (await received()).subarray(offset);
        assert.deepEqual(actual,bytes, label + ' delivered incorrect paste bytes');
        offset += bytes.length;
      }
      const paste = async (shortcut, text, expected = text.replaceAll('\n','\r')) => {
        await page.evaluate(value => navigator.clipboard.writeText(value),text);
        await expectInput(expected, () => input.press(shortcut));
      };
      const text = 'naïve 日本語\nsecond line';
      await paste('Control+Shift+V', text);
      await paste('Control+v', text);
      await paste('Control+Shift+V', text);
      await expectInput('\x02', () => input.press('Control+b'));
      await page.getByText('TTY_BRACKETED_READY',{exact:true}).waitFor();
      const bracketed = '\x1b[200~' + text.replaceAll('\n','\r') + '\x1b[201~';
      await paste('Control+Shift+V', text, bracketed);
      await paste('Control+v', text, bracketed);
      await expectInput('next', () => page.keyboard.insertText('next'));
      console.log('PASS', label, 'sent exactly one copy per paste, including repeated multiline and bracketed pastes; subsequent typing was intact');
    } finally { await context.close(); }
  }
} finally { await browser.close(); }
