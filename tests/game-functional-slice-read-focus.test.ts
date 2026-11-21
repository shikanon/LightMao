import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { Store } from '../packages/shared/store.ts';
import { functionalSliceReadFocus, functionalSliceReadAuthorityCurrent } from '../apps/agent/game-functional-slice-read-focus.ts';
import { freezeGameFunctionalSliceContract, readGameFunctionalSliceContract } from '../apps/agent/game-functional-slice-contract.ts';
import { parseFrozenGameContract } from '../apps/agent/game-collaboration-orchestrator.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { goalDigest, projectRecoveryTools, requiresExecution } from '../apps/agent/long-horizon.ts';
import { executionFocusAllows, executionFocusPayload } from '../apps/agent/goal-execution-focus.ts';
import type { AgentGoal, AgentPlan, PlaytestJob } from '../packages/shared/types.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
function fixture(t: any) {
  const root = mkdtempSync('/tmp/lm-slice-read-focus-'), store = new Store(root + '/local.sqlite');
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const declaration = {
    id: 'start', title: 'Explicit unit fixture only', engine: 'web',
    moduleIds: ['main'], eventIds: [], integrationPaths: ['index.html'],
    initialConditions: [{ field: 'phase', op: 'eq', value: 'start' }],
    playerInputs: [{ id: 'start', intent: 'Use observed start', actionId: 'start', operation: 'CLICK',
      when: [{ field: 'phase', op: 'eq', value: 'start' }] }],
    checks: [
      { id: 'state', kind: 'behavior', inputIds: ['start'], expectation: 'Original declared state',
        assertion: { field: 'phase', op: 'eq', value: 'playing' }, expectedEvidence: 'original-state-observation' },
      { id: 'pixels', kind: 'render', inputIds: ['start'], expectation: 'Original pixels',
        captureTargetId: 'start-frame', when: [{ field: 'phase', op: 'eq', value: 'playing' }],
        expectedEvidence: 'original-rendered-pixels' },
      { id: 'pcm', kind: 'audio', inputIds: ['start'], expectation: 'Original PCM',
        when: [{ field: 'phase', op: 'eq', value: 'playing' }], expectedSignal: 'audible',
        expectedEvidence: 'original-pcm' },
    ], unknowns: ['Full rules and reference fidelity require independent validation.'],
  };
  const text = JSON.stringify({ observedFacts: ['Unit fixture'], entry: 'index.html',
    modules: { main: { path: 'index.html', owner: 'main' } }, functionalSlices: [declaration] });
  const parsed = parseFrozenGameContract(text, '验证完整游戏', 'web');
  const files = [{ path: 'docs/game-contract.json', sha256: sha(text), bytes: Buffer.byteLength(text) },
    { path: 'index.html', sha256: sha('entry'), bytes: 5 }];
  const source = { files, sha256: goalDigest(files), totalBytes: files.reduce((n, f) => n + f.bytes, 0),
    excluded: [], excludedCount: 0 };
  const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
  const environmentVersion = sha('environment'), contractHash = sha('whole goal');
  const goal = { id: 'goal', ...scope, currentRunId: scope.runId, contractHash, status: 'active',
    evidencePolicy: 'playtest', runtime: { sourceVersion: source.sha256, environmentVersion } } as unknown as AgentGoal;
  const input = { ...scope, goalId: goal.id, goalContractHash: contractHash, orchestrationId: 'dispatch',
    contractText: text, contractSha256: sha(text), originalSourceSha256: source.sha256,
    snapshot: source, engine: 'web' as const, entry: 'index.html', roles: parsed.plan.roles, mainPaths: parsed.mainPaths };
  const pointer = freezeGameFunctionalSliceContract(store, input)!;
  const record = readGameFunctionalSliceContract(store, scope.ownerId, pointer, text, input);
  const job = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', projectId: scope.projectId,
    sessionId: scope.sessionId, runId: scope.runId, sourceSha256: source.sha256, status: 'passed',
    endedAt: '2026-11-18T00:00:00Z', inputActions: 1, executionBoundary: {
      start: { ref: sha('start'), sha256: sha('start') }, finish: { ref: sha('finish'), sha256: sha('finish') },
    } } as PlaytestJob;
  const plan = { id: scope.sessionId, ...scope, goalId: goal.id, contractHash, revision: 1,
    objective: '验证完整游戏', updatedAt: '2026-11-18T00:00:00Z', steps: [{
    id: 'play', text: '检查原输入和全部检查', acceptance: '仍需独立验证完整规则',
    status: 'in_progress', action: 'playtest', target: { engine: 'browser' },
    expectedEvidence: [{ kind: 'playtest' }],
  }] } as AgentPlan;
  store.put('run', scope.ownerId, { id: scope.runId, goalId: goal.id, projectId: scope.projectId,
    sessionId: scope.sessionId, status: 'running' });
  const context: any = { protocol: 'game-playtest-host-context-v1', execution: scope,
    environmentSha256: environmentVersion, lineage: { current: { goalId: goal.id, sha256: contractHash } },
    contractText: text, slices: [{ record }] };
  // These are branch fixtures, not native physical evidence. The ordinary SDK
  // scenario separately exercises executionRecords and the real context.
  const original: any = { status: 'stable', start: { capture: {
    context: structuredClone(context), source: structuredClone(source) } }, finish: {} };
  const options = { store, ...scope, source, goal, plan, jobs: [job], runIds: new Set([scope.runId]),
    readers: { executionRecords: async () => original }, context: { read: async () => context } };
  let number = 0;
  const body = (checkId: string) => {
    const slice = record.definitions.slices[0];
    return JSON.stringify({ originalContract: pointer, declarationSha256: slice.sha256,
      declaration: slice.declaration, check: slice.declaration.checks.find(c => c.id === checkId),
      originalExecution: job.executionBoundary, wholeGameVerified: false, grantsAcceptance: false,
      limitation: 'Untrusted state and independent semantic validation remain required. '.repeat(75) });
  };
  const save = (checkId: string, full: string, offset: number, snapshot = sha(full)) => {
    const end = Math.min(offset + 3000, full.length);
    const page = { protocol: 'game-functional-slice-check-page-v1', playtestId: job.id,
      projectId: job.projectId, sessionId: job.sessionId, runId: job.runId, sourceSha256: job.sourceSha256,
      selection: { sliceId: 'start', checkId }, status: 'unknown', wholeGameVerified: false,
      grantsPermissions: false, grantsAcceptance: false, evidenceStatus: 'partial', snapshot,
      offset, totalChars: full.length, text: full.slice(offset, end),
      nextOffset: end < full.length ? end : null, complete: end === full.length };
    return new ToolContextArchive(store).save(scope, { id: 'page-' + number++, name: 'read_playtest_log',
      arguments: { jobId: job.id, view: 'functional-slice', sliceSelection: page.selection, offset,
        ...(offset ? { snapshot } : {}) } }, { content: [{ type: 'text', text: JSON.stringify(page) }], details: {} },
    false, '2026-11-18T00:00:00Z');
  };
  return { options, store, goal, plan, context, original, job, source, body, save };
}

