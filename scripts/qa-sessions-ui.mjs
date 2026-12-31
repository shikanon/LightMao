import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, _electron } from 'playwright';
import { createMockApi } from './mock-model.ts';
import { Store } from '../packages/shared/store.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { SessionWorkspace } from '../apps/agent/session-workspace.ts';
import { ReportDraft } from '../apps/agent/report-draft.ts';
import desktop from '../apps/desktop/proxy.cjs';
import { desktopEntry } from './qa-desktop-launch.mjs';
import { qaArtifactDirectory } from './verification-output.mjs';

// Browser plugin not available. Use installed Playwright and isolated profiles.
const native = process.argv.includes('--electron'),
  require = createRequire(import.meta.url);
const dataDir = await mkdtemp(join(tmpdir(), 'lm-session-ui-'));
const artifacts = await qaArtifactDirectory('qa-sessions-ui');
await mkdir(artifacts, { recursive: true });
const api = await createMockApi({ dataDir, demo: true });
await api.app.listen({ host: '127.0.0.1', port: 0 });
const apiBase = `http://127.0.0.1:${api.app.server.address().port}`;
const local = native ? { store: new Store(join(dataDir, 'local.sqlite')) }
  : await createLocalAgent({ dataDir, apiUrl: apiBase, tickMs: 3600000 });
let browser, context, app, page, proxy;
const errors = [],
  unexpectedResponses = [],
  completed = [];
const record = (name) => {
  completed.push(name);
  console.log(JSON.stringify({ passed: name }));
};
const screenshot = async (name) =>
  page.screenshot({
    path: join(artifacts, name + '.jpg'),
    type: 'jpeg',
    quality: 85,
    animations: 'disabled',
  });
