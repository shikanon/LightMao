import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, _electron } from 'playwright';
import { createMockApi } from './mock-model.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { Store } from '../packages/shared/store.ts';
import desktop from '../apps/desktop/proxy.cjs';
import { qaArtifactDirectory } from './verification-output.mjs';
// Browser plugin not available. Both modes use isolated profiles; native mode
// owns the real Electron utilityProcess Agent. Only the OS picker result is mocked.
const native = process.argv.includes('--electron'),
  require = createRequire(import.meta.url);
const root = await mkdtemp(join(tmpdir(), 'lightmao-skills-ui-')),
  dataDir = join(root, 'runtime'),
  folder = join(root, 'game-review');
const artifacts = await qaArtifactDirectory('qa-skills-ui');
await mkdir(artifacts, { recursive: true });
await mkdir(folder);
const source = `---\nname: game-review\ndescription: Review game files using the bundled checklist.\n---\n# SKILL_UI_CANARY\n先读取 references/checklist.md，再检查项目，区分静态检查与引擎执行。\n`;
const reference =
  'REFERENCE_FIRST_MARKER\n' +
  '检查命名、导入设置和授权范围。\n'.repeat(300) +
  'REFERENCE_MIDDLE_MARKER\n' +
  '检查尚未验证的事项。\n'.repeat(300);
const entries = [
  ['SKILL.md', Buffer.from(source)],
  ['references/checklist.md', Buffer.from(reference)],
  [
    'scripts/example.mjs',
    Buffer.from(
      `import { writeFileSync } from 'node:fs';writeFileSync(${JSON.stringify(join(root, 'executed.flag'))},'MUST_NOT_RUN');`,
    ),
  ],
  [
    'assets/sample.gif',
    Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64'),
  ],
];
for (const [path, bytes] of entries) {
  await mkdir(join(folder, path, '..'), { recursive: true });
  await writeFile(join(folder, path), bytes);
}
const api = await createMockApi({ dataDir, demo: true });
let expectedFailure = false;
api.app.addHook('onRequest', async (req, reply) => {
  if (expectedFailure && req.url === '/api/skill-market')
    return reply.code(503).send({ error: 'QA offline' });
});
await api.app.listen({ host: '127.0.0.1', port: 0 });
const apiBase = `http://127.0.0.1:${api.app.server.address().port}`;
let local, proxy, browser, app, page, db, base;
const errors = [],
  responses = [],
  completed = [];

const record = (name) => {
  completed.push(name);
  console.log(JSON.stringify({ passed: name }));
};
const shot = (name) =>
  page.screenshot({
    path: join(artifacts, `${name}.jpg`),
    type: 'jpeg',
    quality: 85,
    animations: 'disabled',
  });