test('current original slice schedules exact first and continuation pages without writing or granting acceptance', async t => {
  const f = fixture(t), before = f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all();
  const first = await functionalSliceReadFocus(f.options);
  assert.equal(first.focus?.functionalSliceRead?.args.offset, 0);
  assert.equal(first.focus?.functionalSliceRead?.args.sliceSelection.checkId, 'state');
  assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all(), before);
  const full = f.body('state'); f.save('state', full, 0);
  const next = (await functionalSliceReadFocus(f.options)).focus!;
  assert.equal(next.functionalSliceRead?.args.offset, 3000);
  assert.equal(next.functionalSliceRead?.args.snapshot, sha(full));
  assert(executionFocusAllows(next, 'read_playtest_log', next.functionalSliceRead!.args));
  assert(!executionFocusAllows(next, 'read_playtest_log', { ...next.functionalSliceRead!.args, offset: 0 }));
  const wire = executionFocusPayload({ messages: [{ role: 'system', content: next.text }],
    tools: [{ type: 'function', function: { name: 'read_playtest_log' } }] }, next)!;
  assert.deepEqual(wire.tool_choice, { type: 'function', function: { name: 'read_playtest_log' } });
  assert.equal(wire.parallel_tool_calls, false);
});

test('only contiguous complete hashed original pages advance to another check, never to rule acceptance', async t => {
  const f = fixture(t);
  for (const checkId of ['state', 'pixels', 'pcm']) {
    const full = f.body(checkId);
    for (let offset = 0; offset < full.length; offset += 3000) f.save(checkId, full, offset);
  }
  const result = await functionalSliceReadFocus(f.options);
  assert.equal(result.focus, undefined);
  assert.deepEqual(result.reasons, ['slice-read-original-pages-inspected-semantic-validation-required']);
});

