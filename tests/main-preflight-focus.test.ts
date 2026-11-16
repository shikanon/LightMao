import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import {
  mainPreflightTools, mainRequestFocusPayload, availableMainRequestFocus,
  type MainRequestFocusScope,
} from '../apps/agent/main-preflight-focus.ts';
import { executionFocusPayload, goalExecutionFocus } from '../apps/agent/goal-execution-focus.ts';
import {
  claimGameAssetHandoffFocus, hasGameAssetHandoffFocus, gameAssetHandoffPlanRevision,
  type GameAssetHandoffFocus,
} from '../apps/agent/game-asset-handoff-focus.ts';
import { finalModelRequestPayload } from '../apps/agent/model-request-budget.ts';
import { gatewayModel } from '../apps/agent/provider.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
function metadata(mode: 'metadata-verify' | 'metadata-merge' = 'metadata-verify'): GameAssetHandoffFocus {
  const taskId = 'task', tool = mode === 'metadata-verify' ? 'verify_subagent_result' : 'apply_subagent_changes';
  return { key: sha(mode), goalId: 'goal', contractHash: sha('contract'),
    sourceVersion: sha('source'), taskId, taskSha256: sha('task'),
    manifestPath: 'pack.json', manifestSha256: sha('pack'), text: 'HOST_FOCUS_' + mode,
    tools: [tool], mode, metadataTask: { taskId, tool }, merge: { playtestId: 'playtest', consumed: [] } };
}
function scope(): MainRequestFocusScope {
  return { runId: 'run', goal: { id: 'goal', status: 'active', currentRunId: 'run',
    contractHash: sha('contract'), sourceVersion: sha('source') },
    needsPlanRefresh: false, rebasePlanReady: false, failureNeedsPlanRefresh: false,
    dispositionWork: false, planRevision: 3, handoffClaimed: () => false, executionClaimed: () => false };
}
const tool = (name: string) => ({ name, description: 'Authorized ' + name,
  parameters: { type: 'object', properties: {
    oldText: { type: 'string' }, newText: { type: 'string' }, content: { type: 'string' },
    taskId: { type: 'string' }, sourcePath: { type: 'string' }, fps: { type: 'integer' },
  } } });
