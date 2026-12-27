// Exercise real desktop IPC, the authenticated renderer and the local Agent.
// Use Chromium's fake microphone and loopback providers with an isolated profile.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { glob, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron } from 'playwright';
import { createMockApi } from './mock-model.ts';
import { qaArtifactDirectory } from './verification-output.mjs';

const output = await qaArtifactDirectory('voice-agent');
const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-voice-'));
const file = { path: '语音操作.md', content: '# 语音操作\n\n这是测试文件。' };
const provider = new WebSocketServer({ host: '127.0.0.1', port: 0 });
await once(provider, 'listening');
const secret = 'sk-' + randomUUID();
const providerCalls = [];
provider.on('connection', (socket, req) => {
  const call = { authorized: req.headers.authorization === 'Bearer ' + secret, model: req.url, frames: 0 };
  providerCalls.push(call);
  const send = (type, data = {}) => socket.send(JSON.stringify({ type, ...data }));
  socket.on('message', data => {
    const event = JSON.parse(data.toString());
    if (event.type === 'session.update') send('session.updated');
    if (event.type === 'input_audio_buffer.append' && ++call.frames === 1)
      send('conversation.item.input_audio_transcription.text', { text: '收到模拟音频' });
  });
  send('session.created');
});
const api = await createMockApi({
  dataDir, demo: true, petVoiceEndpoint: 'ws://127.0.0.1:' + provider.address().port,
}, undefined, file);
const gate = Promise.withResolvers();
let desktop, hold = false;
api.app.addHook('onRequest', async (req) => {
  if (hold && req.url === '/api/v1/chat/completions') await gate.promise;
});
try {
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const profile = join(dataDir, 'profile');
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(ARK_|OSS_|DOUBAO_|DASHSCOPE_|LIGHTMAO_|WECHAT_PAY_|ELECTRON_RUN_AS_NODE$)/.test(name))
      delete env[name];
  }
  Object.assign(env, {
    LIGHTMAO_API_URL: api.app.listeningOrigin,
    LIGHTMAO_USER_DATA_DIR: profile,
    LIGHTMAO_QA_PROFILE: profile,
    LIGHTMAO_DATA_DIR: dataDir,
  });

  const packaged = process.argv.includes('--packaged');
  let entry = resolve('scripts/qa-desktop-entry.cjs');
  if (!packaged && process.env.LIGHTMAO_QA_WEB_ROOT) {
    // Let developers verify a private Vite output without replacing dist/web.
    const shim = join(dataDir, 'entry.cjs');
    await writeFile(shim, `
      const transport = require(${JSON.stringify(resolve('apps/desktop/transport.cjs'))});
      const install = transport.installTransport;
      transport.installTransport = options => install({
        ...options, webRoot: ${JSON.stringify(resolve(process.env.LIGHTMAO_QA_WEB_ROOT))}
      });
      require(${JSON.stringify(entry)});
    `);
    entry = shim;
  }

  const receipt = packaged ? JSON.parse(await readFile('release/latest-desktop.json', 'utf8')) : null;
  const executablePath = packaged
    ? process.platform === 'win32' ? receipt.exe : join(receipt.app, 'Contents/MacOS/LightMao')
    : createRequire(import.meta.url)('electron');
  desktop = await _electron.launch({
    executablePath, args: [...(packaged ? [] : [entry]), '--use-fake-device-for-media-stream', '--mute-audio'], cwd: packaged ? dataDir : resolve('.'), env,
  });
  assert.equal(await desktop.evaluate(({ app }) => app.isPackaged), packaged);
  const page = await desktop.firstWindow();
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  const login = await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} });
  const grant = await api.app.inject({
    method: 'PATCH', url: '/api/plugins/writer',
    headers: { authorization: 'Bearer ' + login.json().token },
    payload: { installed: true, enabled: true },
  });
  assert.equal(grant.statusCode, 200);
  await desktop.evaluate(({ ipcMain }) => {
    globalThis.voiceUpdates = [];
    ipcMain.on('lightmao:voice-task-update', (_, value) => globalThis.voiceUpdates.push(value));
  });
  const send = (task) => desktop.evaluate(({ BrowserWindow }, payload) => {
    const target = BrowserWindow.getAllWindows().find(w =>
      w.webContents.getURL().startsWith('https://desktop.lightmao.invalid/'));
    target.webContents.send('lightmao:voice-task', payload);
  }, task);
  const until = async (id, check) => {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const last = await desktop.evaluate(() => globalThis.voiceUpdates.at(-1));
      if (last?.id === id && check(last)) return last;
      await delay(50);
    }
    throw Error('Missing voice task reply for ' + id);
  };
  const editor = page.getByRole('textbox', { name: '发送消息', exact: true });
  const draft = '这是未发出的草稿';
  await editor.fill(draft);
  const task = { id: 'agent', command: '请在当前项目里写入语音操作.md' };
  await send(task);
  const outcome = await until(task.id, event => event.status !== 'running');
  assert.equal(outcome.status, 'completed', outcome.text);
  await page.getByText(task.command, { exact: true }).first().waitFor();
  assert.equal(await editor.inputValue(), draft);
  const files = await Array.fromAsync(glob('workspaces/*/*/' + file.path, { cwd: dataDir }));
  assert.equal(files.length, 1);
  assert.equal(await readFile(join(dataDir, files[0]), 'utf8'), file.content);
  await page.screenshot({ path: join(output, 'voice-agent.png') });

  hold = true;
  await send({ id: 'cancel', command: '整理项目目录' });
  const started = await until('cancel', event => event.text === '正在执行任务' || event.status === 'error');
  assert.equal(started.status, 'running', started.text);
  await send({ id: 'cancel', command: '', cancel: true });
  const stopped = await until('cancel', event => event.status !== 'running');
  assert.equal(stopped.text, '已停止语音任务');
  assert.equal(await editor.inputValue(), draft);
  // No profile secret is required. A failed call can be retried immediately
  // once the administrator enables the service, without restarting the app.
  await desktop.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('settings').click());
  await page.getByRole('button', { name: '桌面宠物', exact: true }).click();
  const chat = page.getByRole('button', { name: /语音聊天/ });
  await chat.waitFor();
  assert(await chat.isEnabled());
  assert(await page.getByRole('button', { name: /操作电脑/ }).isEnabled());
  assert(await page.getByRole('switch', { name: '语音操作快捷键' }).isEnabled());
  assert.equal(await page.locator('.desktop-pet-settings input[type=password]').count(), 0);
  assert.doesNotMatch(await page.locator('.desktop-pet-settings').innerText(), /API Key|密钥|已保存在本机/);
  await page.screenshot({ path: join(output, 'voice-setup.png') });
  const opened = desktop.waitForEvent('window', { timeout: 8000 });
  await chat.click();
  const panel = await opened;
  await panel.getByText(/联系管理员/).waitFor({ timeout: 8000 });
  assert.equal(providerCalls.length, 0);
  assert.equal(await panel.locator('#settings').count(), 0);
  await panel.screenshot({ path: join(output, 'voice-unavailable.png') });
  const saved = await api.app.inject({
    method: 'PUT', url: '/api/admin/credentials/bailian',
    headers: { authorization: 'Bearer ' + login.json().token },
    payload: { revision: 0, secret },
  });
  assert.equal(saved.statusCode, 200);
  assert(!saved.body.includes(secret));
  await panel.locator('#retry').click();
  await panel.locator('#user').getByText('收到模拟音频').waitFor({ timeout: 8000 });
  await panel.screenshot({ path: join(output, 'voice-connected.png') });
  await panel.locator('#control').click();
  await panel.getByText('等待指令', { exact: true }).waitFor({ timeout: 8000 });
  await panel.locator('#user').getByText('收到模拟音频').waitFor({ timeout: 8000 });
  assert.equal(providerCalls.length, 2);
  assert(providerCalls.every(call => call.authorized && call.frames > 0));
  assert.match(providerCalls[0].model, /omni/);
  assert.match(providerCalls[1].model, /asr/);
  await Promise.all([
    panel.waitForEvent('close', { timeout: 8000 }),
    desktop.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('logout').click()),
  ]);
  assert.deepEqual(errors, []);
  console.log('Verified Agent IPC, no client key, admin activation, retry, both voice modes and logout.', output);
} finally {
  gate.resolve();
  await desktop?.close();
  api.app.server.closeAllConnections();
  await api.app.close();
  for (const socket of provider.clients) socket.terminate();
  provider.close();
  await rm(dataDir, { recursive: true, force: true });
}
