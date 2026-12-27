// Native smoke test. The PID guard is part of the native adapter, so a focus
// change can never redirect this test's typing or clicks into the user's app.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron } from 'playwright';
import { qaArtifactDirectory } from './verification-output.mjs';

const require = createRequire(import.meta.url);
const { createVoiceControl, runDriver } = require('../apps/desktop/voice-control.cjs');
if (!['darwin', 'win32'].includes(process.platform)) throw Error('Requires macOS or Windows');
const data = await mkdtemp(join(tmpdir(), 'lightmao-voice-controls-'));
const output = await qaArtifactDirectory('voice-control');
let desktop;
try {
  const entry = join(data, 'fixture.cjs');
  await writeFile(
    entry,
    `
    const { app, BrowserWindow } = require('electron');
    app.setPath('userData', __dirname);
    let win;
    app.whenReady().then(async () => {
      app.setAccessibilitySupportEnabled(true);
      win = new BrowserWindow({ width: 520, height: 320 });
      await win.loadFile(__dirname + '/fixture.html');
      win.show();
      win.focus();
    });`,
  );
  await writeFile(
    join(data, 'fixture.html'),
    `<!doctype html><meta charset="utf-8">
    <title>语音控制测试</title><style>body{font:16px system-ui;margin:40px}input,button{font:inherit;padding:8px}</style>
    <h2>本机操作</h2><input autofocus aria-label="留言"><button onclick="this.innerText='已提交'">提交</button>
    <p><button>同名</button><button>同名</button></p>`,
  );
  desktop = await _electron.launch({ executablePath: require('electron'), args: [entry] });
  const page = await desktop.firstWindow();
  await page.locator('input').focus();
  await page.waitForFunction(() => document.hasFocus());
  const expectedPid = desktop.process().pid;
  const control = createVoiceControl({
    run: (platform, command, signal) => {
      assert.notEqual(command.action, 'open');
      return runDriver(platform, { ...command, expectedPid }, signal);
    },
  });
  const say = (text) => control.execute(text, AbortSignal.timeout(10000));
  assert.match(await say('当前窗口'), /Electron/i);
  const labels = await say('读一下当前窗口');
  assert.match(labels, /提交/);
  await assert.rejects(say('点击无此项'), /没有找到/);
  await assert.rejects(say('点击同名'), /同名/);
  await say('输入「语音测试 123」');
  await page.waitForFunction(() => document.querySelector('input').value === '语音测试 123', null, {
    timeout: 1800,
  });
  await say('全选');
  await page.waitForFunction(
    () => {
      const input = document.querySelector('input');
      return input.selectionStart === 0 && input.selectionEnd === input.value.length;
    },
    null,
    { timeout: 1800 },
  );
  await say('点击提交');
  await page.getByText('已提交', { exact: true }).waitFor({ timeout: 1800 });
  await page.screenshot({ path: join(output, 'native.png') });
  if (process.argv.includes('--calculator')) {
    // Explicitly opt into opening a system app. Never type or click after launch.
    assert.match(await say('当前窗口'), /Electron/i);
    const driver = createVoiceControl();
    const launch = await driver.execute('打开计算器', AbortSignal.timeout(10000));
    assert.match(launch, /^已打开/);
    assert.equal(await driver.execute('当前窗口'), launch.replace('已打开', '当前应用是'));
    console.log('Verified system calculator foreground handoff');
  }
  console.log(
    'Verified native read, missing/duplicate control rejection, Unicode typing, select all and click on',
    process.platform,
    output,
  );
} finally {
  await desktop?.close();
  await rm(data, { recursive: true, force: true });
}
