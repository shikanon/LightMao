import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Transform } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { Store } from '../packages/shared/store.ts';
import {
  executionAssessmentKey,
  executionFocusAllows,
  executionFocusCreationArguments,
  executionFocusEditArguments,
  executionFocusReadArguments,
  executionFocusKey,
  executionMotionWiringKey,
  executionFocusPayload,
  executionRepairKey,
  goalExecutionFocus,
  hasVisualAssessmentAttempt,
  plannedAssetAssemblyStep,
  plannedMissingMainFile,
  plannedRepairStep,
  plannedRepairTarget,
  plannedVerificationStep,
  plannedVisualAssessment,
  plannedVisualAssessmentStep,
} from '../apps/agent/goal-execution-focus.ts';
import type { Run, ToolDetail, Session } from '../packages/shared/types.ts';
import type { TraceEvent } from '../packages/shared/trace.ts';
import { planInput } from '../apps/agent/workflows.ts';

const entry = 'game.js';
const original = 'export const damageFeedback = "weak";\n';
const fixed = 'export const damageFeedback = "clear";\n';
const renderConfigPath = 'render-config.json';
const renderConfig = '{"hitFlash":"highContrast","minimumPixels":73}\n';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const objective = '修复游戏的受击表现，保留原玩法，后续实际试玩验证。';

test('verified motion wiring waits for source anchors and keeps its edit separate from a report', () => {
  const path = 'src/render.js';
  const sourceVersion = sha('same render and motion');
  const fileSha256 = sha('renderer bytes');
  const makePage = (offset: number, contents: string) => ({
    key: sha(contents), ref: sha(contents), path, fileSha256, name: 'read_file',
    offset, end: offset + contents.length, contents, currentFileVerified: true,
  });
  const header = makePage(0, 'export const scene = "battle";\n');
  const draw = makePage(160, 'function render(ctx, sprite) { ctx.drawImage(sprite, 0, 0); }');
  const motionWiring = { stepId: 'motion-assembly-test', manifestPath: 'assets/frames/manifest.json',
    manifestSha256: sha('manifest'), runtimeSha256: sha('runtime'), importSpecifier: '../assets/runtime.mjs' };
  const editTarget = { path, contextPaths: [motionWiring.manifestPath] };
  const base = 'prior repair focus';
  const key = executionMotionWiringKey(base, motionWiring);
  const input = {
    key, canEdit: (file: string) => file === path, tools: ['edit_file', 'record_progress'],
    plannedRepairs: [{ step: 'Connect the prepared animation', editTarget, planRevision: 6, motionWiring }],
    workingSet: { sourceVersion, entries: [header, draw] },
  };
  assert.equal(goalExecutionFocus({ ...input, workingSet: { sourceVersion, entries: [draw] } }), undefined);
  assert.equal(goalExecutionFocus({ ...input, workingSet: { sourceVersion, entries: [header] } }), undefined);
  const focus = goalExecutionFocus(input);
  assert(focus);
  assert.notEqual(focus.key, executionRepairKey(base, true, editTarget));
  assert.deepEqual(focus.tools, ['edit_file']);
  assert.equal(focus.planRevision, 6);
  assert.deepEqual(focus.editable.map(({ contents }) => contents), [header.contents, draw.contents]);
  assert.equal(focus.contextPages.length, 0);
  assert.equal(executionFocusAllows(focus, 'record_progress', {}), false);
  assert(executionFocusAllows(focus, 'edit_file', { path, expectedSha256: fileSha256, oldText: header.contents }));
});

test('the persisted lineup plan routes a named edit and a later whole-game score', () => {
  const step = { id: 'lineup-grid', text: '把 src/main.js drawLineup 从5张横排卡改为两行5列共10张卡牌网格，绘制与点击共用结构', status: 'in_progress' as const, acceptance: '回读源码和阵容截图' };
  assert.equal(plannedRepairStep(step, sha('source')), step.text);
  assert.equal(plannedRepairStep({ ...step, text: '把 src/main.js 的现有阵容结构和原片对照' }, sha('source')), undefined);
  const score = { ...step, text: '同源截图视觉评分并读取分项差距，选最低分项做最小修复后复测' };
  assert.equal(plannedVisualAssessmentStep(score), true);
  assert.equal(plannedVisualAssessmentStep({ ...score, status: 'completed' }), false);
  for (const text of ['读取旧版同源视觉评分', '回读 evaluate_game_visuals 的旧结果', '用 evaluate_game_visuals 做局部指定帧对照', '用 evaluate_game_visuals 并传 stagePairs']) {
    assert.equal(plannedVisualAssessmentStep({ ...score, text }), false, text);
  }
});

test('a planned missing Main module focuses one atomic creation on verified dependency pages', () => {
  const path = 'src/bootstrap.js';
  const step = { id: 'startup', text: `写入 ${path}，接通现有状态与渲染`,
    status: 'in_progress' as const, acceptance: '在浏览器中启动' };
  assert.equal(plannedMissingMainFile(step, [path]), path);
  assert.equal(plannedMissingMainFile(step, ['src/unrelated.js']), undefined);
  assert.equal(plannedMissingMainFile({ ...step, text: `检查是否要写入 ${path}` }, [path]), undefined);
  assert.equal(plannedMissingMainFile({ ...step, status: 'pending' }, [path]), undefined);
  const state = 'export function createState() { return {}; }';
  const page = { name: 'read_file', key: 'state-page', ref: 'state-receipt',
    path: 'src/state.js', fileSha256: sha(state), contents: state, offset: 0,
    end: state.length, currentFileVerified: true };
  const sourceVersion = sha('source');
  const config = {
    key: 'source-key', tools: ['read_file', 'write_file'], canEdit: () => false,
    workingSet: { sourceVersion, entries: [page] },
    plannedCreation: { path, step, planRevision: 5, presentPaths: [page.path] },
  };
  const focus = goalExecutionFocus(config);
  assert(focus);
  assert.equal(focus.createTarget, path);
  assert.equal(focus.planRevision, 5);
  assert.equal(focus.contextPages[0].ref, page.ref);
  assert.equal(goalExecutionFocus({
    ...config, workingSet: { sourceVersion, entries: [{ ...page, currentFileVerified: false }] },
  }), undefined);
  assert.equal(goalExecutionFocus({
    ...config, plannedCreation: { ...config.plannedCreation, presentPaths: [page.path, path] },
  }), undefined);
  const contentParameter = { type: 'string' };
  const request = executionFocusPayload({
    messages: [{ role: 'system', content: focus.text }],
    tools: [{ type: 'function', function: { name: 'write_file',
      parameters: { properties: { content: contentParameter, path: { type: 'string' } } },
    } }],
  }, focus);
  assert(request);
  assert.deepEqual(request.tool_choice, { type: 'function', function: { name: 'write_file' } });
  assert.deepEqual(request.tools[0].function.parameters, {
    type: 'object', properties: { content: contentParameter },
    required: ['content'], additionalProperties: false,
  });
  const content = "import { createState } from './state.js';\ncreateState();";
  const args = executionFocusCreationArguments(focus, { content });
  assert.deepEqual(args, { path, content, createOnly: true });
  assert(executionFocusAllows(focus, 'write_file', args));
  assert.equal(executionFocusAllows(focus, 'write_file', { path, content }), false);
  assert.throws(() => executionFocusCreationArguments(focus, { path: page.path, content }), /路径/);
});

test('ordinary missing Main wording binds only the explicit active missing path', () => {
  const path = 'src/main.js';
  const step = {
    id: 'p3', status: 'in_progress' as const,
    text: `写 ${path}：import createScene/createGameState/updateGame/castCard/beginTransition/startBattle/nextStage/retryStage/createAudio；接通 src/combat.js 和 src/scene.js`,
    acceptance: '入口沿现有接口启动，然后运行验收',
    editTarget: { path, contextPaths: ['src/combat.js', 'src/scene.js'] },
  };
  for (const text of [step.text, '先写 `./src/main.js`，沿现有接口接线', '写src/main.js：接线']) {
    assert.equal(plannedMissingMainFile({ ...step, text }, [path]), path, text);
  }
  assert.equal(plannedMissingMainFile(step, []), undefined);
  assert.equal(plannedMissingMainFile(step, ['src/other.js']), undefined);
  for (const status of ['pending', 'completed'] as const)
    assert.equal(plannedMissingMainFile({ ...step, status }, [path]), undefined);
  for (const text of [
    '检查是否要写 src/main.js', '读取 src/main.js 后再写',
    '不要写 src/main.js', '如果需要就写 src/main.js', '计划写 src/main.js',
    '写作 src/main.js', '写 src/main.js.backup', 'writeup src/main.js',
    '写 src/other.js：沿现有接口接线', '连接现有状态和场景',
  ]) {
    assert.equal(plannedMissingMainFile({ ...step, text }, [path]), undefined, text);
  }
});

