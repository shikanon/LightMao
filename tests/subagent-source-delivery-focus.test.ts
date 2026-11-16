import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { SubagentProgressTracker } from '../apps/agent/collaboration-policy.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import { SourceDeliveryLinks, sourceDeliveryFocus, sourceDeliveryFocusPayload,
  claimSourceDeliveryFocus } from '../apps/agent/subagent-source-delivery-focus.ts';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

test('actual source/checkpoint evidence scopes focus, current static diagnostics and a single native wire claim without granting acceptance', async t => {
  const dir = await mkdtemp('/tmp/lm-source-focus-boundary-');
  const root = join(dir, 'project');
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs/game-contract.json'), '{"entry":"index.html"}');
  const store = new Store(join(dir, 'test.sqlite'));
  const executor = new IsolatedExecutor(dir);
  t.after(async () => { await executor.close(); store.close(); });
  const snapshot = () => executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {});
  const baseline = await snapshot();
  const paths = ['gameplay/game.js'];
  const acceptance = sourceImplementationDeliveryContract(paths, 'index.html');
  const task: SubAgentTask = {
    id: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(), parentRunId: randomUUID(),
    role: { id: 'gameplay', name: 'Gameplay', kind: 'implementer', writePaths: paths,
      capabilities: ['project'], deliveryContract: acceptance },
    objective: 'Implement the entire original assigned source scope', acceptance, writePaths: paths,
    goalBinding: { goalId: randomUUID(), contractHash: hash('full original game objective') },
    sourceBinding: { contractPath: 'docs/game-contract.json',
      contractSha256: hash('{"entry":"index.html"}'), sourceSha256: baseline.sha256 },
    baseSha256: baseline.sha256, status: 'running',
    runtimeAttempt: { id: randomUUID(), number: 1, parentRunId: randomUUID(), startedAt: new Date().toISOString() },
    window: 1, dependsOn: [], maxTurns: 4, checkpointEveryTurns: 4,
    stopConditions: { maxNoProgressCheckpoints: 3 },
    turns: 2, changes: [], leases: [], summary: '',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const names = ['read_file', 'write_file', 'inspect_module_links', 'submit_subagent_source'];
  const tools = createProjectTools(root, names, executor);
  const tracker = new SubagentProgressTracker(task, baseline);
  const links = new SourceDeliveryLinks();
  const call = async (name: string, args: object) => {
    const result = await tools.find(tool => tool.name === name)!.execute(
      randomUUID(), args, new AbortController().signal);
    const error = (result.details as { failed?: boolean } | undefined)?.failed === true;
    tracker.recordToolResult(name, args, result, error);
    links.record(name, result, error);
    return result;
  };
  await call('write_file', { path: 'gameplay/game.js', content: 'export const createGame = () => ({count:0});\n' });
  const current = await snapshot();
  assert.equal(tracker.checkpoint(4, current).unchangedCheckpoints, 0);
  await call('read_file', { path: 'gameplay/game.js' });
  assert.equal(tracker.checkpoint(8, current).unchangedCheckpoints, 0);
  assert.equal(tracker.checkpoint(12, current).unchangedCheckpoints, 1);
  const state = { task, source: current, progress: tracker.snapshot() };
  const initialTracker = structuredClone(state.progress);
  const initialTask = structuredClone(task);
  const focus = sourceDeliveryFocus(store, 'owner', state, names, links)!;
  assert(focus);
  assert.equal(focus.tool, 'submit_subagent_source');
  assert.equal(focus.grantsAcceptance, false);
  assert.deepEqual(tracker.snapshot(), initialTracker);
  assert.deepEqual(task, initialTask);
  const payload = { model: 'ordinary native model', max_tokens: 12000,
    messages: [{ role: 'system', content: 'original contract and obligations\n' + focus.text }],
    tools: names.map(name => ({ type: 'function', function: {
      name, parameters: { type: 'object', properties: { remaining: { type: 'array' } } },
    } })),
  };
  const wire = sourceDeliveryFocusPayload(payload, focus)!;
  assert.equal(wire.max_tokens, payload.max_tokens);
  assert.equal(wire.tools.length, 1);
  assert.equal(wire.tools[0], payload.tools[3]);
  assert.equal(wire.messages, payload.messages);
  assert.equal(wire.tool_choice.function.name, 'submit_subagent_source');
  assert.equal(sourceDeliveryFocusPayload(payload, { ...focus }), undefined);
  assert.equal(sourceDeliveryFocusPayload({ ...payload, messages: [] }, focus), undefined);
  assert.equal(sourceDeliveryFocusPayload({ ...payload, tools: [] }, focus), undefined);
  assert.equal(sourceDeliveryFocusPayload({ ...payload, tool_choice: 'none' }, focus), undefined);
  assert.equal(claimSourceDeliveryFocus(store, 'foreign-owner', focus, state), false);
  assert.equal(claimSourceDeliveryFocus(store, 'owner', { ...focus }, state), false);
  assert.equal(claimSourceDeliveryFocus(store, 'owner', focus, {
    ...state, task: { ...task, acceptance: task.acceptance + ' changed' },
  }), false);
  assert.equal(claimSourceDeliveryFocus(store, 'owner', focus, {
    ...state, task: { ...task, status: 'cancelled' },
  }), false);
  assert.equal(claimSourceDeliveryFocus(store, 'owner', focus, {
    ...state, source: baseline,
  }), false);
  assert.equal(claimSourceDeliveryFocus(store, 'owner', focus, state), true);
  assert.equal(claimSourceDeliveryFocus(store, 'owner', focus, state), false);
  assert.equal(sourceDeliveryFocus(store, 'owner', state, names, links), undefined);
  assert.equal(store.list('subagent-source-submission', 'owner').length, 0);
  assert.equal(tracker.checkpoint(16, current).unchangedCheckpoints, 2);
  assert.equal(tracker.checkpoint(20, current).reason, 'no_progress');
  assert.equal(tracker.snapshot().unchanged, 3);
  assert.deepEqual(await snapshot(), current);

  // A new evidence reader can propose one inspection, but it cannot accept an
  // old report whose provider dependency changed in the native snapshot.
  const noReports = new SourceDeliveryLinks();
  const inspect = sourceDeliveryFocus(store, 'owner', state, names, noReports)!;
  assert.equal(inspect.tool, 'inspect_module_links');
  assert.equal(inspect.path, 'gameplay/game.js');
  assert.equal(sourceDeliveryFocus(store, 'owner', {
    ...state, task: { ...task, writePaths: [...paths, 'gameplay/missing.js'],
      role: { ...task.role, writePaths: [...paths, 'gameplay/missing.js'],
        deliveryContract: sourceImplementationDeliveryContract([...paths, 'gameplay/missing.js'], 'index.html') },
      acceptance: sourceImplementationDeliveryContract([...paths, 'gameplay/missing.js'], 'index.html') },
  }, names, links), undefined);
  assert.equal(sourceDeliveryFocus(store, 'owner', {
    ...state, progress: { ...state.progress, readCoverage: [] },
  }, names, links), undefined);
  assert.equal(sourceDeliveryFocus(store, 'owner', {
    ...state, progress: { ...state.progress, stopped: true },
  }, names, links), undefined);
  assert.equal(sourceDeliveryFocus(store, 'owner', state,
    names.filter(name => name !== 'inspect_module_links'), links), undefined);

  await call('write_file', { path: 'gameplay/provider.js', content: 'export const actual = 1;\n' });
  await call('write_file', { path: 'gameplay/game.js',
    content: 'import {actual} from "./provider.js"; export const createGame = () => ({actual});\n' });
  await call('read_file', { path: 'gameplay/game.js' });
  const linked = await snapshot();
  assert.equal(links.current('gameplay/game.js', linked)?.status, 'no_confirmed_fault');
  await call('write_file', { path: 'gameplay/provider.js', content: 'export const changed = 1;\n' });
  const stale = await snapshot();
  assert.equal(links.current('gameplay/game.js', stale), undefined);
  await call('inspect_module_links', { path: 'gameplay/game.js' });
  assert.equal(links.current('gameplay/game.js', stale)?.status, 'faults');
  assert.equal(sourceDeliveryFocus(store, 'owner', {
    ...state, source: stale, progress: { ...tracker.snapshot(), stopped: false, unchanged: 1 },
  }, names, links), undefined);
});
