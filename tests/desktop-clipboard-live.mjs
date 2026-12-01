import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const editor = `
import json
import sys
import tkinter as tk
from pathlib import Path

state = Path(sys.argv[1])
root = tk.Tk()
root.title("TTY clipboard fixture")
root.geometry("230x180+760+35")
text = tk.Text(root)
text.pack(fill="both", expand=True)
text.focus_force()

def save(event=None):
    temp = state.with_suffix(".tmp")
    temp.write_text(json.dumps(text.get("1.0", "end-1c")))
    temp.replace(state)
    text.edit_modified(False)

def select(event):
    text.tag_add("sel", "1.0", "end-1c")
    return "break"

def action(event, name):
    text.event_generate(name)
    return "break"

text.bind("<<Modified>>", save)
text.bind("<F8>", select)
text.bind("<F9>", lambda e: text.tag_remove("sel", "1.0", "end"))
text.bind("<Control-Shift-KeyPress-C>", lambda e: action(e, "<<Copy>>"))
text.bind("<Control-Shift-KeyPress-V>", lambda e: action(e, "<<Paste>>"))
save()
root.mainloop()
`;

export async function verifyClipboard(page, {provider = 'X11', browserClipboard = false} = {}) {
  assert.equal(await page.getByRole('button', {name:'Clipboard', exact:true}).count(), 0);
  if (!browserClipboard) return;
  const env = {...process.env, DISPLAY:process.env.TTY_TEST_DISPLAY};
  const directory = await mkdtemp(join(tmpdir(), 'tty-clipboard-editor.'));
  const state = join(directory, 'editor.json');
  const app = spawn('/usr/bin/python3', ['-c', editor, state], {env, stdio:['ignore', 'ignore', 'inherit']});
  const closed = once(app, 'exit');
  const xdotool = (...args) => execFileSync('xdotool', args, {env, encoding:'utf8', timeout:3000});
  const hostClipboard = ['-selection', 'clipboard', '-target', 'UTF8_STRING'];
  const readHost = () => execFileSync(process.env.TTY_TEST_XCLIP, [...hostClipboard, '-out'], {
    env, encoding:'utf8', timeout:3000
  });
  const writeHost = input => execFileSync(process.env.TTY_TEST_XCLIP, [...hostClipboard, '-in'], {
    env, input, stdio:['pipe', 'ignore', 'ignore'], timeout:3000
  });
  const viewport = page.locator('.desktop-viewport');
  const writeBrowser = text => page.evaluate(text => navigator.clipboard.writeText(text), text);
  const readBrowser = () => page.evaluate(() => navigator.clipboard.readText());
  async function waitFor(read, expected, message) {
    for (let attempt = 0; attempt < 45; attempt++) {
      if (await read() === expected) return;
      await page.waitForTimeout(100);
    }
    assert.equal(await read(), expected, message);
  }

  try {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {origin:new URL(page.url()).origin});
    await waitFor(() => readFile(state, 'utf8').then(JSON.parse, () => null), '', 'The remote editor did not start');
    xdotool('windowfocus', xdotool('search', '--name', '^TTY clipboard fixture$').trim());
    await viewport.focus();
    // x11vnc delays its first X11 clipboard update after the VNC connection opens.
    if (provider === 'VNC') await page.waitForTimeout(16000);

    await page.evaluate(() => {
      window.ttyClipboardGestures = [];
      for (const method of ['readText', 'write']) {
        const call = navigator.clipboard[method].bind(navigator.clipboard);
        navigator.clipboard[method] = (...args) => {
          window.ttyClipboardGestures.push([method, navigator.userActivation.isActive]);
          return call(...args);
        };
      }
    });

    for (const shift of ['', 'Shift+']) {
      const text = provider === 'X11' ? (shift || 'Normal ') + 'Clipboard 🐧\n'.repeat(140)
        : (shift || 'Normal ') + 'Clipboard';
      xdotool('key', 'F8', 'BackSpace');
      await waitFor(() => readFile(state, 'utf8').then(JSON.parse), '', 'The fixture could not clear the remote editor');
      await writeBrowser(text);
      await viewport.press('Control+' + shift + 'v');
      await waitFor(() => readFile(state, 'utf8').then(JSON.parse), text, 'Paste did not reach the remote editor').catch(error => {
        throw new Error('Paste did not reach the remote editor. Remote clipboard matches: ' + (readHost() === text), {cause:error});
      });

      // Select the editor text and keep both old clipboards distinct from it.
      xdotool('key', 'F8');
      writeHost('Previous remote clipboard');
      if (provider === 'VNC') await page.waitForTimeout(1200);
      await writeBrowser('Previous browser clipboard');
      await viewport.press('Control+' + shift + 'c');
      await waitFor(readBrowser, text, 'Copy did not reach the browser clipboard');
    }
    const gestures = await page.evaluate(() => window.ttyClipboardGestures);
    assert(gestures.some(([method, active]) => method === 'readText' && active));
    assert(gestures.some(([method, active]) => method === 'write' && active));

    xdotool('key', 'F9');
    await writeBrowser('Keep this clipboard');
    await viewport.press('Control+c');
    await page.waitForTimeout(2600);
    assert.equal(await readBrowser(), 'Keep this clipboard');
    console.log(provider + ' copied and pasted through Ctrl and Ctrl+Shift shortcuts in a real editor');
  } finally {
    app.kill();
    await closed;
    await rm(directory, {recursive:true, force:true});
  }
}
