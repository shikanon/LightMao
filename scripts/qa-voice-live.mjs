// Explicit live smoke test. Uses a synthetic WAV as Chromium's only microphone
// and a disposable desktop profile. Control mode really opens Calculator.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright';
import { qaArtifactDirectory } from './verification-output.mjs';
import { createMockApi } from './mock-model.ts';

const [mode, clip] = process.argv.slice(2);
const credential = process.env.LIGHTMAO_QA_VOICE_KEY;
if (!credential || !['chat', 'control'].includes(mode) || !clip?.endsWith('.wav'))
  throw Error('Set LIGHTMAO_QA_VOICE_KEY to a test Bailian key and specify chat|control plus a WAV file');
const output = await qaArtifactDirectory('voice-live');
const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-voice-live-'));
const api = await createMockApi({ dataDir, demo: true });
let desktop, voice;
try {
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const profile = join(dataDir, 'profile');
  await mkdir(profile);
  const login = await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} });
  const saved = await api.app.inject({
    method: 'PUT', url: '/api/admin/credentials/bailian',
    headers: { authorization: 'Bearer ' + login.json().token },
    payload: { revision: 0, secret: credential },
  });
  assert.equal(saved.statusCode, 200);
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(ARK_|OSS_|DOUBAO_|DASHSCOPE_|LIGHTMAO_|WECHAT_PAY_|ELECTRON_RUN_AS_NODE$)/.test(name))
      delete env[name];
  }
  Object.assign(env, { LIGHTMAO_API_URL: api.app.listeningOrigin, LIGHTMAO_USER_DATA_DIR: profile,
    LIGHTMAO_QA_PROFILE: profile, LIGHTMAO_DATA_DIR: dataDir });
  const entry = join(dataDir, 'voice.cjs');
  // Feed a real MediaStream from the WAV. Chromium's file-backed fake device
  // on macOS can emit all zeroes while its capture clock is still running.
  const samples = (await readFile(clip)).toString('base64');
  await writeFile(entry, `
    const { app } = require('electron');
    app.commandLine.appendSwitch('use-fake-device-for-media-stream');

    app.commandLine.appendSwitch('mute-audio');
    app.on('web-contents-created', (_, contents) => {
      contents.once('dom-ready', () => {
        if (!contents.getURL().endsWith('/pet/voice.html')) return;
        contents.executeJavaScript(${JSON.stringify(`
          navigator.mediaDevices.getUserMedia = async () => {
            const ctx = new AudioContext();
            const source = ctx.createBufferSource();
            source.buffer = await ctx.decodeAudioData(Uint8Array.from(atob('${samples}'), c => c.charCodeAt(0)).buffer);
            const mic = ctx.createMediaStreamDestination();
            source.connect(mic);
            source.start(ctx.currentTime + .25);
            window.qaMic = {ctx, source, mic};
            return mic.stream;
          };
          true;`)});
      });
    });
    require(${JSON.stringify(resolve('scripts/qa-desktop-entry.cjs'))});
  `);
  desktop = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'), args: ['--use-fake-device-for-media-stream', entry], cwd: resolve('.'), env,
  });
  const page = await desktop.firstWindow();
  const errors = [];
  desktop.on('window', window => window.on('pageerror', error => errors.push(error.message)));
  await desktop.evaluate(({ipcMain}) => {
    globalThis.qaStream = { frames: 0, peak: 0 };
    ipcMain.on('lightmao:voice-audio', (_, bytes) => {
      globalThis.qaStream.frames++;
      const samples = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
      globalThis.qaStream.peak = Math.max(globalThis.qaStream.peak, ...samples);
    });
  });
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  await desktop.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('settings').click());
  await page.getByRole('button', { name: '桌面宠物', exact: true }).click();
  await page.getByRole('button', { name: /语音聊天/ }).waitFor();
  assert.equal(await page.getByLabel('百炼 API Key').count(), 0);
  const petOpened = desktop.waitForEvent('window');
  await page.getByRole('switch', { name: '显示桌面宠物' }).click();
  const pet = await petOpened;
  await pet.locator('#voice').waitFor({ state: 'attached' });
  await page.screenshot({ path: join(output, 'settings.png') });
  const opened = desktop.waitForEvent('window');
  if (mode === 'chat') await pet.locator('.pet-toolbar').hover().then(() => pet.locator('#voice').click());
  else await page.getByRole('button', { name: /操作电脑/ }).click();
  voice = await opened;
  await voice.waitForLoadState('domcontentloaded');
  await voice.evaluate(() => {
    window.qa = { frames: 0, bytes: 0, samples: 0, playing: false };
    window.lightmaoVoice.onEvent(event => {
      if (event.type === 'audio') {
        window.qa.frames++;
        window.qa.bytes += event.audio.length;
        if (new Int16Array(event.audio.buffer).some(v => Math.abs(v) > 200)) window.qa.samples++;
      }
    });
    new MutationObserver(() => {
      if (document.querySelector('#status').textContent.includes('轻喵说话中')) window.qa.playing = true;
    }).observe(document.body, { subtree: true, childList: true });
  });
  await voice.waitForFunction(mode => {
    const reply = document.querySelector('#assistant').textContent;
    return !document.querySelector('#error').hidden ||
      (mode === 'chat' ? reply && window.qa.samples && window.qa.playing : reply.includes('已打开'));
  }, mode, { timeout: 12000 });
  await voice.waitForTimeout(800);
  const proof = await voice.evaluate(() => ({ ...window.qa,
    user: document.querySelector('#user').textContent,
    reply: document.querySelector('#assistant').textContent,
    error: document.querySelector('#error').textContent,
  }));
  const input = await desktop.evaluate(() => globalThis.qaStream);
  assert(input.frames && input.peak > 200);
  console.log(JSON.stringify({ input, ...proof }));
  assert.equal(proof.error, '');
  assert.match(proof.user, mode === 'chat' ? /早上好/ : /计算器/);
  if (mode === 'control') assert.match(proof.reply, /^已打开/);
  else assert(proof.frames > 0 && proof.samples > 0 && proof.playing);
  await voice.screenshot({ path: join(output, mode + '.png') });
  await Promise.all([voice.waitForEvent('close'), voice.locator('#stop').click()]);
  assert.deepEqual(errors, []);
  await writeFile(join(output, mode + '.json'), JSON.stringify(proof));
} catch (error) {
  if (voice && !voice.isClosed()) {
    console.error(await desktop.evaluate(() => globalThis.qaStream));
    await voice.screenshot({ path: join(output, mode + '-error.png') }).catch(() => {});
    console.error(await voice.locator('body').innerText().catch(() => ''));
  }
  throw error;
} finally {
  await desktop?.close();
  api.app.server.closeAllConnections();
  await api.app.close();
  await rm(dataDir, { recursive: true, force: true });
}