test('staged missing Main wording selects only explicitly listed missing Main files', () => {
  const step = {
    id: 's2a', status: 'in_progress' as const,
    text: '补读 render.js 未读段（0–19600）确认 createRenderer 消费的 store/state 字段与 handleEvents 事件结构，再写 src/ui.js 与 src/main.js 形成五阶段唯一入口',
    acceptance: '入口存在，沿实际接口启动后运行验收',
    editTarget: { path: 'src/main.js', contextPaths: ['src/render.js', 'src/ui.js'] },
  };
  assert.equal(plannedMissingMainFile(step, ['src/main.js', 'src/ui.js']), 'src/ui.js');
  assert.equal(plannedMissingMainFile(step, ['src/main.js']), 'src/main.js');
  for (const text of [
    '读取 src/render.js 确认接口，再创建 `./src/ui.js`、`./src/main.js`',
    '回读 src/render.js 确认接口，再补齐 src/ui.js 和 src/main.js',
  ]) assert.equal(plannedMissingMainFile({ ...step, text }, ['src/main.js', 'src/ui.js']), 'src/ui.js');
  const typedStep = { ...step, text: '读取 src/state.ts 确认接口，再创建 src/ui.jsx 与 src/main.tsx',
    editTarget: { path: 'src/main.tsx' } };
  assert.equal(plannedMissingMainFile(typedStep, ['src/ui.jsx', 'src/main.tsx']), 'src/ui.jsx');
  assert.equal(plannedMissingMainFile(typedStep, ['src/main.tsx']), 'src/main.tsx');
  assert.equal(plannedMissingMainFile(step, []), undefined);
  assert.equal(plannedMissingMainFile(step, ['src/render.js']), undefined);
  assert.equal(plannedMissingMainFile({ ...step, editTarget: undefined }, ['src/main.js']), undefined);
  assert.equal(plannedMissingMainFile({ ...step, editTarget: { path: 'src/other.js' } },
    ['src/main.js']), undefined);
  for (const status of ['pending', 'completed'] as const)
    assert.equal(plannedMissingMainFile({ ...step, status }, ['src/main.js']), undefined);
  for (const text of [
    '补读 render.js 判断是否需要，再写 src/main.js', '补读 render.js，如果需要再写 src/main.js',
    '补读 render.js，不要再写 src/main.js', '检查 render.js，再写 src/main.js',
    '补读 render.js，不再写 src/main.js', '补读 render.js，考虑再写 src/main.js',
    '读取 src/main.js 后再写', '补读 render.js，再写 src/main.js.backup',
    '补读 render.js，再写 src/other.js', '补读 render.js，确认 src/main.js 需要接线',
  ]) assert.equal(plannedMissingMainFile({ ...step, text }, ['src/main.js']), undefined, text);
  const dependency = 'export function createRenderer() { return {}; }\n';
  const entry = { name: 'read_file', key: 'current-render-page', ref: 'native-read-ref',
    path: 'src/render.js', fileSha256: sha(dependency), contents: dependency,
    offset: 0, end: dependency.length, currentFileVerified: true };
  const focused = (missing: string[], sourceVersion: string) => {
    const path = plannedMissingMainFile(step, missing)!;
    return goalExecutionFocus({
      key: executionFocusKey('goal', sha('contract'), sourceVersion, sha('environment')),
      tools: ['write_file'], canEdit: () => false,
      workingSet: { sourceVersion, entries: [entry] },
      plannedCreation: { path, step, planRevision: 3, presentPaths: [entry.path, ...(
        missing.includes('src/ui.js') ? [] : ['src/ui.js'])] },
    });
  };
  const ui = focused(['src/main.js', 'src/ui.js'], sha('before-ui'));
  const main = focused(['src/main.js'], sha('after-ui'));
  assert.equal(ui?.createTarget, 'src/ui.js');
  assert.equal(main?.createTarget, 'src/main.js');
  assert.notEqual(ui?.key, main?.key);
  assert.equal(ui?.planRevision, 3);
  assert.equal(main?.planRevision, 3);
  assert.equal(executionFocusAllows(ui!, 'write_file',
    { path: 'src/main.js', content: 'unrelated target', createOnly: true }), false);
});

test('a planned full visual assessment pins the current playback and rejects a partial or stale substitute', () => {
  const assessment = {
    referenceId: 'the-selected-reference',
    referenceSha256: sha('reference'),
    playtestId: 'current-passed-playtest',
    sourceSha256: sha('current source'),
  };
  const config = {
    key: 'base-key',
    reviewId: 'independent-review',
    assessment,
    workingSet: { sourceVersion: assessment.sourceSha256, entries: [] },
    tools: ['read_file', 'evaluate_game_visuals', 'record_progress'],
    canEdit: () => false,
  };
  const focus = goalExecutionFocus(config);
  assert(focus);
  assert.equal(focus.key, executionAssessmentKey(config.key, assessment.referenceId));
  assert.deepEqual(focus.tools, ['evaluate_game_visuals']);
  assert.equal(focus.priorPlaytestId, assessment.playtestId);
  assert.deepEqual(goalExecutionFocus({ ...config, tools: ['read_file'] }), undefined);
  assert.deepEqual(
    goalExecutionFocus({
      ...config,
      workingSet: { ...config.workingSet, sourceVersion: sha('other') },
    }),
    undefined,
  );
  const wire = executionFocusPayload(
    {
      messages: [{ role: 'system', content: focus.text }],
      tools: config.tools.map((name) => ({ type: 'function', function: { name } })),
    },
    focus,
  )!;
  assert.deepEqual(wire.tool_choice, {
    type: 'function',
    function: { name: 'evaluate_game_visuals' },
  });
  assert.deepEqual(wire.tools[0].function.parameters, {
    type: 'object',
    properties: {
      referenceId: { type: 'string', enum: [assessment.referenceId] },
      playtestId: { type: 'string', enum: [assessment.playtestId] },
    },
    required: ['referenceId', 'playtestId'],
    additionalProperties: false,
  });
  const args = { referenceId: assessment.referenceId, playtestId: assessment.playtestId };
  assert.equal(executionFocusAllows(focus, 'evaluate_game_visuals', args), true);
  assert.equal(
    executionFocusAllows(focus, 'evaluate_game_visuals', { ...args, playtestId: 'older' }),
    false,
  );
  assert.equal(
    executionFocusAllows(focus, 'evaluate_game_visuals', { ...args, includeFinal: false }),
    false,
  );
});

test('a queued or lost score blocks a second automatic assessment for the same source and reference', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lightmao-score-focus-'));
  const store = new Store(join(directory, 'records.sqlite'));
  try {
    const subject = { sourceSha256: sha('source'), referenceSha256: sha('reference') };
    const existing = () => hasVisualAssessmentAttempt(store, 'owner', 'project', subject);
    const scope = { id: 'old-playback-assessment', projectId: 'project' };
    store.put('visual-comparison-intent', 'owner', { ...scope, ...subject });
    store.put('visual-assessment', 'other', { ...scope, id: 'foreign-assessment', ...subject });
    store.put('visual-assessment', 'owner', {
      ...scope,
      id: 'different-reference',
      ...subject,
      referenceSha256: sha('other reference'),
    });
    assert.equal(existing(), false);
    store.put('visual-assessment-intent', 'owner', {
      ...scope,
      sourceVersion: subject.sourceSha256,
      referenceVersion: subject.referenceSha256,
    });
    assert.equal(existing(), true);
    store.remove('visual-assessment-intent', scope.id, 'owner');
    store.put('visual-assessment', 'owner', {
      ...scope,
      ...subject,
      playtestId: 'different-playback',
    });
    assert.equal(existing(), true);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a natural-language repair plan can pin the source and does not turn a read-only step into an edit', () => {
  const source = sha(original);
  const step = {
    id: 'fix',
    status: 'in_progress' as const,
    acceptance: '在同一阶段实际试玩',
    text: `在当前源码${source.slice(0, 7)}上做最小修复，统一 damageFeedback`,
  };
  assert.equal(plannedRepairStep(step, source), step.text);
  assert.equal(plannedRepairStep(step, sha(fixed)), undefined);
  assert.equal(
    plannedRepairStep({ ...step, text: '核对 damageFeedback 并按需调整' }, source),
    undefined,
  );
  const fileEdit = '依据对比结果，最小改 src/main.js，保持唯一入口';
  assert.equal(plannedRepairStep({ ...step, text: fileEdit }, source), fileEdit);
  const readThenEdit = '回读 src/main.js 战斗三选一面板；把选技面板收进底部安全区，补右侧按钮';
  assert.equal(plannedRepairStep({ ...step, text: readThenEdit }, source), readThenEdit);
  const followUp = '回读 src/main.js 的选技面板，最小写入：降低遮罩不透明度';
  assert.equal(plannedRepairStep({ ...step, text: followUp }, source), followUp);
  assert.equal(
    plannedRepairStep({ ...step, text: '回读 src/main.js；如有必要再调整选技面板' }, source),
    undefined,
  );
  const verify = {
    ...step, text: '回读当前 src/main.js 的 drawLineup、drawCard，确认前次写入是否落盘一致',
    editTarget: { path: 'src/main.js', contextPaths: ['assets/manifest.json'] },
  };
  assert.equal(plannedRepairStep(verify, source), undefined);
  assert(plannedVerificationStep(verify, source));
  const verifyAndEdit = { ...verify, text: '回读 src/main.js 后修复选技卡片引用' };
  assert.equal(plannedRepairStep(verifyAndEdit, source), verifyAndEdit.text);
  assert(!plannedVerificationStep(verifyAndEdit, source));
  const actualRepair = { ...verify, text: '回读 src/main.js drawCard 与资源加载处，确认 ART 未定义问题；改用实际存在的资源映射，消除 ReferenceError' };
  assert.equal(plannedRepairStep(actualRepair, source), actualRepair.text);
  assert(!plannedVerificationStep(actualRepair, source));
  const registration = '把 burst.png 和 blade.png 注册进 assets/manifest.json 并接入 src/main.js';
  assert.equal(plannedRepairStep({ ...step, text: registration }, source), registration);
  const inFile = '在 assets/manifest.json 注册 burst.png，并在 src/main.js 绘制';
  assert.equal(plannedRepairStep({ ...step, text: inFile }, source), inFile);
  const unifyLayout = '统一底部战斗卡几何到单一来源，drawBattleCards 与选技遮罩共用同一上沿';
  assert.equal(plannedRepairStep({ ...step, text: unifyLayout }, source), unifyLayout);
});