async function until(work, message) {
  for (let i = 0; i < 150; i++) {
    if (await work()) return;
    await delay(30);
  }
  throw Error(message);
}
async function history() {
  await page.getByRole('button', { name: '打开命令面板', exact: true }).click();
  await page.getByRole('button', { name: '查看全部会话', exact: true }).click();
  await page.getByRole('heading', { name: '历史会话', exact: true }).waitFor();
}
async function send(sessionId, prompt) {
  const before = local.store.list('run').length;
  await page.getByRole('textbox', { name: '发送消息', exact: true }).fill(prompt);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await until(() => local.store.list('run').length > before, 'Run did not start');
  await until(
    () =>
      local.store
        .list('run')
        .some(
          (run) =>
            run.sessionId === sessionId && run.prompt === prompt && run.status === 'completed',
        ),
    'Run did not complete',
  );
  await until(
    async () => (await page.locator('.message.user').filter({ hasText: prompt }).count()) > 0,
    'Stored prompt did not render',
  );
  await until(
    async () => !(await page.getByRole('button', { name: '停止运行', exact: true }).isVisible()),
    'UI remained running',
  );
}
try {
  if (native) {
    const env = {
      ...process.env,
      LIGHTMAO_API_URL: apiBase,
      LIGHTMAO_DATA_DIR: dataDir,
      LIGHTMAO_QA_PROFILE: join(dataDir, 'electron-profile'),
    };
    for (const key of Object.keys(env))
      if (/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_ADMIN_)/.test(key)) delete env[key];
    delete env.ELECTRON_RUN_AS_NODE;
    app = await _electron.launch({
      executablePath: require('electron'),
      args: desktopEntry,
      cwd: resolve('.'),
      env,
    });
    page = await app.firstWindow();
  } else {
    const agentBase = await local.app.listen({ host: '127.0.0.1', port: 0 });
    proxy = desktop.createDesktopServer({
      webRoot: resolve(process.env.LIGHTMAO_QA_WEB_ROOT || 'dist/web'), apiBase, agentBase,
    });
    await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    page = await context.newPage();
    await page.goto(`http://127.0.0.1:${proxy.address().port}/`);
  }
  page.setDefaultTimeout(12000);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('response', (response) => {
    if (
      response.status() >= 400 &&
      !(response.status() === 401 && new URL(response.url()).pathname === '/api/auth/refresh')
    )
      unexpectedResponses.push({
        status: response.status(),
        path: new URL(response.url()).pathname,
      });
  });
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  assert.match(await page.title(), /LightMao/);
  if (native) assert.equal(page.url(), "https://desktop.lightmao.invalid/");
  else assert.match(page.url(), /^http:\/\/127\.0\.0\.1:/);
  const user = api.store.list('user').find((user) => user.email === 'demo@lightmao.local');
  const switcher = page.getByRole('button', { name: /^切换项目，当前项目：/ });
  await page.getByRole('button', { name: '新建项目', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[name="name"]').fill('测试');
  await dialog.getByRole('button', { name: '创建项目', exact: true }).click();
  await page.getByRole('button', { name: '切换项目，当前项目：测试' }).waitFor();
  const created = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/local/sessions' &&
      response.request().method() === 'POST',
  );
  await page.locator('button.new-chat').click();
  const source = await (await created).json();
  await page.waitForFunction(
    ({ id, owner }) => sessionStorage.getItem(`lightmao.active.${owner}`) === id,
    { id: source.id, owner: user.id },
  );
  const beforeMove = local.store.list('session', user.id).length;
  const target = local.store.list('project', user.id).find(p => p.name === '我的工作区');
  const editor = page.getByRole('textbox', { name: '发送消息', exact: true });
  const menu = page.getByRole('listbox', { name: '选择项目' });
  await page.locator('.composer-examples').waitFor();
  assert.equal(await switcher.innerText(), '测试');
  await page.getByText('项目已创建', { exact: true }).waitFor({ state: 'hidden' });
  await screenshot('new-session-project');
  await switcher.click();
  await menu.waitFor();
  assert.equal(await menu.getByRole('option', { selected: true }).count(), 1);
  assert.equal(await menu.getByRole('option').filter({ hasText: target.name }).getAttribute('title'), target.root);
  assert((await menu.innerText()).includes('默认目录'));
  await screenshot('new-session-project-open');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  if (!native) {
    await page.setViewportSize({ width: 390, height: 800 });
    await switcher.click();
    const box = await menu.boundingBox();
    assert(box && box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 800);
    await screenshot('new-session-project-mobile');
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1280, height: 900 });
  }
  await page.locator('.project-name').filter({ hasText: target.name }).click();
  const firstPrompt = '检查移动系统方案，保存第一阶段记录。';
  await editor.fill(firstPrompt);
  await switcher.click();
  await menu.getByRole('option').filter({ hasText: target.name }).click();
  await page.getByRole('button', { name: '切换项目，当前项目：我的工作区' }).waitFor();
  await page.locator('.breadcrumb').filter({ hasText: target.name }).waitFor();
  await until(() => editor.isEnabled(), 'Draft not ready');
  assert.equal(await editor.inputValue(), firstPrompt);
  await page.locator('.project-group[data-current] .session-row.selected').waitFor();
  assert.equal(await page.locator('.project-group[data-current] .project-name').innerText(), target.name);
  assert.equal(local.store.list('session', user.id).length, beforeMove);
  assert.equal(local.store.get('session', source.id, user.id).projectId, target.id);
  await switcher.click();
  await menu.locator('[aria-selected=true]:focus').waitFor();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: '切换项目，当前项目：测试' }).waitFor();
  await until(() => editor.isEnabled(), 'Draft not ready after switching back');
  assert.equal(await editor.inputValue(), firstPrompt);
  await switcher.click();
  await menu.getByRole('option').filter({ hasText: target.name }).click();
  await page.getByRole('button', { name: '切换项目，当前项目：我的工作区' }).waitFor();
  await until(() => editor.isEnabled(), 'Draft not ready after reselecting project');
  assert.equal(await editor.inputValue(), firstPrompt);
  assert.equal(local.store.list('session', user.id).length, beforeMove);
  await send(source.id, firstPrompt);
  assert.equal(await switcher.count(), 0);
  assert.equal(local.store.list('run', user.id).find(r => r.sessionId === source.id).projectId, target.id);
  record('New chat moves once with its draft, starts in the selected project and then hides the picker');
  await send(source.id, 'FUTURE_UI_ONLY 后续再考虑战斗系统，先检查项目。');
  await until(
    async () => (await page.locator('.message.assistant').count()) === 2,
    'Expected two final replies',
  );
  assert.equal(await page.locator('.execution-toggle[aria-expanded="false"]').count(), 2);
  if (!native || await page.evaluate(() => document.visibilityState === 'visible')) {
    await until(() => local.store.db.prepare(`SELECT count(*) n FROM workspace_delivery
    WHERE owner=? AND session_id=? AND rendered IS NOT NULL`).get(user.id,source.id).n >= 2,
    'Expected render receipts for the two committed responses');
    record('Delivered answers receive separate client render receipts');
  }
  const sourceView = local.store.get('session', source.id, user.id),
    point = sourceView.messages[1].id,
    runCount = local.store.list('run', user.id).length,
    toolCount = local.store.list('tool-detail', user.id).length;
  await page.getByRole('button', { name: '从第 1 轮回答分叉', exact: true }).click();
  let modal = page.getByRole('dialog');
  assert.equal(await modal.getByLabel('分叉位置', { exact: true }).inputValue(), point);
  await modal.getByLabel('分支名称', { exact: true }).fill('移动系统 · 方案B');
  await screenshot('session-fork-desktop');
  await modal.getByRole('button', { name: '创建分支', exact: true }).click();
  await page.getByText('已创建独立会话分支', { exact: true }).waitFor();
  const branch = local.store
    .list('session', user.id)
    .find((session) => session.title === '移动系统 · 方案B');
  assert(branch);
  assert.equal(branch.messages.length, 2);
  await page.locator('.breadcrumb strong').filter({ hasText: '移动系统 · 方案B' }).waitFor();
  assert.equal(await page.locator('.message.user').count(), 1);
  assert.equal(
    await page
      .getByText('FUTURE_UI_ONLY 后续再考虑战斗系统，先检查项目。', { exact: true })
      .count(),
    0,
  );
  assert.equal(local.store.list('run', user.id).length, runCount);
  assert.equal(local.store.list('tool-detail', user.id).length, toolCount);
  await page.locator('.execution-toggle').click();
  await page.locator('.execution-body').waitFor();
  await screenshot('session-branch-inherited-trace');
  await page.getByRole('button', { name: '查看来源轮次', exact: true }).click();
  await page.waitForFunction(
    (id) => !!document.getElementById('message-' + id)?.classList.contains('focused-message'),
    point,
  );
  assert.equal(await page.locator('.message.user').count(), 2);
  record(
    'Two real Pi turns fork at the first reply; later history is excluded, no tools replay, inherited trace expands and source navigation locates the original round',
  );
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.locator('.command-palette');
  await palette.getByRole('button', { name: '命令', exact: true }).click();
  await palette.getByRole('option', { name: /设置.*账号与环境/ }).waitFor();
  await palette.getByRole('button', { name: '全部', exact: true }).click();
  await palette.getByRole('combobox').fill('FUTURE_UI_ONLY');
  await palette.locator('.command-snippet').filter({ hasText: 'FUTURE_UI_ONLY' }).first().waitFor();
  await screenshot('session-unified-search');
  await palette.getByRole('button', { name: '查看全部会话' }).click();
  const search = page.getByRole('textbox', { name: '搜索会话名称或消息…', exact: true });
  assert.equal(await search.inputValue(), 'FUTURE_UI_ONLY');
  await search.fill('移动系统 · 方案B');
  await until(
    async () => (await page.locator('.session-history-row').count()) === 1,
    'Search did not narrow history',
  );
  await page.getByRole('button', { name: '管理会话移动系统 · 方案B', exact: true }).click();
  modal = page.getByRole('dialog');
  await modal.getByLabel('会话名称', { exact: true }).fill('移动系统 · 方案B（已编辑）');
  await modal.getByRole('button', { name: '保存名称', exact: true }).click();
  await page.getByText('会话名称已保存', { exact: true }).waitFor();
  await modal.getByRole('button', { name: /置顶会话/ }).click();
  await page.getByText('会话已置顶', { exact: true }).waitFor();
  await modal.getByRole('button', { name: '关闭对话框', exact: true }).click();
  await page
    .getByRole('button', { name: '管理会话移动系统 · 方案B（已编辑）', exact: true })
    .waitFor();
  await screenshot('session-history-desktop');
  assert.equal(local.store.get('session', branch.id, user.id).pinned, true);
  await page
    .getByRole('button', { name: '管理会话移动系统 · 方案B（已编辑）', exact: true })
    .click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /归档会话/ })
    .click();
  await page.getByText('会话已归档', { exact: true }).waitFor();
  await page.keyboard.press('ControlOrMeta+k');
  await palette.getByRole('button', { name: '已归档', exact: true }).click();
  await palette.getByRole('button', { name: '管理会话移动系统 · 方案B（已编辑）' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /恢复会话/ }).waitFor();
  await page.getByRole('button', { name: '关闭对话框', exact: true }).click();
  await palette.getByRole('button', { name: '查看全部会话' }).click();
  await page.getByRole('button', { name: '已归档', exact: true }).waitFor();
  const retention = page.getByRole('combobox', { name: '归档保留时间' });
  assert.equal(await retention.inputValue(), '0');
  await page.locator('.session-history-meta').getByText('不自动清理', { exact: true }).first().waitFor();
  await screenshot('archived-sessions');
  for (const value of ['24', '72', '0']) {
    await retention.selectOption(value);
    const save = page.locator('.session-archive-policy button');
    await save.click();
    await save.waitFor({ state: 'hidden' });
    assert.equal(await retention.inputValue(), value);
    if (value !== '0') await page.getByText('置顶期间保留', { exact: true }).first().waitFor();
  }
  record('Archived sessions default to indefinite retention, support expiry and preserve pinned sessions');
  await page
    .getByRole('button', { name: '打开会话移动系统 · 方案B（已编辑）', exact: true })
    .click();
  assert(await page.getByRole('textbox', { name: '发送消息', exact: true }).isDisabled());
  await page.reload();
  await page.getByRole('button', { name: '恢复会话', exact: true }).waitFor();
  assert(await page.getByRole('textbox', { name: '发送消息', exact: true }).isDisabled());
  await page.getByRole('button', { name: '恢复会话', exact: true }).click();
  await page.getByText('会话已恢复', { exact: true }).waitFor();
  await until(
    async () => await page.getByRole('textbox', { name: '发送消息', exact: true }).isEnabled(),
    'Restored conversation stayed disabled',
  );
  assert.equal(local.store.list('run', user.id).length, runCount);
  await send(branch.id, '沿方案B继续核查移动控制，不修改文件。');
  assert.equal(local.store.get('session', source.id, user.id).messages.length, 4);
  assert.equal(local.store.get('session', branch.id, user.id).messages.length, 4);
  record(
    'History search, rename, pin, archive, reload, restore and independent branch continuation persist correctly; restore does not auto-run',
  );
  const workspace = page.getByRole('region', { name: '会话文件', exact: true });
  const fileAction = (name) => workspace.getByRole('button', { name, exact: true });
  if (await page.getByRole('button', { name: '切换预览面板' }).isVisible())
    await page.getByRole('button', { name: '切换预览面板' }).click();
  if (native) {
    await page.locator('.workspace-open-trigger').click();
  } else {
    await page.locator('.preview-tabs').getByRole('button', { name: /^文件/ }).click();
  }
  await page.getByRole('button', { name: '会话文件', exact: true }).click();
  const autoSave = workspace.getByRole('switch', { name: '自动保存工作副本' });
  const storage = workspace.locator('.session-doc-storage summary');
  await storage.click();
  assert(await autoSave.isChecked());
  await autoSave.click();
  await until(async () => !(await autoSave.isChecked()), 'Auto-save did not turn off');
  await screenshot('session-file-storage');
  await fileAction('新建会话文件').click();
  const original = '初始版\n' + ('长文测试'.repeat(20) + '\n').repeat(408) + '🌿关键结论';
  await dialog.getByLabel('会话文件名').fill('研究/计划.md');
  await dialog.getByLabel('正文').fill(original);
  await dialog.getByRole('button', { name: '创建文件' }).click();
  const body = workspace.locator('.session-doc-text');
  await body.filter({ hasText: '初始版' }).waitFor();
  assert(!(await body.textContent()).includes('关键结论'));
  await fileAction('下一页').click();
  await until(async () => !(await body.textContent()).includes('初始版'), 'Did not advance to page 2');
  await fileAction('编辑').click();
  const draft = dialog.getByLabel('正文');
  assert.equal(await draft.inputValue(), original);
  await draft.fill('修订版\n新结论');
  await dialog.getByRole('button', { name: '保存新版本' }).click();
  await body.filter({ hasText: '修订版' }).waitFor();
  await fileAction('固定文件').click();
  await fileAction('取消固定').waitFor();
  await fileAction('对比上一版').click();
  await workspace.locator('.change-code').waitFor();
  await screenshot('session-file-diff');
  await fileAction('返回会话文件').click();
  await storage.click();
  assert.equal(await autoSave.isChecked(), false);
  await autoSave.click();
  await until(() => autoSave.isChecked(), 'Auto-save did not turn back on');
  record('Auto-save starts enabled and remains off across manual file creation, revision and reopening until re-enabled');
  await fileAction('历史').click();
  await workspace.getByRole('searchbox').fill('结论');
  await workspace.locator('.session-doc-hit').filter({ hasText: '关键结论' }).click();
  await body.filter({ hasText: '结论' }).waitFor();
  await fileAction('恢复此版').click();
  await dialog.getByRole('button', { name: '恢复为新版本' }).click();
  await body.filter({ hasText: '初始版' }).waitFor();
  await fileAction('另存到项目').click();
  await dialog.getByLabel('项目相对路径').fill('导出.md');
  await dialog.getByRole('button', { name: '另存到项目' }).click();
  await workspace.getByText('已另存至 导出.md').waitFor();
  assert.equal(await readFile(join(branch.worktree?.path ?? target.root, '导出.md'), 'utf8'), original);
  await fileAction('版本').click();
  await until(async () => await workspace.locator('.session-doc-row').count() === 3, 'Restore lost versions');
  await screenshot('session-file-revisions');
  if (!native) {
    const workspaceStore = new SessionWorkspace(local.store, dataDir, {
      ownerId: user.id, projectId: branch.projectId, sessionId: branch.id,
    });
    const saved = workspaceStore.execute({ action: 'list', query: '研究/计划.md' }).items[0];
    assert.equal(saved.version, 3);
    const reviewRun = local.store.list('run', user.id).find((r) => r.sessionId === branch.id);
    const review = new ReportDraft(new SessionWorkspace(local.store, dataDir, {
      ...workspaceStore.scope, runId: reviewRun.id,
    }));
    const extra = workspaceStore.execute({ action: 'create', path: '清单.md', text: '提交时的清单' }).item;
    review.select(saved, [extra]);
    review.review(reviewRun, 'retry', ['需要复核清单']);
    workspaceStore.execute({ action: 'replace', id: extra.id, version: 1, text: '后来的清单' });
    const batch = workspace.getByText('同批提交（2 份文件）', { exact: true });
    await fileAction('验收').click();
    await batch.click();
    await workspace.getByRole('button', { name: /^附加文件 1/ }).click();
    await body.filter({ hasText: '提交时的清单' }).waitFor();
    await fileAction('验收').click();
    await batch.click();
    await workspace.getByRole('button', { name: /^主文件/ }).click();
    await body.filter({ hasText: '初始版' }).waitFor();
    record('Submission links in both directions open the exact reviewed version despite newer edits');
    await fileAction('编辑').click();
    await draft.fill('我的修改');
    workspaceStore.execute({ action: 'replace', id: saved.id, version: 3, text: '后台修改' });
    await dialog.getByRole('button', { name: '保存新版本' }).click();
    await workspace.getByText(/原文件未被覆盖/).waitFor();
    assert.equal(await body.textContent(), '我的修改');
    assert.equal(workspaceStore.execute({ action: 'read', id: saved.id }).text, '后台修改');
    await screenshot('session-file-conflict');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '切换预览面板' }).click();
    await workspace.getByText(/原文件未被覆盖/).waitFor();
    assert(await workspace.evaluate((node) => node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().right <= innerWidth));
    await screenshot('session-file-mobile');
    await page.setViewportSize({ width: 1280, height: 900 });
    record('A concurrent save retains the editor text as a separate candidate without overwriting the new head');
  }
  await page.getByRole('button', { name: '关闭预览面板' }).click();
  record('Session files page and edit complete text, pin, diff, search historical Chinese text, restore as v3 and export');
  await history();
  await page
    .getByRole('textbox', { name: '搜索会话名称或消息…', exact: true })
    .fill('FUTURE_UI_ONLY');
  await until(
    async () => (await page.locator('.session-history-row').count()) === 1,
    'Body search failed',
  );
  assert.equal(
    await page.locator('.session-history-row').getAttribute('data-session-id'),
    source.id,
  );
  const project = local.store.get('project', sourceView.projectId, user.id);
  for (let i = 0; i < 60; i++)
    local.store.put('session', user.id, {
      id: randomUUID(),
      projectId: project.id,
      title: `分页会话 ${String(i + 1).padStart(3, '0')}`,
      messages: [],
      transcript: [],
      status: 'idle',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      revision: 1,
    });
  const expectedIds = local.store.list('session', user.id).filter(s => !s.archivedAt).map(s => s.id);
  await page.getByRole('textbox', { name: '搜索会话名称或消息…', exact: true }).fill('');
  await until(
    async () => (await page.locator('.session-history-row').count()) === 25,
    'First history page did not load',
  );
  await page.getByRole('button', { name: '加载更多会话', exact: true }).click();
  await until(
    async () => (await page.locator('.session-history-row').count()) === 50,
    'Second history page did not load',
  );
  await page.getByRole('button', { name: '加载更多会话', exact: true }).click();
  await until(
    async () => (await page.locator('.session-history-row').count()) === expectedIds.length,
    'Final history page did not load',
  );
  assert.equal(await page.getByRole('button', { name: '加载更多会话', exact: true }).count(), 0);
  const shown = await page.locator('.session-history-row').evaluateAll(rows => rows.map(row => row.dataset.sessionId));
  assert.deepEqual(shown.sort(), expectedIds.sort());
  record(`Message-body search and three cursor pages reach all ${shown.length} sessions without duplicating rows`);
  // Save the real response until the user has selected a different chat.
  await page.evaluate(id => {
    const send = window.fetch.bind(window);
    const gate = Promise.withResolvers();
    window.releaseSessionRead = () => { window.fetch = send; gate.resolve(); };
    window.fetch = async (...args) => {
      const response = await send(...args);
      if (new URL(response.url).pathname === '/local/sessions/' + id) {
        window.sessionReadPending = true;
        await gate.promise;
      }
      return response;
    };
  }, source.id);
  await page.getByRole('button', { name: `打开会话${sourceView.title}`, exact: true }).click();
  await page.waitForFunction(() => window.sessionReadPending);
  await page.locator('.session-item').filter({ hasText: '移动系统 · 方案B（已编辑）' }).click();
  await page
    .locator('.breadcrumb strong')
    .filter({ hasText: '移动系统 · 方案B（已编辑）' })
    .waitFor();
  await page.evaluate(() => window.releaseSessionRead());
  await delay(80);
  assert((await page.locator('.breadcrumb strong').innerText()).includes('方案B'));
  record('A delayed response from the previously selected chat cannot overwrite the current chat');
  await page.keyboard.press('ControlOrMeta+k');
  await palette.getByRole('button', { name: '项目', exact: true }).click();
  await palette.getByRole('combobox').fill(project.name);
  await palette.getByRole('option').filter({ hasText: project.name }).first().waitFor();
  await palette.getByRole('combobox').press('Enter');
  assert.equal(await page.getByLabel('筛选会话项目').inputValue(), project.id);
  record('Unified search supports commands, message previews, archive actions and project filters');
  const disposableId = randomUUID();
  const archivedAt = new Date().toISOString();
  local.store.put('session', user.id, {
    id: disposableId, projectId: project.id, title: '待彻底删除的归档会话',
    messages: [], transcript: [], status: 'idle', revision: 1,
    createdAt: archivedAt, updatedAt: archivedAt, archivedAt,
  });
  await page.getByRole('button', { name: '已归档', exact: true }).click();
  const manageDisposable = page.getByRole('button', { name: '管理会话待彻底删除的归档会话' });
  await manageDisposable.click();
  await dialog.getByRole('button', { name: /^彻底删除/ }).click();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  assert(local.store.get('session', disposableId, user.id));
  await dialog.getByRole('button', { name: /^彻底删除/ }).click();
  await dialog.getByRole('button', { name: '确认彻底删除', exact: true }).click();
  await manageDisposable.waitFor({ state: 'detached' });
  assert(!local.store.get('session', disposableId, user.id));
  await page.getByRole('button', { name: '最近会话', exact: true }).click();
  record('Permanent deletion requires explicit confirmation and can be cancelled');
  if (!native) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(
      () => document.querySelector('.sidebar-holder').getBoundingClientRect().right <= 0,
    );
    await page.getByRole('button', { name: '打开命令面板', exact: true }).click();
    await palette.getByRole('button', { name: '会话', exact: true }).click();
    await palette.getByRole('option').first().waitFor();
    await screenshot('session-search-mobile');
    await palette.getByRole('button', { name: '查看全部会话' }).click();
    await page.getByRole('heading', { name: '历史会话', exact: true }).scrollIntoViewIfNeeded();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    for (const button of await page.locator('.session-history-controls button').all()) {
      const box = await button.boundingBox();
      assert(
        box && box.x >= 0 && box.x + box.width <= 390,
        'history controls must fit the narrow viewport',
      );
    }
    await screenshot('session-history-mobile');
    await page
      .getByRole('button', { name: '打开会话移动系统 · 方案B（已编辑）', exact: true })
      .click();
    await page.getByRole('button', { name: '会话操作', exact: true }).click();
    await page.getByRole('button', { name: '分叉会话', exact: true }).click();
    await page.getByRole('dialog').getByLabel('分叉位置', { exact: true }).waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    await screenshot('session-fork-mobile');
    await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
    record('History and selected-round dialog fit a 390px viewport with usable controls');
  }
  assert.equal(await page.locator('vite-error-overlay').count(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpectedResponses, []);
  record(
    'Page identity, populated content, framework overlay, console, screenshot and interaction checks pass',
  );
} catch (error) {
  process.exitCode = 1;
  console.error(error.message);
  await screenshot('failure').catch(() => {});
} finally {
  await writeFile(
    join(artifacts, 'receipt.json'),
    JSON.stringify(
      {
        at: new Date().toISOString(),
        passed: !process.exitCode,
        native,
        completed,
        errors,
        unexpectedResponses,
        artifacts,
      },
      null,
      2,
    ),
  );
  await app?.close();
  await browser?.close();
  if (proxy) await new Promise((done) => proxy.close(done));
  if (native) local.store.close();
  else await local.app.close();
  await api.app.close();
  await rm(dataDir, { recursive: true, force: true });
  console.log(
    JSON.stringify({
      passed: !process.exitCode,
      completed,
      errors,
      unexpectedResponses,
      artifacts,
    }),
  );
}