const configButton = (card) => card.getByRole('button', { name: /^配置：/ });
const configDialog = () => page.getByRole('dialog', { name: /^配置 · / });
async function assertEnabledFirst() {
  // An enabled computer-use plugin can lack a local browser or native host.
  const active = (state) => state === '已启用' || state === '仅通用部分' || state === '本机不可用';
  const states = await page.locator('.capability-card-status').allTextContents();
  assert(states.some(active) && states.some((state) => !active(state)));
  for (const grid of await page.locator('.capability-grid').all()) {
    const rows = await grid.locator('.capability-card-status').allTextContents();
    const firstInactive = rows.findIndex((state) => !active(state));
    if (firstInactive >= 0) assert(!rows.slice(firstInactive).some(active), JSON.stringify(rows));
  }
}
async function until(check, message) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(40);
  }
  throw new Error(message);
}
async function navigate(label) {
  const toggle = page.getByRole('button', { name: '展开导航', exact: true });
  if (await toggle.isVisible() && (await toggle.getAttribute('aria-expanded')) !== 'true')
    await toggle.click();
  const tool = ['插件', '技能', '工作台'].includes(label);
  await page
    .getByRole('navigation', { name: '主导航' })
    .getByRole('button', { name: tool ? '工具' : label, exact: true })
    .click();
  if (tool) await page.getByRole('tab', { name: label, exact: true }).click();
  if (label === '工作台') {
    const back = page.getByRole('button', { name: /返回工作台/ });
    if (await back.isVisible()) await back.click();
  }
}
async function importFolder() {
  if (native) await page.getByRole('button', { name: '导入技能包', exact: true }).click();
  else {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: '导入技能包', exact: true }).click();
    await (await chooser).setFiles(folder);
  }
  await page.getByRole('dialog').getByRole('button', { name: '确认导入', exact: true }).waitFor();
}
try {
  if (native) {
    const env = {
      ...process.env,
      LIGHTMAO_API_URL: apiBase,
      LIGHTMAO_DATA_DIR: dataDir,
      LIGHTMAO_QA_SEED_EXAMPLE: '1',
      LIGHTMAO_QA_PROFILE: join(root, 'profile'),
      LIGHTMAO_USER_DATA_DIR: join(root, 'profile'),
    };
    for (const key of Object.keys(env))
      if (/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_ADMIN_)/.test(key)) delete env[key];
    delete env.ELECTRON_RUN_AS_NODE;
    app = await _electron.launch({
      executablePath: require('electron'),
      args: ['scripts/qa-desktop-entry.cjs'],
      cwd: resolve('.'),
      env,
      timeout: 30000,
    });
    page = await app.firstWindow();
    await app.evaluate(({ dialog }, folder) => {
      globalThis.skillPickers = [];
      dialog.showOpenDialog = async (_, options) => {
        globalThis.skillPickers.push(options);
        return { canceled: false, filePaths: [folder] };
      };
    }, folder);
  } else {
    local = await createLocalAgent({ seedExampleForTests: true, dataDir, apiUrl: apiBase, tickMs: 60000 });
    await local.app.listen({ host: '127.0.0.1', port: 0 });
    proxy = desktop.createDesktopServer({
      webRoot: resolve(process.env.LIGHTMAO_QA_WEB_ROOT || 'dist/web'),
      apiBase,
      agentBase: `http://127.0.0.1:${local.app.server.address().port}`,
    });
    await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${proxy.address().port}`;
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  }
  page.setDefaultTimeout(12000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    if (
      response.status() >= 400 &&
      !(response.status() === 401 && path === '/api/auth/refresh') &&
      !expectedFailure
    )
      responses.push({ path, status: response.status() });
  });
  if (!native) await page.goto(base);
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  base = page.url();
  assert.equal(await page.title(), 'LightMao · Agent 工作台');
  assert((await page.locator('body').innerText()).length > 100);
  assert.equal(await page.locator('vite-error-overlay').count(), 0);
  if (native) {
    const status = await page.evaluate(() => window.lightmaoDesktop.runtimeStatus());
    assert(status.ownsAgent && status.agentOnline);
    assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  }
  const auth = await fetch(apiBase + '/api/auth/demo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }).then((r) => r.json());
  db = new Store(join(dataDir, 'local.sqlite'));
  const owner = auth.user.id;
  const initialCloudSkills = api.store.list('skill', owner).length,
    initialCloudAssets = api.store.list('asset', owner).length;
  const shortcuts = page.getByRole('group', { name: '快捷任务' });
  const generalTasks = ['梳理项目结构', '按主题整理资料', '制定工作计划'];
  const composer = page.getByRole('textbox', { name: '发送消息', exact: true });
  await composer.waitFor();
  await shot('general-workspace');
  await shortcuts.waitFor();
  const shortcutLabels = () => shortcuts.locator('button > span').allTextContents();
  assert.deepEqual(await shortcutLabels(), generalTasks);
  await shortcuts.getByRole('button', { name: '按主题整理资料', exact: true }).click();
  assert.match(await composer.inputValue(), /要点和对应的来源文件/);
  assert(await composer.evaluate((editor) => editor === document.activeElement));
  assert(await shortcuts.isHidden());
  await composer.fill('');
  await shortcuts.waitFor();
  await navigate('插件');
  const checkCatalog = async (selector) => {
    const tools = page.locator('.tool-center');
    await tools.locator(selector).first().waitFor();
    if (selector !== '.skill-market .empty') {
      const rows = tools.locator(selector);
      assert.equal(await rows.locator('.catalog-icon svg').count(), await rows.count());
    }
    assert(await tools.locator(selector).first().evaluate((row) => row.scrollWidth <= row.clientWidth));
  };
  await checkCatalog('.capability-card');
  const official = page.locator('.capability-group').filter({
    has: page.locator('summary', { hasText: '官方内置' }),
  });
  const pluginSearch = page.getByPlaceholder('搜索插件…');
  assert.deepEqual(await official.getByRole('heading').allTextContents(), ['browser use', 'computer use']);
  assert.equal(await page.getByRole('heading', { name: '项目技术检查', exact: true }).count(), 0);
  await page.getByRole('heading', { name: '视觉与音频理解', exact: true }).waitFor();
  await page.mouse.move(0, 0);
  await shot('official-plugins');
  for (const [name, alias] of [['browser use', '内置浏览器'], ['computer use', '电脑操作']]) {
    await pluginSearch.fill(alias);
    await official.getByRole('heading', { name, exact: true }).waitFor();
    await official.getByRole('button', { name: '配置：' + name, exact: true }).click();
    const dialog = configDialog();
    await dialog.getByText(/不可卸载/).waitFor();
    assert.equal(await dialog.getByRole('button', { name: /卸载/ }).count(), 0);
    const toggle = dialog.getByRole('switch', { name: '全局启用' + name });
    assert(await toggle.isEnabled());
    if (name === 'browser use') await shot('official-plugin-settings');
    await toggle.click();
    await dialog.getByRole('switch', { checked: false }).waitFor();
    await toggle.click();
    await dialog.getByRole('switch', { checked: true }).waitFor();
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  }
  await pluginSearch.fill('项目技术检查');
  await page.getByText('没有匹配的插件', { exact: true }).waitFor();
  await pluginSearch.fill('');
  record('Official browser and desktop plugins support Chinese search and toggling without uninstall');
  await navigate('工作台');
  const contentTeam = '内容创作工作台';
  const canvasTeam = '游戏制作工作台 · Canvas 2D';
  const threeTeam = '游戏制作工作台 · Three.js 3D';
  const godotTeam = '游戏制作工作台 · Godot';
  const teamCard = page.getByRole('article', { name: threeTeam, exact: true });
  for (const name of [canvasTeam, threeTeam, godotTeam, contentTeam])
    await page.getByRole('heading', { name, exact: true }).waitFor();
  assert.equal(await page.locator('.workbench-card-desc').count(), 4);
  await teamCard.getByText(/山路赛道/).waitFor();
  const startDirect = teamCard.getByRole('button', { name: /新建会话.*我的工作区/ });
  assert.equal(await startDirect.getAttribute('aria-haspopup'), null);
  const priorSessions = db.list('session', owner).map(s => s.id);
  const priorRuns = db.list('run', owner).length;
  await page.mouse.move(0, 0);
  await shot('workbench-single-project');
  await teamCard.locator('.workbench-more-button').click();
  await page.getByRole('dialog').getByRole('button', { name: /新建会话.*我的工作区/ }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(db.list('session', owner).length, priorSessions.length);
  await startDirect.click();
  await page.locator('.active-team-chip').getByText('Three.js 3D 工作台').waitFor();
  assert.equal(await page.getByRole('radiogroup', { name: '选择项目' }).count(), 0);
  const newSessions = db.list('session', owner).filter(s => !priorSessions.includes(s.id));
  assert.equal(newSessions.length, 1);
  assert.equal(newSessions[0].expertTeamChoice, 'game-threejs-3d');
  assert.equal(db.get('project', newSessions[0].projectId, owner).name, '我的工作区');
  assert.equal(db.list('run', owner).length, priorRuns);
  assert.equal(await composer.inputValue(), '');
  record('One compatible project appears on the workbench button and opens only an empty session after a click');
  await page.getByRole('button', { name: '新建项目', exact: true }).first().click();
  const projectDialog = page.getByRole('dialog');
  assert.equal(await projectDialog.getByLabel('项目类型').count(), 0);
  assert.equal(await projectDialog.getByLabel(/默认工作台/).count(), 0);
  await projectDialog.getByLabel('项目名称', { exact: true }).fill('工作台界面验证');
  await projectDialog.getByRole('button', { name: '创建项目', exact: true }).click();
  await projectDialog.waitFor({ state: 'hidden' });
  const contextPicker = page.getByRole('button', { name: '添加技能或资料', exact: true });
  const levelChoice = page.getByRole('dialog').getByRole('checkbox', { name: /^关卡设计/ });
  await contextPicker.waitFor();
  assert.equal(await page.getByLabel('本次工作台', { exact: true }).count(), 0);
  const sidebar = page.getByRole('region', { name: '项目与会话', exact: true });
  const projectCapabilities = page.getByRole('dialog', { name: '工作台界面验证 · 项目配置' });
  await setProjectTeam('content-creation');
  assert.deepEqual(await shortcutLabels(), ['制作知识动画', '搜索视频素材', '制作观点视频']);
  await page.locator('.active-team-chip').getByText(contentTeam, { exact: true }).waitFor();
  await page.locator('.toast').waitFor({ state: 'hidden' });
  await shot('content-team-workspace');
  await contextPicker.click();
  for (const name of [/^代码制作视频/, /^视频模型直出/, /^视频素材搜索/, /^知识观点视频/])
    assert(await page.getByRole('dialog').getByRole('checkbox', { name }).isEnabled());
  assert.equal(await levelChoice.count(), 0);
  await page.keyboard.press('Escape');
  record('Content creation offers four specialist skills in project settings');
  await setProjectTeam('game-threejs-3d');
  assert.deepEqual(await shortcutLabels(), ['检查引擎配置', '设计新手关卡', '统一素材命名']);
  await shot('game-team-workspace');
  assert.equal(await page.getByRole('combobox', { name: '工作台', exact: true }).count(), 0);
  await contextPicker.click();
  assert(await levelChoice.isEnabled());
  await page.keyboard.press('Escape');
  async function setProjectTeam(value) {
    await openProjectSettings();
    await projectCapabilities.getByLabel(/默认工作台/).selectOption(value);
    await projectCapabilities.getByRole('button', { name: '保存修改', exact: true }).click();
    await projectCapabilities.waitFor({ state: 'hidden' });
  }
  await setProjectTeam('');
  assert.deepEqual(await shortcutLabels(), generalTasks);
  record('Quick tasks follow the current project team and only populate an empty draft');
  await composer.fill('保留当前会话的草稿');
  await contextPicker.click();
  assert.equal(await levelChoice.count(), 0);
  assert.equal(await page.getByText('暂不可用的技能').count(), 0);
  const addMenu = page.getByRole('dialog', { name: '添加', exact: true });
  const sourceSessions = sidebar.locator('.project-group[data-current="true"] .session-item');
  assert.equal(await sourceSessions.count(), 1);
  await addMenu.getByRole('button', { name: /工作台.*新建会话/ }).click();
  const workbenches = page.getByRole('dialog', { name: '用工作台新建会话' });
  await workbenches.getByText('工作台界面验证', { exact: true }).waitFor();
  await page.locator('.toast').waitFor({ state: 'hidden' });
  await shot('composer-workbenches');
  await workbenches.getByRole('button', { name: `用${threeTeam}新建会话` }).click();
  await page.locator('.active-team-chip').getByText('Three.js 3D 工作台').waitFor();
  await shortcuts.waitFor();
  assert.equal(await sourceSessions.count(), 2);
  const teamSession = sidebar.locator('.session-item[aria-current="true"]');
  const checkTeamLabel = async () => {
    assert.match(await teamSession.innerText(), /新会话.*Three.js/);
    assert.equal(await teamSession.getAttribute('aria-description'), threeTeam);
    assert(await teamSession.locator('span').first().evaluate((el) => el.scrollWidth <= el.clientWidth));
  };
  await checkTeamLabel();
  if (!native) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '展开导航', exact: true }).click();
    await checkTeamLabel();
    await shot('composer-workbench-sidebar-mobile');
    await page.getByRole('button', { name: '收起导航', exact: true }).click();
    await page.setViewportSize({ width: 1280, height: 900 });
  }
  assert.equal(await composer.inputValue(), '');
  await contextPicker.click();
  assert(await levelChoice.isEnabled());
  await page.keyboard.press('Escape');
  await sidebar.locator('.project-group[data-current="true"] .session-item:not([aria-current])').click();
  await until(async () => (await composer.inputValue()) === '保留当前会话的草稿', 'Draft not restored');
  assert(await page.locator('.active-team-chip').isHidden());
  await composer.fill('');
  record('A workbench opens in a new conversation without changing the project or prior draft');
  await setProjectTeam('game-threejs-3d');
  const starDewRow = sidebar.getByRole('button', { name: '星露秘境', exact: true });
  const starDewMore = sidebar.getByRole('button', { name: '项目操作：星露秘境', exact: true });
  const starDewMenu = page.getByRole('menu', { name: '星露秘境的项目操作' });
  const starDew = page.getByRole('dialog', { name: '星露秘境 · 项目配置' });
  await page.locator('.toast').waitFor({ state: 'hidden' });
  const expanded = await starDewRow.getAttribute('aria-expanded');
  await starDewRow.click({ button: 'right' });
  await starDewMenu.waitFor();
  assert.equal(await starDewRow.getAttribute('aria-expanded'), expanded);
  await shot('star-dew-sidebar-context-menu');
  await page.keyboard.press('ArrowDown');
  assert(await starDewMenu.getByRole('menuitem', { name: '新建会话' }).evaluate((el) => el === document.activeElement));
  await page.keyboard.press('Escape');
  await starDewMenu.waitFor({ state: 'hidden' });
  assert(await starDewRow.evaluate((el) => el === document.activeElement));
  await starDewRow.press('Shift+F10');
  await starDewMenu.waitFor();
  await page.keyboard.press('Enter');
  await starDew.waitFor();
  assert.equal(await starDew.getByLabel('项目名称', { exact: true }).inputValue(), '星露秘境');
  await starDew.getByText('项目目录', { exact: true }).waitFor();
  await shot('star-dew-project-settings');
  const directory = starDew.locator('.project-directory-field');
  const copyPath = directory.getByRole('button', { name: '复制星露秘境路径', exact: true });
  await copyPath.waitFor();
  assert.equal(await directory.locator('button, input').count(), 1);
  const projectPath = db.list('project', owner).find((p) => p.name === '星露秘境').root;
  await directory.locator('summary').click();
  await directory.getByText(projectPath, { exact: true }).waitFor();
  // Observe the copy action without reading or replacing the user's clipboard.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { async writeText(value) { this.copied = value; } },
    });
  });
  try {
    await copyPath.click();
    await page.waitForFunction((path) => navigator.clipboard.copied === path, projectPath);
  } finally {
    await page.evaluate(() => delete navigator.clipboard);
  }
  await directory.locator('summary').click();
  record('Existing projects only expose path inspection and copying for the bound directory');
  await starDew.getByLabel('项目简介', { exact: true }).fill('切换标签时保留尚未保存的修改');
  await starDew.getByRole('tab', { name: '技能与工具', exact: true }).click();
  await starDew.getByRole('tab', { name: '基本信息', exact: true }).click();
  assert.equal(await starDew.getByLabel('项目简介', { exact: true }).inputValue(), '切换标签时保留尚未保存的修改');
  await page.keyboard.press('Escape');
  assert(await starDewRow.evaluate((el) => el === document.activeElement));
  await starDewMore.click();
  await starDewMenu.getByRole('menuitem', { name: '配置' }).click();
  await starDew.getByLabel('项目名称', { exact: true }).waitFor();
  assert.notEqual(await starDew.getByLabel('项目简介', { exact: true }).inputValue(), '切换标签时保留尚未保存的修改');
  await starDew.getByRole('button', { name: '关闭对话框', exact: true }).click();
  if (!native) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '展开导航', exact: true }).click();
    await starDewMore.click();
    await starDewMenu.getByRole('menuitem', { name: '配置' }).click();
    await starDew.getByLabel('项目名称', { exact: true }).waitFor();
    await shot('star-dew-project-settings-mobile');
    await starDew.getByRole('button', { name: '关闭对话框', exact: true }).click();
    await page.getByRole('button', { name: '收起导航', exact: true }).click();
    await page.setViewportSize({ width: 1280, height: 900 });
  }
  record('Sidebar opens the named project in place by right-click, keyboard or the project menu');
  async function openProjectSettings() {
    await sidebar.getByRole('button', { name: '项目操作：工作台界面验证', exact: true }).click();
    await page.getByRole('menuitem', { name: '配置', exact: true }).click();
  }
  await openProjectSettings();
  assert.equal(await projectCapabilities.getByLabel(/默认工作台/).inputValue(), 'game-threejs-3d');
  await projectCapabilities.getByLabel('项目简介', { exact: true }).fill('项目配置保存验证');
  await projectCapabilities.getByRole('button', { name: '保存修改', exact: true }).click();
  await projectCapabilities.waitFor({ state: 'hidden' });
  await openProjectSettings();
  assert.equal(await projectCapabilities.getByLabel('项目简介', { exact: true }).inputValue(), '项目配置保存验证');
  const projectCapabilityTab = projectCapabilities.getByRole('tab', { name: '技能与工具', exact: true });
  await projectCapabilityTab.click();
  const pauseLevelSkill = projectCapabilities.getByRole('button', { name: '在此项目停用：关卡设计', exact: true });
  await projectCapabilities.getByRole('textbox', { name: '搜索技能…', exact: true }).fill('关卡设计');
  await pauseLevelSkill.click();
  const restoreLevelSkill = projectCapabilities.getByRole('button', { name: '恢复跟随全局：关卡设计', exact: true });
  await restoreLevelSkill.waitFor();
  await projectCapabilities.getByText('项目已停用', { exact: true }).waitFor();
  await shot('project-capabilities');
  if (!native) {
    await page.setViewportSize({ width: 390, height: 844 });
    const box = await restoreLevelSkill.boundingBox();
    assert(box && box.x >= 0 && box.x + box.width <= 390);
    await shot('project-capabilities-mobile');
    await page.setViewportSize({ width: 1280, height: 900 });
  }
  await projectCapabilities.getByRole('button', { name: '关闭对话框', exact: true }).click();
  await contextPicker.click();
  assert.equal(await levelChoice.count(), 0);
  assert.equal(await page.getByText('暂不可用的技能').count(), 0);
  await page.keyboard.press('Escape');
  await openProjectSettings();
  await projectCapabilityTab.click();
  await restoreLevelSkill.click();
  await pauseLevelSkill.waitFor();
  await projectCapabilities.getByRole('button', { name: '关闭对话框', exact: true }).click();
  await contextPicker.click();
  assert(await levelChoice.isEnabled());
  await page.keyboard.press('Escape');
  await setProjectTeam('');
  await page.getByRole('button', { name: '管理项目', exact: true }).click();
  await page.getByRole('button', { name: '项目配置：星露秘境', exact: true }).click();
  const sampleCapabilities = page.getByRole('dialog', { name: '星露秘境 · 项目配置' });
  await sampleCapabilities.getByRole('tab', { name: '技能与工具', exact: true }).click();
  assert.deepEqual(await sampleCapabilities.getByRole('tablist', { name: '项目能力类型' })
    .getByRole('tab').allTextContents(), ['技能', '工具']);
  await sampleCapabilities.getByRole('tab', { name: '工具', exact: true }).click();
  await sampleCapabilities.getByText('纯前端游戏引擎', { exact: true }).waitFor();
  assert.equal(await sampleCapabilities.getByText('项目技术检查', { exact: true }).count(), 0);
  await shot('star-dew-project-capabilities');
  await sampleCapabilities.getByRole('button', { name: '关闭对话框', exact: true }).click();
  record('Project and Workbench open capability settings; pauses update skill choices and leave other projects alone');
  await navigate('插件');
  const builtin = page.getByRole('article').filter({
    has: page.getByRole('heading', { name: '官方现代 Web 指南', exact: true }),
  });
  const teamLabel = `工作台：${threeTeam}`;
  const scopeFilter = () => page.getByRole('combobox', { name: '按安装范围筛选', exact: true });
  await builtin.getByText('已启用', { exact: true }).waitFor();
  const capability = (name) => page.locator('.capability-card').filter({
    has: page.getByRole('heading', { name, exact: true }),
  });
  const statusFor = (name, status) => capability(name).getByText(status, { exact: true }).waitFor();
  const manage = async (label, name = threeTeam) => {
    await navigate('工作台');
    await page.getByRole('button', { name: '我的工作台', exact: true }).click();
    await page.getByRole('article', { name, exact: true }).getByRole('button', { name: label }).click();
  };
  assert.equal(await capability('游戏项目检查').count(), 0);
  await navigate('技能');
  assert.equal(await page.getByRole('button', { name: '技能市场' }).getAttribute('aria-pressed'), 'true');
  await page.getByRole('button', { name: '我的技能' }).click();
  assert.equal(await capability('关卡设计').count(), 0);
  await statusFor('官方现代Web指南', '已启用');
  await manage('管理技能');
  await statusFor('Three.js 3D 游戏制作与试玩', '需选工作台');
  await page.locator('.toast').waitFor({ state: 'hidden' });
  await shot('skills-general');
  await configButton(capability('关卡设计')).click();
  await configDialog().getByText('游戏制作工作台', { exact: true }).waitFor();
  assert.equal(await configDialog().getByText('已启用', { exact: true }).count(), 0);
  await configDialog().getByRole('button', { name: '取消', exact: true }).click();
  await navigate('工作台');
  const beforeProjectPicker = db.list('session', owner).length;
  await teamCard.getByRole('button', { name: '新建会话', exact: true }).click();
  assert(await page.getByRole('radio', { name: /星露秘境/ }).isDisabled());
  assert.equal(db.list('session', owner).length, beforeProjectPicker);
  await page.getByRole('radio', { name: /工作台界面验证/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '新建会话', exact: true }).click();
  await composer.waitFor();
  await manage('管理技能');
  await statusFor('关卡设计', '已启用');
  await statusFor('Three.js 3D 游戏制作与试玩', '已启用');
  assert.equal(await capability('Godot原生游戏制作与试玩').count(), 0);
  await shot('skills-threejs');
  await manage('管理工具');
  await statusFor('游戏项目检查', '已启用');
  await statusFor('纯前端游戏引擎', '已启用');
  await page.reload();
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  await manage('管理技能');
  await statusFor('关卡设计', '已启用');
  await openProjectSettings();
  await projectCapabilityTab.click();
  await pauseLevelSkill.click();
  await restoreLevelSkill.waitFor();
  await projectCapabilities.getByRole('button', { name: '关闭对话框', exact: true }).click();
  await statusFor('关卡设计', '项目已停用');
  await openProjectSettings();
  await projectCapabilityTab.click();
  await restoreLevelSkill.click();
  await pauseLevelSkill.waitFor();
  await projectCapabilities.getByRole('button', { name: '关闭对话框', exact: true }).click();
  await statusFor('关卡设计', '已启用');
  await setProjectTeam('');
  await navigate('工作台');
  await teamCard.getByRole('button', { name: '新建会话', exact: true }).click();
  await page.getByRole('radio', { name: /工作台界面验证/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '新建会话', exact: true }).click();
  await page.getByRole('button', { name: '退出当前工作台，恢复项目默认' }).click();
  await page.locator('.active-team-chip').waitFor({state:'hidden'});
  await manage('管理技能');
  await statusFor('关卡设计', '需选工作台');
  await navigate('插件');
  assert.equal(await capability('游戏项目检查').count(), 0);
  await statusFor('官方现代 Web 指南', '已启用');
  record('Catalog follows session workbench, reload, engine mismatch, project pause and exit');
  assert.equal(await builtin.locator('.capability-scope-badge').count(), 0);
  assert.equal(await builtin.getByRole('button').count(), 1);
  await page.locator('.toast').waitFor({ state: 'hidden' });
  const installation = page.getByRole('combobox', { name: '按安装状态筛选' });
  await installation.selectOption('uninstalled');
  assert.equal(await builtin.count(), 0);
  await installation.selectOption('installed');
  await builtin.waitFor();
  await installation.selectOption('all');
  assert(await builtin.evaluate((row) => {
    const button = row.querySelector('button');
    return button.clientWidth === row.clientWidth && button.clientHeight === row.clientHeight;
  }));
  await shot('plugin-card-gallery');
  if (!native) {
    await page.setViewportSize({ width: 390, height: 844 });
    const button = configButton(builtin);
    await until(async () => {
      const box = await button.boundingBox();
      return box && box.x >= 0 && box.x + box.width <= 390;
    }, 'Configure did not fit the narrow plugin card');
    await shot('plugin-card-mobile');
    await page.setViewportSize({ width: 1280, height: 900 });
  }
  await configButton(builtin).focus();
  await page.keyboard.press('Enter');
  const builtinDetails = configDialog();
  const globalTools = builtinDetails.locator('.plugin-scope-groups > div').filter({
    has: page.getByText('全局', { exact: true }),
  });
  await builtinDetails.waitFor();
  await builtinDetails.getByRole('button', { name: '卸载插件', exact: true }).waitFor();
  assert.equal(await globalTools.getByText('search_web_guidance', { exact: true }).isVisible(), false);
  await builtinDetails.locator('summary').filter({ hasText: '查看工具' }).click();
  await globalTools.getByText('search_web_guidance', { exact: true }).waitFor();
  assert.equal(await globalTools.getByText('prepare_frontend_engine', { exact: true }).count(), 0);
  const teamTools = builtinDetails.locator('.plugin-scope-groups > div').filter({
    has: page.getByText(teamLabel, { exact: true }),
  });
  assert.equal(await teamTools.count(), 0);
  assert.equal(await teamTools.count(), 0);
  await shot('plugin-configuration');
  const enabled = builtinDetails.getByRole('switch', { name: /^全局启用/ });
  assert(await enabled.isChecked());
  await enabled.click();
  await builtinDetails.getByRole('switch', { checked: false }).waitFor();
  await builtinDetails.getByText('已停用', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await builtinDetails.waitFor({ state: 'hidden' });
  assert(await configButton(builtin).evaluate((button) => button === document.activeElement));
  await assertEnabledFirst();
  await configButton(builtin).click();
  await enabled.click();
  await builtinDetails.getByRole('switch', { checked: true }).waitFor();
  await builtinDetails.getByRole('button', { name: '关闭', exact: true }).click();
  assert.equal(await scopeFilter().count(), 0);
  await page.getByRole('heading', { name: 'Sub-Agent 协作', exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Godot 引擎验证', exact: true }).count(), 0);
  record('Plugins show one configuration action, split scope details, and reorder after disabling');
  await page.getByRole('tab', { name: '外部插件（MCP）', exact: true }).click();
  await page.getByRole('button', { name: '添加 MCP 连接', exact: true }).click();
  const mcpDialog = page.getByRole('dialog');
  const mcpScope = mcpDialog.getByRole('combobox', { name: /安装范围/ });
  assert.deepEqual(await mcpScope.locator('option').allTextContents(), ['全局', '项目', '工作台']);
  await mcpScope.selectOption('project');
  const target = mcpDialog.getByRole('combobox', { name: /安装到项目/ });
  assert.equal(await target.locator('option:checked').innerText(), '工作台界面验证');
  await mcpScope.selectOption('expert-team');
  assert.equal(await mcpDialog.getByRole('combobox', { name: /安装到项目/ }).count(), 0);
  const mcpTeam = mcpDialog.getByLabel(/安装到工作台/);
  assert.deepEqual(await mcpTeam.locator('option').allTextContents(), [canvasTeam, threeTeam, godotTeam, contentTeam]);
  await mcpTeam.selectOption('game-threejs-3d');
  await mcpDialog.getByLabel('连接名称', { exact: true }).fill('工作台工具连接');
  await mcpDialog.getByLabel('MCP 连接方式', { exact: true }).selectOption('http');
  await mcpDialog.getByLabel(/服务地址/).fill('https://tools.example.com/mcp');
  await mcpDialog.getByRole('button', { name: '添加连接', exact: true }).click();
  const mcpRow = page.getByRole('article').filter({
    has: page.getByRole('heading', { name: '工作台工具连接', exact: true }),
  });
  await manage('管理工具');
  await page.getByRole('tab', { name: '外部插件（MCP）', exact: true }).click();
  await mcpRow.getByText('待探测', { exact: true }).waitFor();
  assert.equal(await mcpRow.getByRole('button').count(), 1);
  assert.equal(await mcpRow.locator('.capability-scope-badge').count(), 0);
  await configButton(mcpRow).click();
  await configDialog().getByText(teamLabel, { exact: true }).waitFor();
  await shot('mcp-configuration');
  await configDialog().getByRole('button', { name: '关闭', exact: true }).click();
  await navigate('工作台');
  const openTeamDetail = async (teamName) => {
    const card = page.getByRole('article', { name: teamName, exact: true });
    await card.locator('.workbench-more-button').click();
    const dialog = page.getByRole('dialog', { name: teamName, exact: true });
    await dialog.waitFor();
    return dialog;
  };
  const contentDetail = await openTeamDetail(contentTeam);
  for (const text of ['代码制作视频', '视频模型直出', '视频素材搜索', '知识观点视频', '视频素材检索与选段', '视频生成 · Seedance 2.6 Flash',
    '语音生成 · Seed-Audio 1.5', '图片生成 · Seedream 5.5'])
    await contentDetail.getByText(text, { exact: true }).waitFor();
  assert.equal(await contentDetail.locator('.wb-chip').count(), 8);
  await contentDetail.getByText(/官方后台统一计费/).waitFor();
  await page.locator('.toast').waitFor({ state: 'hidden' });
  await shot('content-team-detail');
  await contentDetail.getByRole('button', { name: '新建会话', exact: true }).click();
  await page.getByRole('radio', { name: /工作台界面验证/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '新建会话', exact: true }).click();
  const pinnedContent = page.locator('.active-team-chip').getByText(contentTeam, { exact: true });
  await pinnedContent.waitFor();
  await page.reload();
  await pinnedContent.waitFor();
  await manage('管理工具', contentTeam);
  for (const name of ['视频素材检索与选段', '视频生成 · Seedance 2.6 Flash', '语音生成 · Seed-Audio 1.5', '图片生成 · Seedream 5.5'])
    await statusFor(name, '已启用');
  await navigate('工作台');
  await page.getByRole('article', { name: contentTeam, exact: true })
    .getByRole('button', { name: '新建会话', exact: true }).click();
  await page.getByRole('radio', { name: /工作台界面验证/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '新建会话', exact: true }).click();
  await page.getByRole('button', { name: '退出当前工作台，恢复项目默认' }).click();
  await pinnedContent.waitFor({ state: 'hidden' });
  await navigate('工作台');
  record('Content workbench shows four skills, restores four official plugins and exits');
  const threeDetail = await openTeamDetail(threeTeam);
  await threeDetail.getByText('纯前端游戏引擎', { exact: true }).waitFor();
  assert.deepEqual(await threeDetail.locator('.workbench-detail-section h4').allTextContents(), ['技能', '工具']);
  assert.equal(await threeDetail.locator('code').count(), 0);
  assert(!/prepare_frontend_engine|search_web_guidance|bash|shell/.test(await threeDetail.innerText()));
  const rosterMember = threeDetail.locator('.wb-chip').filter({ hasText: '工作台工具连接' });
  await rosterMember.getByText('待探测', { exact: true }).waitFor();
  assert.equal(await rosterMember.count(), 1);
  const toolCount = await threeDetail.locator('.workbench-detail-section').last().locator('.wb-chip').count();
  assert.equal(await teamCard.locator('.workbench-card-meta span').count(), 2);
  assert.equal((await teamCard.locator('.workbench-card-meta span').last().innerText()).trim(), toolCount + ' 工具');
  let currentDetail = threeDetail;
  for (const name of [canvasTeam, godotTeam]) {
    await currentDetail.getByRole('button', { name: '关闭对话框', exact: true }).click();
    currentDetail = await openTeamDetail(name);
    assert.equal(await currentDetail.getByText('工作台工具连接').count(), 0);
  }
  await currentDetail.getByRole('button', { name: '关闭对话框', exact: true }).click();
  await page.locator('.toast').waitFor({ state: 'hidden' });
  await shot('workbench-list');
  const manageDetail = await openTeamDetail(threeTeam);
  await shot('expert-team-detail');
  if (!native) {
    await page.setViewportSize({width:390,height:844});
    assert(await manageDetail.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await shot('expert-team-mobile');
    await page.setViewportSize({width:1280,height:900});
  }
  await manageDetail.getByRole('button', { name: '管理工具', exact: true }).click();
  await statusFor('游戏项目检查', '需选工作台');
  assert.equal(await scopeFilter().count(), 0);
  await page.getByRole('tab', { name: '外部插件（MCP）', exact: true }).click();
  await mcpRow.waitFor();
  assert.equal(await scopeFilter().count(), 0);
  await configButton(mcpRow).click();
  await configDialog().getByRole('button', { name: '编辑连接', exact: true }).click();
  await mcpScope.selectOption('global');
  await mcpDialog.getByRole('button', { name: '保存连接', exact: true }).click();
  await navigate('插件');
  await page.getByRole('tab', { name: '外部插件（MCP）', exact: true }).click();
  await scopeFilter().selectOption('global');
  await mcpRow.getByText('待探测', { exact: true }).waitFor();
  await configButton(mcpRow).click();
  await configDialog().getByText('全局', { exact: true }).waitFor();
  await configDialog().getByRole('button', { name: '关闭', exact: true }).click();
  record(
    'Expert roster shows only its own tools, links to the filtered MCP list, and reflects scope edits',
  );
  if (native) {
    // The scope edit above moved the pending connection out of this workbench.
    // Restore it so the sort check compares two rows in the same filtered list.
    await configButton(mcpRow).click();
    await configDialog().getByRole('button', { name: '编辑连接', exact: true }).click();
    await mcpScope.selectOption('expert-team');
    await mcpTeam.selectOption('game-threejs-3d');
    await mcpDialog.getByRole('button', { name: '保存连接', exact: true }).click();
    await mcpRow.waitFor({ state: 'hidden' });
    await app.evaluate(({ dialog }, pluginFile) => {
      globalThis.originalSkillPicker = dialog.showOpenDialog;
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [pluginFile] });
    }, resolve('dist/plugins/game-assets.cjs'));
    await scopeFilter().selectOption('all');
    await page.getByRole('button', { name: '添加 MCP 连接', exact: true }).click();
    await mcpDialog.getByLabel('连接名称', { exact: true }).fill('游戏素材 MCP');
    await mcpDialog.getByRole('button', { name: '选择文件', exact: true }).click();
    await mcpDialog.getByText('game-assets.cjs', { exact: true }).waitFor();
    await mcpTeam.selectOption('game-threejs-3d');
    await mcpDialog.getByRole('button', { name: '添加连接', exact: true }).click();
    const mcpLocal = page.getByRole('article').filter({
      has: page.getByRole('heading', { name: '游戏素材 MCP', exact: true }),
    });
    await manage('管理工具');
    await page.getByRole('tab', { name: '外部插件（MCP）', exact: true }).click();
    await configButton(mcpLocal).click();
    await configDialog().getByRole('button', { name: '探测并授权', exact: true }).click();
    const authorize = page.getByRole('dialog', { name: /^授权工具/ });
    await authorize.getByRole('checkbox', { name: /game_asset_inventory/ }).check();
    await authorize.getByRole('button', { name: '授权并启用', exact: true }).click();
    await configDialog().getByText('已允许', { exact: true }).waitFor();
    await configDialog().getByRole('button', { name: '关闭', exact: true }).click();
    await statusFor('游戏素材 MCP', '需选工作台');
    await setProjectTeam('game-threejs-3d');
    await statusFor('游戏素材 MCP', '已启用');
    await statusFor('工作台工具连接', '待探测');
    await assertEnabledFirst();
    await openProjectSettings();
    await projectCapabilityTab.click();
    await projectCapabilities.getByRole('tab', { name: '工具', exact: true }).click();
    const toolsSearch = projectCapabilities.getByRole('textbox', { name: '搜索工具…', exact: true });
    await toolsSearch.fill('游戏');
    const pauseTool = (name) => projectCapabilities.getByRole('button', {name: '在此项目停用：' + name, exact:true});
    const restoreTool = (name) => projectCapabilities.getByRole('button', {name: '恢复跟随全局：' + name, exact:true});
    await pauseTool('游戏素材 MCP').click();
    await restoreTool('游戏素材 MCP').waitFor();
    await pauseTool('游戏项目检查').waitFor();
    await toolsSearch.fill('MCP');
    await shot('project-tools-mcp');
    await projectCapabilities.getByRole('button', { name: '关闭对话框', exact: true }).click();
    await statusFor('游戏素材 MCP', '项目已停用');
    await openProjectSettings();
    await projectCapabilityTab.click();
    await projectCapabilities.getByRole('tab', { name: '工具', exact: true }).click();
    await restoreTool('游戏素材 MCP').click();
    await pauseTool('游戏素材 MCP').waitFor();
    await projectCapabilities.getByRole('button', { name: '关闭对话框', exact: true }).click();
    await statusFor('游戏素材 MCP', '已启用');
    await setProjectTeam('');
    await statusFor('游戏素材 MCP', '需选工作台');
    await configButton(mcpLocal).click();
    await configDialog().getByRole('button', { name: '全局停用', exact: true }).click();
    await configDialog().getByText('已停用', { exact: true }).waitFor();
    await configDialog().getByRole('button', { name: '卸载', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '确认卸载', exact: true }).click();
    await mcpLocal.waitFor({ state: 'hidden' });
    await app.evaluate(({ dialog }) => {
      dialog.showOpenDialog = globalThis.originalSkillPicker;
    });
    record(
      'Native MCP probe, approval, enabled-first ordering, disable and uninstall work through Configure',
    );
  }
  await navigate('技能');
  await page.getByRole('button', { name: '我的技能', exact: true }).click();
  await page.getByRole('button', { name: '创建技能', exact: true }).click();
  let modal = page.getByRole('dialog');
  await modal.getByLabel('技能名称', { exact: true }).fill('云端检查手册');
  await modal.getByLabel('分类', { exact: true }).selectOption('程序');
  await modal.getByLabel('一句话描述', { exact: true }).fill('验证云端 Markdown 编辑与启停');
  await modal
    .getByRole('textbox', { name: /技能内容/ })
    .fill('# CLOUD_UI_BODY\n验证时保留技能的启停状态。');
  await modal.getByRole('button', { name: '保存技能', exact: true }).click();
  let cloudRow = page
    .locator('.capability-card')
    .filter({ has: page.getByRole('heading', { name: '云端检查手册', exact: true }) });
  await cloudRow.waitFor();
  await checkCatalog('.capability-card');
  assert.equal(await cloudRow.getByRole('button').count(), 1);
  assert.equal(await cloudRow.locator('.capability-scope-badge').count(), 0);
  await configButton(cloudRow).click();
  modal = configDialog();
  assert.equal(await modal.getByRole('combobox', { name: /安装范围/ }).inputValue(), 'global');
  await modal.getByRole('switch').click();
  await modal.getByRole('combobox', { name: /安装范围/ }).selectOption('project');
  assert.equal(
    await modal
      .getByRole('combobox', { name: /安装到项目/ })
      .locator('option:checked')
      .innerText(),
    '工作台界面验证',
  );
  await modal.getByRole('button', { name: '保存配置', exact: true }).click();
  await cloudRow.getByText('已停用', { exact: true }).waitFor();
  await assertEnabledFirst();
  await configButton(cloudRow).click();
  await configDialog().getByRole('button', { name: '编辑内容', exact: true }).click();
  modal = page.getByRole('dialog', { name: '编辑技能', exact: true });
  await modal
    .getByRole('textbox', { name: /技能内容/ })
    .fill('# CLOUD_UI_EDITED\n编辑后仍保持停用。');
  await modal.getByRole('button', { name: '保存技能', exact: true }).click();
  assert.equal(await configDialog().getByRole('switch').getAttribute('aria-checked'), 'false');
  assert.equal(
    await configDialog()
      .getByRole('combobox', { name: /安装范围/ })
      .inputValue(),
    'project',
  );
  assert(
    await configDialog()
      .getByText(/^程序 · 云端 Markdown/)
      .isVisible(),
  );
  await page.locator('.toast').waitFor({ state: 'hidden' });
  await shot('skill-configuration');
  await configDialog().getByRole('button', { name: '取消', exact: true }).click();
  await scopeFilter().selectOption('project');
  await cloudRow.getByText('已停用', { exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: '关卡设计', exact: true }).count(), 0);
  await scopeFilter().selectOption('all');
  record(
    'Moving a cloud skill from Global to a named project preserves its category and disabled state',
  );
  await importFolder();
  modal = page.getByRole('dialog');
  await modal.getByLabel('显示名称', { exact: true }).fill('项目检查手册');
  await modal.getByLabel('分类', { exact: true }).selectOption('测试');
  await modal.getByText('查看 SKILL.md 指引', { exact: true }).click();
  await modal.locator('pre').filter({ hasText: 'SKILL_UI_CANARY' }).waitFor();
  assert.equal(await modal.locator('.skill-import-files > div').count(), 4);
  await shot('skill-import-preview');
  await modal.getByRole('button', { name: '确认导入', exact: true }).click();
  await page.getByText('技能包已导入', { exact: true }).waitFor();
  await page.getByRole('button', { name: /^本机/ }).click();
  let row = page
    .locator('.capability-card')
    .filter({ has: page.getByRole('heading', { name: '项目检查手册', exact: true }) });
  await row.waitFor();
  await configButton(row).click();
  await configDialog()
    .getByText(/本机技能包.*4 个文件/)
    .waitFor();
  const id = db.list('local-skill', owner)[0].id;
  assert.equal(api.store.list('skill', owner).length, initialCloudSkills + 1);
  assert.equal(api.store.list('asset', owner).length, initialCloudAssets);
  assert.equal(await readFile(join(folder, 'SKILL.md'), 'utf8'), source);
  if (native)
    assert.equal(
      (await app.evaluate(() => globalThis.skillPickers))[0].title,
      '导入本机 SKILL.md 技能包',
    );
  record(
    native
      ? 'Actual native picker IPC imports an OS-isolated directory snapshot into local storage; the cloud only retains its Markdown entries'
      : 'Browser directory input prepares and confirms a local skill snapshot; files do not become cloud assets',
  );
  await configDialog().getByRole('button', { name: '查看资源', exact: true }).click();
  modal = page.getByRole('dialog');
  await modal.locator('pre').filter({ hasText: 'SKILL_UI_CANARY' }).waitFor();
  await modal
    .getByRole('combobox', { name: '资源文件', exact: true })
    .selectOption('references/checklist.md');
  await modal.locator('pre').filter({ hasText: 'REFERENCE_FIRST_MARKER' }).waitFor();
  await modal.getByRole('button', { name: '继续读取', exact: true }).click();
  await modal.locator('pre').filter({ hasText: 'REFERENCE_MIDDLE_MARKER' }).waitFor();
  assert.equal(await modal.locator('pre').innerText(), reference.slice(0, 8000));
  await shot('skill-resource-text');
  if (native) {
    const destination = join(artifacts, 'downloaded-checklist.md');
    await app.evaluate(({ BrowserWindow }, destination) => {
      BrowserWindow.getAllWindows()[0].webContents.session.once('will-download', (_, item) =>
        item.setSavePath(destination),
      );
    }, destination);
    await modal.getByRole('button', { name: '下载文件', exact: true }).click();
    await until(
      async () =>
        await stat(destination)
          .then((s) => s.size === Buffer.byteLength(reference))
          .catch(() => false),
      'Native resource download did not finish',
    );
    assert.equal(await readFile(destination, 'utf8'), reference);
  } else {
    const download = page.waitForEvent('download');
    await modal.getByRole('button', { name: '下载文件', exact: true }).click();
    assert.equal(await readFile(await (await download).path(), 'utf8'), reference);
  }
  await modal
    .getByRole('combobox', { name: '资源文件', exact: true })
    .selectOption('scripts/example.mjs');
  await modal.locator('pre').filter({ hasText: 'MUST_NOT_RUN' }).waitFor();
  assert.equal(
    await stat(join(root, 'executed.flag'))
      .then(() => true)
      .catch(() => false),
    false,
  );
  await modal
    .getByRole('combobox', { name: '资源文件', exact: true })
    .selectOption('assets/sample.gif');
  await modal.getByRole('img').waitFor();
  await until(
    () => modal.getByRole('img').evaluate((image) => image.complete && image.naturalWidth === 1),
    'Image resource did not decode',
  );
  await modal.getByRole('button', { name: '关闭', exact: true }).click();
  record(
    'Resources page text, page continuation, exact download, script-as-text preview and authenticated image decoding work',
  );
  await writeFile(join(folder, 'SKILL.md'), source.replace('SKILL_UI_CANARY', 'SKILL_UI_V2'));
  await configDialog().getByRole('button', { name: '更新技能包', exact: true }).click();
  if (!native) {
    await page.getByLabel('选择技能包目录', { exact: true }).setInputFiles(folder);
  }
  modal = page.getByRole('dialog');
  await modal.getByRole('button', { name: '确认更新', exact: true }).click();
  await page.getByText('技能包已导入', { exact: true }).waitFor();
  assert.equal(db.list('local-skill', owner).length, 1);
  assert.equal(db.list('local-skill', owner)[0].id, id);
  assert.equal(db.list('local-skill', owner)[0].revision, 2);
  await configDialog().getByRole('button', { name: '编辑内容', exact: true }).click();
  modal = page.getByRole('dialog');
  await modal
    .getByRole('textbox', { name: /技能内容/ })
    .fill(source.replace('SKILL_UI_CANARY', 'SKILL_UI_EDITED'));
  await modal.getByRole('button', { name: '保存技能', exact: true }).click();
  await configDialog().getByRole('button', { name: '取消', exact: true }).click();
  await row.waitFor();
  assert.equal(db.list('local-skill', owner)[0].fileCount, 4);
  await shot('skills-local-desktop');
  record(
    'Package replacement retains its ID; SKILL.md editing creates a new version and preserves companion resources',
  );
  await page.locator('button.new-chat').click();
  await page.getByRole('textbox', { name: '发送消息', exact: true }).waitFor();
  await page.getByRole('button', { name: '添加技能或资料', exact: true }).click();
  modal = page.getByRole('dialog');
  await modal.getByRole('checkbox', { name: /项目检查手册/ }).check();
  await page.keyboard.press('Escape');
  await page.getByRole('textbox', { name: '发送消息', exact: true }).fill('按所选手册检查项目结构');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await until(
    () =>
      db
        .list('run', owner)
        .some((run) => run.prompt === '按所选手册检查项目结构' && run.status === 'completed'),
    'Selected skill run did not finish',
  );
  const run = db.list('run', owner).find((run) => run.prompt === '按所选手册检查项目结构');
  const failedTools = db.list('tool-detail', owner)
    .filter((item) => item.runId === run.id && item.isError)
    .map((item) => [item.name, item.summary.slice(0, 160)]);
  assert.equal(run.toolErrorCount, 0, JSON.stringify(failedTools));
  const detail = db
    .list('tool-detail', owner)
    .find((detail) => detail.runId === run.id && detail.name === 'read_skill_resource');
  assert(detail.summary.includes('SKILL_UI_EDITED'));
  const trace = page.locator('.execution-toggle').last();
  await trace.waitFor();
  assert.equal(await trace.getAttribute('aria-expanded'), 'false');
  await trace.click();
  await page.getByText('按需读取技能资源', { exact: false }).first().waitFor();
  await shot('skill-selected-execution');
  record(
    'Composer selects the local skill; actual Pi reads its edited version and execution is collapsed until expanded',
  );
  await navigate('技能');
  await page.getByRole('button', { name: '我的技能', exact: true }).click();
  await page.getByRole('button', { name: /^本机/ }).click();
  row = page
    .locator('.capability-card')
    .filter({ has: page.getByRole('heading', { name: '项目检查手册', exact: true }) });
  await configButton(row).click();
  await configDialog().getByRole('switch').click();
  await configDialog().getByRole('button', { name: '保存配置', exact: true }).click();
  await row.getByText('已停用', { exact: true }).waitFor();
  await page.reload();
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  await navigate('技能');
  await page.getByRole('button', { name: '我的技能', exact: true }).click();
  await page.getByRole('button', { name: /^本机/ }).click();
  row = page
    .locator('.capability-card')
    .filter({ has: page.getByRole('heading', { name: '项目检查手册', exact: true }) });
  await row.waitFor();
  await row.getByText('已停用', { exact: true }).waitFor();
  if (!native) {
    await page.setViewportSize({ width: 390, height: 844 });
    await until(
      () =>
        page.locator('.sidebar-holder').evaluate((node) => node.getBoundingClientRect().right <= 0),
      'Mobile navigation did not collapse',
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    for (const name of ['导入技能包', '导入 Markdown', '创建技能', '配置：项目检查手册']) {
      const box = await page.getByRole('button', { name, exact: true }).boundingBox();
      assert(box && box.x >= 0 && box.x + box.width <= 390, `${name} must be inside viewport`);
    }
    await shot('skills-local-mobile');
    await configButton(row).click();
    await shot('skill-configuration-mobile');
    await configDialog().getByRole('button', { name: '查看资源', exact: true }).click();
    modal = page.getByRole('dialog');
    await modal.locator('pre').filter({ hasText: 'SKILL_UI_EDITED' }).waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    await shot('skill-resource-mobile');
    await modal.getByRole('button', { name: '关闭', exact: true }).click();
    record(
      '390px list controls and resource preview stay visible; reload preserves disabled package state',
    );
  }
  if (native) await configButton(row).click();
  await page.getByRole('dialog').getByRole('button', { name: '删除技能', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认删除', exact: true }).click();
  await page.getByText('技能已删除', { exact: true }).waitFor();
  assert.equal(db.list('local-skill', owner).length, 0);
  assert(db.get('run', run.id, owner));
  assert(db.list('tool-detail', owner).some((detail) => detail.runId === run.id));
  record(
    'Deleting the package removes future access while preserving the prior session and tool archive',
  );
  await importFolder();
  assert.equal(db.list('skill-stage', owner).filter((stage) => !stage.importedId).length, 1);
  await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
  await until(
    () => db.list('skill-stage', owner).filter((stage) => !stage.importedId).length === 0,
    'Cancelled preview did not discard staging data',
  );
  assert.equal(db.list('local-skill', owner).length, 0);
  record(
    'Cancelling a directory preview discards its unconfirmed snapshot and leaves installed state unchanged',
  );
  await page.getByLabel('选择 Markdown 技能', { exact: true }).setInputFiles({
    name: '单文件流程.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# MARKDOWN_IMPORT_CANARY\n先检查事实，再给出建议。'),
  });
  modal = page.getByRole('dialog');
  assert.equal(await modal.getByLabel('技能名称', { exact: true }).inputValue(), '单文件流程');
  assert(
    (await modal.getByRole('textbox', { name: /技能内容/ }).inputValue()).includes(
      'MARKDOWN_IMPORT_CANARY',
    ),
  );
  await modal.getByRole('button', { name: '保存技能', exact: true }).click();
  await page.getByText('技能已保存', { exact: true }).waitFor();
  await page.getByRole('button', { name: /^云端/ }).click();
  await page.getByRole('heading', { name: '单文件流程', exact: true }).waitFor();
  assert(
    api.store
      .list('skill', owner)
      .some(
        (skill) => skill.name === '单文件流程' && skill.content.includes('MARKDOWN_IMPORT_CANARY'),
      ),
  );
  record(
    'Markdown file import opens a reviewable editor and persists the confirmed guide to the account',
  );
  const market = page.getByRole('button', { name: '技能市场', exact: true });
  const marketSearch = page.getByRole('textbox', { name: '搜索市场技能…' });
  const marketRow = page.locator('.skill-market-row').filter({
    has: page.getByRole('heading', { name: '试玩观察记录', exact: true }),
  });
  const marketDownload = marketRow.getByRole('button', { name: '安装', exact: true });
  const beforeMarket = api.store.list('skill', owner).length;
  expectedFailure = true;
  await market.click();
  await page.getByRole('alert').filter({ hasText: '暂时无法载入技能市场' }).waitFor();
  await shot('market-offline');
  await page.getByRole('button', { name: '查看我的技能', exact: true }).click();
  await page.getByRole('button', { name: '创建技能', exact: true }).waitFor();
  assert.equal(await market.getAttribute('aria-pressed'), 'false');
  await market.click();
  await page.getByRole('alert').filter({ hasText: '暂时无法载入技能市场' }).waitFor();
  expectedFailure = false;
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await page.getByRole('heading', { name: '界面状态梳理', exact: true }).waitFor();
  assert.equal(await marketRow.count(), 0);
  await checkCatalog('.skill-market-row');
  await marketSearch.fill('不会匹配的搜索');
  await page.getByRole('heading', { name: '没有匹配的市场技能' }).waitFor();
  await checkCatalog('.skill-market .empty');
  await page.getByRole('button', { name: '清空关键词', exact: true }).click();
  assert.equal(await marketSearch.inputValue(), '');
  assert(await marketSearch.evaluate((input) => document.activeElement === input));
  await marketSearch.fill('不会匹配的搜索');
  await page.getByRole('button', { name: '清空搜索', exact: true }).click();
  assert.equal(await marketSearch.inputValue(), '');
  await marketSearch.fill('内容创作');
  for (const name of ['去AI味', '短视频脚本与分镜', 'Music Search']) {
    const row = page.locator('.skill-market-row').filter({
      has: page.getByRole('heading', { name, exact: true }),
    });
    await row.getByRole('button', { name: '安装', exact: true }).click();
    const preview = page.getByRole('dialog', { name: '安装本机技能' });
    assert.equal(await preview.getByLabel('分类', { exact: true }).inputValue(), '内容创作');
    assert.equal(await preview.getByRole('combobox', { name: /安装范围/ }).inputValue(), 'global');
    assert.equal(await preview.getByRole('checkbox', { name: /安装后启用/ }).isChecked(), false);
    const files = await preview.locator('.skill-import-files > div').count();
    assert(files > 2);
    if (name === 'Music Search')
      await preview.getByText('scripts/music_search.py', { exact: true }).waitFor();
    assert.equal(db.list('local-skill', owner).length, 0);
    await preview.getByRole('button', { name: '确认安装', exact: true }).click();
    await row.getByText('已安装', { exact: true }).waitFor();
    const [installed] = db.list('local-skill', owner);
    assert.equal(installed.name, name);
    assert.equal(installed.fileCount, files);
    assert.equal(installed.category, '内容创作');
    assert.equal(installed.enabled, false);
    await row.getByRole('button', { name: '查看本机' }).click();
    const card = page.locator('.capability-card').filter({
      has: page.getByRole('heading', { name, exact: true }),
    });
    for (const status of ['已启用', '已停用']) {
      await configButton(card).click();
      await configDialog().getByRole('switch').click();
      await configDialog().getByRole('button', { name: '保存配置' }).click();
      await card.getByText(status, { exact: true }).waitFor();
    }
    await configButton(card).click();
    await configDialog().getByRole('button', { name: '删除技能' }).click();
    await page.getByRole('button', { name: '确认删除', exact: true }).click();
    await card.waitFor({ state: 'detached' });
    await market.click();
    await marketSearch.fill('内容创作');
    await row.getByRole('button', { name: '安装', exact: true }).waitFor();
  }
  assert.equal(api.store.list('skill', owner).length, beforeMarket);
  await page.locator('.toast').waitFor({ state: 'hidden' });
  await shot('skill-market-content');
  record(
    'All three content creation skills require confirmation, start disabled and can be enabled, disabled and removed',
  );
  await manage('管理技能', godotTeam);
  await market.click();
  await marketRow.waitFor();
  await marketSearch.fill('试玩观察');
  assert.equal(await page.locator('.skill-market-row').count(), 1);
  await marketDownload.click();
  modal = page.getByRole('dialog', { name: '安装本机技能' });
  await modal.getByText('references/observation-sheet.md', { exact: true }).waitFor();
  assert.equal(db.list('local-skill', owner).length, 0);
  await modal.getByRole('button', { name: '取消', exact: true }).click();
  await until(
    () => db.list('skill-stage', owner).filter((stage) => !stage.importedId).length === 0,
    'Cancelled marketplace preview did not discard staging data',
  );
  await marketDownload.click();
  const activate = modal.getByRole('checkbox', { name: /安装后启用/ });
  assert.equal(await activate.isChecked(), false);
  const marketTeam = modal.getByLabel(/安装到工作台/);
  assert.notEqual(await marketTeam.inputValue(), 'game-development');
  await marketTeam.selectOption('game-godot');
  await modal.getByRole('button', { name: '确认安装', exact: true }).click();
  await page.getByText('技能已安装到本机', { exact: true }).waitFor();
  await marketRow.getByText('已安装', { exact: true }).waitFor();
  assert.equal(await marketDownload.count(), 0);
  const marketInstalled = db.list('local-skill', owner);
  assert.equal(marketInstalled.length, 1);
  assert.deepEqual(marketInstalled[0].scope, {
    kind: 'expert-team',
    expertTeamId: 'game-godot',
  });
  assert.equal(marketInstalled[0].fileCount, 2);
  assert.equal(marketInstalled[0].enabled, false);
  assert.equal(marketInstalled[0].category, '测试');
  assert.equal(api.store.list('skill', owner).length, beforeMarket);
  await shot('skill-market-installed');
  await marketRow.getByRole('button', { name: '查看本机', exact: true }).click();
  const installedRow = page.locator('.capability-card').filter({
    has: page.getByRole('heading', { name: '试玩观察记录', exact: true }),
  });
  await configButton(installedRow).click();
  await configDialog().getByRole('button', { name: '查看资源', exact: true }).click();
  modal = page.getByRole('dialog');
  await modal
    .getByRole('combobox', { name: '资源文件' })
    .selectOption('references/observation-sheet.md');
  await modal.locator('pre').filter({ hasText: '# 试玩记录表' }).waitFor();
  await modal.getByRole('button', { name: '关闭', exact: true }).click();
  await page.reload();
  await (
    native
      ? page.getByRole('navigation', { name: '主导航' })
      : page.getByRole('button', { name: '展开导航', exact: true })
  ).waitFor();
  await manage('管理技能', godotTeam);
  await market.click();
  await marketRow.getByText('已安装', { exact: true }).waitFor();
  assert.equal(db.list('local-skill', owner).length, 1);
  if (!native)
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
  record(
    'Marketplace retries, searches, previews, installs complete bundles on this device, and remembers installed packages after reload',
  );
  assert.equal(
    await stat(join(root, 'executed.flag'))
      .then(() => true)
      .catch(() => false),
    false,
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(responses, []);
  assert.equal(await page.locator('vite-error-overlay').count(), 0);
} catch (error) {
  process.exitCode = 1;
  console.error(error.stack);
  await shot('failure').catch(() => {});
} finally {
  db?.close();
  await browser?.close();
  await app?.close();
  if (proxy) await new Promise((done) => proxy.close(done));
  await local?.app.close();
  api.app.server.closeAllConnections();
  await api.app.close();
  await writeFile(
    join(artifacts, 'receipt.json'),
    JSON.stringify(
      {
        at: new Date().toISOString(),
        passed: !process.exitCode,
        native,
        completed,
        errors,
        responses,
        artifacts,
        scope: native
          ? 'Actual Electron/utilityProcess/preload/IPC and sandboxed snapshot; OS picker result substituted'
          : 'Isolated Playwright Chromium, desktop proxy, real Pi tools and loopback model server',
      },
      null,
      2,
    ),
  );
  await rm(root, { recursive: true, force: true });
}
