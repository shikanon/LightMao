import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import desktop from '../apps/desktop/proxy.cjs';
import { fixture } from '../tests/helpers/task-board.ts';

test(
  'Chromium: attachment recovery and schedule edits after archival',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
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
  },
);
