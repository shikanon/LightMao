// node scripts/qa-voice-offline.mjs — no API key, real microphone or local actions.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright';
import { qaArtifactDirectory } from './verification-output.mjs';

const output = await qaArtifactDirectory('voice-offline');
const profile = await mkdtemp(join(tmpdir(), 'lightmao-offline-voice-'));
const errors = [];
let desktop;
const stats = () => desktop.evaluate(() => globalThis.voiceQA.stats);
async function waitFor(check, message) {
  const deadline = Date.now() + 7500;
  while (Date.now() < deadline) {
    if (check(await stats())) return;
    await delay(40);
  }
  assert.fail(message + ' ' + JSON.stringify(await stats()));
}
try {
  await mkdir(output, { recursive: true });
  await writeFile(join(profile, 'voice-bailian.bin'), 'offline');
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(LIGHTMAO_|DASHSCOPE_|ELECTRON_RUN_AS_NODE$)/.test(name)) delete env[name];
  }
  env.LIGHTMAO_QA_PROFILE = profile;
  desktop = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    args: [fileURLToPath(new URL('./qa-voice-offline-entry.cjs', import.meta.url))],
    env,
  });
  const watch = (page) => {
    page.setDefaultTimeout(7500);
    page.on('pageerror', error => errors.push(error.message));
  };
  desktop.windows().forEach(watch);
  desktop.on('window', watch);
  const pet = await desktop.firstWindow();
  const opened = desktop.waitForEvent('window', { timeout: 7500 });
  await pet.locator('#voice').click();
  const panel = await opened;
  const status = text => panel.locator('#status').getByText(text, { exact: true }).waitFor();
  const send = (type, text, final = true) =>
    desktop.evaluate((_, event) => globalThis.voiceQA.emit(event), { type, text, final });
  await waitFor(s => s.frames >= 5, 'No 40 ms microphone frames');
  await status('正在聆听');
  assert.equal(await pet.locator('#voice').getAttribute('aria-expanded'), 'true');
  assert.equal(await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().some(win => win.isFocused())), false);
  assert.equal(await panel.evaluate(async () => {
    try {
      const camera = await navigator.mediaDevices.getUserMedia({ video: true });
      camera.getTracks().forEach(track => track.stop());
      return 'granted';
    } catch (error) { return error.name; }
  }), 'NotAllowedError');

  await send('user', '你好，轻喵');
  await send('assistant', '你好呀，我们聊点什么？');
  await desktop.evaluate(() => globalThis.voiceQA.emit({ type: 'audio', audio: new Uint8Array(48000 * 4) }));
  await status('轻喵说话中');
  assert.equal(await panel.locator('#user').innerText(), '你好，轻喵');
  assert.equal(await panel.locator('#assistant').innerText(), '你好呀，我们聊点什么？');
  await panel.screenshot({ path: join(output, 'chat.png') });
  await panel.locator('#cancel').click();
  await status('正在聆听');
  await waitFor(s => s.interrupted === 1, 'Missing interrupt');
  await panel.locator('#mute').click();
  await status('麦克风已静音');
  await waitFor(s => s.mutes[0] === true, 'Missing mute');
  const paused = (await stats()).frames;
  await delay(250);
  assert.equal((await stats()).frames, paused);
  await panel.locator('#mute').click();
  await waitFor(s => s.frames > paused + 2, 'Microphone did not resume');
  assert.deepEqual((await stats()).mutes, [true, false]);

  await panel.locator('#control').click();
  await status('等待指令');
  assert.equal((await stats()).closed, 1);
  await send('interrupt');
  await send('user', '向下滚动');
  await send('action', '正在操作…', false);
  await status('操作中');
  await send('action', '已向下滚动');
  await status('等待指令');
  assert.equal(await panel.locator('#assistant').innerText(), '已向下滚动');
  await panel.screenshot({ path: join(output, 'control.png') });
  await send('error', '语音连接中断，请检查网络后重试。');
  await status('连接中断');
  await panel.locator('#retry').click();
  await status('等待指令');
  await panel.locator('#stop').click();
  await waitFor(s => s.closed === 3, 'Session was not closed');
  await pet.locator('#voice[aria-expanded=false]').waitFor();
  assert(panel.isClosed());

  // The same hotkey must start and dismiss the panel even without the pet.
  const next = desktop.waitForEvent('window', { timeout: 7500 });
  await desktop.evaluate(() => {
    globalThis.voiceQA.pet.update({ enabled: false });
    globalThis.voiceQA.pet.toggleVoice('control');
  });
  const standalone = await next;
  await standalone.getByText('等待指令', { exact: true }).waitFor();
  const closed = standalone.waitForEvent('close');
  await desktop.evaluate(() => globalThis.voiceQA.pet.toggleVoice('control'));
  await closed;
  await waitFor(s => s.closed === 4, 'Hotkey did not stop capture');
  const result = await stats();
  assert.deepEqual(result.modes, ['chat', 'control', 'control', 'control']);
  assert.equal(result.badFrames, 0);
  assert.deepEqual(errors, []);
  await writeFile(join(output, 'receipt.json'), JSON.stringify({ passed: true, ...result, errors }, null, 2));
  console.log('Verified offline voice capture, camera denial, playback, mute, interrupt, mode switch, retry and shutdown.', output);
} finally {
  await desktop?.close();
  await rm(profile, { recursive: true, force: true });
}
