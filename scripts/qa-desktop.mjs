import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron } from 'playwright';
import { createMockApi } from './mock-model.ts';
import { Store } from '../packages/shared/store.ts';
import { qaArtifactDirectory } from './verification-output.mjs';

const require = createRequire(import.meta.url);
const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-native-'));
const artifacts = await qaArtifactDirectory('qa-desktop');
await mkdir(artifacts, { recursive: true });
const imported = await mkdtemp(join(artifacts, 'imported-game-'));
await mkdir(join(imported, 'scripts'));
await writeFile(join(imported, 'project.godot'), 'config_version=5\n');
await writeFile(join(imported, 'README.md'), '# Existing game\n');
await writeFile(join(imported, 'scripts', 'player.gd'), 'extends Node\n# Native import fixture\n');
let time = Date.now();
const api = await createMockApi({
  dataDir,
  demo: true,
  secureCookies: true,
  auth: { now: () => time, accessTtlMs: 1000 },
});
await api.app.listen({ host: '127.0.0.1', port: 0 });
const apiBase = `http://127.0.0.1:${api.app.server.address().port}`;
const local = { store: new Store(join(dataDir, 'local.sqlite')) };
const env = {
  ...process.env,
  LIGHTMAO_API_URL: apiBase,
  LIGHTMAO_DATA_DIR: dataDir,
  LIGHTMAO_QA_PROFILE: join(dataDir, 'electron-profile'),
};
for (const key of Object.keys(env))
  if (/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_ADMIN_)/.test(key)) delete env[key];
delete env.ELECTRON_RUN_AS_NODE;
let app, window, preferences;
const errors = [],
  completed = [];
