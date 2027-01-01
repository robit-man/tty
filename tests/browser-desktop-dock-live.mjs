import {openDesktopMenu} from './desktop-menus-live.mjs';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

// The private gateway fixture exposes Full desktop (960×640, blue) and
// Test window (450×300, red), each through the actual desktop helper protocol.
const {chromium, devices} = await import(pathToFileURL(process.env.TTY_PLAYWRIGHT).href);
const site = process.env.TTY_SITE_URL || 'https://tty.pointblankllc.com/';
const fixture = process.env.TTY_DESKTOP_SHARE_FIXTURE;
const key = (await readFile(fixture + '/relay-key', 'utf8')).trim();
const user = (await readFile(fixture + '/ssh-user', 'utf8')).trim();
const browser = await chromium.launch({executablePath:process.env.TTY_CHROMIUM,
  args:['--no-sandbox', '--allow-insecure-localhost']});

async function open(mobile) {
  const context = await browser.newContext({...mobile ? devices['iPhone 15'] : {viewport:{width:1440,height:900}},
    ignoreHTTPSErrors:true});
  const page = await context.newPage();
  page.on('pageerror', error => console.error('Page error:', error.message));
  if (process.env.TTY_STAGE) await page.route(site, route => route.fulfill({path:process.env.TTY_STAGE, contentType:'text/html'}));
  await page.goto(site);
  await page.locator('#endpoint').fill(key);
  await page.locator('#username').fill(user);
  await page.locator('#connect').click();
  await page.getByText('NATIVE_BROKER_SSH_READY',{exact:true}).waitFor({timeout:30000});
  await page.getByRole('button',{name:'Open desktop for terminal pane 1'}).click();
  await expectSource(page, 0, 'Full desktop', [960,640]);
  return page;
}
const panels = page => page.locator('#panes .terminal-panel');
async function expectSource(page, index, name, size) {
  const panel = panels(page).nth(index);
  await panel.locator('.desktop-screen').waitFor({timeout:30000});
  await page.waitForFunction(({index,size}) => {
    const canvas = document.querySelectorAll('#panes .terminal-panel')[index]?.querySelector('.desktop-screen');
    return canvas && !canvas.hidden && canvas.width === size[0] && canvas.height === size[1];
  }, {index,size}, {timeout:30000});
  assert.equal(await panel.locator('.desktop-source-label').textContent(),name);
}
async function source(panel, name, mobile = false) {
  const menu = panel.locator('.desktop-source-menu');
  if (!await menu.isVisible()) {
    await openDesktopMenu(panel, 'Desktop controls');
    await panel.locator('.desktop-source')[mobile ? 'tap' : 'click']();
  }
  const item = menu.getByRole('button',{name,exact:true});
  await item.waitFor();
  return item;
}
async function dragMouse(page, item, target, {cancel = false} = {}) {
  const box = await item.boundingBox();
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
  await page.mouse.down();
  await page.mouse.move(target.x,target.y,{steps:12});
  if (!cancel) await page.locator('.dock-target[data-highlight=true]').waitFor({timeout:5000});
  const preview = cancel ? null : await page.locator('.dock-target[data-highlight=true]').boundingBox();
  await page.mouse.up();
  return preview;
}

try {
  const page = await open(false);
  const outer = await panels(page).first().boundingBox();
  const window = await source(panels(page).first(),'Test window');
  const preview = await dragMouse(page,window,{x:outer.x+outer.width*.94,y:outer.y+outer.height*.5});
  assert(preview.height > outer.height*.95);
  await expectSource(page,0,'Full desktop',[960,640]);
  await expectSource(page,1,'Test window',[450,300]);
  assert.equal(await page.locator('#panes > .pane-split[data-axis=row] > .terminal-panel').count(),2);
  const right = await panels(page).nth(1).boundingBox();
  assert(Math.abs(preview.x-right.x-3)<3);
  await openDesktopMenu(panels(page).nth(1), 'Session tools');
  await panels(page).nth(1).getByRole('button',{name:/Return to terminal pane/}).click();
  await panels(page).nth(1).getByRole('button',{name:/Open desktop for terminal pane/}).click();
  await expectSource(page,1,'Test window',[450,300]);
  console.log('PASS mouse drag opens an independent application pane in the previewed right-hand grid slot');

  const desktop = await source(panels(page).nth(1),'Full desktop');
  const target = await panels(page).first().boundingBox();
  const vertical = await dragMouse(page,desktop,{x:target.x+target.width*.5,y:target.y+target.height*.94});
  assert(vertical.width > target.width*.95 && vertical.height < target.height*.6);
  await expectSource(page,0,'Full desktop',[960,640]);
  await expectSource(page,1,'Full desktop',[960,640]);
  await expectSource(page,2,'Test window',[450,300]);
  assert.equal(await page.locator('#panes > .pane-split[data-axis=row] > .pane-split[data-axis=column] > .terminal-panel').count(),2);
  console.log('PASS desktop sources can be dropped into a different pane and form nested rows and columns');

  const cancelled = await source(panels(page).nth(2),'Full desktop');
  await dragMouse(page,cancelled,{x:1,y:1},{cancel:true});
  assert.equal(await panels(page).count(),3);
  await expectSource(page,2,'Test window',[450,300]);
  await cancelled.click();
  await expectSource(page,2,'Full desktop',[960,640]);
  assert.equal(await panels(page).count(),3);
  console.log('PASS cancelled drops leave panes intact and ordinary source clicks still switch the current pane');

  const maximized = panels(page).nth(2);
  const previous = await maximized.boundingBox();
  await openDesktopMenu(maximized, 'Pane actions');
  await maximized.getByRole('button',{name:/Fill window with pane/}).click();
  await maximized.locator('.pane-pull-tab').click();
  const maximizedSource = await source(maximized,'Test window');
  await dragMouse(page,maximizedSource,{x:previous.x+previous.width*.5,y:previous.y+previous.height*.94});
  await expectSource(page,2,'Full desktop',[960,640]);
  await expectSource(page,3,'Test window',[450,300]);
  assert.equal(await page.locator('[data-full-window]').count(),0);
  console.log('PASS dragging from a maximized desktop reveals the workspace and docks into the intended grid slot');

  const drop = await panels(page).last().boundingBox();
  await dragMouse(page,page.locator('#add-session'),{x:drop.x+drop.width*.94,y:drop.y+drop.height*.5});
  await page.locator('#connect-dialog').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#connect-dialog').waitFor({state:'hidden'});
  assert.equal(await panels(page).count(),4);
  console.log('PASS ordinary new-terminal docking still opens its connection dialog');

  const phone = await open(true);
  const touch = await phone.context().newCDPSession(phone);
  const item = await source(panels(phone).first(),'Test window',true);
  const b = await item.boundingBox(), p = await panels(phone).first().boundingBox();
  const start = {x:b.x+b.width/2,y:b.y+b.height/2}, end = {x:p.x+p.width/2,y:p.y+p.height*.92};
  await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[start]});
  for (let step=1; step<=12; step++) {
    await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:start.x+(end.x-start.x)*step/12,y:start.y+(end.y-start.y)*step/12}]});
  }
  await phone.locator('.dock-target[data-highlight=true]').waitFor({timeout:5000});
  await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await expectSource(phone,0,'Full desktop',[960,640]);
  await expectSource(phone,1,'Test window',[450,300]);
  assert.equal(await phone.locator('#panes > .pane-split[data-axis=column] > .terminal-panel').count(),2);
  console.log('PASS a real touch drag docks an application below the original desktop on a phone viewport');
} finally {
  await browser.close();
}
