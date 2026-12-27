// Run after build:client. Exercise the real renderer, local agent and account API;
// mock only the native browser view events and the model's draft response.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createLocalAgent } from '../apps/agent/server.ts';
import desktop from '../apps/desktop/proxy.cjs';
import { createMockApi } from './mock-model.ts';
import { qaArtifactDirectory } from './verification-output.mjs';

const output = await qaArtifactDirectory('browser-skill-recording');
await mkdir(output, { recursive: true });
const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-browser-recording-'));
const api = await createMockApi({ dataDir, demo: true });
const draft = {
  name: '按日期导出',
  description: '从报表页导出指定日期的数据',
  content:
    '## 输入\n指定日期范围。\n\n## 操作步骤\n1. 设置日期。\n2. 点击导出。\n\n## 验收\n核对下载文件。',
};
const checks = [],
  errors = [],
  inputs = [];
let local, proxy, browser, page;
const shot = (name) =>
  page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });

function installPanel() {
  const listeners = new Set();
  const send = (event) => listeners.forEach((fn) => fn(event));
  const qa = (window.qaPanel = { ops: [], send });
  let current;
  function recording(state, steps, reason) {
    const event = { type: 'recording', token: qa.token, state, steps, reason };
    current = state === 'stopped' ? undefined : event;
    send(event);
  }
  qa.limit = () =>
    recording(
      'stopped',
      Array.from({ length: 60 }, (_, i) => ({
        atMs: i * 200,
        note: '核对第 ' + (i + 1) + ' 项',
      })),
      '已记录 60 步。',
    );
  window.lightmaoDesktop = {
    version: 1,
    browserPanel: {
      skillRecording: true,
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      async command(op, token, value) {
        qa.ops.push(op);
        if (op === 'profile-select' && value) qa.profile = value;
        if (op === 'open') {
          qa.token = token;
          send({
            type: 'state',
            token,
            address: value.url,
            loading: false,
            back: false,
            forward: false,
          });
        }
        if (token !== qa.token) return;
        if (op === 'layout') {
          qa.rect = value;
          if (current && !value) recording('stopped', current.steps, '网页已隐藏');
        }
        if (op === 'record-start') recording('recording', [{ atMs: 0, note: '打开报表页面' }]);
        if (op === 'record-pause') recording('paused', current.steps);
        if (op === 'record-resume')
          recording('recording', [...current.steps, { atMs: 420, note: '填写日期范围' }]);
        if (op === 'record-discard') recording('stopped', []);
        if (op === 'record-stop')
          recording('stopped', [...current.steps, { atMs: 1250, note: '点击导出' }]);
      },
    },
  };
}