const record = (name) => {
  completed.push(name);
  console.log(JSON.stringify({ passed: name }));
};
try {
  app = await electron.launch({
    executablePath: require('electron'),
    args: ['scripts/qa-desktop-entry.cjs'],
    cwd: resolve('.'),
    env,
    timeout: 30000,
  });
  window = await app.firstWindow();
  window.setDefaultTimeout(12000);
  window.on('pageerror', (e) => errors.push(e.message));
  await window.getByRole('navigation', { name: '主导航' }).waitFor();
  preferences = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0],
      p = win.webContents.getLastWebPreferences();
    return {
      electron: process.versions.electron,
      node: process.versions.node,
      sandbox: p.sandbox,
      contextIsolation: p.contextIsolation,
      nodeIntegration: p.nodeIntegration,
      webSecurity: p.webSecurity,
    };
  });
  assert.equal(preferences.sandbox, true);
  assert.equal(preferences.contextIsolation, true);
  assert.equal(preferences.nodeIntegration, false);
  assert.equal(preferences.webSecurity, true);
  assert.equal(await window.evaluate(() => typeof process), 'undefined');
  assert.equal(await window.evaluate(() => typeof require), 'undefined');
  record('Actual Electron window renders with isolated, sandboxed renderer and no Node globals');
  const user = api.store.list('user').find((u) => u.email === 'demo@lightmao.local');
  assert.deepEqual(
    local.store.list('project', user.id).map((p) => p.name),
    ['我的工作区'],
  );
  assert.equal(await window.locator('.model-choice option[value="demo"]').count(), 0);
  const created = window.waitForResponse(
    (response) =>
      response.url().endsWith('/local/sessions') &&
      response.request().method() === 'POST' &&
      response.ok(),
  );
  await window.locator('button.new-chat').click();
  const session = await (await created).json();
  await window.waitForFunction(
    ({ userId, sessionId }) => sessionStorage.getItem(`lightmao.active.${userId}`) === sessionId,
    { userId: user.id, sessionId: session.id },
  );
  await window
    .getByRole('textbox', { name: '发送消息', exact: true })
    .fill('检查当前游戏项目，整理目录与引擎配置。');
  await window.getByRole('button', { name: '发送消息', exact: true }).click();
  let run;
  for (let i = 0; i < 160; i++) {
    run = local.store.list('run', user.id).at(-1);
    if (run?.status === 'completed') break;
    await delay(50);
  }
  assert.equal(run?.status, 'completed');
  const trace = window.locator('.execution-trace[aria-label="执行记录"] .execution-toggle');
  await trace.waitFor();
  assert.equal(await trace.getAttribute('aria-expanded'), 'false');
  await trace.click();
  await window.locator('.execution-body').waitFor();
  assert.equal(await trace.getAttribute('aria-expanded'), 'true');
  assert(
    local.store
      .list('event', user.id)
      .some((e) => e.runId === run.id && e.type === 'tool.finished'),
  );
  await window.screenshot({
    path: join(artifacts, 'electron-execution.jpg'),
    type: 'jpeg',
    quality: 85,
    animations: 'disabled',
  });
  await trace.click();
  time += 1100;
  await window.reload();
  await trace.waitFor();
  assert.equal(await trace.getAttribute('aria-expanded'), 'false');
  record(
    'Native composer executes a real Pi tool loop; execution details expand and reload collapsed',
  );
  const workspace = local.store.get('project', session.projectId, user.id);
  const pagePath = '预览 文件/breakout.html';
  await mkdir(join(workspace.root, '预览 文件'));
  await writeFile(join(workspace.root, pagePath), '<h1>Preview</h1>');
  const saved = local.store.get('session', session.id, user.id);
  saved.messages.at(-1).text = '体验方式：打开 [页面文件](预览%20文件/breakout.html)，或双击项目里的 `预览 文件/breakout.html`。';
  local.store.put('session', user.id, saved);
  local.store.put('tool-detail', user.id, {
    id: 'qa-page', toolCallId: 'qa-page', ownerId: user.id, projectId: workspace.id,
    sessionId: session.id, runId: run.id, name: 'write_file', state: 'completed',
    argsSummary: JSON.stringify({ path: pagePath }), summary: '', isError: false, at: run.startedAt,
  });
  await app.evaluate(({ shell, clipboard }) => {
    globalThis.qaReveals = [];
    globalThis.qaCopies = [];
    globalThis.originalWrite = clipboard.writeText;
    clipboard.writeText = (path) => globalThis.qaCopies.push(path);
    shell.showItemInFolder = (path) => globalThis.qaReveals.push(path);
  });
  await window.reload();
  const links = window.locator('.assistant-body .project-file-link');
  await links.nth(2).waitFor();
  assert.deepEqual(await links.allTextContents(), Array(3).fill('breakout.html'));
  const preview = links.first();
  const reveal = window.getByRole('menuitem', { name: '打开文件地址', exact: true });
  const copy = window.getByRole('menuitem', { name: '复制文件地址', exact: true });
  await links.last().click({ button: 'right' });
  await reveal.waitFor();
  const box = await preview.boundingBox();
  const viewport = await window.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const x = Math.max(0, box.x - 205), y = Math.max(0, box.y - 42);
  await window.screenshot({
    path: join(artifacts, 'project-file-menu.png'),
    clip: { x, y, width: Math.min(605, viewport.width - x), height: Math.min(215, viewport.height - y) },
  });
  await reveal.press('Escape');
  await reveal.waitFor({ state: 'hidden' });
  assert.equal(await links.last().evaluate((el) => el === document.activeElement), true);
  const expectedPath = await realpath(join(workspace.root, pagePath));
  for (const link of await links.all()) {
    await link.hover();
    assert.equal(await link.evaluate(el => getComputedStyle(el).textDecorationLine), 'none');
    await link.click({ button: 'right' });
    await reveal.click();
    for (let i = 0; i < 100; i++) {
      if (await app.evaluate(() => globalThis.qaReveals.length)) break;
      await delay(20);
    }
    assert.deepEqual(await app.evaluate(() => globalThis.qaReveals.splice(0)), [expectedPath]);
    await link.click({ button: 'right' });
    await copy.click();
    for (let i = 0; i < 100; i++) {
      if (await app.evaluate(() => globalThis.qaCopies.length)) break;
      await delay(20);
    }
    assert.deepEqual(await app.evaluate(() => globalThis.qaCopies.splice(0)), [expectedPath]);
  }
  await app.evaluate(({ clipboard }) => { clipboard.writeText = globalThis.originalWrite; });
  assert.equal(await window.locator('.artifact-path').count(), 0);
  await preview.click();
  await window.locator(`.artifact-path[data-tooltip="${pagePath}"], .browser-panel:visible`).first().waitFor();
  record('Result, Markdown and inline code links share a filename, reveal and copy its path, and preview on left-click');
  assert.equal(await window.locator('#sidebar-account-menu').count(), 0);
  assert.equal(await window.getByRole('button', { name: '管理后台', exact: true }).count(), 0);
  const fileMenu = await app.evaluate(({ Menu }) => {
    const items = Menu.getApplicationMenu().items;
    const index = items.findIndex((item) => item.label === '文件');
    return {
      next: items[index + 1].label,
      entries: items[index].submenu.items
        .filter((item) => item.type !== 'separator' && item.enabled)
        .map((item) => item.label),
    };
  });
  assert.deepEqual(fileMenu, { next: '编辑', entries: ['设置', '退出登录', '退出轻喵'] });
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('settings').click());
  await window.getByRole('heading', { name: '账号与安全' }).waitFor();
  await window.getByRole('button', { name: '配置 Responses API' }).click();
  const model = window.getByRole('dialog', { name: '自定义 Responses API' });
  await model.getByLabel('API 地址').fill('https://example.invalid/v1/responses');
  await model.getByLabel('模型 ID').fill('fixture-responses');
  await model.getByLabel('API Key').fill('local-test-value');
  await model.getByRole('button', { name: '保存并启用' }).click();
  await window.getByText('自定义 · fixture-responses', { exact: true }).waitFor();
  await window.getByRole('button', { name: '编辑 Responses API' }).click();
  assert.equal(await model.getByLabel('API Key').inputValue(), '');
  assert.equal(await model.getByLabel('API 地址').inputValue(), 'https://example.invalid/v1');
  await window.screenshot({
    path: join(artifacts, 'personal-model.jpg'),
    type: 'jpeg',
    quality: 90,
    animations: 'disabled',
  });
  await model.getByRole('button', { name: '移除配置' }).click();
  await window.getByRole('button', { name: '确认移除' }).click();
  await window.getByRole('button', { name: '配置 Responses API' }).waitFor();
  record('Desktop contains no admin navigation and can save and clear a local Responses profile');
  record('File precedes Edit and groups settings, sign out and quit without a sidebar menu');
  await window.getByRole('button', { name: '更新授权', exact: true }).waitFor();
  const cookieState = await app.evaluate(async ({ BrowserWindow }) => {
    const c = (
      await BrowserWindow.getAllWindows()[0].webContents.session.cookies.get({
        name: 'lightmao_refresh',
      })
    )[0];
    return { present: !!c, httpOnly: c?.httpOnly, sameSite: c?.sameSite, secure: c?.secure };
  });
  assert(cookieState.present && cookieState.httpOnly && cookieState.sameSite === 'strict');
  await window.screenshot({
    path: join(artifacts, 'electron-authorization.jpg'),
    type: 'jpeg',
    quality: 85,
    animations: 'disabled',
  });
  assert.deepEqual(errors, []);
  record(
    'Electron refresh cookie survives expired access, reload and device authorization display',
  );
  // Full access upgrades imported directories on refresh. Test explicit grants in custom mode.
  await window.getByLabel('Agent 权限模式', { exact: true }).selectOption('custom');
  await window.getByText('Agent 权限已保存', { exact: true }).waitFor();
  await window.getByRole('button', { name: '返回应用', exact: true }).click();
  // Only the OS dialog result and Finder opening are substituted. The renderer,
  // preload, sender checks, native handlers, authenticated Agent and grants are real.
  await app.evaluate(({ dialog, shell }, folder) => {
    globalThis.qaSelections = [];
    globalThis.qaReveals = [];
    globalThis.qaOpenedDocuments = [];
    dialog.showOpenDialog = async (_window, options) => {
      globalThis.qaSelections.push({ title: options.title, properties: options.properties });
      return { canceled: false, filePaths: [folder] };
    };
    shell.showItemInFolder = (path) => {
      globalThis.qaReveals.push(path);
    };
    shell.openPath = async (path) => {
      globalThis.qaOpenedDocuments.push(path);
      return '';
    };
  }, imported);
  await window.getByRole('button', { name: '管理项目', exact: true }).click();
  await window.getByRole('button', { name: '导入已有项目', exact: true }).click();
  await window.getByRole('dialog').getByLabel('项目名称', { exact: true }).fill('导入 · 雾林');
  await window
    .getByRole('dialog')
    .getByRole('button', { name: '选择本地文件夹', exact: true })
    .click();
  await window.locator('.project-selected-directory').waitFor();
  await window.getByRole('dialog').getByRole('button', { name: '连接项目', exact: true }).click();
  await window.getByRole('textbox', { name: '发送消息', exact: true }).waitFor();
  await window.getByText('只读项目', { exact: true }).waitFor();
  const project = local.store.list('project', user.id).find((p) => p.name === '导入 · 雾林');
  assert.equal(project.access, 'read');
  assert.equal(project.root, await realpath(imported));
  const forged = await window.evaluate(async () =>
    window.lightmaoDesktop.selectProjectDirectory({
      token: sessionStorage.getItem('lightmao.token'),
      access: 'write',
      directory: '/tmp',
    }),
  );
  assert.equal(forged.ok, false);
  assert.equal(forged.status, 400);
  assert.equal((await app.evaluate(() => globalThis.qaSelections)).length, 1);
  if (!(await window.locator('.preview-panel').isVisible()))
    await window.getByRole('button', { name: '切换预览面板', exact: true }).click();
  const closeStart = window.getByRole('button', { name: '关闭新标签页', exact: true });
  if (await closeStart.isVisible()) await closeStart.click();
  await window.locator('.preview-tabs').getByRole('button', { name: /^文件/ }).click();
  await window
    .locator('.file-browser')
    .getByRole('button', { name: 'scripts', exact: true })
    .click();
  await window
    .locator('.file-browser')
    .getByRole('button', { name: 'player.gd', exact: true })
    .click();
  await window.locator('.project-code-preview').waitFor();
  assert((await window.locator('.project-code-preview').innerText()).includes('extends Node'));
  await window.getByRole('button', { name: '在文件管理器中显示文件', exact: true }).click();
  for (let i = 0; i < 100; i++) {
    if (await app.evaluate(() => globalThis.qaReveals.length === 1)) break;
    await delay(20);
  }
  assert.deepEqual(await app.evaluate(() => globalThis.qaReveals), [
    join(await realpath(imported), 'scripts', 'player.gd'),
  ]);
  await window.screenshot({
    path: join(artifacts, 'electron-imported-project.jpg'),
    type: 'jpeg',
    quality: 85,
    animations: 'disabled',
  });
  assert.equal(
    await readFile(join(imported, 'scripts', 'player.gd'), 'utf8'),
    'extends Node\n# Native import fixture\n',
  );
  record(
    'Native bridge imports an existing read-only game, browses nested code and reveals only the granted file; OS picker/Finder results simulated',
  );
  await window.getByRole('button', { name: /^文件/ }).click();
  await window.getByRole('button', { name: '返回上级目录', exact: true }).click();
  await window
    .locator('.file-browser')
    .getByRole('button', { name: 'README.md', exact: true })
    .click();
  await window.getByRole('button', { name: '外部打开', exact: true }).click();
  for (let i = 0; i < 100; i++) {
    if (await app.evaluate(() => globalThis.qaOpenedDocuments.length === 1)) break;
    await delay(20);
  }
  assert.deepEqual(await app.evaluate(() => globalThis.qaOpenedDocuments), [
    join(await realpath(imported), 'README.md'),
  ]);
  record(
    'Native document opening uses a scoped ordinary-text allowlist; OS application launch simulated',
  );
  await window.getByRole('button', { name: '管理项目', exact: true }).click();
  await window.getByRole('button', { name: '更多操作：导入 · 雾林', exact: true }).click();
  await window.getByRole('menuitem', { name: '目录授权', exact: true }).click();
  await window
    .getByRole('dialog')
    .getByRole('radio', { name: /^允许读写/ })
    .check();
  await window
    .getByRole('dialog')
    .getByRole('button', { name: '选择本地文件夹', exact: true })
    .click();
  await window.locator('.project-selected-directory').waitFor();
  await window.getByRole('dialog').getByRole('button', { name: '确认连接', exact: true }).click();
  await window.getByText('项目目录已重新授权', { exact: true }).waitFor();
  assert.equal(local.store.get('project', project.id, user.id).access, 'write');
  const selections = await app.evaluate(() => globalThis.qaSelections);
  assert(selections[0].title.includes('只读') && selections[1].title.includes('读写'));
  assert(selections.every((s) => s.properties.includes('openDirectory')));
  record('Write permission requires a second explicit native selection and bound directory grant');
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async (_window, options) => {
      globalThis.qaSelections.push({ title: options.title, properties: options.properties });
      return { canceled: false, filePaths: [file] };
    };
  }, resolve('dist/plugins/game-assets.cjs'));
  await window
    .getByRole('navigation', { name: '主导航' })
    .getByRole('button', { name: '工具', exact: true })
    .click();
  await window.getByRole('tab', { name: '外部插件（MCP）', exact: true }).click();
  await window.getByLabel('MCP 项目视图').selectOption(project.id);
  await window.getByRole('button', { name: '添加 MCP 连接', exact: true }).click();
  await window.getByRole('dialog').getByLabel('连接名称', { exact: true }).fill('游戏素材 MCP');
  await window.getByRole('dialog').getByRole('button', { name: '选择文件', exact: true }).click();
  await window.getByRole('dialog').getByText('game-assets.cjs', { exact: true }).waitFor();
  await window.getByRole('dialog').getByRole('button', { name: '添加连接', exact: true }).click();
  await window.getByText('插件已添加，探测工具后可选择授权', { exact: true }).waitFor();
  assert.equal(local.store.list('mcp-plugin', user.id)[0].enabled, false);
  await window.getByRole('button', { name: '配置：游戏素材 MCP', exact: true }).click();
  await window.getByRole('button', { name: '探测并授权', exact: true }).click();
  await window
    .getByRole('dialog')
    .getByRole('checkbox', { name: /game_asset_inventory/ })
    .check();
  await window.screenshot({
    path: join(artifacts, 'electron-mcp-review.jpg'),
    type: 'jpeg',
    quality: 85,
    animations: 'disabled',
  });
  await window
    .getByRole('dialog')
    .getByRole('button', { name: '授权并启用', exact: true })
    .click();
  await window.getByText('所选 MCP 工具已授权，按安装范围生效', { exact: true }).waitFor();
  assert.equal(local.store.list('mcp-plugin', user.id)[0].enabled, true);
  await window.screenshot({
    path: join(artifacts, 'electron-mcp-installed.jpg'),
    type: 'jpeg',
    quality: 85,
    animations: 'disabled',
  });
  await window.getByRole('button', { name: '全局停用', exact: true }).click();
  await window.getByText('MCP 连接已全局停用', { exact: true }).waitFor();
  assert.equal(local.store.list('mcp-plugin', user.id)[0].enabled, false);
  await window.getByRole('button', { name: '卸载', exact: true }).click();
  await window.getByRole('dialog').getByRole('button', { name: '确认卸载', exact: true }).click();
  await window.getByText('MCP 插件已卸载', { exact: true }).waitFor();
  assert.equal(local.store.list('mcp-plugin', user.id).length, 0);
  record(
    'Actual Electron preload imports a self-contained MCP plugin, probes sandboxed SDK tools, approves selected tools, disables and uninstalls it',
  );
  assert.deepEqual(errors, []);
} catch (error) {
  process.exitCode = 1;
  console.error(error.message);
  await window
    ?.screenshot({
      path: join(artifacts, 'electron-failure.jpg'),
      type: 'jpeg',
      animations: 'disabled',
    })
    .catch(() => {});
} finally {
  const receipt = {
    at: new Date().toISOString(),
    passed: !process.exitCode,
    completed,
    preferences,
    errors,
    artifacts,
  };
  await writeFile(join(artifacts, 'receipt.json'), JSON.stringify(receipt, null, 2));
  await app?.close();
  local.store.close();
  await api.app.close();
  await rm(dataDir, { recursive: true, force: true });
  await rm(imported, { recursive: true, force: true });
  console.log(JSON.stringify(receipt));
}