test('the active named render edit uses its verified function page before a pending visual score', () => {
  const path = 'src/main.js';
  const source = sha('registered sprites, missing draw');
  const step = {
    id: 'draw-icons',
    status: 'in_progress' as const,
    text: '在 src/main.js drawBattleCards 常态底栏引用 assets.images.skillbar-mount/orb/shield/gear 四图，按原帧 rect 绘制',
    acceptance: '同源码实际绘制',
  };
  const score = { ...step, id: 'score', status: 'pending' as const, text: '新 SHA 整局试玩 + 同源视觉评分' };
  assert.equal(plannedRepairStep(step, source), step.text);
  assert.equal(plannedVisualAssessment([step, score], source), false);
  assert.equal(plannedVisualAssessment([{ ...step, status: 'completed' }, score], source), true);
  assert.equal(plannedRepairStep({ ...step, text: '在 src/main.js drawBattleCards 核对是否引用已有素材' }, source), undefined);
  const page = (path: string, contents: string) => ({
    key: contents,
    ref: sha(contents),
    name: 'read_file',
    path,
    fileSha256: sha(path),
    contents,
    offset: 0,
    end: contents.length,
    totalChars: contents.length,
    currentFileVerified: true,
  });
  const renderer = 'function drawBattleCards() { drawPlaceholder(); }';
  const others = [page(path, 'const layout = {}'), page('src/preview.js', renderer)];
  const config = {
    key: 'same-source', reviewId: 'review', canEdit: () => true,
    tools: ['edit_file', 'record_progress'],
    plannedRepairs: [{ step: step.text, playtestId: 'verified-browser-playtest', inputActions: 22 }],
    workingSet: { sourceVersion: source, entries: [...others, page(path, renderer)] },
  };
  const focus = goalExecutionFocus(config);
  assert(focus);
  assert.deepEqual(focus.editable.map(({ path, contents }) => [path, contents]), [[path, renderer]]);
  assert(executionFocusAllows(focus, 'edit_file', { path, expectedSha256: sha(path), oldText: 'drawPlaceholder();' }));
  assert(!executionFocusAllows(focus, 'edit_file', { path, expectedSha256: sha(path), oldText: 'const layout = {}' }));
  assert.equal(goalExecutionFocus({ ...config, workingSet: { sourceVersion: source, entries: others } }), undefined);

  const body = 'ctx.drawImage(im, ix, iy, iw, ih);';
  const typed = goalExecutionFocus({
    ...config,
    plannedRepairs: [{ step: step.text, editTarget: { path, symbol: 'drawBattleCards' } }],
    workingSet: { sourceVersion: source, entries: [page(path, body), page('src/preview.js', renderer)] },
  });
  assert(typed);
  assert.deepEqual(typed.editable.map(({ path, contents }) => [path, contents]), [[path, body]]);
  assert(executionFocusAllows(typed, 'edit_file', { path, expectedSha256: sha(path), oldText: body }));
  assert(!executionFocusAllows(typed, 'edit_file', { path, expectedSha256: sha('stale'), oldText: body }));

  const match = { path, fileSha256: sha(path), snippet: renderer,
    snippetOffset: 100, snippetEnd: 100 + renderer.length, totalChars: 1024 };
  const search = { name: 'search_project', ref: sha('search receipt'), key: 'render anchor',
    currentFileVerified: true, matches: [match, { ...match, path: 'other.js' }] };
  const searched = goalExecutionFocus({
    ...config,
    plannedRepairs: [{ step: step.text, editTarget: { path } }],
    workingSet: { sourceVersion: source, entries: [search] },
  });
  assert(searched);
  assert.equal(searched.key, executionRepairKey(config.key, true));
  assert.deepEqual(searched.editable.map(({ path, contents }) => [path, contents]), [[path, renderer]]);
  const change = { oldText: 'drawPlaceholder();', newText: 'drawIcons();' };
  const bound = executionFocusEditArguments(searched, change);
  assert.deepEqual(bound, { ...change, path, expectedSha256: sha(path) });
  assert(executionFocusAllows(searched, 'edit_file', bound));
  assert(!executionFocusAllows(searched, 'edit_file', { ...bound, oldText: body }));
  assert.throws(() => executionFocusEditArguments(searched, { ...change, path: 'other.js' }), /宿主绑定/u);
  assert.throws(() => executionFocusEditArguments(searched, { ...change, expectedSha256: sha('stale') }), /宿主绑定/u);
  assert.equal(goalExecutionFocus({
    ...config,
    plannedRepairs: [{ step: step.text, editTarget: { path } }],
    workingSet: { sourceVersion: source, entries: [{ ...search, currentFileVerified: false }] },
  }), undefined);

  const namedTarget = { path, symbol: 'drawBattleCards' };
  const namedInput = {
    ...config,
    tools: [...config.tools, 'read_file'],
    plannedRepairs: [{ step: step.text, editTarget: namedTarget, planRevision: 5 }],
    workingSet: { sourceVersion: source, entries: [search, page(path, 'const otherBody = 1;')] },
    canReadTarget: () => true,
  };
  const located = goalExecutionFocus(namedInput);
  assert(located);
  assert.deepEqual(located.read, { path, offset: 100, limit: 924 });
  assert(!executionFocusAllows(located, 'edit_file', bound));
  assert.equal(goalExecutionFocus({ ...namedInput, canReadTarget: () => false }), undefined);
  const verifiedBody = renderer.padEnd(924, ' ');
  const namedEdit = goalExecutionFocus({
    ...namedInput,
    workingSet: { sourceVersion: source, entries: [
      ...namedInput.workingSet.entries,
      { ...page(path, verifiedBody), offset: 100, end: 1024, totalChars: 1024 },
    ] },
  });
  assert(namedEdit);
  assert.equal(namedEdit.key, executionRepairKey(config.key, true, namedTarget));
  assert.equal(namedEdit.editable.length, 1);
  assert(executionFocusAllows(namedEdit, 'edit_file', bound));
  assert(!executionFocusAllows(namedEdit, 'edit_file', { ...bound, oldText: 'const otherBody = 1;' }));

  const context = page(renderConfigPath, renderConfig);
  const dependent = {
    ...config,
    plannedRepairs: [{ step: step.text, editTarget: { path, contextPaths: [renderConfigPath] } }],
    workingSet: { sourceVersion: source, entries: [page(path, body), context] },
  };
  const withContext = goalExecutionFocus(dependent);
  assert(withContext);
  assert.equal(withContext.contextPages[0].contents, renderConfig);
  assert(!executionFocusAllows(withContext, 'edit_file', {
    path: renderConfigPath, expectedSha256: sha(renderConfigPath), oldText: renderConfig,
  }));
  assert.equal(goalExecutionFocus({
    ...dependent,
    workingSet: { sourceVersion: source, entries: [page(path, body), { ...context, currentFileVerified: false }] },
  }), undefined);

  const readFirst = {
    ...dependent,
    plannedRepairs: dependent.plannedRepairs.map((item) => ({ ...item, planRevision: 3 })),
    tools: [...dependent.tools, 'read_file'],
    readDependencies: [
      { path: 'unrelated.json', sha256: sha('unrelated.json') },
      { path: renderConfigPath, sha256: sha(renderConfigPath) },
    ],
  };
  assert.equal(goalExecutionFocus(readFirst)?.read, undefined);
  const missing = goalExecutionFocus({
    ...readFirst, workingSet: { sourceVersion: source, entries: [page(path, body)] },
  });
  assert(missing);
  const read = { path: renderConfigPath, offset: 0, limit: 4000 };
  assert.deepEqual(missing.read, read);
  assert(executionFocusAllows(missing, 'read_file', read));
  assert(!executionFocusAllows(missing, 'read_file', { ...read, path: 'unrelated.json' }));
  assert(!executionFocusAllows(missing, 'edit_file', { path, oldText: body }));
  const wire = executionFocusPayload({
    messages: [{ role: 'system', content: missing.text }],
    tools: readFirst.tools.map((name) => ({ type: 'function', function: { name } })),
  }, missing);
  assert.deepEqual(wire?.tools[0].function.parameters, {
    type: 'object', properties: {}, additionalProperties: false,
  });
  const boundRead = executionFocusReadArguments(missing, {});
  assert.deepEqual(boundRead, read);
  assert.notEqual(boundRead, missing.read, 'Bound arguments must not mutate the focus');
  assert(executionFocusAllows(missing, 'read_file', boundRead));
  assert(!executionFocusAllows(missing, 'read_file', {}), 'Only prepared arguments can pass the host guard');
  for (const raw of [
    read, { ...read, path: 'unrelated.json' }, { ...read, offset: 1 },
    { ...read, limit: 5000 }, { ...read, line: 1 }, [], null, undefined,
  ]) {
    assert.equal(executionFocusReadArguments(missing, raw), raw);
    assert.equal(executionFocusAllows(missing, 'read_file', raw), raw === read);
  }
  const ordinary = {};
  assert.equal(executionFocusReadArguments(withContext, ordinary), ordinary);
  assert.deepEqual(missing.read, read);
});

