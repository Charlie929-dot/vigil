const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(electron, [__filename], { env, stdio: 'inherit', timeout: 30000 });
  process.exit(result.status ?? 1);
}
const { app, BrowserWindow, ipcMain } = electron;
const { focusMainWindow } = require('../dist-electron/electron/windowActivation');
const { createWindowFullscreen } = require('../dist-electron/electron/windowFullscreen');
const source = fs.readFileSync(path.join(__dirname, '../electron/main.ts'), 'utf8');
assert.ok(source.split('app.whenReady()')[0].includes("app.commandLine.appendSwitch('disable-gpu-compositing')"));
app.commandLine.appendSwitch('disable-gpu-compositing');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
app.whenReady().then(async () => {
  const main = new BrowserWindow({
    webPreferences: { preload: path.resolve(__dirname, '../dist-electron/electron/preload.js'), sandbox: true },
    show: false, frame: false, transparent: true, thickFrame: false,
    backgroundColor: '#00000000', width: 920, height: 620, title: 'VIGIL frame test' });
  main.removeMenu();
  await main.loadURL('data:text/html,<body style="margin:0"><div style="margin:60px;background:red;height:300px">test</div>');
  const modal = new BrowserWindow({ show: false, parent: main, modal: true, width: 250, height: 150 });
  const capture = async rect => {
    const deadline = Date.now() + 1500;
    do {
      const frame = await main.webContents.capturePage(rect);
      if (!frame.isEmpty()) return frame;
      await delay(16);
    } while (Date.now() < deadline);
    throw Error('No composited frame after showing the window');
  };
  const check = async () => {
    const frame = await capture();
    const pixels = frame.toBitmap();
    assert.equal(pixels[3], 0);
    assert.equal(pixels[4 * (150 * frame.getSize().width + 150) + 3], 255);
  };
  for (let i = 0; i < 5; i++) {
    main.show();
    main.focus();
    await delay(100);
    await check();
    modal.show();
    await delay(100);
    assert.equal(main.isEnabled(), false);
    focusMainWindow(main);
    assert.ok(!main.isFocused());
    await check();
    modal.hide();
    main.hide();
  }
  const wc = main.webContents;
  let finished = 0;
  ipcMain.handle('vigil:window-faded', (_event, id) => { finished = id; });
  const alpha = async () => (await capture({ x: 150, y: 150, width: 2, height: 2 })).toBitmap()[3];
  const sample = async (opening, id) => {
    const values = [];
    const start = Date.now();
    while (Date.now() - start < 1000) {
      values.push(await alpha());
      if (opening ? values.at(-1) === 255 : finished === id) break;
      await delay(12);
    }
    console.log(opening ? 'show' : 'hide', values.join(' '));
    assert.equal(values.at(-1), opening ? 255 : 0);
    assert.ok(values.every((v, i) => !i || (opening ? v >= values[i-1] : v <= values[i-1])));
    if (!opening) assert.equal(finished, id);
  };
  main.show();
  await delay(120);
  for (let i = 1; i <= 5; i++) {
    wc.send('vigil:window-fade', i);
    await sample(false, i);
    main.hide();
    await delay(150);
    main.show();
    assert.equal(await alpha(), 0);
    wc.send('vigil:window-fade', null);
    await sample(true, i);
  }
  // An occluded main window can time out before it presents a transparent
  // frame. Reopen with a fully opaque stale frame and verify the reveal barrier.
  let expectedReveal = 42;
  let painted = false;
  let visible = false;
  ipcMain.handle('vigil:window-painted', async (_event, id) => {
    assert.equal(id, expectedReveal);
    assert.equal(await alpha(), 0);
    main.setShape([]);
    painted = true;
  });
  ipcMain.handle('vigil:window-visible', () => { visible = true; });
  main.setShape([{ x: 0, y: 0, width: 1, height: 1 }]);
  main.hide();
  await delay(150);
  main.show();
  wc.send('vigil:window-fade', null, 42, true);
  for (let i = 0; i < 100 && !painted; i++) await delay(20);
  assert.ok(painted);
  await sample(true, 42);
  assert.ok(visible);
  // Reverse a fold while the taskbar entry still exists. Focus the existing
  // window without a second show event and never expose the stale opaque frame.
  const cover = new BrowserWindow({ ...main.getBounds(), show: false, frame: false });
  let shows = 0;
  main.on('show', () => { shows++; });
  cover.show();
  cover.focus();
  await delay(100);
  assert.ok(main.isVisible() && !main.isFocused());
  wc.send('vigil:window-fade', 7);
  // Unmasked folds now have zero duration. Reverse before the paint callbacks.
  expectedReveal = 43;
  painted = visible = false;
  main.setShape([{ x: 0, y: 0, width: 1, height: 1 }]);
  wc.send('vigil:window-fade', null, expectedReveal, true);
  focusMainWindow(main);
  assert.equal(main.isAlwaysOnTop(), false);
  for (let i = 0; i < 100 && !painted; i++) await delay(20);
  assert.ok(painted);
  await sample(true, expectedReveal);
  assert.ok(visible && main.isFocused());
  assert.equal(shows, 0);
  assert.equal(finished, 5);
  cover.destroy();
  wc.send('vigil:window-fade', 6);
  wc.send('vigil:window-fade', null);
  await delay(300);
  assert.equal(finished, 5);
  await check();
  // Fullscreen enter/exit must mask the layered HWND until the renderer commits
  // two frames at the new viewport dimensions, preventing cropped/deformed flashes.
  let fsMasked = false;
  let fsUnmaskedCount = 0;
  ipcMain.handle('vigil:fullscreen-painted', () => {
    if (!fsMasked) return;
    fsMasked = false;
    fsUnmaskedCount++;
    main.setShape([]);
  });
  const fsController = createWindowFullscreen(
    () => main,
    () => undefined,
    undefined,
    undefined,
    (win) => {
      fsMasked = true;
      win.setShape([{ x: 0, y: 0, width: 1, height: 1 }]);
      return {
        reapply: () => { if (fsMasked) win.setShape([{ x: 0, y: 0, width: 1, height: 1 }]); },
        release: () => { fsMasked = false; win.setShape([]); },
      };
    },
  );
  const fadeOutBeforeSwitch = () => wc.executeJavaScript(`new Promise((resolve) => {
    const anim = document.body.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 40, easing: 'ease-out', fill: 'both' });
    anim.onfinish = () => requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  })`);
  const fadeInAfterSwitch = () => wc.executeJavaScript(`new Promise((resolve) => {
    const anim = document.body.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 40, easing: 'ease-out', fill: 'both' });
    anim.onfinish = () => { anim.cancel(); requestAnimationFrame(() => resolve()); };
  })`);
  const waitRendererResizeAndConfirm = (prevW, prevH) => wc.executeJavaScript(`new Promise((resolve) => {
    const done = () => requestAnimationFrame(() => requestAnimationFrame(async () => {
      await window.vigilDesktop.confirmFullscreenPaint();
      resolve({ width: window.innerWidth, height: window.innerHeight });
    }));
    if (window.innerWidth !== ${prevW} || window.innerHeight !== ${prevH}) return done();
    const onResize = () => { window.removeEventListener('resize', onResize); done(); };
    window.addEventListener('resize', onResize);
  })`);
  const normBounds = main.getBounds();
  await fadeOutBeforeSwitch();
  assert.equal(await alpha(), 0);
  const enterWait = waitRendererResizeAndConfirm(normBounds.width, normBounds.height);
  assert.equal(fsController.set(true), true);
  const fsViewport = await enterWait;
  assert.ok(fsViewport.width > normBounds.width && fsViewport.height > normBounds.height);
  assert.equal(fsMasked, false);
  assert.equal(fsUnmaskedCount, 1);
  assert.equal(await alpha(), 0);
  await fadeInAfterSwitch();
  const fsFrame = await capture();
  assert.ok(fsFrame.getSize().width >= fsViewport.width);
  assert.equal(await alpha(), 255);

  await fadeOutBeforeSwitch();
  assert.equal(await alpha(), 0);
  const exitWait = waitRendererResizeAndConfirm(fsViewport.width, fsViewport.height);
  assert.equal(fsController.set(false), false);
  const restoredViewport = await exitWait;
  assert.ok(restoredViewport.width < fsViewport.width && restoredViewport.height < fsViewport.height);
  assert.equal(fsMasked, false);
  assert.equal(fsUnmaskedCount, 2);
  assert.equal(await alpha(), 0);
  await fadeInAfterSwitch();
  await check();
  console.log(app.getGPUFeatureStatus().gpu_compositing);
  assert.ok(app.getGPUFeatureStatus().gpu_compositing.startsWith('disabled'));
  console.log('Windows frame lifecycle passed');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
