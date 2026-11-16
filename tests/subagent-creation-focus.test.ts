import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { SubagentProgressTracker } from '../apps/agent/collaboration-policy.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import { subagentCreationFocus, subagentCreationFocusPayload, subagentCreationFocusArguments,
  claimSubagentCreationFocus, executeSubagentCreationFocus } from '../apps/agent/subagent-creation-focus.ts';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

test('native source observations guard missing-module wire/tool claims and the actual worker prevents an appeared-target overwrite', async t => {
  const dir = await mkdtemp('/tmp/lm-creation-focus-boundaries-');
  const root = join(dir, 'project');
  await mkdir(join(root, 'docs'), { recursive: true });
  const contract = '{"entry":"index.html","modules":{"framework":["runtime/scene.js","runtime/hud.js"]}}';
  await writeFile(join(root, 'docs/game-contract.json'), contract);
  const store = new Store(join(dir, 'test.sqlite'));
  const executor = new IsolatedExecutor(dir);
  t.after(async () => { await executor.close(); store.close(); });
  const snapshot = () => executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {});
  const baseline = await snapshot();
  const paths = ['runtime/scene.js', 'runtime/hud.js'];
  const acceptance = sourceImplementationDeliveryContract(paths, 'index.html');
  const task: SubAgentTask = {
    id: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(), parentRunId: randomUUID(),
    role: { id: 'framework', name: 'Framework', kind: 'implementer', capabilities: ['project'],
      writePaths: paths, deliveryContract: acceptance },
    objective: 'Implement the full original assigned scope', acceptance, writePaths: paths,
    goalBinding: { goalId: randomUUID(), contractHash: hash('original full-game requirements') },
    sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: hash(contract), sourceSha256: baseline.sha256 },
    baseSha256: baseline.sha256, status: 'running',
    runtimeAttempt: { id: randomUUID(), number: 1, parentRunId: randomUUID(), startedAt: new Date().toISOString() },
    window: 1, dependsOn: [], maxTurns: 4, checkpointEveryTurns: 4,
    stopConditions: { maxNoProgressCheckpoints: 3 }, turns: 0, changes: [], leases: [], summary: '',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  store.put('subagent-task', 'owner', task);
  const names = ['read_file', 'write_file', 'inspect_module_links', 'submit_subagent_source'];
  const tools = createProjectTools(root, names, executor);
  const tracker = new SubagentProgressTracker(task, baseline);
  const run = async (name: string, args: object) => {
    const result = await tools.find(tool => tool.name === name)!.execute(randomUUID(), args, new AbortController().signal);
    tracker.recordToolResult(name, args, result, (result.details as { failed?: boolean })?.failed === true);
    return result;
  };
  await run('read_file', { path: 'docs/game-contract.json' });
  await run('write_file', { path: paths[0], content: 'export const createScene = () => ({count:0});\n' });
  await run('read_file', { path: paths[0] });
  const source = await snapshot();
  assert.equal(tracker.checkpoint(4, source).unchangedCheckpoints, 0);
  assert.equal(tracker.checkpoint(8, source).unchangedCheckpoints, 1);
  const state = { task, source, progress: tracker.snapshot() };
  const before = structuredClone(state);
  const focus = subagentCreationFocus(store, 'owner', state, names)!;
  assert(focus);
  assert.equal(focus.path, paths[1]);
  assert.equal(focus.grantsAcceptance, false);
  assert.deepEqual(state, before);
  assert.equal(subagentCreationFocus(store, 'foreign-owner', state, names), undefined);
  assert.equal(subagentCreationFocus(store, 'owner', state, [...names, 'generate_image']), undefined);
  assert.equal(subagentCreationFocus(store, 'owner', state, names.filter(n => n !== 'write_file')), undefined);

  const mutations = [
    { task: { ...task, status: 'queued' as const } },
    { task: { ...task, status: 'reported' as const } },
    { task: { ...task, acceptance: task.acceptance + ' modified' } },
    { task: { ...task, runtimeAttempt: { ...task.runtimeAttempt!, id: randomUUID() } } },
    { task: { ...task, goalBinding: { ...task.goalBinding!, contractHash: hash('changed original goal') } } },
    { task: { ...task, role: { ...task.role, capabilities: ['project', 'image'] as const } } },
    { task: { ...task, writePaths: ['runtime/'], role: { ...task.role, writePaths: ['runtime/'],
      deliveryContract: sourceImplementationDeliveryContract(['runtime/'], 'index.html') },
      acceptance: sourceImplementationDeliveryContract(['runtime/'], 'index.html') } },
    { task: { ...task, sourceSubmission: {} as NonNullable<SubAgentTask['sourceSubmission']> } },
    { task: { ...task, stopConditions: { maxNoProgressCheckpoints: 30 } } },
    { source: baseline },
    { source: { ...source, sha256: hash('forged snapshot') } },
    { progress: { ...state.progress, stopped: true } },
    { progress: { ...state.progress, unchanged: 0 } },
    { progress: { ...state.progress, waitingExternal: { toolName: 'get_media_job' as const, jobId: randomUUID(), status: 'running' } } },
    { progress: { ...state.progress, selfWritten: [] } },
    { progress: { ...state.progress, readCoverage: [] } },
    { progress: { ...state.progress, readCoverage: state.progress.readCoverage.filter(([p]) => !p.endsWith('game-contract.json')) } },
    { progress: { ...state.progress, readCoverage: state.progress.readCoverage.map(([p, v]) =>
      [p, { ...v, ranges: [[0, Math.max(0, v.totalChars - 1)]] }] as typeof state.progress.readCoverage[number]) } },
  ];
  for (const mutation of mutations) {
    const changed = { ...state, ...mutation } as typeof state;
    assert.equal(subagentCreationFocus(store, 'owner', changed, names), undefined, JSON.stringify(mutation));
    assert.equal(claimSubagentCreationFocus(store, 'owner', focus, changed), false);
  }
  const declaration = tools.find(tool => tool.name === 'write_file')!;
  const payload = { model: 'original-model', max_tokens: 12000, reasoning_effort: 'high',
    messages: [{ role: 'system', content: focus.text }],
    tools: [{ type: 'function', function: { name: 'write_file', parameters: declaration.parameters } }],
  };
  const wire = subagentCreationFocusPayload(payload, focus)!;
  assert.equal(wire.model, payload.model);
  assert.equal(wire.max_tokens, payload.max_tokens);
  assert.equal(wire.reasoning_effort, payload.reasoning_effort);
  assert.equal(wire.messages, payload.messages);
  assert.equal(wire.tools[0].function.parameters.properties.content, (declaration.parameters as any).properties.content);
  assert.deepEqual(wire.tools[0].function.parameters.required, ['content']);
  assert.equal(wire.tools[0].function.parameters.additionalProperties, false);
  assert.equal(subagentCreationFocusPayload(payload, { ...focus }), undefined);
  assert.equal(subagentCreationFocusPayload({ ...payload, messages: [] }, focus), undefined);
  assert.equal(subagentCreationFocusPayload({ ...payload, tools: [] }, focus), undefined);
  assert.equal(subagentCreationFocusPayload({ ...payload, tool_choice: 'none' }, focus), undefined);
  assert.throws(() => subagentCreationFocusArguments(focus, { content: 'export const hud = 1;' }));
  assert.equal(claimSubagentCreationFocus(store, 'foreign-owner', focus, state), false);
  assert.equal(claimSubagentCreationFocus(store, 'owner', { ...focus }, state), false);
  // A fresh persisted role check catches changes even if the worker supplied
  // its previous captured task. The native child separately validates its Goal.
  store.put('subagent-task', 'owner', { ...task, role: { ...task.role, responsibility: 'changed role scope' } });
  assert.equal(claimSubagentCreationFocus(store, 'owner', focus, state), false);
  store.put('subagent-task', 'owner', task);
  assert.equal(claimSubagentCreationFocus(store, 'owner', focus, state), true);
  assert.equal(claimSubagentCreationFocus(store, 'owner', focus, state), false);
  assert.equal(subagentCreationFocus(store, 'owner', state, names), undefined);
  assert.throws(() => subagentCreationFocusArguments(focus, { path: 'index.html', content: 'replace main' }));
  assert.throws(() => subagentCreationFocusArguments({ ...focus }, { content: 'forged content' }));
  assert.throws(() => subagentCreationFocusArguments(focus, { content: ' ' }));
  const content = 'export const createHud = scene => String(scene.count);\n';
  const args = subagentCreationFocusArguments(focus, { content });
  assert.deepEqual(args, { path: paths[1], createOnly: true, content });
  for (const mutation of mutations)
    assert.equal(executeSubagentCreationFocus(store, 'owner', focus, { ...state, ...mutation } as typeof state, 'write_file', args), false);
  assert.equal(executeSubagentCreationFocus(store, 'owner', focus, state, 'edit_file', args), false);
  assert.equal(executeSubagentCreationFocus(store, 'owner', focus, state, 'write_file', { ...args, createOnly: false }), false);
  assert.equal(executeSubagentCreationFocus(store, 'owner', { ...focus }, state, 'write_file', args), false);
  store.put('subagent-task', 'owner', { ...task, runtimeAttempt: { ...task.runtimeAttempt!, id: randomUUID() } });
  assert.equal(executeSubagentCreationFocus(store, 'owner', focus, state, 'write_file', args), false);
  store.put('subagent-task', 'owner', task);
  const onceState = { ...state, task: { ...task, id: randomUUID() } };
  store.put('subagent-task', 'owner', onceState.task);
  const once = subagentCreationFocus(store, 'owner', onceState, names)!;
  assert(once);
  assert(claimSubagentCreationFocus(store, 'owner', once, onceState));
  const onceArgs = subagentCreationFocusArguments(once, { content });
  assert.equal(executeSubagentCreationFocus(store, 'owner', once, onceState, 'write_file', onceArgs), true);
  assert.equal(executeSubagentCreationFocus(store, 'owner', once, onceState, 'write_file', onceArgs), false);

  // Both native boundaries reject an actually appeared target/fresh source.
  await writeFile(join(root, paths[1]), 'export const actualConcurrentHud = true;\n');
  const appeared = await snapshot();
  assert.equal(claimSubagentCreationFocus(store, 'owner', focus, { ...state, source: appeared }), false);
  assert.equal(executeSubagentCreationFocus(store, 'owner', focus, { ...state, source: appeared }, 'write_file', args), false);
  // Check the last race window too: the existing real worker cannot overwrite
  // the target even when passed the arguments bound to the earlier snapshot.
  const result = await run('write_file', args);
  assert.equal((result.details as { failed?: boolean }).failed, true);
  assert.equal(await readFile(join(root, paths[1]), 'utf8'), 'export const actualConcurrentHud = true;\n');
  assert.deepEqual(await snapshot(), appeared);
  assert.equal(store.list('subagent-source-submission', 'owner').length, 0);
  assert.equal(tracker.checkpoint(12, source).unchangedCheckpoints, 2);
  assert.equal(tracker.checkpoint(16, source).reason, 'no_progress');
});
