// Exercise real desktop IPC, the authenticated renderer and the local Agent.
// Only the ASR utterance and upstream model response are fixtures. This test
// never opens a microphone or reads API keys from the user's desktop profile.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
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
const api = await createMockApi({ dataDir, demo: true }, undefined, file);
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
    executablePath, args: packaged ? [] : [entry], cwd: packaged ? dataDir : resolve('.'), env,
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
  // A new profile can get straight from the failed call to the key field.
  const opened = desktop.waitForEvent('window', { timeout: 8000 });
  await page.evaluate(() => window.lightmaoDesktop.openVoice('chat'));
  const panel = await opened;
  await panel.getByText(/请先在.*百炼 API Key/).waitFor({ timeout: 8000 });
  await panel.getByRole('button', { name: '语音设置' }).click();
  await page.getByLabel('百炼 API Key').waitFor();
  await page.screenshot({ path: join(output, 'voice-setup.png') });
  assert.deepEqual(errors, []);
  console.log('Verified voice Agent IPC, local file output, draft preservation and cancellation.', output);
} finally {
  gate.resolve();
  await desktop?.close();
  api.app.server.closeAllConnections();
  await api.app.close();
  await rm(dataDir, { recursive: true, force: true });
}
