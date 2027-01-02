// Isolated Electron QA. No IM connection, real desktop observation or paid model.
import { checkHidden, desktopEntry, hidden } from './qa-desktop-launch.mjs';
import { createRequire } from 'node:module';
import { mkdtemp, rm, glob, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { _electron } from 'playwright';
import { createMockApi } from './mock-model.ts';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';
import { qaArtifactDirectory } from './verification-output.mjs';

const require = createRequire(import.meta.url);
const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-personal-'));
const output = await qaArtifactDirectory('personal-agent');
const target = '海湾演示';
const path = '演示提纲.md';
const api = await createMockApi({ dataDir, demo: true }, undefined, {
  path,
  content: '# 演示提纲\n\n1. 用户场景\n2. 交互演示\n3. 收集反馈',
  personalDelivery: () => '提纲分成了三部分，依次是用户场景、交互演示和收集反馈。见 `演示提纲.md`。参考 https://example.com/。' +
    '\n\n| 样例 | 内容 |\n|---|---|\n| `片段.mp4` | 视频 |\n| `封面.png` | 图片 |\n| `字幕.srt` | 字幕 |' +
    '\n\n' + '演示中使用同一份素材，方便对照各个步骤。'.repeat(48) +
    '\n\n## 中段交付核对\n\n' + '记录参与者遇到的问题和建议。'.repeat(32),
  personalReply(message) {
    if (message.includes('communicationExcerpts')) {
      assert.ok(message.includes('交付时间改为周三下午'));
      assert.doesNotMatch(message, /987654|演示提纲|海湾演示/);
      return { kind: 'reply', text: '本次决定是周三下午交付，未指定负责人。' };
    }
    assert(
      !message.includes('交付时间改为周三下午') && !message.includes('本次决定是周三下午交付'),
    );
    for (const [quote, action] of [
      ['查一下 QQ 群里的交付时间', 'read'],
      ['清除QQ临时记录', 'clear'],
    ])
      if (message.includes(quote))
        return {
          kind: 'communication',
          provider: 'qq',
          scope: 'group',
          action,
          missing: '交付时间',
          quote,
        };
    if (message.includes('长计划'))
      return {
        kind: 'plan',
        confirm: true,
        items: [
          {
            title: '说明会筹备',
            projectName: target,
            intent: 'execute',
            objective: '准备说明会材料。',
            constraints: Array.from(
              { length: 9 },
              (_, i) => i + 1 + '. ' + '请保留这部分资料以备核对。'.repeat(16),
            ),
          },
        ],
      };
    if (message.includes(path))
      return {
        kind: 'plan',
        confirm: true,
        items: [
          {
            title: '整理演示提纲',
            projectName: target,
            intent: 'execute',
            objective: '整理演示提纲，写入演示提纲.md。',
            constraints: ['保留原有文件'],
            acceptance: ['文件里含三个部分'],
          },
        ],
      };
    return { kind: 'reply', text: '我会先听你说完。要从演示里最难讲清楚的地方说起吗？' };
  },
});
const errors = [];
let desktop, page;
try {
  const apiUrl = await api.app.listen({ host: '127.0.0.1', port: 0 });
  const profile = join(dataDir, 'profile');
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_|WECHAT_PAY_|ELECTRON_RUN_AS_NODE$)/.test(k),
    ),
  );
  Object.assign(env, {
    LIGHTMAO_API_URL: apiUrl,
    LIGHTMAO_USER_DATA_DIR: profile,
    LIGHTMAO_QA_PROFILE: profile,
    LIGHTMAO_DATA_DIR: dataDir,
    LIGHTMAO_GLOBAL_DIR: join(dataDir, 'global'),
  });
  desktop = await _electron.launch({
    executablePath: require('electron'),
    args: desktopEntry,
    cwd: resolve('.'),
    env,
  });
  page = await desktop.firstWindow();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => errors.push(e.message));
  const screenshot = async (name) =>
    page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', scale: 'css' });
  const nav = page.getByRole('navigation', { name: '主导航' });
  const assistant = nav.getByRole('button', { name: /^个人助手/ });
  const button = (name) => page.getByRole('button', { name, exact: true });
  await nav.waitFor();
  await checkHidden(desktop);
  await assistant.click();
  const chat = page.locator('.personal-agent');
  const field = chat.getByRole('textbox', { name: '发送消息' });
  await chat.locator('.personal-welcome').waitFor();
  assert.equal(await chat.locator('.conversation').count(), 1);
  assert.equal(await chat.getByRole('switch').count(), 0);
  await screenshot('01-conversation');
  const send = async (text) => {
    await field.fill(text);
    await field.press('Enter');
  };
  await send('今天准备演示，我有点紧张。');
  await chat.getByText(/我会先听你说完/).waitFor();
  await chat.locator('.message.assistant').last().hover();
  await chat.getByRole('button', { name: '回复这条消息' }).last().click();
  await field.fill('下次打开应该保留这段话');
  await chat.locator('input[type=file]').setInputFiles({
    name: '样例.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('演示的三个环节'),
  });
  await chat.locator('.attachment-ready').waitFor();
  await delay(550);
  await nav.getByRole('button', { name: '任务', exact: true }).click();
  await assistant.click();
  await chat.locator('.attachment-ready').waitFor();
  assert.equal(await field.inputValue(), '下次打开应该保留这段话');
  await chat.locator('.personal-reply').filter({ hasText: '我会先听你说完' }).waitFor();
  await screenshot('02-draft');
  await button('取消引用').click();
  const link = 'https://huggingface.co/sand-ai/MAGI-2';
  await send('帮我新建海湾演示项目，把提纲分为三个部分，写入演示提纲.md。请等我确认后再开始。参考链接：' + link);
  await chat.locator('.personal-receipt').waitFor();
  if (hidden) {
    await delay(500);
    assert.equal(
      await chat.locator('[data-state=planned]').count(),
      1,
      'Background plans must not dispatch',
    );
    // Only the Electron activation signal is simulated. The QA window stays off-screen.
    await desktop.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('lightmao:window-active', true);
    });
  }
  await button('按计划开始').waitFor();
  assert.deepEqual(await chat.locator('.personal-plan-row > strong').allTextContents(), [
    '计划',
    '链接',
    '约束',
    '验收',
  ]);
  assert.equal(await chat.locator('.personal-plan-row').getByText(link, { exact: true }).count(), 1);
  assert.equal(
    await chat.locator('.messages').evaluate((el) => getComputedStyle(el).maskImage),
    'none',
  );
  await screenshot('03-plan');
  const list = async () => Array.fromAsync(glob('workspaces/*/*/' + path, { cwd: dataDir }));
  assert.equal((await list()).length, 0);
  await button('按计划开始').click();
  await chat
    .locator('[data-state=completed]')
    .waitFor({ timeout: 30000 });
  const results = await list();
  assert.equal(results.length, 1);
  assert.match(await readFile(join(dataDir, results[0]), 'utf8'), /用户场景/);
  const receipt = chat.locator('.message.assistant').filter({ hasText: '中段交付核对' });
  const root = dirname(join(dataDir, results[0]));
  const ffmpeg = await detectFfmpeg();
  assert(ffmpeg);
  execFileSync(ffmpeg.path, [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=c=teal:s=320x180:r=8:d=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(root, '片段.mp4'),
    '-frames:v', '1', join(root, '封面.png'),
  ]);
  await writeFile(join(root, '字幕.srt'), '1\n00:00:00,000 --> 00:00:01,000\n演示字幕');
  await receipt.getByRole('heading', { name: '中段交付核对' }).waitFor();
  assert.equal(await receipt.locator('.personal-controls').count(), 0);
  assert.equal(await receipt.locator('.personal-project').count(), 1);
  assert.doesNotMatch(await receipt.innerText(), /详见项目会话|待你验收|验收通过|停止委托|我来接管/);
  await screenshot('04-delivery');
  await chat.locator('.personal-files').first().click();
  const result = page.getByRole('dialog');
  await result
    .getByText(/用户场景/)
    .first()
    .waitFor();
  await screenshot('08-result-preview');
  await page.keyboard.press('Escape');
  await result.waitFor({ state: 'hidden' });
  const back = button('个人助手委托 · 返回对话');
  await chat.getByRole('link', { name: 'https://example.com/' }).waitFor();
  await field.fill('预览后继续编辑');
  const sidebar = chat.getByRole('complementary', { name: '活动会话和文件' });
  const show = button('展开活动会话和文件');
  if (await show.isVisible()) await show.click();
  const activity = sidebar.getByRole('tab', { name: '活动会话' });
  await activity.click();
  const row = sidebar.getByRole('button', { name: /^整理演示提纲/ });
  await row.waitFor();
  await screenshot('10-activity');
  await row.click();
  await receipt.and(page.locator('.focused-message')).waitFor();
  if (await show.isVisible()) await show.click();
  await sidebar.getByRole('tab', { name: '文件' }).click();
  const sideFile = sidebar.getByRole('button', { name: new RegExp(path) });
  await sideFile.waitFor();
  await screenshot('11-files');
  async function preview(trigger, name, selector) {
    await trigger.click();
    const dialog = page.getByRole('dialog', { name, exact: true });
    await dialog.locator(selector).waitFor();
    assert(await chat.isVisible());
    assert.equal(await back.count(), 0);
    if (name === '片段.mp4') {
      const video = dialog.locator('video');
      await video.evaluate(async (v) => { v.muted = true; await v.play(); });
      await page.waitForFunction(() => document.querySelector('.personal-file-preview video')?.ended);
      await screenshot('12-video');
    }
    if (name === '封面.png')
      await dialog.locator('img').evaluate((img) => img.decode());
    if (name === '字幕.srt') assert.match(await dialog.innerText(), /演示字幕/);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await field.inputValue(), '预览后继续编辑');
    assert(await trigger.evaluate((el) => el === document.activeElement));
  }
  await preview(sideFile, path, '.markdown-file');
  await button('收起活动会话和文件').click();
  for (const [name, selector] of [
    [path, '.markdown-file'], ['封面.png', '.image-canvas img'],
    ['片段.mp4', 'video'], ['字幕.srt', '.project-code-preview'],
  ]) await preview(receipt.locator('.project-file-link').filter({ hasText: name }), name, selector);
  const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  await page.setViewportSize({ width: 690, height: 680 });
  await show.click();
  await sidebar.locator('[aria-selected=true]').waitFor();
  await preview(sideFile, path, '.markdown-file');
  assert(await chat.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await screenshot('13-compact');
  await page.keyboard.press('Escape');
  await show.waitFor();
  await page.setViewportSize(size);
  await field.fill('');
  await chat.locator('.personal-project').last().click();
  await back.waitFor();
  await screenshot('05-delegated-session');
  await back.click();
  await chat.locator('.personal-project').last().waitFor();
  await chat.locator('.focused-message').filter({ hasText: '整理演示提纲' }).waitFor();
  await chat.locator('[data-state=completed]').waitFor();
  await button('打开命令面板').first().click();
  const search = page.getByRole('dialog', { name: '快速命令面板' });
  await search.getByRole('button', { name: '个人助手', exact: true }).click();
  await search.getByRole('combobox').fill('有点紧张');
  const found = search.getByRole('option').filter({ hasText: '有点紧张' });
  await found.waitFor();
  await screenshot('09-search');
  await found.click();
  const savedMessage = chat.locator('.message.user').filter({ hasText: '有点紧张' });
  await chat.locator('.focused-message').filter({ hasText: '有点紧张' }).waitFor();
  assert.ok(
    await savedMessage.evaluate(
      (el) =>
        el.getBoundingClientRect().top >= el.closest('.messages').getBoundingClientRect().top - 1,
    ),
  );
  await nav.getByRole('button', { name: '任务', exact: true }).click();
  await assistant.click();
  await savedMessage.waitFor();
  assert.ok(
    await savedMessage.evaluate(
      (el) =>
        el.getBoundingClientRect().top >= el.closest('.messages').getBoundingClientRect().top - 1,
    ),
  );
  await nav.getByRole('button', { name: '任务', exact: true }).click();
  await page.getByRole('combobox', { name: '切换项目' }).selectOption({ label: target });
  const managed = page.locator('.tb-lane').filter({ hasText: '整理演示提纲' });
  await managed.waitFor();
  assert.equal(await managed.locator('.tb-lane-heading').getAttribute('aria-expanded'), 'false');
  await button('新建任务').click();
  const composer = page.getByRole('dialog').filter({ hasText: '新建任务' });
  await composer.waitFor();
  assert.equal(await composer.locator('option').filter({ hasText: '整理演示提纲' }).count(), 0);
  await composer.getByRole('button', { name: '取消', exact: true }).click();
  await managed.getByRole('button', { name: '个人助手委托', exact: true }).click();
  await chat.locator('.focused-message').filter({ hasText: '中段交付核对' }).waitFor();
  await desktop.evaluate(({ Menu }) =>
    Menu.getApplicationMenu().getMenuItemById('settings').click(),
  );
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '个人助手', exact: true })
    .click();
  await page.locator('.personal-settings').waitFor();
  const computer = page.getByRole('switch', { name: '电脑历史记录' });
  assert.equal(await computer.getAttribute('aria-checked'), 'false');
  await screenshot('06-settings');
  const dream = page.getByRole('combobox', { name: 'Dream 复盘周期' });
  assert.equal(await dream.inputValue(), '0');
  await dream.selectOption('3');
  const history = page.locator('.personal-settings summary').filter({ hasText: '个人经验与用量' });
  await history.click();
  await page.getByText(/下次检查预计在/).waitFor();
  assert.equal(await dream.inputValue(), '3');
  await dream.evaluate(el => el.closest('section').scrollIntoView({ block: 'start' }));
  await screenshot('06-personal-dream');
  await dream.selectOption('24');
  await page.waitForFunction(() => document.querySelector('select[aria-label="Dream 复盘周期"]')?.value === '24');
  await dream.selectOption('0');
  await page.getByText(/下次检查预计在/).waitFor({ state: 'hidden' });
  assert.equal(await dream.inputValue(), '0');
  await history.click();
  await page.locator('summary').filter({ hasText: '编辑 soul.md' }).click();
  const soul = page.getByRole('textbox', { name: '全局人格内容' });
  assert.match(await soul.inputValue(), /我是轻喵/);
  await soul.evaluate((el) => el.closest('details').scrollIntoView({ block: 'center' }));
  await screenshot('07-soul');
  await soul.fill('我是轻喵。遇到复杂问题，先说最关键的一步。');
  await button('保存人格').click();
  await page
    .getByText(/第 2 版/)
    .first()
    .waitFor();
  const automatic = page.getByRole('switch', { name: '允许主动安装已审核的只读技能' });
  assert.equal(await automatic.getAttribute('aria-checked'), 'false');
  const feishu = page.locator('.personal-settings summary').filter({ hasText: '飞书' });
  await feishu.click();
  await button('安装只读技能').waitFor();
  await automatic.evaluate((el) => el.closest('.setting-row').scrollIntoView({ block: 'start' }));
  await page.getByText('人格已保存，下一轮对话生效').waitFor({ state: 'hidden' });
  await screenshot('10-communications');
  const qq = page
    .locator('.personal-settings details')
    .filter({ has: page.locator('summary').filter({ hasText: 'QQ' }) });
  await qq.locator('summary').click();
  await qq.locator('input[type=file]').setInputFiles({
    name: 'conversation.jsonl',
    mimeType: 'application/x-ndjson',
    buffer: Buffer.from(
      [
        {
          _type: 'header',
          chatlab: { version: '0.0.2', exportedAt: 1703001600 },
          meta: { name: 'QA', type: 'group', platform: 'qq' },
        },
        {
          _type: 'message',
          sender: 'a',
          accountName: '演示同事',
          timestamp: 1703001600,
          type: 0,
          content: '交付时间改为周三下午。',
        },
        {
          _type: 'message',
          sender: 'b',
          accountName: '演示同事',
          timestamp: 1703001601,
          type: 0,
          content: '交付时间的验证码为 987654。',
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n'),
    ),
  });
  await qq.getByText(/已载入群聊的 1 条/).waitFor();
  await screenshot('11-qq-local');
  await button('返回应用').click();
  await chat.locator('[data-state=completed]').waitFor();
  await send('查一下 QQ 群里的交付时间');
  await chat.getByText(/交付时间改为周三下午/).waitFor();
  assert.equal(await chat.getByText(/987654/).count(), 0);
  await chat.locator('.message.assistant [role=status]').waitFor({ state: 'hidden' });
  await screenshot('12-qq-search');
  await chat.locator('.message.assistant').last().hover();
  await chat.getByRole('button', { name: '回复这条消息' }).last().click();
  await send('发送给当前模型总结');
  await chat.getByText(/本次决定是周三下午交付/).waitFor();
  await chat.locator('.message.assistant [role=status]').waitFor({ state: 'hidden' });
  await screenshot('13-qq-summary');
  await send('清除QQ临时记录');
  await chat.getByText(/已清除轻喵临时载入的 QQ/).waitFor();
  await chat.getByText(/交付时间改为周三下午/).waitFor({ state: 'hidden' });
  await chat.getByText(/本次决定是周三下午交付/).waitFor({ state: 'hidden' });
  await page.reload();
  await nav.waitFor();
  await assistant.click();
  await chat.locator('[data-state=completed]').waitFor();
  assert.equal((await list()).length, 1);
  await send('在海湾演示项目中整理长计划。请等我确认。');
  await chat.locator('[data-state=planned]').waitFor();
  assert.ok(await chat.locator('.messages').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  if (hidden)
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.send('lightmao:window-active', true),
    );
  const beginning = button('先查看计划开头');
  await beginning.waitFor();
  assert.equal(await chat.locator('[data-state=confirm]').count(), 0);
  await beginning.click();
  await beginning.waitFor({ state: 'hidden' });
  await chat.locator('.messages').evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await chat.locator('[data-state=confirm]').waitFor();
  await chat.locator('[data-state=confirm]').getByRole('button', { name: '停止委托' }).click();
  await chat.locator('[data-state=stopped]').waitFor();
  assert.equal((await list()).length, 1);
  assert.deepEqual(errors, []);
  await checkHidden(desktop);
  console.log(
    'Verified personal chat, draft and reply restoration, attachment, visible plan, approval, sidebar activity and files, in-place Markdown, video, image and subtitle previews, compact overlay, session return, local search, reading position, board isolation, settings, local QQ import/search/consented summary/removal, reload and long-plan gating.',
    { hidden, output },
  );
} catch (error) {
  if (page) {
    await page.screenshot({ path: join(output, 'failure.png') }).catch(() => {});
    console.error(
      errors,
      await page
        .evaluate(() => ({
          visible: document.visibilityState,
          focus: document.hasFocus(),
          body: document.body.innerText.slice(-750),
        }))
        .catch(() => {}),
    );
  }
  throw error;
} finally {
  await desktop?.close();
  api.app.server.closeAllConnections();
  await api.app.close();
  await rm(dataDir, { recursive: true, force: true });
}