function messages(text: string, names: string[]): AgentMessage[] {
  return [
    { role: 'system', content: 'Canonical Goal and original user constraints',
      sections: { currentFocus: text }, toolsAdded: names.map(tool), timestamp: 1 },
    { role: 'user', content: 'Continue same original goal', timestamp: 2 },
  ];
}
function wire(input: AgentMessage[]) {
  return { messages: [{ role: 'system', content: getCurrentSystemPrompt(input) }],
    tools: getCurrentTools(input).map(t => ({ type: 'function', function: t })),
    tool_choice: 'auto', max_tokens: 128000 };
}
test('preflight metadata declarations exactly match final focused declarations without changing source or permission', () => {
  for (const mode of ['metadata-verify', 'metadata-merge'] as const) {
    const handoff = metadata(mode), input = messages(handoff.text, ['read_file', ...handoff.tools, 'write_file']);
    const before = structuredClone(input);
    const candidates = availableMainRequestFocus({ handoff }, scope());
    const payload = wire(input);
    const final = mainRequestFocusPayload(payload, candidates)!;
    const budgeted = mainPreflightTools(input, candidates);
    assert.deepEqual(budgeted, final.payload.tools.map(t => t.function));
    assert.deepEqual(budgeted.map(t => t.name), handoff.tools);
    assert.deepEqual(final.payload, executionFocusPayload(wire(input), handoff));
    assert.deepEqual(input, before);
    assert.equal(final.payload.messages, payload.messages);
    assert.equal(final.payload.max_tokens, 8192);
  }
});
test('stale Goal, source, run, plan refresh, disposition and consumed handoff retain full preflight budget', () => {
  const handoff = metadata(), input = messages(handoff.text, ['read_file', ...handoff.tools]);
  const original = scope();
  for (const changed of [
    { ...original, goal: undefined },
    { ...original, goal: { ...original.goal!, id: 'another' } },
    { ...original, goal: { ...original.goal!, status: 'interrupted' } },
    { ...original, goal: { ...original.goal!, currentRunId: 'other-run' } },
    { ...original, goal: { ...original.goal!, contractHash: sha('other') } },
    { ...original, goal: { ...original.goal!, sourceVersion: sha('other') } },
    { ...original, needsPlanRefresh: true },
    { ...original, dispositionWork: true },
    { ...original, handoffClaimed: () => true },
  ]) {
    const candidates = availableMainRequestFocus({ handoff }, changed);
    assert.equal(candidates.handoff, undefined);
    assert.deepEqual(mainPreflightTools(input, candidates), getCurrentTools(input));
    assert.equal(mainRequestFocusPayload(wire(input), candidates), undefined);
  }
});
test('missing anchor, removed capability and duplicate tool declaration cannot infer a focused tool', () => {
  const handoff = metadata(), names = ['read_file', ...handoff.tools];
  for (const input of [
    messages('Model-authored claim without host anchor', names),
    messages(handoff.text, ['read_file']),
    [...messages(handoff.text, names), { role: 'system' as const, content: '', timestamp: 3,
      toolsRemoved: [tool(handoff.tools[0])] }],
  ]) {
    assert.deepEqual(mainPreflightTools(input, { handoff }), getCurrentTools(input));
    assert.equal(mainRequestFocusPayload(wire(input), { handoff }), undefined);
  }
  const payload = wire(messages(handoff.text, names));
  payload.tools.push(payload.tools[1]);
  assert.equal(mainRequestFocusPayload(payload, { handoff }), undefined);
  assert.equal(mainRequestFocusPayload({ ...payload, tool_choice: 'required' }, { handoff }), undefined);
});
test('current source creation, bound edits and dependency reads budget their final schemas, preserving source bytes', () => {
  const page = { name: 'read_file', key: 'page', ref: 'authenticated-page', path: 'src/state.js',
    fileSha256: sha('export const value = 1;'), contents: 'export const value = 1;',
    offset: 0, end: 23, currentFileVerified: true };
  const creation = goalExecutionFocus({
    key: 'create', tools: ['write_file'], canEdit: () => false,
    workingSet: { sourceVersion: sha('source'), entries: [page] },
    plannedCreation: { path: 'src/main.js', planRevision: 3, presentPaths: [page.path],
      step: { id: 'create', text: '写入 src/main.js 接入状态', status: 'in_progress', acceptance: '真实启动' } },
  });
  assert(creation);
  const edit = goalExecutionFocus({
    key: 'edit', tools: ['edit_file', 'record_progress'], canEdit: () => true,
    workingSet: { sourceVersion: sha('source'), entries: [page] },
    plannedRepairs: [{ step: '修复 src/state.js 状态', editTarget: { path: page.path }, planRevision: 3 }],
  });
  assert(edit);
  const dependency = goalExecutionFocus({
    key: 'dependency', tools: ['read_file', 'edit_file'], canEdit: () => true,
    workingSet: { sourceVersion: sha('source'), entries: [page] },
    readDependencies: [{ path: 'assets/manifest.json', sha256: sha('manifest') }],
    plannedRepairs: [{ step: '接入素材', editTarget: {
      path: page.path, contextPaths: ['assets/manifest.json'],
    }, planRevision: 3 }],
  });
  assert(dependency?.read);
  for (const execution of [creation, edit, dependency]) {
    const input = messages(execution.text, ['read_file', 'write_file', 'edit_file', 'record_progress']);
    const before = structuredClone(input), candidates = availableMainRequestFocus({ execution }, scope());
    assert(candidates.execution);
    const payload = wire(input);
    const final = mainRequestFocusPayload(payload, candidates)!;
    assert.deepEqual(mainPreflightTools(input, candidates), final.payload.tools.map(t => t.function));
    assert.deepEqual(final.payload, executionFocusPayload(wire(input), execution));
    assert.deepEqual(input, before);
    assert.equal(final.payload.messages, payload.messages);
    if (execution.read) {
      assert.deepEqual(final.payload.tools[0].function.parameters, {
        type: 'object', properties: {}, additionalProperties: false,
      });
      assert.deepEqual(execution.read, { path: 'assets/manifest.json', offset: 0, limit: 4000 });
    }
    for (const changed of [
      { ...scope(), planRevision: 4 }, { ...scope(), executionClaimed: () => true },
      { ...scope(), needsPlanRefresh: true },
      { ...scope(), goal: { ...scope().goal!, sourceVersion: sha('changed') } },
    ]) assert.equal(availableMainRequestFocus({ execution }, changed).execution, undefined);
  }
});
test('import and motion preparation budgets use their native final wire schema adapters', () => {
  const base = metadata();
  const handoffs = [
    { ...base, mode: 'import', tools: ['import_generated_asset'],
      candidates: [{ assetId: 'asset', jobId: 'job', sha256: sha('asset') }], layerContinuation: false },
    { ...base, mode: 'motion-prepare', tools: ['prepare_game_asset'],
      motion: { sourcePath: 'assets/motion.mp4', expectedSourceSha256: sha('video'),
        outputDir: 'assets/frames', kind: 'ultimate_video', usage: 'animation', background: 'auto' } },
    { ...base, mode: 'motion-runtime', tools: ['prepare_game_asset'],
      runtime: { planRevision: 3 } },
  ] as unknown as GameAssetHandoffFocus[];
  for (const handoff of handoffs) {
    const input = messages(handoff.text, [...handoff.tools, 'read_file']);
    const final = mainRequestFocusPayload(wire(input), { handoff })!;
    assert(final);
    assert.deepEqual(mainPreflightTools(input, { handoff }), final.payload.tools.map(t => t.function));
    const properties = final.payload.tools[0].function.parameters.properties;
    if (handoff.mode === 'import') assert.deepEqual(properties, {});
    else if (handoff.mode === 'motion-runtime') assert.deepEqual(properties, {});
    else assert(!Object.hasOwn(properties, 'sourcePath'));
  }
});
test('assembly plan refresh exceptions and step claim identities match final atomic claim', async () => {
  const dir = await mkdtemp('/tmp/lm-focus-claims-');
  const store = new Store(join(dir, 'isolated.sqlite'));
  try {
    const base = metadata();
    const staticId = 'asset-assembly-' + base.key.slice(0, 24);
    const fixtures = [base, { ...base, mode: 'assembly-plan', tools: ['update_plan'],
      assemblyPlan: { planRevision: 3, steps: [{ id: staticId }] } },
      { ...base, mode: 'assembly-plan', tools: ['update_plan'],
        assemblyPlan: { planRevision: 3, motion: {}, steps: [{ id: 'motion-step' }] } },
    ] as unknown as GameAssetHandoffFocus[];
    for (const [index, fixture] of fixtures.entries()) {
      const focus = { ...fixture, key: index ? sha('assembly' + index) : fixture.key } as GameAssetHandoffFocus;
      if (focus.mode === 'assembly-plan' && !('motion' in focus.assemblyPlan))
        focus.assemblyPlan.steps[0].id = 'asset-assembly-' + focus.key.slice(0, 24);
      assert.equal(hasGameAssetHandoffFocus(store, 'owner', focus), false);
      const current = { ...scope(), needsPlanRefresh: focus.mode === 'assembly-plan',
        handoffClaimed: (f: GameAssetHandoffFocus) => hasGameAssetHandoffFocus(store, 'owner', f) };
      assert.equal(availableMainRequestFocus({ handoff: focus }, current).handoff, focus);
      if (focus.mode === 'assembly-plan') {
        assert.equal(gameAssetHandoffPlanRevision(focus), 3);
        for (const changed of [
          { ...current, rebasePlanReady: true }, { ...current, failureNeedsPlanRefresh: true },
          { ...current, planRevision: 4 },
        ]) assert.equal(availableMainRequestFocus({ handoff: focus }, changed).handoff, undefined);
      }
      const input = messages(focus.text, focus.tools);
      mainPreflightTools(input, availableMainRequestFocus({ handoff: focus }, current));
      assert.equal(hasGameAssetHandoffFocus(store, 'owner', focus), false);
      assert(claimGameAssetHandoffFocus(store, 'owner', 'run', focus));
      assert(hasGameAssetHandoffFocus(store, 'owner', focus));
      assert.equal(availableMainRequestFocus({ handoff: focus }, current).handoff, undefined);
      assert.equal(claimGameAssetHandoffFocus(store, 'owner', 'another-run', focus), false);
    }
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
test('final request budget still rejects a larger final fallback and an unviable focused request before any claim', () => {
  const handoff = metadata(), input = messages(handoff.text, handoff.tools);
  const model = gatewayModel('http://127.0.0.1:1', 258000, 128000, 'deepseek-v4-1-flash-261017');
  const payload = wire(input), final = mainRequestFocusPayload(payload, { handoff })!.payload;
  assert(finalModelRequestPayload(final, model));
  for (const body of [
    { ...final, messages: [{ role: 'system', content: 'x'.repeat(258000) }] },
    { ...payload, tools: [...payload.tools, { type: 'function', function: {
      ...tool('unfocused'), description: 'x'.repeat(258000) } }] },
  ]) assert.throws(() => finalModelRequestPayload(body, model), e =>
    (e as { code?: string }).code === 'CONTEXT_INPUT_TOO_LARGE');
});