test('source targets support explicit plans and the existing assessment-driven repair', () => {
  const legacy = {
    id: 'layout-fix',
    text: '按同源评分57分的结构性差距修复：底栏三卡按 manifest rect 等比绘制（当前被拉伸为172x136、偏移最大181px）',
    status: 'in_progress' as const,
    acceptance: '回读 src/main.js 确认卡框与图标统一几何源；新源码 SHA 变化；复测截图底栏卡位',
  };
  const source = sha('measured source');
  assert.equal(plannedRepairStep(legacy, source), legacy.text);
  assert.deepEqual(plannedRepairTarget(legacy), { path: 'src/main.js' });
  assert.equal(plannedRepairStep({ ...legacy, acceptance: '只回读 src/main.js' }, source), undefined);
  const editTarget = { path: 'src/main.js', symbol: 'drawBattleCards', contextPaths: ['assets/manifest.json'] };
  const typed = { ...legacy, text: '底栏三卡按实测位置显示', editTarget };
  assert.deepEqual(planInput.parse({ objective, steps: [typed] }).steps[0].editTarget, editTarget);
  assert.equal(plannedRepairStep(typed, source), typed.text);
  assert(!planInput.safeParse({ objective, steps: [{ ...typed, editTarget: { path: '../main.js' } }] }).success);
  for (const contextPaths of [['../manifest.json'], [editTarget.path], ['one.json', 'one.json']])
    assert(!planInput.safeParse({ objective, steps: [{ ...typed, editTarget: { ...editTarget, contextPaths } }] }).success);
});

test('an active asset binding plan with a verified import targets its manifest before incidental code reads', () => {
  const manifest = '{"images":{}}';
  const staged = { path: 'assets/imports/burst.png', sha256: sha('real layer bytes'), bytes: 16 };
  const files = [
    staged,
    { path: 'assets/manifest.json', sha256: sha(manifest), bytes: manifest.length },
    { path: 'other.js', sha256: sha('const debug = 1'), bytes: 15 },
    { path: 'src/main.js', sha256: sha('const load = 2'), bytes: 14 },
  ];
  const source = {
    files,
    sha256: sha(JSON.stringify(files)),
    totalBytes: files.reduce((total, file) => total + file.bytes, 0),
    excluded: [],
    excludedCount: 0,
  };
  const receipt = { ...staged, jobId: 'media-job', layerZIndex: 8, ref: sha('import receipt') };
  const step = {
    id: 'register-vfx',
    status: 'in_progress' as const,
    text: '把 burst.png 注册进 assets/manifest.json 并接入 src/main.js',
    acceptance: '同阶段绘制',
  };
  const lookup = (path: string) => path === staged.path ? receipt : undefined;
  assert.equal(plannedAssetAssemblyStep(step, source, () => undefined), undefined);
  assert.equal(plannedAssetAssemblyStep({ ...step, status: 'pending' }, source, lookup), undefined);
  const writeToManifest = {
    ...step,
    text: `把已导入的 ${staged.path} 写入 assets/manifest.json，并在 src/main.js 通过 readyImage 引用`,
  };
  assert.deepEqual(plannedAssetAssemblyStep(writeToManifest, source, lookup)?.assets, [receipt]);
  assert.equal(plannedAssetAssemblyStep(writeToManifest, source, () => undefined), undefined);
  const assembly = plannedAssetAssemblyStep(step, source, lookup);
  assert(assembly);
  const page = (path: string, contents: string) => ({
    key: path, ref: sha(path), name: 'read_file', path, fileSha256: sha(contents),
    contents, offset: 0, end: contents.length, totalChars: contents.length, currentFileVerified: true,
  });
  const config = {
    key: 'asset-focus', reviewId: 'review', canEdit: () => true,
    tools: ['edit_file', 'read_file', 'run_browser_playtest'],
    workingSet: {
      sourceVersion: source.sha256,
      entries: [page('other.js', 'const debug = 1'), page('src/main.js', 'const load = 2'), page('assets/manifest.json', manifest)],
    },
    plannedRepairs: [{
      step: assembly.step, playtestId: 'prior-real-browser', inputActions: 22,
      assetAssembly: {
        planRevision: 1,
        baselineSourceSha256: sha('before import'),
        sourceRelation: 'verified-imports-added' as const,
        assets: assembly.assets,
        target: assembly.target,
      },
    }],
  };
  const focus = goalExecutionFocus(config);
  assert(focus);
  assert.deepEqual(focus.tools, ['edit_file']);
  assert.deepEqual(focus.editable.map((entry) => entry.path), ['assets/manifest.json', 'src/main.js']);
  assert.equal(focus.assetAssembly?.sourceRelation, 'verified-imports-added');
  const wire = executionFocusPayload({
    messages: [{ role: 'system', content: focus.text }],
    tools: ['read_file', 'edit_file', 'run_browser_playtest'].map((name) => ({ type: 'function', function: { name } })),
  }, focus);
  assert.deepEqual(wire?.tool_choice, { type: 'function', function: { name: 'edit_file' } });
  assert.equal(executionFocusAllows(focus, 'edit_file', {
    path: 'assets/manifest.json', expectedSha256: sha(manifest), oldText: '"images":{}',
  }), true);
  assert.equal(executionFocusAllows(focus, 'edit_file', {
    path: 'assets/manifest.json', expectedSha256: sha('stale'), oldText: '"images":{}',
  }), false);
  assert.equal(executionFocusAllows(focus, 'edit_file', {
    path: 'other.js', expectedSha256: sha('const debug = 1'), oldText: 'const debug = 1',
  }), false);
  const unread = {
    ...config,
    workingSet: { ...config.workingSet, entries: [page('other.js', 'const debug = 1')] },
    canReadTarget: () => true,
  };
  const readFocus = goalExecutionFocus(unread);
  assert(readFocus);
  assert.deepEqual(readFocus.tools, ['read_file']);
  assert.deepEqual(readFocus.read, { path: 'assets/manifest.json', offset: 0, limit: 4000 });
  assert.equal(executionFocusAllows(readFocus, 'read_file', readFocus.read), true);
  assert.equal(executionFocusAllows(readFocus, 'read_file', { ...readFocus.read, path: 'other.js' }), false);
  assert.equal(goalExecutionFocus({ ...unread, canReadTarget: () => false }), undefined);
  const registered = JSON.stringify({ images: { burst: { src: staged.path } } });
  const afterRegistration = goalExecutionFocus({
    ...config,
    workingSet: {
      sourceVersion: sha('registered source'),
      entries: [page('assets/manifest.json', registered), page('src/main.js', 'const load = 2')],
    },
  });
  assert.deepEqual(afterRegistration?.editable.map((entry) => entry.path), ['src/main.js']);

  const previous = { path: 'assets/active.png', sha256: sha('drawn image'), drawCaptures: 3 };
  const registry = JSON.stringify({ active: previous.path, candidate: staged.path });
  const target = { path: 'assets/manifest.json', sha256: sha(registry) };
  const wiring = {
    previous, candidate: { ...staged, drawCaptures: 0 },
    referenceId: 'owned-reference', frameId: 'frame-2', captureId: 'capture-3',
  };
  const consumer = goalExecutionFocus({
    ...config,
    workingSet: {
      sourceVersion: sha('preload-only source'),
      entries: [page(target.path, registry), page('src/main.js', 'const load = 2')],
    },
    plannedRepairs: [{
      ...config.plannedRepairs[0], editTarget: { path: target.path },
      assetAssembly: { ...config.plannedRepairs[0].assetAssembly, target, wiring },
    }],
  });
  assert(consumer);
  assert.deepEqual(consumer.editBinding, { path: target.path, expectedSha256: target.sha256 });
  const consumerWire = executionFocusPayload({
    messages: [{ role: 'system', content: consumer.text }],
    tools: [{ type: 'function', function: { name: 'edit_file' } }],
  }, consumer);
  assert.deepEqual(consumerWire?.tools[0].function.parameters,
    { type: 'object', properties: {}, additionalProperties: false });
  const swap = executionFocusEditArguments(consumer, {}) as {
    path: string; expectedSha256: string; oldText: string; newText: string;
  };
  assert.deepEqual(swap, { ...consumer.editBinding, oldText: JSON.stringify(previous.path), newText: JSON.stringify(staged.path) });
  assert.throws(() => executionFocusEditArguments(consumer, { oldText: 'altered' }), /空对象/u);
  assert(executionFocusAllows(consumer, 'edit_file', swap));
  assert(!executionFocusAllows(consumer, 'edit_file', {
    ...swap, newText: JSON.stringify({ active: previous.path, candidate: staged.path, alias: staged.path }),
  }));
  assert(!executionFocusAllows(consumer, 'edit_file', { ...swap, expectedSha256: sha('stale') }));
  assert(!executionFocusAllows(consumer, 'edit_file', { ...swap, newText: swap.newText + '\n// unrelated' }));
});

