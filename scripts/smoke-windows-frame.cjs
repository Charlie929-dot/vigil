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
const { app, BrowserWindow } = electron;
const source = fs.readFileSync(path.join(__dirname, '../electron/main.ts'), 'utf8');
assert.ok(source.split('app.whenReady()')[0].includes("app.commandLine.appendSwitch('disable-gpu-compositing')"));
app.commandLine.appendSwitch('disable-gpu-compositing');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
app.whenReady().then(async () => {
  const main = new BrowserWindow({ show: false, frame: false, transparent: true, thickFrame: false,
    backgroundColor: '#00000000', width: 920, height: 620, title: 'VIGIL frame test' });
  main.removeMenu();
  await main.loadURL('data:text/html,<body style="margin:0"><div style="margin:60px;background:red;height:300px">test</div>');
  const modal = new BrowserWindow({ show: false, parent: main, modal: true, width: 250, height: 150 });
  const check = async () => {
    const frame = await main.webContents.capturePage();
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
    await check();
    modal.hide();
    main.hide();
  }
  console.log(app.getGPUFeatureStatus().gpu_compositing);
  assert.ok(app.getGPUFeatureStatus().gpu_compositing.startsWith('disabled'));
  console.log('Windows frame lifecycle passed');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
