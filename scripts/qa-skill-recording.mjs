// Run with node --import tsx scripts/qa-skill-recording.mjs [--electron] after build:desktop.
// Use synthetic video throughout. Never enumerate the host's windows or request microphone access.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron, chromium } from 'playwright';
import { createLocalAgent } from '../apps/agent/server.ts';
import { recordingRequest } from '../apps/agent/skill-recording.ts';
import desktop from '../apps/desktop/proxy.cjs';
import { Store } from '../packages/shared/store.ts';
import { createMockApi } from './mock-model.ts';
import { checkHidden, desktopEntry } from './qa-desktop-launch.mjs';
import { qaArtifactDirectory } from './verification-output.mjs';

const native = process.argv.includes('--electron');
const output = await qaArtifactDirectory(
  native ? 'skill-recording-electron' : 'skill-recording-web',
);
await mkdir(output, { recursive: true });
const root = await mkdtemp(join(tmpdir(), 'lightmao-skill-recording-'));
const dataDir = join(root, 'runtime');
const api = await createMockApi({ dataDir, demo: true });
const checks = [],
  errors = [],
  drafts = [];
let local, proxy, browser, app, page, db;
const screenshot = (name) =>
  page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
const draft = {
  name: '按状态整理周报',
  description: '根据看板整理指定周期的周报',
  content: '# 整理周报\n\n1. 选择日期。\n2. 按任务状态分组。\n3. 核对任务总数。',
};
const trialTask = '导出本月待复核的任务，只保存到本地。';
const trialName = '导出指定状态的任务';
const example = '导出上周进行中的任务。';
const revision = [
  '## 输入',
  '目标状态与日期范围',
  '## 操作步骤',
  '按指定状态筛选，导出 CSV。只保存到本地。',
  '## 验收',
  '回读文件并逐行核对状态。',
  '## 调用示例',
  example,
].join('\n');
const trialReport = {
  plan: ['筛选本月待复核任务，导出至本机。'],
  checks: ['文件条数应与本月待复核任务数一致。'],
  issues: ['草稿使用固定日期。'],
  revision,
};
const trialInputs = [];
const goal = '生成每周的进度报告，日期按本次要求调整';
const note = '从本周一开始统计';
const name = '每周进展核对';
const edited = draft.content + '\n4. 单列待确认的条目。';

function mockDisplay() {
  const video = (window.qaRecording = { denied: true, tracks: [], stage: 0, ticks: 0 });
  navigator.mediaDevices.getDisplayMedia = async ({ audio }) => {
    if (audio) throw Error('Unexpected audio capture');
    if (video.denied) throw new DOMException('Screen sharing declined', 'NotAllowedError');
    const canvas = document.createElement('canvas');
    canvas.width = 720;
    canvas.height = 400;
    const ctx = canvas.getContext('2d');
    video.ticks = 0;
    const paint = () => {
      ctx.fillStyle = ['#1944bc', '#bd192b', '#15804e'][video.stage];
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#ffffff';
      ctx.font = '40px sans-serif';
      ctx.fillText(['选择日期', '暂停期间的私人内容', '按状态整理'][video.stage], 50, 100);
      video.ticks++;
    };
    paint();
    const stream = canvas.captureStream(12);
    const track = stream.getVideoTracks()[0];
    video.tracks.push(track);
    const timer = setInterval(() => {
      if (track.readyState === 'ended') return clearInterval(timer);
      paint();
    }, 60);
    return stream;
  };
}