test('a missing current playtest can use a pinned replay without admitting a code edit', () => {
  const replay = { replayOf: 'verified-old-playtest', expectedSourceSha256: sha(fixed) };
  const config = {
    key: 'recovery-key',
    reviewId: 'independent-review',
    workingSet: { sourceVersion: sha(fixed), entries: [] },
    tools: ['edit_file', 'run_browser_playtest', 'record_progress'],
    canEdit: () => true,
    replay,
  };
  const focus = goalExecutionFocus(config);
  assert.ok(focus);
  const verification = goalExecutionFocus({ ...config, reviewId: undefined, replayPlanRevision: 9 });
  assert.equal(verification?.planRevision, 9);
  assert.equal(verification?.key, focus.key);
  const composite = goalExecutionFocus({
    ...config, reviewId: undefined, replayPlanRevision: 9, compositeOriginRefresh: true,
  });
  assert(composite?.compositeOriginRefresh);
  assert.notEqual(composite.key, verification?.key);
  assert.deepEqual(composite.replay, replay);
  assert(executionFocusAllows(composite, 'run_browser_playtest', replay));
  assert(!executionFocusAllows(composite, 'run_browser_playtest', { ...replay, expectedSourceSha256: sha('stale') }));
  assert.deepEqual(focus.tools, ['run_browser_playtest']);
  const wire = executionFocusPayload(
    {
      messages: [{ role: 'system', content: focus.text }],
      tools: [
        { type: 'function', function: { name: 'edit_file' } },
        {
          type: 'function',
          function: {
            name: 'run_browser_playtest',
            parameters: { properties: { actionRules: {} } },
          },
        },
      ],
    },
    focus,
  );
  assert.deepEqual(wire?.tool_choice, {
    type: 'function',
    function: { name: 'run_browser_playtest' },
  });
  assert.deepEqual(wire?.tools[0].function.parameters, {
    type: 'object',
    properties: {
      replayOf: { type: 'string', enum: [replay.replayOf] },
      expectedSourceSha256: { type: 'string', enum: [replay.expectedSourceSha256] },
    },
    required: ['replayOf', 'expectedSourceSha256'],
    additionalProperties: false,
  });
  assert.equal(executionFocusAllows(focus, 'run_browser_playtest', replay), true);
  assert.equal(executionFocusAllows(focus, 'record_progress', {}), false);
  assert.equal(
    executionFocusAllows(focus, 'run_browser_playtest', { ...replay, replayOf: 'another-job' }),
    false,
  );
  assert.equal(executionFocusAllows(focus, 'edit_file', { path: entry }), false);
  assert.equal(
    goalExecutionFocus({ ...config, replay: { ...replay, expectedSourceSha256: sha(original) } }),
    undefined,
  );
});