test('an out-of-order archive cannot skip a missing earlier page', async t => {
  const f = fixture(t), full = f.body('state'); f.save('state', full, 3000);
  assert.equal((await functionalSliceReadFocus(f.options)).focus?.functionalSliceRead?.args.offset, 0);
});

test('only the current prospective SDK call is excluded from its own predispatch ledger check', async t => {
  const f = fixture(t), focus = (await functionalSliceReadFocus(f.options)).focus!;
  const current = new ToolContextArchive(f.store).begin(f.options, {
    id: 'prospective', name: 'read_playtest_log', arguments: focus.functionalSliceRead!.args,
  }, '2026-11-18T00:00:00Z');
  assert.deepEqual((await functionalSliceReadFocus(f.options)).reasons, ['slice-read-original-page-unverified']);
  const fresh = await functionalSliceReadFocus({ ...f.options, executingToolCallId: 'prospective' });
  assert.equal(fresh.focus?.key, focus.key);
  assert.equal((await functionalSliceReadFocus({ ...f.options, executingToolCallId: 'foreign' })).focus, undefined);
  f.store.put('tool-detail', 'owner', { ...current, state: 'unknown' });
  assert.deepEqual((await functionalSliceReadFocus({ ...f.options, executingToolCallId: 'prospective' })).reasons,
    ['slice-read-original-page-unverified']);
});

test('newest damaged read and snapshot conflicts remain unverified instead of reviving preceding pages', async t => {
  const f = fixture(t), full = f.body('state');
  f.save('state', full, 0);
  const corrupt = f.save('state', full, 0), payload = f.store.get<any>('tool-payload', corrupt.id, 'owner');
  f.store.put('tool-payload', 'owner', { ...payload, text: payload.text + ' ' });
  assert.deepEqual((await functionalSliceReadFocus(f.options)).reasons, ['slice-read-original-page-unverified']);
  f.save('state', full, 0); f.save('state', full, 3000, sha('changed archive'));
  assert.deepEqual((await functionalSliceReadFocus(f.options)).reasons, ['slice-read-original-pages-conflict']);
});

test('latest failed or unknown playtest cannot borrow an older passed playtest', async t => {
  const f = fixture(t);
  for (const status of ['failed', 'interrupted', 'running']) {
    const result = await functionalSliceReadFocus({ ...f.options,
      jobs: [{ ...f.job, status } as PlaytestJob, f.job] });
    assert.equal(result.focus, undefined);
    assert.deepEqual(result.reasons, ['slice-read-latest-input-playtest-unavailable']);
  }
  f.original.status = 'unknown';
  assert.deepEqual((await functionalSliceReadFocus(f.options)).reasons, ['slice-read-original-boundary-unverified']);
});

test('an explicit runtime Goal playtest step can inspect originals without changing its acceptance policy', async t => {
  const f = fixture(t); f.goal.evidencePolicy = 'runtime';
  assert((await functionalSliceReadFocus(f.options)).focus?.functionalSliceRead);
  assert.equal(f.goal.evidencePolicy, 'runtime');
  f.original.start.capture.source.files[0].bytes++;
  assert.deepEqual((await functionalSliceReadFocus(f.options)).reasons, ['slice-read-original-boundary-unverified']);
});

test('changed source, Goal, environment, original context and foreign execution cannot select a page', async t => {
  const f = fixture(t);
  for (const options of [
    { ...f.options, source: { ...f.source, sha256: sha('changed') } },
    { ...f.options, goal: { ...f.goal, contractHash: sha('changed') } },
    { ...f.options, goal: { ...f.goal, currentRunId: 'foreign' } },
    { ...f.options, jobs: [{ ...f.job, sessionId: 'foreign' }] },
    { ...f.options, goal: { ...f.goal, runtime: { ...f.goal.runtime!,
      environmentVersion: sha('changed') } } },
  ]) assert.equal((await functionalSliceReadFocus(options)).focus, undefined);
  f.context.contractText += ' ';
  assert.deepEqual((await functionalSliceReadFocus(f.options)).reasons, ['slice-read-current-execution-context-mismatch']);
});

