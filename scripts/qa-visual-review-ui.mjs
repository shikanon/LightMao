import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { visualHash } from '../apps/agent/visual-review-history.ts';
import desktop from '../apps/desktop/proxy.cjs';
import { newVerificationRun } from './verification-output.mjs';

// Use fresh services, real browser screenshots and actual preference routes.
// The independent model verdict is a fixture. No paid model is called.
const dir = await newVerificationRun('qa-visual-review-ui');
console.log(dir);
let api, local, proxy, browser;
const cancel = new AbortController();
const turns = [];
const model = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  turns.push(JSON.parse(Buffer.concat(chunks).toString()));
  const ask = turns.length === 1;
  const delta = ask
    ? {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'question',
            type: 'function',
            function: {
              name: 'request_user_choice',
              arguments: JSON.stringify({
                question: '这份报告主要给谁阅读？',
                options: ['工程团队，保留实现细节', '运营团队，突出结果和影响'],
              }),
            },
          },
        ],
      }
    : { role: 'assistant', content: '已记录本次阅读对象。' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const final of [false, true])
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'qa-' + turns.length,
          object: 'chat.completion.chunk',
          model: turns.at(-1).model,
          created: 1,
          choices: [
            {
              index: 0,
              delta: final ? {} : delta,
              finish_reason: final ? (ask ? 'tool_calls' : 'stop') : null,
            },
          ],
        }) +
        '\n\n',
    );
  res.end('data: [DONE]\n\n');
});
try {
  await new Promise((done) => model.listen(0, '127.0.0.1', done));
  api = await createApi({
    dataDir: join(dir, 'api'),
    demo: true,
    arkKey: 'local-fixture',
    arkBase: 'http://127.0.0.1:' + model.address().port + '/api/v3',
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({
    dataDir: join(dir, 'agent'),
    apiUrl: api.app.listeningOrigin,
    tickMs: 3600000,
  });
  await local.app.listen({ host: '127.0.0.1', port: 0 });
  const { token, user } = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json();
  const headers = { authorization: 'Bearer ' + token };
  await local.app.inject({ url: '/local/bootstrap', headers });
  const project = (
    await local.app.inject({
      method: 'POST',
      url: '/local/projects',
      headers,
      payload: { name: '文章排版', engine: '通用' },
    })
  ).json();
  const session = (
    await local.app.inject({
      method: 'POST',
      url: '/local/sessions',
      headers,
      payload: { projectId: project.id, title: '调整文章页标题和留白' },
    })
  ).json();
  const scope = { ownerId: user.id, projectId: project.id, sessionId: session.id };
  const history = local.visualReviews;
  assert(history && session.id && !project.expertTeamId);
  proxy = desktop.createDesktopServer({
    webRoot: resolve(process.env.LIGHTMAO_QA_WEB_ROOT || 'dist/web'),
    apiBase: api.app.listeningOrigin,
    agentBase: local.app.listeningOrigin,
  });
  await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 940 } });
  const page = await context.newPage(),
    errors = [],
    posts = [],
    readImages = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => {
    if (r.url().includes('/frames/')) readImages.push(r.url());
    if (r.url().endsWith('/preference')) posts.push(r.postDataJSON());
  });
  await page.addInitScript(
    ({ token, owner, sid }) => {
      if (window !== window.top || location.protocol !== 'http:') return;
      sessionStorage.setItem('lightmao.token', token);
      sessionStorage.setItem('lightmao.user', owner);
      sessionStorage.setItem('lightmao.active.' + owner, sid);
    },
    { token, owner: user.id, sid: session.id },
  );
  const button = (name) => page.getByRole('button', { name, exact: true });
  const loaded = page.waitForResponse((r) =>
    r.url().endsWith('/sessions/' + session.id + '/visual-reviews'),
  );
  await page.goto('http://127.0.0.1:' + proxy.address().port);
  const response = await loaded;
  assert.equal(response.status(), 200);
  const capabilities = await response.json();
  assert.equal(capabilities.reviews.length, 0);
  await page.waitForFunction(() =>
    document.querySelector('.model-trigger')?.getAttribute('aria-description')?.includes('独立视觉评审'),
  );
  assert.equal(await button('查看视觉评审').count(), 0);

  assert.match(await page.locator('.model-trigger').getAttribute('aria-description'), /独立视觉评审/);
  const openSettings = async () => {
    await page.getByRole('button', { name: /，账户菜单$/ }).click();
    await button('设置').click();
  };
  const imageMode = page.getByLabel('原生图片输入');
  await openSettings();
  assert.equal(await imageMode.inputValue(), 'auto');
  const imageRow = imageMode.locator('..');
  await imageRow.getByText(/图片输入开启/).waitFor();
  const change = async (value) => {
    const updated = page.waitForResponse(
      (r) => r.url().endsWith('/api/model-selection') && r.request().method() === 'PATCH',
    );
    await imageMode.selectOption(value);
    assert.equal((await updated).status(), 200);
    await page.waitForFunction(
      () => !document.querySelector('[aria-label="原生图片输入"]')?.disabled,
    );
  };
  await change('off');
  await imageRow.getByText(/图片输入关闭/).waitFor();
  await page.reload();
  await openSettings();
  assert.equal(await imageMode.inputValue(), 'off');
  await change('auto');
  await imageRow.getByText(/图片输入开启/).waitFor();
  await page.reload();
  const sample = await context.newPage();
  const frames = [];
  let mobile;
  for (const [index, role] of ['baseline', 'candidate', 'reference'].entries()) {
    const width = index === 2 ? 430 : 900,
      height = 540;
    await sample.setViewportSize({ width, height });
    await sample.setContent(`<!doctype html><style>
      body{background:#efeee7;color:#1a3e38;margin:9%;font:18px/1.6 system-ui}
      header{font-size:15px;letter-spacing:2px;border-bottom:1px solid;padding-bottom:14px}
      h1{font:500 ${index ? 48 : 28}px/1.1 Georgia,serif;margin:40px 0 18px}
      p{max-width:33em;color:#42544d}strong{color:#925532}</style>
      <header>PAPER / NOTES</header><h1>The changing tide</h1>
      <strong>城市观察　·　09</strong><p>海水穿过石桥下方的拱门，光线在旧砖墙上留下闪动的波纹。沿河散步的人放慢脚步，看一艘小船从桥下经过。</p>`);
    const png = await sample.screenshot();
    const frame = {
      id: role + '-1',
      role,
      label: index === 2 ? '移动端' : '文章首页',
      width,
      height,
      sha256: visualHash(png),
    };
    if (role === 'reference') mobile = png;
    else history.image(scope, frame.sha256, png);
    frames.push(frame);
  }
  await sample.close();
  const id = visualHash(randomUUID());
  const view = {
    id,
    sessionId: session.id,
    projectId: project.id,
    runId: randomUUID(),
    createdAt: new Date().toISOString(),
    objective: '保持纸张底色，让文章标题比正文更醒目',
    criteria: ['优先看见标题', '窄屏阅读舒适'],
    frames,
    decision: 'candidate',
    blindLabels: { a: 'candidate', b: 'baseline' },
    summary: '候选版保留了原有配色，标题和正文的大小差异更明显。',
    findings: [
      {
        criterion: '优先看见标题',
        status: 'met',
        observation: '正文之前有更高的标题区。',
        evidenceIds: ['baseline-1', 'candidate-1'],
      },
      {
        criterion: '窄屏阅读舒适',
        status: 'unknown',
        observation: '只有参考图展示了移动端。',
        hypothesis: '标题可能换行。',
        experiment: '用相同文案在窄屏复测。',
        evidenceIds: ['reference-1'],
      },
    ],
    unknowns: ['没有采集实际移动端页面。'],
    sourceSha256: visualHash('source'),
    candidateSha256: visualHash('candidate'),
    modelId: 'test-vision',
  };
  const row = {
    id,
    view,
    objectiveKey: 'fixture',
    reviewKey: id,
    modelJobId: randomUUID(),
    baseId: 'original',
    candidateId: 'variant',
    visualPass: false,
  };
  const first = visualHash(randomUUID());
  history.save(scope, {
    ...row,
    id: first,
    candidateId: undefined,
    view: {
      ...view,
      id: first,
      frames: [frames[0]],
      findings: [],
      decision: 'uncertain',
      candidateSha256: undefined,
      blindLabels: undefined,
      summary: '仅采集了原版。',
    },
  });
  history.save(scope, row);
  // Replay a real event stream before creating the pending request. No other
  // run activity is sent, so the prompt depends on handling tool.started.
  const initial = local.store.get('session', session.id, user.id);
  const run = {
    id: view.runId,
    sessionId: initial.id,
    projectId: initial.projectId,
    status: 'running',
    mode: 'demo',
    prompt: view.objective,
    startedAt: view.createdAt,
    text: '',
  };
  local.store.put('run', user.id, run);
  local.store.put('session', user.id, { ...initial, status: run.status, activeRunId: run.id });
  local.store.put('event', user.id, {
    id: run.id + ':1',
    runId: run.id,
    seq: 1,
    at: run.startedAt,
    type: 'tool.started',
    data: { name: 'request_visual_preference', toolCallId: 'qa-request', args: { reviewId: id } },
  });
  const stream = page.waitForResponse((r) => r.url().includes('/runs/' + run.id + '/stream?'));
  await page.reload();
  assert.equal((await stream).status(), 200);
  await button('查看视觉评审').waitFor();
  assert.equal(await button('选择方案').count(), 0);
  const answer = history.ask(scope, id, '你更喜欢哪种标题层次？', cancel.signal, () => {});
  answer.catch(() => {});
  await button('选择方案').waitFor();
  await page.getByText('等待选择方案', { exact: true }).waitFor();
  assert.equal(readImages.length, 0);
  await page.screenshot({ path: join(dir, 'prompt.png'), animations: 'disabled' });
  await button('选择方案').click();
  const dialog = page.getByRole('dialog', { name: '视觉评审' });
  await dialog.getByText('盲评中 A 是候选，B 是原版。').waitFor();
  const visiblePair = () =>
    page.waitForFunction(
      () =>
        document.querySelectorAll('.vr-stage img').length === 2 &&
        Array.from(document.querySelectorAll('.vr-stage img')).every(
          (img) => img.complete && img.naturalWidth > 0,
        ),
    );
  await visiblePair();
  const slider = page.getByRole('slider', { name: '调整画面对比分界' });
  await slider.press('ArrowLeft');
  assert.equal(await slider.inputValue(), '49');
  const bounds = await slider.boundingBox();
  assert(bounds);
  const { x, y, width, height } = bounds;
  await page.mouse.move(x + width * 0.49, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width * 0.2, y + height / 2, { steps: 8 });
  await page.mouse.up();
  assert(Number(await slider.inputValue()) < 24);
  await page.screenshot({ path: join(dir, 'compare.png'), animations: 'disabled' });
  await button('并排').click();
  assert.equal(await slider.count(), 0);
  await page.screenshot({ path: join(dir, 'pair.png'), animations: 'disabled' });
  await dialog.getByText('窄屏阅读舒适').first().click();
  await dialog.getByRole('button', { name: /参考.*移动端/ }).click();
  await dialog.getByRole('alert').waitFor();
  history.image(scope, frames[2].sha256, mobile);
  await button('重新载入').click();
  await page.waitForFunction(() => document.querySelector('.vr-stage img')?.naturalWidth === 430);
  await button('滑动对比').click();
  await visiblePair();
  assert.equal(await slider.count(), 0, 'do not stretch different aspect ratios');
  await page.getByLabel('查看画面', { exact: true }).selectOption('baseline-1');
  await visiblePair();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(dir, 'narrow.png') });
  assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
  await page.setViewportSize({ width: 1440, height: 940 });
  await button('更喜欢候选').click();
  await button('提交并继续').click();
  const decision = await Promise.race([
    answer,
    new Promise((_, reject) => setTimeout(() => reject(Error('not resumed')), 5000).unref()),
  ]);
  assert.equal(decision.choice, 'candidate');
  assert.equal(decision.scope, 'session');
  local.store.put('run', user.id, { ...run, status: 'completed' });
  local.store.put('session', user.id, initial);
  assert.equal(posts.length, 1);
  await button('已保存').waitFor();
  await page.getByLabel('偏好生效范围').selectOption('project');
  assert(await button('更新偏好').isDisabled());
  const note = '保持清晰的标题层次';
  await page.getByLabel('偏好说明').fill(note);
  await button('更新偏好').click();
  await button('已保存').waitFor();
  assert.deepEqual(posts[1], { scope: 'project', choice: 'candidate', note });
  await page.reload();
  await button('查看视觉评审').click();
  await button('已保存').waitFor();
  assert.equal(await page.getByLabel('偏好说明').inputValue(), note);
  await button('撤回偏好').click();
  await button('保存偏好').waitFor();
  assert.equal(history.preferences(scope).length, 0);
  assert.equal(await button('选择方案').count(), 0);
  await page.getByLabel('评审记录').selectOption(first);
  assert.equal(await button('更喜欢候选').count(), 0);
  assert.equal(await dialog.getByText(/盲评中/).count(), 0);
  await button('原版需调整').click();
  await page.getByLabel('偏好生效范围').selectOption('global');
  await page.getByLabel('偏好说明').fill('   ');
  assert(await button('保存偏好').isDisabled());
  await page.getByLabel('偏好说明').fill('标题需在窄屏清晰显示');
  await button('保存偏好').click();
  await button('已保存').waitFor();
  assert.equal(posts[2].scope, 'global');
  assert.equal(posts[2].choice, 'neither');
  await page.getByLabel('评审记录').selectOption(id);
  await dialog.getByText(/其他生效中的偏好/).click();
  await button('撤回').click();
  await button('撤回').waitFor({ state: 'hidden' });
  assert.equal(history.preferences(scope).length, 0);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  // The mode hint and the submitted mode must agree, including a one-shot override.
  const composer = page.getByRole('textbox', { name: '发送消息' });
  await composer.fill('创建报告文件并修改直到测试通过');
  await button('改为单次执行').click();
  const started = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/sessions/' + session.id + '/runs'),
  );
  await button('发送消息').click();
  const submitted = await started;
  assert.equal(submitted.request().postDataJSON().workMode, 'act');
  const card = page.getByRole('region', { name: '等待你选择' });
  await card.waitFor();
  await page.reload();
  await card.waitFor();
  assert(await button('确认并继续').isDisabled());
  assert.equal(await card.getByRole('radio').count(), 3);
  const other = card.getByRole('radio', { name: '其他', exact: true });
  const customAnswer = card.getByRole('textbox', { name: '其他回答' });
  await other.check();
  assert(await customAnswer.evaluate(el => document.activeElement === el));
  await customAnswer.fill('   ');
  assert(await button('确认并继续').isDisabled());
  await customAnswer.fill('给管理团队阅读。\n先列预算，再写交付计划。');
  await page.screenshot({ path: join(dir, 'decision-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await card.getByRole('radio').nth(1).check();
  assert(await button('确认并继续').isEnabled());
  assert(await customAnswer.isHidden());
  await other.check();
  assert.equal(await customAnswer.inputValue(), '给管理团队阅读。\n先列预算，再写交付计划。');
  assert(await card.evaluate((el) => el.scrollWidth <= el.clientWidth));
  await page.screenshot({ path: join(dir, 'decision-mobile.png'), animations: 'disabled' });
  await button('确认并继续').click();
  await card.waitFor({ state: 'hidden' });
  await page.getByText('已记录本次阅读对象。', { exact: true }).first().waitFor();
  assert.equal(turns.length, 2);
  const reply = turns[1].messages.filter((m) => m.role === 'tool');
  assert.match(JSON.stringify(reply), /给管理团队阅读。.*先列预算，再写交付计划。/);
  assert.deepEqual(errors, []);
  console.log('Passed visual review UI, evidence, responsive layout, Act override, and preference and decision round-trips.');
} finally {
  cancel.abort();
  await browser?.close();
  if (proxy) await new Promise((done) => proxy.close(done));
  await local?.app.close();
  await api?.app.close();
  model.closeAllConnections();
  model.close();
}
