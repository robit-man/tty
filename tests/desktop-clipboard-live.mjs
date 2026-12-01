import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';

export async function verifyClipboard(page, {provider = 'X11', browserClipboard = false} = {}) {
  const display = process.env.TTY_TEST_DISPLAY;
  const xclip = process.env.TTY_TEST_XCLIP;
  const env = {...process.env, DISPLAY:display};
  const hostClipboard = ['-selection', 'clipboard', '-target', 'UTF8_STRING'];
  const readHost = () => execFileSync(xclip, [...hostClipboard, '-out'], {env, encoding:'utf8', timeout:3000});
  const writeHost = input => execFileSync(xclip, [...hostClipboard, '-in'], {
    env, input, stdio:['pipe', 'ignore', 'ignore'], timeout:3000
  });
  const browserText = provider === 'X11' ? 'Browser → desktop 🐧\n'.repeat(140) + '  ' : 'Browser to desktop\n';
  const hostText = provider === 'X11' ? 'Desktop → browser 🚀\n'.repeat(150) : 'Desktop to browser\n';
  const desktopClipboard = page.getByRole('button', {name:'Clipboard', exact:true});
  const clipboard = page.getByRole('region', {name:'Remote desktop clipboard'});
  const text = clipboard.getByRole('textbox', {name:'Clipboard text'});
  const feedback = clipboard.getByRole('status');

  writeHost('Remote seed');
  await desktopClipboard.click();
  if (browserClipboard) {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {origin:new URL(page.url()).origin});
    await page.evaluate(value => navigator.clipboard.writeText(value), browserText);
    assert.equal(readHost(), 'Remote seed', 'Fixture clipboard must be separate from the browser clipboard');
    await clipboard.getByRole('button', {name:'Send clipboard', exact:true}).click();
  } else {
    await text.fill(browserText);
    await clipboard.getByRole('button', {name:'Send text', exact:true}).click();
  }
  await feedback.getByText('Sent to desktop clipboard.', {exact:true}).waitFor();
  for (let attempt = 0; attempt < 30 && readHost() !== browserText; attempt++) {
    await page.waitForTimeout(150);
  }
  assert.equal(readHost(), browserText);

  writeHost(hostText);
  const read = clipboard.getByRole('button', {name:'Copy from desktop', exact:true});
  // Guacamole receives the server's clipboard update as a stream.
  for (let attempt = 0; attempt < 135 && await text.inputValue() !== hostText; attempt++) {
    await read.click();
    await page.waitForTimeout(150);
  }
  assert.equal(await text.inputValue(), hostText);
  if (browserClipboard) {
    await feedback.getByText('Copied from desktop.', {exact:true}).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), hostText);
  }
  await page.locator('.desktop-control').click();
  assert.equal(await desktopClipboard.isVisible(), false);
  assert.equal(await page.locator('.desktop-clipboard-text').inputValue(), '');
  await page.locator('.desktop-control').click();
  console.log(provider + ' clipboard transferred text both ways' + (browserClipboard ? ' through the browser clipboard' : ' through the text box'));
}