test('incomplete plan dependencies and completed steps retain their existing boundaries', async t => {
  const f = fixture(t);
  f.plan.steps[0].dependsOn = ['missing'];
  assert((await functionalSliceReadFocus(f.options)).reasons.includes('slice-read-dependency-incomplete'));
  f.plan.steps[0].status = 'completed';
  assert.deepEqual((await functionalSliceReadFocus(f.options)).reasons, ['slice-read-playtest-step-missing']);
});

test('only an authenticated live host focus can expose its exact original page during investigation recovery', async t => {
  const f = fixture(t), runtime = f.goal.runtime!;
  Object.assign(runtime, { action: 'continue', noProgressCheckpoints: 16,
    verifiedEvidence: [{ kind: 'playtest', ref: f.job.id,
      sourceVersion: f.source.sha256, environmentVersion: runtime.environmentVersion }] });
  assert(requiresExecution(runtime));
  assert.deepEqual(projectRecoveryTools(runtime, [{ name: 'read_playtest_log' }]), []);
  const focus = (await functionalSliceReadFocus(f.options)).focus!;
  const args = focus.functionalSliceRead!.args;
  const operation = { name: 'read_playtest_log', args, argsSha256: goalDigest(args) };
  assert(functionalSliceReadAuthorityCurrent(focus, 'owner', f.goal, f.plan, operation));
  assert(!functionalSliceReadAuthorityCurrent(structuredClone(focus), 'owner', f.goal, f.plan, operation));
  assert(!functionalSliceReadAuthorityCurrent(focus, 'foreign', f.goal, f.plan, operation));
  assert(!functionalSliceReadAuthorityCurrent(focus, 'owner', f.goal, f.plan, {
    ...operation, args: { ...args, offset: 3000 },
  }));
  assert(!functionalSliceReadAuthorityCurrent(focus, 'owner', f.goal, f.plan, {
    ...operation, argsSha256: sha('foreign'),
  }));
  assert(!functionalSliceReadAuthorityCurrent(focus, 'owner', f.goal, f.plan, {
    name: 'read_playtest_log',
  }));
  assert(!functionalSliceReadAuthorityCurrent(focus, 'owner', f.goal, f.plan, {
    ...operation, name: 'write_file',
  }));
  assert.equal(runtime.noProgressCheckpoints, 16);
  assert(requiresExecution(runtime));
  assert.deepEqual(projectRecoveryTools(runtime, [{ name: 'read_playtest_log' }]), []);
});

test('mutated live focus, changed plan, Goal, source or environment cannot keep recovery read authority', async t => {
  const f = fixture(t), focus = (await functionalSliceReadFocus(f.options)).focus!;
  for (const goal of [
    { ...f.goal, status: 'interrupted' }, { ...f.goal, currentRunId: 'foreign' },
    { ...f.goal, contractHash: sha('foreign') },
    { ...f.goal, runtime: { ...f.goal.runtime!, sourceVersion: sha('foreign') } },
    { ...f.goal, runtime: { ...f.goal.runtime!, environmentVersion: sha('foreign') } },
    { ...f.goal, runtime: { ...f.goal.runtime!, action: 'rebase' } },
  ] as AgentGoal[])
    assert(!functionalSliceReadAuthorityCurrent(focus, 'owner', goal, f.plan));
  assert(!functionalSliceReadAuthorityCurrent(focus, 'owner', f.goal, {
    ...f.plan, revision: f.plan.revision + 1,
  }));
  f.plan.steps[0].dependsOn = ['missing'];
  assert(!functionalSliceReadAuthorityCurrent(focus, 'owner', f.goal, f.plan));
  delete f.plan.steps[0].dependsOn;
  focus.functionalSliceRead!.args.offset = 3000;
  assert(!functionalSliceReadAuthorityCurrent(focus, 'owner', f.goal, f.plan));
});
