import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

// The SSH fixture prints TTY_RELAY_SSH_READY, then bytes:<hex> for each input line.
const {chromium, webkit, devices} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const staged = process.env.TTY_STAGE;
const fixture = new URL((await readFile(process.env.TTY_TEST_RELAY_LINK_FILE, 'utf8')).trim());
const key = Buffer.from(fixture.hash.split('.')[2], 'base64url').toString('hex');
const engine = process.env.TTY_WEBKIT ? webkit : chromium;
const desktop = process.env.TTY_TEST_DESKTOP === '1';
const browser = await engine.launch({
  executablePath: process.env.TTY_WEBKIT || process.env.TTY_CHROMIUM,
  ...(engine === chromium ? {args:['--no-sandbox', '--disable-quic']} : {})
});

try {
  const page = await browser.newPage(desktop ? {} : devices['iPhone 15']);
  if (staged) await page.route(site, route => route.fulfill({path:staged, contentType:'text/html'}));
  await page.goto(site);
  await page.locator('#endpoint').fill(key);
  await page.locator('#username').fill('roko');
  await page.locator('#connect').click();
  const terminal = page.locator('.xterm-rows');
  await terminal.getByText('TTY_RELAY_SSH_READY', {exact:true}).waitFor();
  const field = page.locator('.xterm-helper-textarea');
  await field.focus();
  const echoed = terminal.getByText(/^bytes:[0-9a-f]+$/);
  const results = [];

  async function replay(events) {
    await field.evaluate((textarea, events) => {
      for (const [type, data, detail] of events) {
        const options = {bubbles:true, cancelable:true, composed:true};
        if (type.startsWith('key')) {
          const event = new KeyboardEvent(type, {...options, key:data, code:data === ' ' ? 'Space' : ''});
          Object.defineProperty(event, 'keyCode', {value:detail});
          Object.defineProperty(event, 'charCode', {value:type === 'keypress' ? detail : 0});
          textarea.dispatchEvent(event);
        } else if (type.startsWith('composition')) {
          textarea.dispatchEvent(new CompositionEvent(type, {...options, data}));
        } else {
          const edit = {...options, data, inputType:type, isComposing:type === 'insertCompositionText'};
          if (!textarea.dispatchEvent(new InputEvent('beforeinput', edit))) continue;
          const end = textarea.value.length;
          const replaced = type === 'deleteContentBackward' ? 1 : detail || 0;
          textarea.setRangeText(data ?? '', Math.max(0, end - replaced), end, 'end');
          textarea.dispatchEvent(new InputEvent('input', edit));
        }
      }
    }, events);
  }

  async function check(name, sendInput, expected) {
    const row = echoed.nth(await echoed.count());
    await page.keyboard.insertText('a');
    await sendInput();
    await replay([['insertText', 'b']]);
    await page.keyboard.press('Enter');
    await row.waitFor();
    const actual = Buffer.from((await row.textContent()).trim().slice(6), 'hex').toString();
    results.push({actual, expected});
    console.log(engine.name(), name, JSON.stringify(actual));
  }

  if (!desktop) {
    const space = ['insertText', ' '];
    await check('ime-space', () => replay([['keydown', ' ', 229], ['keyup', ' ', 229], space]), 'a b');
    await check('delayed-space', () => replay([
      ['keydown', ' ', 32], ['keypress', ' ', 32], ['keyup', ' ', 32], space
    ]), 'a b');
    await check('nbsp', () => replay([['insertText', '\u00a0']]), 'a b');
    await check('deliberate-spaces', () => replay([space, space, space]), 'a   b');
    await check('backspace', () => replay([space, space, ['deleteContentBackward', null]]), 'a  \x7fb');
    await check('replacement', () => replay([['insertText', ' the'], ['insertReplacementText', ' new', 4]]),
      'a the\x7f\x7f\x7fnewb');
    await check('composition-space', () => replay([
      ['compositionstart', ''], ['compositionupdate', 'あ'], ['insertCompositionText', 'あ'],
      ['compositionend', 'あ'], space
    ]), 'aあ b');
    await check('soft-control', async () => {
      await page.locator('#soft-keys [aria-label="Ctrl"]').evaluate(button => button.click());
      await replay([['insertText', 'a'], space]);
    }, 'a\x01 b');
    await check('soft-arrow', async () => {
      await page.locator('#soft-keys [aria-label="Arrow Left"]').evaluate(button => button.click());
      await replay([space]);
    }, 'a\x1b[D b');
  }
  await check('keyboard', async () => {
    await page.keyboard.press('Space');
    await page.keyboard.press('Shift+KeyA');
    await page.keyboard.press('Space');
    await page.keyboard.press('Space');
  }, 'a A  b');
  assert.deepEqual(results.map(({actual}) => actual), results.map(({expected}) => expected));
} finally {
  await browser.close();
}