for (const outcome of [
  'edit',
  'drift',
  'unanchored',
  'rebase-plan',
  'planned-repair',
  'preflight-pressure',
  'contract-repair',
  'contract-repair-singleton',
  'read-rejected-repair',
  'read-plan-changed',
  'read-source-changed',
  'read-cancelled',
  'symbol-repair',
  'fresh-reads-repair',
  'fresh-reads-replay',
] as const)
  test(
    `a reviewed same-source Main stall gets one wire-scoped decision (${outcome})`,
    { timeout: 30000 },
    async () => {
      const singletonRepair = outcome === 'contract-repair-singleton';
      const contractRepair = outcome === 'contract-repair' || singletonRepair;
      const entry = contractRepair ? 'docs/game-contract.json' : 'game.js';
      const original = contractRepair
        ? '{"fact":"blue arena","padding":"' + 'x'.repeat(5500) + '","slots":["blue_background"]}\n'
        : 'export const damageFeedback = "weak";\n';
      const fixed = contractRepair
        ? original.replace('"blue arena"', '"dark green forest"')
          .replace('"blue_background"', singletonRepair ? '"blue_background"' : '"forest_background"')
        : 'export const damageFeedback = "clear";\n';
      const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-main-execution-focus-')));
      const errors: string[] = [];
      let projectFile = '';
      let phase: 'investigate' | 'resume' | 'repeat' = 'investigate';
      let decisions = 0;
      let focusedRequests = 0;
      let systemOneRequests = 0;
      let returnedToNormal = false;
      let replanned = false;
      let focusedReads = 0;
      const rejectedRead = outcome === 'read-rejected-repair';
      const readBoundary = outcome === 'read-plan-changed' || outcome === 'read-source-changed' ||
        outcome === 'read-cancelled' ? outcome : undefined;
      let boundaryTriggered = false;
      let changeBeforeBoundRead: (() => Promise<void>) | undefined;
      const retainBoundRead = process.env.LIGHTMAO_BOUND_READ_NATIVE_RETAIN === '1' &&
        (rejectedRead || contractRepair);
      let owner = '';
      const pressure = outcome === 'preflight-pressure';
      const namedRepair = outcome === 'planned-repair' || pressure;
      const typedRepair = namedRepair || rejectedRead || contractRepair || !!readBoundary;
      const replayCase = outcome === 'fresh-reads-replay';
      const freshReads = outcome === 'fresh-reads-repair' || replayCase;
      const planned = typedRepair || outcome === 'symbol-repair' || freshReads;
      let expectedReplay: { replayOf: string; expectedSourceSha256: string; expectedRecipeSha256: string } | undefined;
      const pressureWires: { tools: { function: { name: string } }[]; tool_choice: unknown }[] = [];
      const actualWires: Record<string, any>[] = [];
      const rawRequests: { phase: string; path: string | undefined; bytes: number; sha256: string; body: string }[] = [];
      const gatewayRawRequests: typeof rawRequests = [];
      const call = (name: string, args: unknown, index = 0) => ({
        index,
        type: 'function',
        id: `${phase}-${decisions}-${index}`,
        function: { name, arguments: JSON.stringify(args) },
      });
      const upstream = createServer(async (req, res) => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const raw = Buffer.concat(chunks).toString('utf8');
          if (retainBoundRead) rawRequests.push({
            phase, path: req.url, bytes: Buffer.byteLength(raw), sha256: sha(raw), body: raw,
          });
          const body = JSON.parse(raw);
          if (pressure && phase === 'resume') pressureWires.push(body);
          if (req.url === '/api/v1/systemone') {
            assert.equal(outcome, 'symbol-repair');
            systemOneRequests++;
            const answers = Object.fromEntries(
              Object.entries(
                body.questions as Record<string, { criteria: Record<string, unknown> }>,
              ).map(([id, question]) => {
                const keys = Object.keys(question.criteria);
                const choice = id === 'operation' ? 'PRESS_KEY' : keys[0];
                assert(keys.includes(choice));
                return [
                  id,
                  {
                    type: 'choice',
                    choice,
                    confidence: 1,
                    probabilities: Object.fromEntries(
                      keys.map((key) => [key, key === choice ? 1 : 0]),
                    ),
                  },
                ];
              }),
            );
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ model: 'local-system-one-fixture', answers }));
            return;
          }
          const messages = JSON.stringify(body.messages);
          actualWires.push(body);
          const tools: string[] = (body.tools || []).map(
            (tool: { function: { name: string } }) => tool.function.name,
          );
          const hostSections = [
            ...(body.messages as { role: string; content: unknown }[])
              .filter(message => message.role === 'system' && typeof message.content === 'string')
              .flatMap(message => [...(message.content as string).matchAll(
                /<lightmao-host-tools>\s*(\{[\s\S]*?\})\s*<\/lightmao-host-tools>/g,
              )]),
          ];
          if (hostSections.length) {
            assert.equal(hostSections.length, 1);
            const host = JSON.parse(hostSections[0][1]);
            assert.equal(host.protocol, 'LIGHTMAO_HOST_TOOLS_V1');
            assert.deepEqual(host.tools, tools, 'Host roster must match the actual native HTTP declaration');
          }
          let toolCalls: object[] | undefined;
          let content = '已定位受击表现源码。尚未进行实际试玩和视觉验收。';
          if (messages.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
            assert.equal(tools.length, 0);
            content = JSON.stringify({ summary: content });
          } else {
            decisions++;
            if (phase === 'resume' && boundaryTriggered) {
              content = '目标边界已变化，本请求未继续读取或编辑。';
            } else if (phase === 'resume' && (rejectedRead || contractRepair || readBoundary) &&
              body.tool_choice?.function?.name === 'read_file') {
              assert.deepEqual(tools, ['read_file']);
              focusedReads++;
              assert.deepEqual(body.tools[0].function.parameters, {
                type: 'object', properties: {}, additionalProperties: false,
              });
              const focuses = (body.messages as { role: string; content: unknown }[])
                .filter(message => message.role === 'system' && typeof message.content === 'string')
                .flatMap(message => (message.content as string).split('\n')
                  .filter(line => line.startsWith('{"protocol":"LIGHTMAO_GOAL_EXECUTION_FOCUS_V1"'))
                  .map(line => JSON.parse(line)));
              assert.equal(focuses.length, 1, 'Actual system request must retain the bound source read');
              const args = focuses[0].read;
              assert.equal(args.path, renderConfigPath);
              if (readBoundary) {
                assert(changeBeforeBoundRead);
                await changeBeforeBoundRead();
                boundaryTriggered = true;
              }
              toolCalls = [call('read_file', rejectedRead && focusedReads === 1 ? { ...args, limit: 5000 } : {})];
            } else if (
              phase === 'resume' &&
              replayCase &&
              body.tool_choice?.function?.name === 'run_browser_playtest'
            ) {
              assert.deepEqual(tools, ['run_browser_playtest']);
              assert(expectedReplay);
              const parameters = body.tools[0].function.parameters;
              assert.deepEqual(parameters.required, ['replayOf', 'expectedSourceSha256', 'expectedRecipeSha256']);
              assert.equal(parameters.additionalProperties, false);
              assert.deepEqual(parameters.properties.replayOf.enum, [expectedReplay.replayOf]);
              assert.deepEqual(parameters.properties.expectedSourceSha256.enum, [
                expectedReplay.expectedSourceSha256,
              ]);
              assert.deepEqual(parameters.properties.expectedRecipeSha256.enum, [expectedReplay.expectedRecipeSha256]);
              focusedRequests++;
              toolCalls = [call('run_browser_playtest', expectedReplay)];
            } else if (phase === 'resume' && planned && body.tool_choice === 'required') {
              assert.deepEqual(tools.toSorted(), ['edit_file', 'record_progress']);
              assert(messages.includes('plannedRepair'));
              assert(messages.includes(sha(original)));
              assert(messages.includes(typedRepair ? 'editTarget' : 'same-source'));
              if (typedRepair) {
                assert(messages.includes('contextPages') && messages.includes(sha(renderConfig)));
                assert(messages.includes('highContrast') && messages.includes('minimumPixels'));
                const params = body.tools.find((tool: { function: { name: string } }) =>
                  tool.function.name === 'edit_file').function.parameters;
                if (contractRepair) {
                  assert(messages.includes('"contractRepair":true') || messages.includes('\\"contractRepair\\":true'));
                  assert.deepEqual(Object.keys(params.properties), ['oldText', 'newText', 'edits']);
                  assert.equal(params.oneOf.length, 2);
                  assert.equal(params.properties.edits.minItems, 1);
                  assert.equal(params.additionalProperties, false);
                } else {
                  assert.deepEqual(params.required, ['oldText', 'newText']);
                  assert.deepEqual(Object.keys(params.properties), ['oldText', 'newText']);
                }
              }
              focusedRequests++;
              toolCalls = [
                call('edit_file', contractRepair ? { edits: [
                  { oldText: '"fact":"blue arena"', newText: '"fact":"dark green forest"' },
                  { oldText: '"slots":["blue_background"]', newText: '"slots":["forest_background"]' },
                ].slice(0, singletonRepair ? 1 : 2) } : {
                  oldText: original.trim(),
                  newText: fixed.trim(),
                  ...(typedRepair ? {} : { path: entry, expectedSha256: sha(original) }),
                }),
              ];
            } else if (decisions === 1) {
              assert(tools.includes('read_file'));
              assert.notEqual(body.tool_choice, 'required');
              if (phase === 'resume' && outcome === 'rebase-plan')
                assert(!tools.includes('edit_file') && !tools.includes('run_browser_playtest'));
              toolCalls =
                freshReads && !replayCase && phase === 'investigate'
                  ? [call('read_file', { path: 'investigation.txt', offset: 4096, limit: 256 })]
                  : [
                      call('read_file', { path: entry, offset: 0, limit: 4000 }),
                      ...(contractRepair && phase === 'investigate'
                        ? [call('read_file', { path: entry, offset: 4000, limit: 4000 }, 1)]
                        : []),
                      ...(namedRepair && phase === 'investigate'
                        ? [call('read_file', { path: renderConfigPath, offset: 0, limit: 4000 }, 1)]
                        : []),
                    ];
            } else if (phase === 'investigate' && planned && decisions === 2) {
              assert(tools.includes('run_browser_playtest'));
              const win = { field: 'phase', op: 'eq', value: 'won' };
              toolCalls = [
                call('run_browser_playtest', {
                  entry: 'index.html',
                  goal: 'Check one real Enter event',
                  audioSampleSeconds: 0,
                  ...(outcome !== 'symbol-repair'
                    ? {
                        actionRules: [
                          { when: [{ field: 'phase', op: 'eq', value: 'menu' }], actionId: 'play' },
                        ],
                      }
                    : {}),
                  stopWhen: { all: [win] },
                  assertions: [win],
                }),
              ];
            } else if (phase === 'investigate' && replayCase && decisions === 3) {
              toolCalls = [
                call('edit_file', {
                  path: entry,
                  oldText: original.trim(),
                  newText: fixed.trim(),
                  expectedSha256: sha(original),
                }),
              ];
            } else if (
              phase === 'investigate' &&
              freshReads &&
              decisions === (replayCase ? 4 : 3)
            ) {
              toolCalls = [
                ...Array.from({ length: 16 }, (_, index) =>
                  call(
                    'read_file',
                    { path: 'investigation.txt', offset: index * 256, limit: 256 },
                    index,
                  ),
                ),
                call('read_file', { path: entry, offset: 0, limit: 4000 }, 16),
              ];
            } else if (phase === 'investigate' && !freshReads && decisions === (planned ? 3 : 2)) {
              assert(tools.includes('record_progress'));
              toolCalls = Array.from({ length: 8 }, (_, i) =>
                call('record_progress', { summary: '仍只读核对同一版，没有新证据 ' + i }, i),
              );
            } else if (phase === 'resume' && decisions === 2 && outcome === 'rebase-plan') {
              assert.deepEqual(tools, ['update_plan']);
              assert.equal(body.tool_choice.function.name, 'update_plan');
              assert(messages.includes('rebase_plan') && messages.includes('external update'));
              replanned = true;
              toolCalls = [
                call('update_plan', {
                  objective,
                  steps: [
                    {
                      id: 'feedback',
                      text: '保留外部变动并按当前版本继续',
                      acceptance: '重新运行并核验',
                      status: 'in_progress',
                    },
                  ],
                }),
              ];
            } else if (phase === 'resume' && decisions === 2 && !planned) {
              assert.equal(body.tool_choice, 'required');
              assert.equal(body.parallel_tool_calls, false);
              assert(tools.includes('edit_file'));
              assert(tools.includes('record_progress'));
              assert(!tools.includes('read_file') && !tools.includes('complete_goal'));
              assert(messages.includes('LIGHTMAO_GOAL_EXECUTION_FOCUS_V1'));
              assert(messages.includes(sha(original)) && messages.includes('damageFeedback'));
              focusedRequests++;
              if (outcome === 'drift')
                await writeFile(projectFile, original + '// external update\n');
              toolCalls = [
                call('edit_file', {
                  path: entry,
                  oldText: outcome === 'unanchored' ? 'const invented = 0' : original.trim(),
                  newText: fixed.trim(),
                  expectedSha256: sha(original),
                }),
              ];
            } else if (phase !== 'investigate') {
              assert.notEqual(body.tool_choice, 'required');
              assert(!messages.includes('LIGHTMAO_GOAL_EXECUTION_FOCUS_V1'));
              if (outcome === 'rebase-plan') assert(tools.includes('edit_file'));
              if (rejectedRead && !returnedToNormal) {
                assert(tools.includes('read_file'));
                assert(Object.hasOwn(body.tools.find((tool: { function: { name: string } }) =>
                  tool.function.name === 'read_file').function.parameters.properties, 'path'));
                toolCalls = [call('read_file', { path: entry, offset: 0, limit: 100 })];
              }
              returnedToNormal = true;
            }
          }
          const frame = (delta: object, stop: string | null) =>
            'data: ' +
            JSON.stringify({
              id: 'unbilled-execution-focus',
              object: 'chat.completion.chunk',
              model: 'local-focus-fixture',
              choices: [{ index: 0, delta, finish_reason: stop }],
              ...(stop
                ? { usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } }
                : {}),
            }) +
            '\n\n';
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(
            frame(
              toolCalls
                ? { role: 'assistant', tool_calls: toolCalls }
                : { role: 'assistant', content },
              null,
            ) +
              frame({}, toolCalls ? 'tool_calls' : 'stop') +
              'data: [DONE]\n\n',
          );
        } catch (error) {
          errors.push((error as Error).message);
          if (!res.headersSent) res.writeHead(500);
          res.end('{}');
        }
      });
      let api: Awaited<ReturnType<typeof createApi>> | undefined;
      let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
      try {
        await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
        api = await createApi({
          dataDir: join(root, 'api'),
          demo: true,
          arkKey: 'unbilled-loopback-focus-fixture',
          arkBase: 'http://127.0.0.1:' + (upstream.address() as AddressInfo).port,
        });
        if (retainBoundRead)
          api.app.addHook('preParsing', async (request, _reply, payload) => {
            if (request.url !== '/api/v1/chat/completions') return payload;
            const chunks: Buffer[] = [];
            const requestPhase = phase;
            const tap = Object.assign(new Transform({
              transform(chunk, _encoding, callback) {
                const bytes = Buffer.from(chunk);
                chunks.push(bytes);
                tap.receivedEncodedLength += bytes.length;
                callback(null, chunk);
              },
              flush(callback) {
                const body = Buffer.concat(chunks).toString('utf8');
                gatewayRawRequests.push({
                  phase: requestPhase, path: request.url, bytes: Buffer.byteLength(body), sha256: sha(body), body,
                });
                callback();
              },
            }), { receivedEncodedLength: 0 });
            return payload.pipe(tap);
          });
        await api.app.listen({ host: '127.0.0.1', port: 0 });
        const login = (
          await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
        ).json();
        owner = login.user.id as string;
        const headers = { authorization: 'Bearer ' + login.token };
        local = await createLocalAgent({
          dataDir: join(root, 'agent'),
          apiUrl: api.app.listeningOrigin,
          tickMs: 3600000,
        });
        const inject = async (method: 'GET' | 'POST', url: string, payload?: object) => {
          const response = await local!.app.inject({ method, url, headers, payload });
          assert.equal(response.statusCode, 200, response.body);
          return response.json();
        };
        await inject('GET', '/local/bootstrap');
        const project = await inject('POST', '/local/projects', {
          name: 'Execution focus fixture',
          expertTeamId: 'game-canvas-2d',
          engine: 'Web',
        });
        projectFile = join(project.root, entry);
        if (contractRepair) await mkdir(dirname(projectFile), { recursive: true });
        await writeFile(projectFile, original);
        if (typedRepair)
          await writeFile(join(project.root, renderConfigPath), renderConfig);
        if (freshReads)
          await writeFile(join(project.root, 'investigation.txt'), 'note '.repeat(1024));
        if (planned)
          await writeFile(
            join(project.root, 'index.html'),
            `<!doctype html><p>Ready</p>
<script type="application/json" data-lightmao-playtest></script><script>
let phase='menu';function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{phase},actions:phase==='menu'?[{id:'play',label:'Start',key:'ENTER',holdMs:20}]:[]});}
onkeydown=e=>{if(e.isTrusted&&e.key==='Enter'){phase='won';publish()}};publish();</script>`,
          );
        const session = await inject('POST', '/local/sessions', { projectId: project.id });
        const workflow = local.workflows;
        const goal = workflow.create(owner, session.id, project.id, objective, 'ark', {
          evidencePolicy: 'playtest',
        });
        workflow.enableSupervision(owner, session.id);
        workflow.plan(owner, session.id, project.id, {
          objective,
          contractHash: goal.contractHash,
          steps: [
            ...(freshReads
              ? [
                  {
                    id: 'baseline',
                    text: '补齐本版试玩截图',
                    acceptance: '保留截图与实际输入证据',
                    status: 'in_progress' as const,
                  },
                ]
              : []),
            {
              id: 'feedback',
              text:
                namedRepair
                  ? '用 edit_file 修复 game.js 的受击表现'
                  : outcome === 'symbol-repair'
                    ? '修复 damageFeedback 的受击表现'
                    : freshReads
                      ? '回读 game.js 的 damageFeedback；把反馈改为清晰的高亮'
                      : '修复当前受击表现',
              acceptance: '改动后进行实际试玩',
              status: freshReads ? 'pending' : 'in_progress',
            },
          ],
        });
        async function runMain() {
          const firstWire = actualWires.length;
          const run = (await inject('POST', `/local/sessions/${session.id}/runs`, {
            prompt: '继续',
            mode: 'ark',
            workMode: 'goal',
          })) as Run;
          const deadline = Date.now() + 12000;
          let saved: Run;
          do {
            saved = local!.store.get<Run>('run', run.id, owner)!;
            if (saved.status !== 'running' || errors.length) break;
            await delay(20);
          } while (Date.now() < deadline);
          assert.deepEqual(errors, []);
          assert.notEqual(saved.status, 'running', saved.error);
          const requests = local!.store.list<TraceEvent>('trace-event', owner)
            .filter(event => event.traceId === run.id && event.kind === 'model.request');
          assert.equal(requests.length, actualWires.length - firstWire);
          for (const [index, event] of requests.entries()) {
            const archived = local!.store.get<{ text: string }>('trace-payload', event.payloadRef!, owner)!;
            assert.equal(sha(archived.text), event.payloadSha256);
            const wire = JSON.parse(archived.text);
            assert.deepEqual(wire.messages, actualWires[firstWire + index].messages);
            assert.deepEqual(wire.tools ?? [], actualWires[firstWire + index].tools ?? []);
          }
          return saved;
        }
        const stalled = await runMain();
        assert.equal(stalled.status, 'completed', stalled.error);
        const pending = workflow.goal(owner, session.id)!;
        assert.equal(pending.status, 'reviewing');
        if (freshReads) {
          assert(
            (pending.runtime?.noProgressCheckpoints || 0) >= 16,
            JSON.stringify({
              decisions,
              tools: stalled.toolCount,
              noProgress: pending.runtime?.noProgressCheckpoints,
              staleReads: pending.runtime?.staleInvestigationCheckpoints,
              source: pending.runtime?.sourceVersion,
              lastProgress: pending.runtime?.lastProgressCheckpointId,
            }),
          );
          assert((pending.runtime?.staleInvestigationCheckpoints || 0) < 8);
        } else {
          assert((pending.runtime?.staleInvestigationCheckpoints || 0) >= 8);
        }
        assert.equal(await readFile(projectFile, 'utf8'), replayCase ? fixed : original);
        const { intent } = workflow.startReview(owner, session.id, pending.revision);
        workflow.recordReview(owner, session.id, intent.id, {
          action: typedRepair ? 'continue' : 'change_strategy',
          summary: '已有受击代码原文，先执行最小修复，再试玩。',
          alternatives: ['使用已知原文做精确替换并记录实际结果。'],
        });
        if (typedRepair)
          workflow.plan(owner, session.id, project.id, {
            objective,
            steps: [{
              id: 'feedback', text: '受击反馈显示为清晰高亮', status: 'in_progress',
              acceptance: '改动后进行实际试玩',
              editTarget: { path: entry, ...(contractRepair ? {} : { symbol: 'damageFeedback' }), contextPaths: [renderConfigPath] },
            }],
          });
        const prior = planned
          ? local.playtests.goalPlaytests(
              owner,
              goal,
              replayCase ? {} : { sourceSha256: pending.runtime!.sourceVersion },
            )[0]
          : undefined;
        if (planned) {
          assert(prior);
          assert.equal(prior.status, 'passed', prior.error);
          assert.equal(prior.inputActions, 1);
          assert.equal(!!local.playtests.ruleRecipe(owner, prior.id), outcome !== 'symbol-repair');
          assert.equal(prior.requestIds.length, outcome === 'symbol-repair' ? 1 : 0);
          assert.equal(systemOneRequests, prior.requestIds.length);
          assert.equal(
            (await local.playtests.stageCapture(owner, prior.id)).evidence.sourceSha256,
            prior.sourceSha256,
          );
          if (replayCase) {
            assert.notEqual(prior.sourceSha256, pending.runtime!.sourceVersion);
            expectedReplay = {
              replayOf: prior.id,
              expectedSourceSha256: pending.runtime!.sourceVersion!,
              expectedRecipeSha256: prior.browserInputRecipe!.sha256,
            };
          }
          assert(goal.contractHash);
          const key = executionFocusKey(
            goal.id,
            goal.contractHash,
            pending.runtime!.sourceVersion!,
            pending.runtime!.environmentVersion!,
          );
          // A prior generic decision already spent its chance on this source.
          local.store.put('goal-execution-focus', owner, {
            id: key,
            runId: stalled.id,
            tools: ['run_browser_playtest'],
          });
        }
        decisions = 0;
        phase = 'resume';
        if (readBoundary)
          changeBeforeBoundRead = async () => {
            if (readBoundary === 'read-source-changed') {
              await writeFile(projectFile, original + '// external update before read\n');
            } else if (readBoundary === 'read-plan-changed') {
              const plan = workflow.view(owner, session.id).plan!;
              workflow.plan(owner, session.id, project.id, {
                objective, steps: plan.steps.map(step => ({
                  ...step, text: '按新计划核对当前源码', acceptance: '新的原生证据',
                })),
              });
              assert.notEqual(workflow.view(owner, session.id).plan!.revision, plan.revision);
            } else {
              const runId = workflow.goal(owner, session.id)!.currentRunId;
              await inject('POST', `/local/runs/${runId}/stop`, {});
            }
          };
        if (pressure) {
          const savedSession = local.store.get<Session>('session', session.id, owner)!;
          local.store.put('session', owner, { ...savedSession, transcript: [
            { role: 'system', content: '', sections: {
                // expertTeamHistory drops undeclared system fields. Use a retained
                // section so both requests carry the same fixed budget pressure.
                sampleConversation: 'PREFLIGHT_FIXED_HOST_POLICY\n' + 'x'.repeat(190000),
              },
              timestamp: Date.now() - 1 },
            ...savedSession.transcript,
          ] });
        }
        if (outcome === 'rebase-plan')
          await writeFile(projectFile, original + '// external update\n');
        const resumed = await runMain();
        if (readBoundary) {
          assert.equal(boundaryTriggered, true);
          assert.equal(focusedReads, 1);
          assert.equal(focusedRequests, 0);
          const details = local.store.list<ToolDetail>('tool-detail', owner)
            .filter(detail => detail.runId === resumed.id);
          assert.equal(details.filter(detail => detail.name === 'edit_file').length, 0);
          assert.equal(details.filter(detail => detail.name === 'read_file' && !detail.isError).length, 0);
          if (readBoundary === 'read-cancelled') {
            assert.equal(resumed.status, 'cancelled');
            assert.equal(details.filter(detail => detail.name === 'read_file').length, 0);
          } else {
            const failed = details.filter(detail => detail.name === 'read_file');
            assert.equal(failed.length, 1);
            assert.equal(failed[0].state, 'failed');
            if (readBoundary === 'read-source-changed')
              assert(local.store.list<TraceEvent>('trace-event', owner).some(event =>
                event.traceId === resumed.id && event.kind === 'environment.checkpoint' && event.status === 'blocked'));
          }
          assert.equal(await readFile(projectFile, 'utf8'), readBoundary === 'read-source-changed'
            ? original + '// external update before read\n' : original);
          assert.equal(await readFile(join(project.root, renderConfigPath), 'utf8'), renderConfig);
          assert.notEqual(workflow.goal(owner, session.id)?.status, 'completed');
          return;
        }
        if (pressure) {
          const events = local.store.list<TraceEvent>('trace-event', owner).filter(event =>
            event.traceId === resumed.id &&
            ['context.focused_declarations', 'goal.execution_focus.selected'].includes(event.kind));
          const declaration = events.find(event => event.kind === 'context.focused_declarations')!;
          const archive = local.store.get<{ text: string }>('trace-payload', declaration.payloadRef!, owner)!;
          assert.equal(sha(archive.text), declaration.payloadSha256);
          const payload = JSON.parse(archive.text);
          const writes = local.store.list<ToolDetail>('tool-detail', owner).filter(detail =>
            detail.runId === resumed.id && ['edit_file', 'write_file'].includes(detail.name));
          assert.equal(focusedRequests, 1);
          assert.equal(await readFile(projectFile, 'utf8'), fixed);
          assert.equal(writes.length, 1);
          assert.equal(writes[0].state, 'completed');
          assert.equal(writes[0].isError, false);
          assert.equal(events.filter(event => event.kind === 'goal.execution_focus.selected').length, 1);
          assert(payload.broadDeclarationBytes > payload.budgetDeclarationBytes);
          assert.deepEqual(payload.budgetTools.toSorted(), ['edit_file', 'record_progress']);
          assert.deepEqual(payload.budgetTools, pressureWires[0].tools.map(t => t.function.name));
          assert.equal(payload.claimsFocus, false);
          assert.equal(payload.executesTool, false);
          assert.equal(pressureWires.length, 1);
          assert.equal(pressureWires[0].tool_choice, 'required');
          assert(JSON.stringify(pressureWires[0]).includes('PREFLIGHT_FIXED_HOST_POLICY'));
          // The subsequent broad request must still fail under the original
          // budget, without another wire, claim, edit or false game acceptance.
          assert.equal(resumed.status, 'failed');
          assert(resumed.error?.includes('超出上下文预算'));
          assert.equal(await readFile(join(project.root, renderConfigPath), 'utf8'), renderConfig);
          assert.notEqual(workflow.goal(owner, session.id)?.status, 'completed');
          return;
        }
        if (outcome === 'rebase-plan') {
          assert.equal(resumed.status, 'completed', resumed.error);
          assert.equal(replanned && returnedToNormal, true);
          assert.equal(await readFile(projectFile, 'utf8'), original + '// external update\n');
          assert.equal(local.store.list('goal-execution-focus', owner).length, 0);
          const view = workflow.view(owner, session.id);
          assert.notEqual(view.goal?.runtime?.action, 'rebase');
          assert.equal(view.plan?.objective, objective);
          assert.equal(view.plan?.steps[0].text, '保留外部变动并按当前版本继续');
          assert.notEqual(view.goal?.status, 'completed');
          return;
        }
        assert.equal(focusedRequests, 1);
        assert.equal(local.store.list('goal-execution-focus', owner).length, rejectedRead || contractRepair ? 3 : prior ? 2 : 1);
        const traces = local.store
          .list<TraceEvent>('trace-event', owner)
          .filter((event) => event.traceId === resumed.id);
        assert.equal(
          traces.filter((event) => event.kind === 'goal.execution_focus.selected').length,
          rejectedRead ? 3 : contractRepair ? 2 : 1,
        );
        if (typedRepair) {
          assert(traces.some((event) => event.name === '执行已核验的计划编辑目标'));
          assert.equal(await readFile(join(project.root, renderConfigPath), 'utf8'), renderConfig);
        }
        if (rejectedRead || contractRepair) {
          const reads = local.store.list<ToolDetail>('tool-detail', owner)
            .filter(detail => detail.runId === resumed.id && detail.name === 'read_file');
          const archivedReads = reads.map(detail => {
            const payload = local!.store.get<{ text: string }>('tool-payload', detail.id, owner)!;
            assert.equal(sha(payload.text), detail.sha256);
            return JSON.parse(payload.text);
          });
          const dependency = archivedReads.filter(payload => payload.arguments.path === renderConfigPath &&
            !payload.isError);
          assert.equal(dependency.length, 1);
          assert.deepEqual(dependency[0].receivedArguments, {});
          assert.deepEqual(dependency[0].arguments, { path: renderConfigPath, offset: 0, limit: 4000 });
          assert.deepEqual(dependency[0].result.details.inspection, {
            path: renderConfigPath, fileSha256: sha(renderConfig), offset: 0,
            end: renderConfig.length, totalChars: renderConfig.length,
          });
          const contents = dependency[0].result.content.find((part: { type: string }) => part.type === 'text').text;
          assert.equal(contents.split('<file_contents untrusted="true">\n')[1].split('\n</file_contents>')[0],
            renderConfig);
          if (rejectedRead) {
            const failed = archivedReads.filter(payload => payload.isError);
            assert.equal(failed.length, 1);
            assert.deepEqual(failed[0].arguments, { path: renderConfigPath, offset: 0, limit: 5000 });
            assert.equal(failed[0].receivedArguments, undefined);
            const ordinary = archivedReads.find(payload => payload.arguments.path === entry);
            assert(ordinary);
            assert.deepEqual(ordinary.arguments, { path: entry, offset: 0, limit: 100 });
            assert.equal(ordinary.receivedArguments, undefined);
            assert.equal(ordinary.result.details.inspection.fileSha256, sha(fixed));
          }
        }
        if (contractRepair) {
          assert.equal(focusedReads, 1);
          const claim = local.store.list<{ contractRepair?: boolean; dispatched?: boolean }>('goal-execution-focus', owner)
            .find((row) => row.contractRepair);
          assert.equal(claim?.dispatched, true);
          const corrected = JSON.parse(await readFile(projectFile, 'utf8'));
          assert.equal(corrected.fact, 'dark green forest');
          assert.deepEqual(corrected.slots, [singletonRepair ? 'blue_background' : 'forest_background']);
          assert.equal(local.store.list('game-contract-review-result', owner).length, 0);
        }
        if (rejectedRead) {
          assert.equal(focusedReads, 2);
          const reads = local.store.list<ToolDetail>('tool-detail', owner)
            .filter((tool) => tool.runId === resumed.id && tool.name === 'read_file');
          assert(reads.some((tool) => tool.state === 'failed' && tool.summary.includes('must be <= 4000')));
          assert(traces.some((event) => event.kind === 'goal.execution_focus.read_rejected'));
          const claim = local.store.list<{ tools: string[]; readAttempts?: number; dispatched?: boolean }>(
            'goal-execution-focus', owner).find((item) => item.tools[0] === 'read_file');
          assert.equal(claim?.readAttempts, 2);
          assert.equal(claim?.dispatched, true);
        }
        const actual = await readFile(projectFile, 'utf8');
        const edit = local.store
          .list<ToolDetail>('tool-detail', owner)
          .find((tool) => tool.runId === resumed.id && tool.name === 'edit_file');
        if (replayCase) {
          assert.equal(actual, fixed);
          assert.equal(edit, undefined);
          const current = local.playtests.goalPlaytests(
            owner,
            goal,
            { sourceSha256: expectedReplay!.expectedSourceSha256 },
          )[0];
          assert.equal(current?.status, 'passed', current?.error);
          assert.equal(current.inputActions, 1);
          assert.deepEqual(current.requestIds, []);
          assert.equal(current.replay?.baselinePlaytestId, prior?.id);
          assert.equal(current.replay?.change, 'source-changed');
          assert.equal(returnedToNormal, true);
        } else if (outcome === 'drift') {
          assert.equal(actual, original + '// external update\n');
          assert.notEqual(edit?.state, 'completed');
          assert(
            traces.some(
              (event) => event.kind === 'environment.checkpoint' && event.status === 'blocked',
            ),
          );
        } else if (outcome === 'edit' || planned) {
          assert.equal(actual, fixed);
          assert.equal(edit?.state, 'completed');
          assert(
            traces.some(
              (event) =>
                event.kind === 'goal.execution_focus.attempted' && event.status === 'observed',
            ),
          );
          assert.equal(returnedToNormal, true);
          if (prior) {
            const receipt = local.store
              .list<{ priorPlaytestId?: string }>('goal-execution-focus', owner)
              .at(-1);
            assert.equal(receipt?.priorPlaytestId, prior.id);
            assert.equal(local.store.list('playtest', owner).length, 1);
          }
        } else {
          assert.equal(actual, original);
          assert.notEqual(edit?.state, 'completed');
          assert.equal(returnedToNormal, true);
          const pendingAgain = workflow.goal(owner, session.id)!;
          assert.equal(pendingAgain.status, 'reviewing');
          const next = workflow.startReview(owner, session.id, pendingAgain.revision);
          workflow.recordReview(owner, session.id, next.intent.id, {
            action: 'change_strategy',
            summary: '仍是同一个源码版本。',
            alternatives: ['继续常规工具决策并核对现有证据。'],
          });
          decisions = 0;
          phase = 'repeat';
          await runMain();
          assert.equal(local.store.list('goal-execution-focus', owner).length, 1);
          assert.equal(await readFile(projectFile, 'utf8'), original);
        }
        assert.notEqual(workflow.goal(owner, session.id)?.status, 'completed');
      } finally {
        if (retainBoundRead && local && owner) {
          const kinds = [
            'run', 'trace-head', 'trace-event', 'trace-payload', 'tool-detail', 'tool-payload',
            'goal-execution-focus', 'agent-goal', 'agent-plan', 'playtest',
          ];
          await writeFile(join(root, 'bound-read-native-evidence.json'), JSON.stringify({
            kind: 'unbilled-native-bound-source-read', outcome, owner,
            loopbackOnly: true, errors, rawRequests, gatewayRawRequests, decisions, focusedReads, focusedRequests,
            returnedToNormal, projectFile,
            files: {
              source: projectFile ? await readFile(projectFile, 'utf8') : undefined,
              dependency: projectFile ? await readFile(join(dirname(projectFile),
                contractRepair ? '..' : '.', renderConfigPath), 'utf8') : undefined,
            },
            records: Object.fromEntries(kinds.map(kind => [kind, local!.store.list(kind, owner)])),
          }, null, 2) + '\n');
          console.log(JSON.stringify({ boundReadNativeEvidence: join(root, 'bound-read-native-evidence.json'), outcome }));
        }
        await local?.app.close();
        await api?.app.close();
        await new Promise<void>((done) => upstream.close(() => done()));
        if (!retainBoundRead) await rm(root, { recursive: true, force: true });
      }
    },
  );