try {
  api.app.addHook('preHandler', async (req, reply) => {
    if (req.url !== '/api/v1/chat/completions' || req.body?.stream !== false) return;
    inputs.push(req.body.messages[1].content);
    return reply.send({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(draft) } }],
    });
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const apiBase = 'http://127.0.0.1:' + api.app.server.address().port;
  local = await createLocalAgent({
    seedExampleForTests: true,
    dataDir,
    apiUrl: apiBase,
    tickMs: 60000,
  });
  await local.app.listen({ host: '127.0.0.1', port: 0 });
  proxy = desktop.createDesktopServer({
    webRoot: resolve(process.env.LIGHTMAO_QA_WEB_ROOT || 'dist/web'),
    apiBase,
    agentBase: 'http://127.0.0.1:' + local.app.server.address().port,
  });
  await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1440, height: 880 } });
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(installPanel);
  await page.goto('http://127.0.0.1:' + proxy.address().port);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog');
  const bar = page.getByRole('group', { name: '网页技能录制' });
  await page.getByRole('textbox', { name: '发送消息', exact: true }).waitFor();
  await page.waitForFunction(() => !!window.qaPanel.profile?.session);
  const custom = await page.evaluate(() => {
    const { owner, project, session, profile } = window.qaPanel.profile;
    const custom = { id: crypto.randomUUID(), name: '月报测试档案', userAgent: '' };
    localStorage.setItem('lightmao.browser.profiles.' + owner, JSON.stringify([profile, custom]));
    localStorage.setItem(
      'lightmao.browser.selected.' + JSON.stringify([owner, project, session]),
      custom.id,
    );
    return { id: custom.id, session };
  });
  await page.reload();
  await page.waitForFunction((id) => window.qaPanel.profile?.profile?.id === id, custom.id);
  if (await button('切换预览面板').isVisible()) await button('切换预览面板').click();
  const input = page.getByRole('combobox', { name: '搜索文件或输入 URL' });
  if (!(await input.isVisible())) await button('新标签页').click();
  await input.fill('https://reports.example.test/summary');
  await input.press('Enter');
  await button('录制技能').click();
  await bar.getByText(/不记录输入值/).waitFor();
  assert(!(await page.evaluate(() => window.qaPanel.ops.includes('record-start'))));
  await page.waitForFunction(() => {
    const rect = document.querySelector('.browser-record-bar').getBoundingClientRect();
    return window.qaPanel.rect?.y >= rect.bottom;
  });
  await shot('consent');
  await button('开始录制').click();
  const panel = page.locator('.preview-panel:visible');
  await panel.evaluate((node) => {
    node.style.width = '340px';
  });
  await page.waitForFunction(() => window.qaPanel.rect?.width <= 340);
  assert(await bar.evaluate((node) => node.scrollWidth <= node.clientWidth));
  await shot('narrow');
  await panel.evaluate((node) => {
    node.style.width = '';
  });
  await button('丢弃录制').click();
  await bar.waitFor({ state: 'hidden' });
  assert.equal(inputs.length, 0);
  checks.push('明确开始前不采集，原生网页为录制栏留出位置，丢弃不发起草稿请求');

  const start = async () => {
    await button('录制技能').click();
    await button('开始录制').click();
    await button('暂停').waitFor();
  };
  await start();
  await page.evaluate(() =>
    window.qaPanel.send({
      type: 'agent',
      token: 'agent-page',
      address: 'https://agent.example.test/',
      target: { ...window.qaPanel.profile, run: 'agent-run' },
    }),
  );
  await page.getByRole('tab', { name: /agent\.example/ }).waitFor();
  await page.waitForFunction(() => !window.qaPanel.rect);
  assert.equal(await button('录制技能').count(), 0);
  assert.equal(await dialog.count(), 0);
  await page.getByRole('tab', { name: /reports\.example/ }).click();
  await button('检查步骤').click();
  await dialog.getByLabel('网页操作 1', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  checks.push('Agent 标签不提供录制，切页自动停止，原标签保留步骤供检查');

  await start();
  await page.evaluate(() => window.qaPanel.limit());
  await button('检查步骤').click();
  await dialog.getByLabel('网页操作 60', { exact: true }).waitFor();
  await button('删除操作 1').click();
  assert.equal(await dialog.getByLabel('网页操作 1', { exact: true }).inputValue(), '核对第 2 项');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(inputs.length, 0);
  checks.push('窄栏录制控件完整，达到上限可检查全部 60 步，支持删减后取消');

  await start();
  await button('暂停').click();
  await button('继续').click();
  await bar.getByText(/2 步/).waitFor();
  await shot('recording');
  await button('结束录制').click();
  await page.waitForFunction(() => !window.qaPanel.rect);
  assert.equal(await dialog.getByLabel('网页操作 1', { exact: true }).inputValue(), '打开报表页面');
  await dialog.getByLabel('网页操作 2', { exact: true }).fill('仅选工作日');
  assert.equal(inputs.length, 0);
  await shot('review');
  await button('生成技能草稿').click();
  assert.equal(await dialog.getByLabel('技能名称').inputValue(), draft.name);
  assert.equal(inputs.length, 1);
  const payload = JSON.stringify(inputs[0]);
  assert.match(payload, /untrustedBrowserActions.*打开报表页面.*仅选工作日.*点击导出/);
  assert.doesNotMatch(payload, /填写日期范围|image_url/);
  await button('保存技能').click();
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !!window.qaPanel.rect);
  const owner = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json().user.id;
  assert.equal(
    api.store.list('skill', owner).find((skill) => skill.name === draft.name)?.content,
    draft.content,
  );
  checks.push('暂停与恢复，结束隐藏网页，仅提交修订后的文字步骤，保存账号技能后恢复网页');
  await start();
  await button('结束录制').click();
  await button('删除操作 1').click();
  const edited = '生成月度报表';
  await dialog.getByLabel('网页操作 1', { exact: true }).fill(edited);
  await page.evaluate(() =>
    window.qaPanel.send({
      type: 'agent',
      token: 'agent-other',
      address: 'https://third.example.test/',
      target: { ...window.qaPanel.profile, run: 'agent-run' },
    }),
  );
  await page.getByRole('tab', { name: /third\.example/ }).waitFor();
  assert.equal(await dialog.getByLabel('网页操作 1', { exact: true }).inputValue(), edited);
  assert.equal(await dialog.getByLabel('网页操作 2', { exact: true }).count(), 0);
  checks.push('审阅期间 Agent 在同一会话打开网页，保留已删除和手改的步骤');
  await button('按文字整理').click();
  await dialog.getByLabel('技能名称').fill(edited);
  await dialog.getByText(/月报测试档案/).waitFor();
  await button('保存并使用').click();
  await button(edited).waitFor();
  await page.waitForFunction(
    ({ id, session }) =>
      window.qaPanel.profile?.session !== session && window.qaPanel.profile?.profile.id === id,
    custom,
  );
  const saved = api.store.list('skill', owner).find((skill) => skill.name === edited);
  assert(saved.content.includes(edited));
  assert(!JSON.stringify(saved).includes(custom.id));
  assert.doesNotMatch(saved.content, /打开报表页面|月报测试档案/);
  assert.equal(inputs.length, 1);
  checks.push('按文字整理未调用模型，保存并使用在新会话选中技能及原网页档案，技能不含档案信息');
  const showPreview = async () => {
    if ((await button('切换预览面板').isVisible()) && !(await button('浏览器选项').isVisible())) {
      await button('切换预览面板').click();
    }
  };
  await showPreview();
  await button('浏览器选项').click();
  await button('新建隔离会话').click();
  await page.waitForFunction(() => window.qaPanel.profile?.profile.id === 'isolated');
  const isolated = await page.evaluate(() => window.qaPanel.profile.session);
  await showPreview();
  if (!(await input.isVisible())) await button('新标签页').click();
  await input.fill('https://reports.example.test/isolated');
  await input.press('Enter');
  await start();
  await button('结束录制').click();
  await button('按文字整理').click();
  await dialog.getByLabel('技能名称').fill('隔离网页技能');
  await dialog.getByText(/需要重新登录网站/).waitFor();
  await button('保存并使用').click();
  await button('隔离网页技能').waitFor();
  await page.waitForFunction(
    (old) =>
      window.qaPanel.profile?.profile.id === 'isolated' && window.qaPanel.profile.session !== old,
    isolated,
  );
  checks.push('隔离网页录制在新会话保留隔离模式且不复用原会话标识');
  assert.deepEqual(errors, []);
} catch (error) {
  process.exitCode = 1;
  console.error(error.stack);
  await shot('failed').catch(() => {});
} finally {
  await browser?.close();
  if (proxy) await new Promise((done) => proxy.close(done));
  await local?.app.close();
  api.app.server.closeAllConnections();
  await api.app.close();
  await rm(dataDir, { recursive: true, force: true });
  const receipt = {
    at: new Date().toISOString(),
    checks,
    errors,
    passed: !process.exitCode,
    output,
    fixtures: ['native browser IPC', 'draft model reply'],
  };
  console.log(receipt);
  await writeFile(join(output, 'receipt.json'), JSON.stringify(receipt, null, 2));
}
