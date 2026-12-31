import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import desktop from '../apps/desktop/proxy.cjs';
import { fixture } from '../tests/helpers/task-board.ts';

test(
  'Chromium: attachment recovery, schedule edits after archival and interrupted drafts',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t, {
      name: 'bash',
      args: { command: 'read -r input', interactive: true, background: true, timeout_ms: 30000 },
    });
    const agentBase = await f.inject().listen({ host: '127.0.0.1', port: 0 });
    const user = (await f.api.app.inject({ url: '/api/me', headers: f.headers })).json();
    const old = await f.good('/local/projects', { name: '旧项目' });
    const task = await f.good('/local/schedules', {
      projectId: old.id,
      name: '例行检查',
      prompt: '检查进度',
      mode: 'ark',
      frequency: 'daily',
      time: '09:00',
      timezone: 'Asia/Shanghai',
      intervalMinutes: 60,
      enabled: false,
    });
    await f.good('/local/projects/' + old.id, { status: 'archived' }, 'PATCH');
    const proxy = desktop.createDesktopServer({
      webRoot: resolve(process.env.LIGHTMAO_QA_WEB_ROOT || 'dist/web'),
      apiBase: f.api.app.listeningOrigin,
      agentBase,
    });
    await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
    t.after(() => proxy.close());
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(
      ({ token, owner, session }) => {
        if (window.top !== window || location.protocol !== 'http:') return;
        sessionStorage.setItem('lightmao.token', token);
        sessionStorage.setItem('lightmao.user', owner);
        sessionStorage.setItem('lightmao.active.' + owner, session);
      },
      { token: f.headers.authorization.slice(7), owner: user.id, session: f.sessionId },
    );
    await page.goto('http://127.0.0.1:' + proxy.address().port);
    await page.getByRole('textbox', { name: '发送消息', exact: true }).waitFor();

    // Only media responses are scripted here. The upload service has its own
    // disk/decoder failure tests. Verify the actual user click and request order.
    for (const retained of [false, true]) {
      const trace = [];
      let reference;
      const name = retained ? 'retained.mp4' : 'missing.mp4';
      const handler = async (route) => {
        const req = route.request();
        const url = new URL(req.url()).pathname;
        const upload = url.endsWith('/references');
        const id = req.headers()['x-lightmao-upload-intent'];
        if (upload && req.method() !== 'POST') return route.continue();
        if (upload && !reference) {
          reference = {
            id,
            name,
            projectId: f.projectId,
            status: 'failed',
            error: '模拟中断',
            bytes: retained ? 4 : 0,
            sha256: retained ? 'a'.repeat(64) : '',
            frames: [],
            audios: [],
          };
          trace.push('initial');
          return route.fulfill({ status: 503, json: { error: '模拟上传中断' } });
        }
        if (!reference || (!upload && !url.includes(reference.id))) return route.continue();
        if (req.method() === 'GET') {
          trace.push('check');
          return route.fulfill({ json: reference });
        }
        trace.push(
          upload
            ? id === reference.id
              ? 'resend'
              : 'wrong-id'
            : url.endsWith('/retry')
              ? 'reprocess'
              : 'unexpected',
        );
        return route.fulfill({
          json: { ...reference, status: 'ready', bytes: 4, sha256: 'a'.repeat(64) },
        });
      };
      const pattern = '**/local/**/references*';
      await page.route(pattern, handler);
      await page.route('**/local/references/**', handler);
      await page.getByLabel('添加对话附件', { exact: true }).setInputFiles({
        name,
        mimeType: 'video/mp4',
        buffer: Buffer.from('demo'),
      });
      await page.getByRole('button', { name: '重试附件 ' + name }).click();
      await page
        .getByRole('listitem')
        .filter({ hasText: name })
        .getByText('本机引用', { exact: true })
        .waitFor();
      assert.deepEqual(trace, ['initial', 'check', retained ? 'reprocess' : 'resend']);
      await page.getByRole('button', { name: '移除附件 ' + name }).click();
      await page.unroute(pattern, handler);
      await page.unroute('**/local/references/**', handler);
    }

    await page
      .getByRole('navigation', { name: '主导航' })
      .getByRole('button', { name: '任务', exact: true })
      .click();
    await page.getByRole('tab', { name: '定时任务' }).click();
    const choose = page.getByRole('combobox', { name: '所属项目' });
    const save = async () => {
      const saved = page.waitForResponse(
        (r) => r.url().endsWith('/local/schedules/' + task.id) && r.request().method() === 'PATCH',
      );
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      const response = await saved;
      assert.equal(response.status(), 200, await response.text());
      await choose.waitFor({ state: 'hidden' });
      return {
        sent: response.request().postDataJSON(),
        actual: (await f.good('/local/schedules')).find((t) => t.id === task.id),
      };
    };
    await page.getByRole('button', { name: '编辑任务例行检查' }).click();
    assert.equal(await choose.inputValue(), old.id);
    await page.locator('form.schedule-editor input[name=name]').fill('只改名称');
    const edit = await save();
    assert.equal(edit.sent.projectId, undefined);
    assert.equal(edit.actual.projectId, old.id);
    assert.equal(edit.actual.enabled, false);
    await page.getByRole('button', { name: '编辑任务只改名称' }).click();
    await choose.selectOption(f.projectId);
    const move = await save();
    assert.equal(move.sent.projectId, f.projectId);
    assert.equal(move.actual.projectId, f.projectId);
    assert.equal(move.actual.enabled, false);
    assert.deepEqual(errors, []);
    assert.equal(f.requests.length, 0);

    // A local process waiting for input keeps the report unverified. The
    // draft should only be loaded on an explicit click, including after reload.
    if (process.platform === 'darwin') {
      const run = await f.good('/local/sessions/' + f.sessionId + '/runs', {
        prompt: 'BOARD_DRAFT',
        mode: 'ark',
        workMode: 'act',
        expertTeamChoice: 'none',
      });
      const path = '/local/runs/' + run.id;
      let current = run;
      const deadline = Date.now() + 10000;
      while (!current.endedAt && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        current = await f.good(path);
      }
      assert.equal(current.status, 'interrupted', current.error);
      const savedDraft = (await f.good(path + '/events')).find((event) =>
        event.type === 'workspace.draft' && event.data.outcome === 'saved');
      assert(savedDraft?.data.id && savedDraft.data.version > 0, 'Live draft event must locate a saved version');
      let reads = 0;
      page.on('request', (req) => {
        if (req.url().endsWith(path + '/drafts')) reads++;
      });
      await page.reload();
      const toggle = page.getByText('查看未核验草稿', { exact: true });
      await toggle.waitFor();
      const held = page.getByRole('region', { name: '未核验成果' });
      await held.getByText('报告草稿已保存', { exact: true }).waitFor();
      await held.getByText('尚未通过验收', { exact: true }).waitFor();
      assert.equal(reads, 0);
      assert.equal(await page.getByText(current.error, { exact: true }).count(), 1);
      await toggle.click();
      const preview = page.locator('.draft-preview');
      const text = preview.locator('pre');
      await text.filter({ hasText: 'Result of BOARD_DRAFT' }).waitFor();
      assert.equal(reads, 1);
      await preview.getByRole('button', { name: /在会话文件中打开第/ }).click();
      const workspace = page.getByRole('region', { name: '会话文件', exact: true });
      await workspace.locator('.session-doc-text').filter({ hasText: 'Result of BOARD_DRAFT' }).waitFor();
      await workspace.locator('.session-doc-meta').filter({ hasText: /项待检查/ }).first().waitFor();
      await workspace.getByRole('button', { name: '验收', exact: true }).click();
      await workspace.locator('.session-doc-reviews article').first().waitFor();
      await workspace.getByText('来源与校验信息', { exact: true }).first().click();
      await workspace.getByText(/需求 SHA-256 [0-9a-f]{64}/).first().waitFor();
      await workspace.getByText(/查看原始回执/).first().click();
      await workspace.locator('.trace-tool-detail .trace-raw').first().waitFor();
      // Corrupt just the temporary fixture's stored body. Reviews, versions
      // and matches from unrelated files must remain available.
      const endpoint = '/local/sessions/' + f.sessionId + '/workspace';
      const saved = await f.good(path + '/drafts');
      assert(resolve(saved.workingFile).startsWith(resolve(f.dir, 'workspaces') + sep));
      const original = await readFile(saved.workingFile);
      const selected = await f.good(endpoint, { action: 'read', ...saved.workspace });
      const query = selected.item.path.slice(0, 2);
      await f.good(endpoint, { action: 'create', path: '正文完整.md', text: '正常命中' + query });
      try {
        await writeFile(saved.workingFile, '损坏的测试原件');
        await workspace.getByRole('button', { name: '正文', exact: true }).click();
        await workspace.getByRole('button', { name: '刷新会话文件' }).click();
        await workspace.getByText(/原文损坏或缺失/).waitFor();
        await workspace.getByRole('button', { name: '查看验收记录' }).click();
        await workspace.locator('.session-doc-reviews article').first().waitFor();
        await workspace.getByRole('button', { name: '查看其他版本' }).click();
        await workspace.locator('.session-doc-row').first().waitFor();
        await workspace.getByRole('button', { name: '返回会话文件' }).click();
        await workspace.getByRole('button', { name: '全部', exact: true }).click();
        await workspace.getByRole('searchbox').fill(query);
        await workspace.getByRole('status').filter({ hasText: /原文损坏或缺失/ }).waitFor();
        await workspace.locator('.session-doc-row .session-doc-damaged').first().waitFor();
        await workspace.locator('.session-doc-hit').filter({ hasText: '正常命中' }).waitFor();
      } finally {
        await writeFile(saved.workingFile, original);
      }
      await page.getByRole('button', { name: '关闭预览面板', exact: true }).click();

      // Opening the same record again must refresh the current file. Simulate
      // multiple revisions without touching the user's clipboard or files.
      const workingFile = '本机报告/' + 'a'.repeat(180) + '/草稿.md';
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
          value: {
            writeText: async (path) => {
              window.copiedDraftPath = path;
            },
          },
        });
      });
      const reopen = async (json) => {
        await toggle.click();
        await preview.waitFor({ state: 'detached' });
        await page.route('**' + path + '/drafts', (route) => route.fulfill({ json }), { times: 1 });
        await toggle.click();
        await text.waitFor();
      };
      const drafts = ['最新内容', '[旧稿](file:///ignored)'];
      await reopen({ drafts, workingFile, reasons: ['缺少进程回执'] });
      await preview.getByText('缺少进程回执', { exact: true }).waitFor();
      assert.match(await preview.innerText(), /尚未通过验收/);
      assert.equal(await preview.locator('code').textContent(), workingFile);
      assert.equal(await text.textContent(), drafts[0]);
      await preview.getByRole('button', { name: '复制草稿文件路径' }).click();
      await preview.getByText('已复制', { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.copiedDraftPath), workingFile);
      const versions = preview.getByRole('combobox', { name: '选择草稿版本' });
      assert.match(await versions.innerText(), /当前文件.*历史草稿 1（只读）/s);
      await versions.selectOption('1');
      assert.equal(await text.textContent(), drafts[1]);
      assert.equal(await preview.getByRole('link').count(), 0);
      await reopen({ drafts: ['旧版记录', '旧版记录的补充'] });
      assert.equal(await preview.getByRole('button', { name: '复制草稿文件路径' }).count(), 0);
      assert.equal(await text.textContent(), '旧版记录');
      await versions.selectOption('1');
      assert.equal(await text.textContent(), '旧版记录的补充');
      await preview.getByRole('button', { name: '复制正文' }).click();
      await preview.getByText('已复制正文', { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.copiedDraftPath), '旧版记录的补充');
      assert.equal(reads, 3);

      // A blocked personal delegation should expose the original attempt
      // before any retry. Only its card and file metadata are simulated here.
      const projectFile = '本轮结果.md';
      assert((await realpath(f.project.root)).startsWith((await realpath(f.dir)) + sep));
      await writeFile(resolve(f.project.root, projectFile), '# 本轮提纲正文');
      const personal = await f.good('/local/personal');
      personal.messages = [{
        id: 'notice', seq: 1, role: 'assistant', kind: 'question', at: new Date().toISOString(),
        text: '「制作提纲」需要处理。等待检查。', workIds: ['work'],
      }];
      personal.works = [{
        id: 'work', title: '制作提纲', projectName: f.project.name, projectId: f.projectId,
        sessionId: f.sessionId, blockedRunId: run.id, revision: 1, version: 1, state: 'blocked',
        detail: '等待检查。', allowed: ['retry'],
      }];
      personal.next = 1;
      await page.route(/\/local\/personal(?:\/return)?$/, (route) => route.fulfill({ json: personal }));
      await page.route('**/sessions/' + f.sessionId + '/activity?runId=' + run.id, (route) =>
        route.fulfill({ json: [
          { ...current, id: 'other-run', results: { files: [{ path: '旧尝试.md' }], issues: [] } },
          { ...current, results: { files: [{ path: projectFile }], issues: [] } },
        ] }));
      const assistant = page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: /^个人助手/ });
      await assistant.click();
      const card = page.locator('.personal-work[data-state=blocked]');
      await card.getByText('报告草稿和文件已保存').waitFor();
      assert.doesNotMatch(await card.innerText(), /旧尝试|已交付/);
      assert.equal(reads, 3);
      await card.getByText('查看未核验草稿').click();
      await card.locator('.draft-preview pre').filter({ hasText: 'Result of BOARD_DRAFT' }).waitFor();
      await card.getByRole('button', { name: /预览草稿第/ }).click();
      const draftDialog = page.getByRole('dialog', { name: '报告草稿.md' });
      await draftDialog.locator('.markdown-file').filter({ hasText: 'Result of BOARD_DRAFT' }).waitFor();
      await draftDialog.getByText('会话文件 · 第 ' + saved.workspace.version + ' 版').waitFor();
      await page.keyboard.press('Escape');
      await draftDialog.waitFor({ state: 'hidden' });
      await card.getByRole('button', { name: projectFile }).click();
      await page.getByRole('dialog', { name: projectFile }).locator('.markdown-file')
        .filter({ hasText: '本轮提纲正文' }).waitFor();
      assert(await card.isVisible());
      assert.deepEqual(errors, []);
    }
  },
);
