import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';

export function traceDesktopFrames(page) {
  return page.addInitScript(() => {
    const trace = window.desktopFrameTrace = {frames:[], legacy:false, dropBase:false};
    Object.defineProperty(window, 'TTYTerminalSocket', {
      configurable:true,
      set(makeSocket) {
        Object.defineProperty(window, 'TTYTerminalSocket', {value:function (...args) {
          const socket = makeSocket(...args);
          const send = socket.send.bind(socket);
          socket.send = data => {
            if (typeof data === 'string') {
              const request = JSON.parse(data);
              if (request.type === 'desktop-frame' || request.type === 'desktop-stream') {
                return send(JSON.stringify({...request, quality:75}));
              }
            }
            return send(data);
          };
          let handler;
          Object.defineProperty(socket, 'onmessage', {
            set(callback) { handler = callback; },
            get() {
              if (!handler) return handler;
              return event => {
                if (typeof event.data !== 'string') return handler(event);
                const reply = JSON.parse(event.data);
                if (reply.type === 'desktop-frame') {
                  trace.frames.push(reply);
                  if (trace.dropBase && reply.base > 1) {
                    trace.dropBase = false;
                    return handler({data:JSON.stringify({...reply, base:reply.base - 1})});
                  }
                }
                if (reply.type === 'desktop-ready' && trace.legacy) {
                  delete reply.tileSize;
                  return handler({data:JSON.stringify(reply)});
                }
                return handler(event);
              };
            }
          });
          return socket;
        }});
      }
    });
  });
}

const paint = `
import sys
import tkinter as tk
root = tk.Tk()
root.overrideredirect(True)
root.geometry("50x27+19+630")
root.configure(bg="#00ee00")
def update(stream, _):
    color = stream.readline().strip()
    if color:
        root.configure(bg=color)
    else:
        root.destroy()
root.createfilehandler(sys.stdin, tk.READABLE, update)
root.mainloop()
`;

export async function verifyDesktopRegions(page, open, close) {
  const marker = spawn('/usr/bin/python3', ['-c', paint], {
    env:{...process.env, DISPLAY:process.env.TTY_TEST_DISPLAY}, stdio:['pipe', 'ignore', 'inherit']
  });
  const exit = once(marker, 'exit');
  const readCanvas = name => page.locator('.desktop-screen').evaluate((el, name) => {
    return [...el.getContext('2d').getImageData(...(name === 'static' ? [50, 60, 6, 6] : [32, 645, 1, 1])).data];
  }, name);
  const waitForColor = channel => page.waitForFunction(channel => {
    const canvas = document.querySelector('.desktop-screen');
    if (canvas?.hidden || canvas?.width !== 1024) return false;
    return canvas.getContext('2d').getImageData(32, 645, 1, 1).data[channel] > 210;
  }, channel);
  const frames = () => page.evaluate(() => window.desktopFrameTrace.frames.splice(0));

  async function workload(legacy) {
    await waitForColor(1);
    const still = await readCanvas('static');
    await frames();
    for (let index = 0; index < 8; index++) {
      const red = index % 2 === 0;
      marker.stdin.write(red ? '#ee0000\n' : '#00ee00\n');
      await waitForColor(red ? 0 : 1);
      assert.deepEqual(await readCanvas('static'), still, 'Still pixels changed during a partial update');
    }
    const updates = await frames();
    assert.equal(updates.length, 8);
    for (const update of updates) {
      if (legacy) {
        assert.equal(update.tiles, undefined);
        assert.equal(update.rects, undefined);
      } else if (update.rects) {
        assert(update.rects.some(([x, y, w, h]) => x <= 32 && x + w > 32 && y <= 645 && y + h > 645));
        assert(update.rects.reduce((sum, [, , w, h]) => sum + w * h, 0) <= 50 * 27);
      } else assert.deepEqual(update.tiles, [66]);
    }
    await page.waitForTimeout(300);
    assert.deepEqual(await frames(), [], 'Idle desktop unexpectedly sent image data');
    return updates.reduce((total, update) => total + update.bytes, 0);
  }

  try {
    const partial = await workload(false);
    await page.evaluate(() => { window.desktopFrameTrace.dropBase = true; });
    marker.stdin.write('#ee0000\n');
    await waitForColor(0);
    const recovered = await frames();
    // A recovered base may arrive as a rapid preview followed by exact patches.
    assert(recovered.length >= 2);
    assert(recovered[0].tiles?.length || recovered[0].rects?.length);
    assert.equal(recovered[1].base, 0);
    await close();
    marker.stdin.write('#00ee00\n');
    await page.evaluate(() => { window.desktopFrameTrace.legacy = true; });
    await open();
    const full = await workload(true);
    assert(partial < full * .3, 'Region updates did not substantially reduce transfer size');
    console.log(`PASS 8 live X11 changes over Relay: ${partial} partial-update bytes versus ${full} full-frame bytes (${(100 - partial / full * 100).toFixed(1)}% fewer). Still pixels retained, idle image traffic zero, missing base recovered.`);
  } finally {
    marker.kill();
    await exit;
    await close();
    await page.evaluate(() => { window.desktopFrameTrace.legacy = false; });
    await open();
  }
}