try {
  // Exercise both transports and the local draft handler. Only replace the model reply.
  const modelInputs = [];
  api.app.addHook('preHandler', async (req, reply) => {
    if (
      req.url !== '/api/v1/chat/completions' ||
      req.body?.stream !== false ||
      req.headers['x-lightmao-agent-role'] !== 'review'
    )
      return;
    const input = JSON.parse(req.body.messages[1].content[0].text);
    if (input.draft) {
      trialInputs.push(input);
      assert.equal(req.body.tools, undefined);
      if (trialInputs.length === 1) return reply.code(503).send({ error: '模拟服务不可用' });
      return reply.send({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(trialReport) } }],
      });
    }
    modelInputs.push(req.body.messages[1].content);
    if (modelInputs.length === 1) return reply.code(503).send({ error: '模拟生成失败' });
    return reply.send({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(draft) } }],
    });
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const apiBase = 'http://127.0.0.1:' + api.app.server.address().port;
  if (native) {
    const env = { ...process.env };
    for (const key of Object.keys(env))
      if (/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_|WECHAT_PAY_|ELECTRON_RUN_AS_NODE$)/.test(key))
        delete env[key];
    app = await _electron.launch({
      executablePath: createRequire(import.meta.url)('electron'),
      args: desktopEntry,
      env: {
        ...env,
        LIGHTMAO_API_URL: apiBase,
        LIGHTMAO_DATA_DIR: dataDir,
        LIGHTMAO_QA_SEED_EXAMPLE: '1',
        LIGHTMAO_QA_PROFILE: join(root, 'profile'),
        LIGHTMAO_USER_DATA_DIR: join(root, 'profile'),
      },
    });
    page = await app.firstWindow();
    await checkHidden(app);
    await app.evaluate(({ BrowserWindow }) => {
      // Stub the floating toolbar as the hidden test window has no real screen grant.
      const { ipc } = BrowserWindow.getAllWindows()[0].webContents;
      ipc.removeHandler('skill-recording:show');
      ipc.handle('skill-recording:show', () => {});
    });
  } else {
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
    page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    await page.goto('http://127.0.0.1:' + proxy.address().port);
  }

  page.setDefaultTimeout(12000);
  page.on('pageerror', (error) => errors.push(error.message));
  const nav = page.getByRole('navigation', { name: '主导航' });
  const modal = page.getByRole('dialog');
  const button = (name) => page.getByRole('button', { name, exact: true });
  const notes = modal.getByRole('textbox', { name: /补充说明/ });
  const editor = modal.getByRole('textbox', { name: /技能内容/ });
  await nav.waitFor();
  await page.evaluate(mockDisplay);
  // Electron serves the app via a custom HTTPS protocol that bypasses Playwright routing.
  await page.exposeFunction('qaDraft', (method, body) => {
    drafts.push({ method, body });
  });
  await page.evaluate(() => {
    const send = window.fetch;
    window.fetch = async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input, location.href).pathname;
      if (path === '/local/skills/draft') {
        const request = new Request(input, init);
        await window.qaDraft(request.method, await request.json());
        return send(input, init);
      }
      if (typeof init?.body === 'string' && init.body.includes('data:image/jpeg;base64,'))
        throw Error('Unexpected frame transfer to ' + path);
      return send(input, init);
    };
  });
  const owner = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json().user.id;
  const skills = () => api.store.list('skill', owner);
  const initial = skills().length;
  const stopped = () =>
    page.waitForFunction(() => window.qaRecording.tracks.every((t) => t.readyState === 'ended'));
  const composer = page.getByRole('textbox', { name: '发送消息', exact: true });
  await composer.fill('尚未发送的消息');
  await button('添加技能或资料').click();
  await button('录制技能').click();
  await modal.getByLabel(/想让轻喵学会什么/).fill(goal);
  await screenshot('setup');
  await button('用文字描述').click();
  assert.equal(await notes.inputValue(), goal);
  await modal.getByLabel(/每次会变的内容/).fill('日期和任务状态');
  await modal.getByLabel(/怎样才算完成/).fill('核对任务个数');
  await button('按文字整理').click();
  const section = (name) => modal.getByRole('textbox', { name, exact: true });
  assert.equal(await section('输入').inputValue(), '日期和任务状态');
  assert.equal(await section('验收').inputValue(), '核对任务个数');
  await section('输入').evaluate((node) => {
    node.focus();
    node.setSelectionRange(node.value.length, node.value.length);
  });
  await section('输入').press('Enter');
  await section('输入').pressSequentially('CSV');
  await button('编辑全文').click();
  assert((await editor.inputValue()).includes(goal));
  assert((await editor.inputValue()).includes('日期和任务状态\nCSV'));
  await button('分段编辑').click();
  assert.equal(await section('输入').inputValue(), '日期和任务状态\nCSV');
  checks.push('文字整理保留可变输入与验收方法，分段编辑可换行并无损切换全文');
  await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden' });
  assert.equal(drafts.length, 0);
  assert.equal(skills().length, initial);
  assert.equal(await composer.inputValue(), '尚未发送的消息');
  await composer.fill('');
  checks.push('会话加号可进入纯文字整理，取消后未提交技能且保留输入框原文');

  await nav.getByRole('button', { name: '工具', exact: true }).click();
  await page.getByRole('tab', { name: '技能', exact: true }).click();
  await button('录制技能').waitFor();
  await button('我的技能').click();
  await button('录制技能').click();
  await button('选择录制窗口').click();
  await modal.getByRole('alert').waitFor();
  await page.evaluate(() => {
    window.qaRecording.denied = false;
  });
  await button('选择录制窗口').click();
  await button('结束录制').waitFor();
  await button('丢弃录制').click();
  await modal.waitFor({ state: 'hidden' });
  await stopped();
  assert.equal(drafts.length, 0);
  assert.equal(skills().length, initial);
  checks.push('拒绝共享可重试，取消关闭视频轨且未生成技能');

  await button('录制技能').click();
  await button('选择录制窗口').click();
  await button('结束录制').waitFor();
  await page.waitForFunction(() => window.qaRecording.ticks >= 5);
  await button('标记步骤').click();
  await button('暂停').click();
  await button('继续').waitFor();
  await page.evaluate(() => {
    window.qaRecording.stage = 1;
    window.qaRecording.ticks = 0;
  });
  await page.waitForFunction(() => window.qaRecording.ticks >= 18);
  await screenshot('paused');
  await page.evaluate(() => {
    window.qaRecording.stage = 2;
    window.qaRecording.ticks = 0;
  });
  await page.waitForFunction(() => window.qaRecording.ticks >= 5);
  await button('继续').click();
  await page.waitForFunction(() => window.qaRecording.ticks >= 10);
  await button('标记步骤').click();
  await button('结束录制').click();
  await notes.fill(goal);
  await modal.getByLabel('步骤说明').fill(note);
  await stopped();
  await screenshot('review');
  if (!native) {
    await page.setViewportSize({ width: 390, height: 844 });
    await screenshot('review-mobile');
    assert(await modal.evaluate((node) => node.scrollWidth <= node.clientWidth));
    await page.setViewportSize({ width: 1280, height: 840 });
  }
  assert.equal(drafts.length, 0);
  assert.deepEqual(errors, []);
  checks.push('标记、暂停、继续、结束与审阅期间未发送画面');

  await button('生成技能草稿').click();
  await modal.getByRole('alert').filter({ hasText: /503/ }).waitFor();
  assert.equal(await notes.inputValue(), goal);
  assert.equal(skills().length, initial);
  await button('生成技能草稿').click();
  assert.equal(await editor.inputValue(), draft.content);
  assert.equal(drafts.length, 2);
  const { method, body } = drafts[1];
  assert.equal(method, 'POST');
  assert.equal(body.goal, goal);
  assert(Array.isArray(body.steps) && body.steps.some((step) => step.marked));
  assert.equal(body.steps[0].note, note);
  assert.deepEqual(body.steps, drafts[0].body.steps);
  recordingRequest.parse(body);
  assert.deepEqual(
    modelInputs[1].filter((v) => v.type === 'image_url').map((v) => v.image_url.url),
    body.steps.filter((v) => v.image).map((v) => v.image),
  );
  const channels = await page.evaluate(async (steps) => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    return Promise.all(
      steps
        .filter((s) => s.image)
        .map(async ({ image }) => {
          const frame = new Image();
          frame.src = image;
          await frame.decode();
          ctx.drawImage(frame, 0, 0);
          const rgb = [...ctx.getImageData(5, 5, 1, 1).data].slice(0, 3);
          return Math.max(...rgb) < 50 ? -1 : rgb.indexOf(Math.max(...rgb));
        }),
    );
  }, body.steps);
  assert(
    channels.includes(2) && channels.includes(1) && !channels.includes(0),
    JSON.stringify(channels),
  );
  assert.equal(skills().length, initial);
  checks.push('失败保留草稿素材，重试发送目标和有序 JPEG，暂停期间画面不入选');

  const scope = modal.getByRole('combobox', { name: /安装范围/ });
  const category = modal.getByLabel('分类', { exact: true });
  await scope.selectOption('project');
  await category.selectOption('测试');
  await editor.fill(edited);
  await button('返回检查').click();
  await button('继续编辑草稿').click();
  assert.equal(await editor.inputValue(), edited);
  assert.equal(await scope.inputValue(), 'project');
  await button('返回检查').click();
  await modal.getByLabel('仅发送文字').check();
  await button('生成技能草稿').click();
  await editor.waitFor();
  assert.equal(drafts.length, 3);
  assert.equal(drafts[2].body.steps[0].note, note);
  assert(drafts[2].body.steps.every((step) => !step.image));
  assert(!modelInputs[2].some((v) => v.type === 'image_url'));
  assert.equal(await scope.inputValue(), 'project');
  assert.equal(await category.inputValue(), '测试');
  await scope.selectOption('global');
  checks.push('返回检查保留手改草稿，重新生成仍保留范围和分类');
  checks.push('回到审阅后可仅发送文字，保留备注并移除画面');

  const skillName = modal.getByLabel('技能名称', { exact: true });
  assert.equal(await skillName.inputValue(), draft.name);
  assert.equal(await modal.getByLabel('一句话描述').inputValue(), draft.description);
  await skillName.fill(name);
  await editor.fill(edited);
  await screenshot('editor');
  await button('保存技能').click();
  const row = page
    .getByRole('article')
    .filter({ has: page.getByRole('heading', { name, exact: true }) });
  await row.waitFor();
  const saved = () => skills().find((skill) => skill.name === name);
  assert.equal(skills().length, initial + 1);
  assert.equal(saved().content, edited);
  assert.equal(saved().description, draft.description);
  assert.equal(saved().enabled, true);
  for (const enabled of [false, true]) {
    await row.getByRole('button', { name: /^配置：/ }).click();
    await modal.getByRole('switch').click();
    await button('保存配置').click();
    await modal.waitFor({ state: 'hidden' });
    assert.equal(saved().enabled, enabled);
  }
  checks.push('确认后仅保存编辑过的账号技能，可停用和恢复');

  db = new Store(join(dataDir, 'local.sqlite'));
  await page.locator('button.new-chat').click();
  await button('添加技能或资料').click();
  await modal.getByRole('checkbox', { name: new RegExp(name) }).check();
  await page.keyboard.press('Escape');
  const prompt = '请按选定技能核对这周的进度。';
  await composer.fill(prompt);
  await button('发送消息').click();
  const run = () => db.list('run', owner).find((run) => run.prompt === prompt);
  for (let i = 0; i < 200 && run()?.status !== 'completed'; i++) await delay(60);
  assert.equal(run()?.status, 'completed');
  const detail = db
    .list('tool-detail', owner)
    .find((item) => item.runId === run().id && item.name === 'read_skill_resource');
  assert(detail?.summary.includes('单列待确认的条目'));
  assert.deepEqual(errors, []);
  checks.push('新会话选择技能后 Agent 读取已编辑的技能内容');
  await button('添加技能或资料').click();
  await button('录制技能').click();
  await button('选择录制窗口').click();
  await button('结束录制').click();
  await modal.getByLabel('步骤说明').fill('旧的备注');
  await button('重新录制').click();
  await button('清空演示，用文字描述').click();
  await notes.fill('只发送新填的文字');
  await button('生成技能草稿').click();
  await editor.waitFor();
  assert.deepEqual(drafts.at(-1).body.steps, []);
  assert.equal(drafts.at(-1).body.goal, '只发送新填的文字');
  assert.equal(skills().length, initial + 1);
  checks.push('切换到文字描述后，旧的画面和步骤说明不进入模型请求');
  await skillName.fill(trialName);
  const original = revision.replace('目标状态与日期范围', '目标状态与周一的固定日期');
  await editor.fill(original);
  await scope.selectOption('project');
  await modal.getByRole('switch').click();
  assert.equal(await button('保存并使用').count(), 0);
  await modal.getByRole('switch').click();
  await button('模拟试用').click();
  const task = section('试用任务');
  assert.equal(await task.inputValue(), example);
  await task.fill(trialTask);
  await button('开始模拟').click();
  await modal.getByRole('alert').filter({ hasText: /503/ }).waitFor();
  assert.equal(await task.inputValue(), trialTask);
  await button('开始模拟').click();
  await modal.getByText(trialReport.plan[0]).waitFor();
  await modal.getByText(trialReport.issues[0]).waitFor();
  assert.equal(skills().length, initial + 1);
  assert.equal(trialInputs[1].draft.content, original);
  assert.deepEqual(Object.keys(trialInputs[1]).sort(), ['draft', 'task']);
  assert.equal(trialInputs[1].task, trialTask);
  const compare = modal.getByText('对照修订建议');
  await screenshot('rehearsal');
  if (!native) {
    await page.setViewportSize({ width: 390, height: 844 });
    await screenshot('rehearsal-mobile');
    assert(await modal.evaluate((node) => node.scrollWidth <= node.clientWidth));
    await page.setViewportSize({ width: 1280, height: 840 });
  }
  await compare.click();
  await button('采用修订并返回编辑').click();
  assert.equal(await section('输入').inputValue(), '目标状态与日期范围');
  await button('撤销修订').click();
  assert.equal(await section('输入').inputValue(), '目标状态与周一的固定日期');
  assert.equal(await scope.inputValue(), 'project');
  checks.push('模拟失败保留任务，重试仅提交草稿和任务，采纳与撤销均不保存或改变范围');
  await button('模拟试用').click();
  await button('开始模拟').click();
  await modal.getByText(trialReport.checks[0]).waitFor();
  await task.fill(trialTask + '修改');
  assert.equal(await compare.count(), 0);
  await task.fill(trialTask);
  await button('开始模拟').click();
  await compare.click();
  await button('采用修订并返回编辑').click();
  await screenshot('sections');
  const beforeRuns = db.list('run', owner).length;
  await button('保存并使用').click();
  await modal.waitFor({ state: 'hidden' });
  await button(trialName).waitFor();
  assert.equal(await composer.inputValue(), trialTask);
  const trialSkill = skills().find((skill) => skill.name === trialName);
  assert.equal(trialSkill.scope.kind, 'project');
  assert.equal(trialSkill.content, revision);
  assert.equal(skills().length, initial + 2);
  assert.equal(db.list('run', owner).length, beforeRuns);
  await screenshot('ready');
  checks.push('改动任务清除旧建议，保存并使用在新会话中选中技能、预填试用任务，等待用户发送');
  await button('发送消息').click();
  const trialRun = () => db.list('run', owner).find((r) => r.prompt === trialTask);
  for (let i = 0; i < 200 && trialRun()?.status !== 'completed'; i++) await delay(60);
  assert.equal(trialRun()?.status, 'completed');
  assert.notEqual(trialRun().sessionId, run().sessionId);
  assert(
    db
      .list('tool-detail', owner)
      .some(
        (d) =>
          d.runId === trialRun().id &&
          d.name === 'read_skill_resource' &&
          d.summary.includes('回读文件并逐行核对状态'),
      ),
  );
  checks.push('用户发送后 Agent 实际读取修订后的项目专属技能');
  assert.deepEqual(errors, []);
  if (app) await checkHidden(app);
} catch (error) {
  process.exitCode = 1;
  console.error(error.stack);
  await screenshot('failure').catch(() => {});
} finally {
  db?.close();
  await browser?.close();
  await app?.close();
  if (proxy) await new Promise((done) => proxy.close(done));
  await local?.app.close();
  api.app.server.closeAllConnections();
  await api.app.close();
  await rm(root, { recursive: true, force: true });
  const receipt = {
    at: new Date().toISOString(),
    native,
    output,
    checks,
    errors,
    passed: !process.exitCode,
    fixtures: ['canvas.captureStream', 'model', ...(native ? ['floating controls'] : [])],
  };
  console.log(receipt);
  await writeFile(join(output, 'receipt.json'), JSON.stringify(receipt, null, 2));
}
