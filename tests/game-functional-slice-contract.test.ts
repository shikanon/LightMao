import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { parseFrozenGameContract } from '../apps/agent/game-collaboration-orchestrator.ts';
import {
  gameFunctionalSliceContractKind, installGameFunctionalSliceContractRecords,
  freezeGameFunctionalSliceContract, readGameFunctionalSliceContract,
  originalGameFunctionalSliceContract, gameFunctionalSliceRequirements,
} from '../apps/agent/game-functional-slice-contract.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const hash = (value: unknown) => sha(JSON.stringify(value));
function contract(): any {
  const state = { field: 'hp', op: 'eq', value: 6 };
  return { observedFacts: ['Explicit free slice fixture, no original-game acceptance.'],
    entry: 'index.html',
    modules: { rules: { path: 'gameplay/rules.js', owner: 'gameplay' },
      feedback: { path: 'runtime/view.js', owner: 'framework', dependsOn: ['rules'] },
      main: { path: 'index.html', owner: 'main' } },
    events: { hit: { producer: { path: 'gameplay/rules.js', method: 'attack' },
      consumers: [{ path: 'runtime/view.js', method: 'show' }],
      payload: { hp: 'number', timeSeconds: 'number; seconds' } } },
    functionalSlices: [{ id: 'attack', title: 'Free native declared attack slice', engine: 'web',
      moduleIds: ['rules', 'feedback', 'main'], eventIds: ['hit'], integrationPaths: ['index.html'],
      initialConditions: [state], playerInputs: [{ id: 'attack', actionId: 'attack',
        intent: 'Use the currently observed control', operation: 'CLICK', when: [state] }],
      checks: [
        { id: 'hp', kind: 'behavior', inputIds: ['attack'], expectation: 'Original HP observation',
          assertion: { field: 'hp', op: 'eq', value: 4 }, expectedEvidence: 'original-state-observation' },
        { id: 'pixels', kind: 'render', inputIds: ['attack'], expectation: 'Original rendered feedback',
          when: [{ field: 'hp', op: 'eq', value: 4 }], captureTargetId: 'attack-frame',
          expectedEvidence: 'original-rendered-pixels' },
        { id: 'pcm', kind: 'audio', inputIds: ['attack'], expectation: 'Original captured samples',
          when: [{ field: 'hp', op: 'eq', value: 4 }], expectedSignal: 'audible',
          expectedEvidence: 'original-pcm' },
      ], unknowns: ['Whole game and event identity/synchronization remain unproven.'] }] };
}
async function fixture(t: any) {
  const root = await mkdtemp('/tmp/lm-functional-slice-contract-');
  const store = new Store(join(root, 'local.sqlite'));
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  installGameFunctionalSliceContractRecords(store);
  const c = contract(), text = JSON.stringify(c), parsed = parseFrozenGameContract(text, '完整复刻游戏', 'web');
  const files = [{ path: 'docs/game-contract.json', sha256: sha(text), bytes: Buffer.byteLength(text) }];
  const input = { ownerId: 'owner', projectId: 'project', sessionId: 'session',
    orchestrationId: 'dispatch', goalId: 'goal', goalContractHash: sha('complete-user-goal'),
    contractSha256: sha(text), originalSourceSha256: hash(files), contractText: text,
    engine: 'web' as const, entry: parsed.entry, roles: parsed.plan.roles, mainPaths: parsed.mainPaths,
    snapshot: { sha256: hash(files), files, totalBytes: files[0].bytes, excluded: [], excludedCount: 0 } };
  const pointer = freezeGameFunctionalSliceContract(store, input)!;
  const record = readGameFunctionalSliceContract(store, 'owner', pointer, text, input);
  const role = parsed.plan.roles.find(role => role.id === 'gameplay')!;
  const task = { id: 'task', orchestrationId: input.orchestrationId, projectId: input.projectId,
    sessionId: input.sessionId, role, writePaths: role.writePaths,
    goalBinding: { goalId: input.goalId, contractHash: input.goalContractHash },
    sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: input.contractSha256,
      sourceSha256: input.originalSourceSha256 } } as SubAgentTask;
  return { store, input, pointer, record, task, c, text };
}
test('original slice contract is immutable, idempotent and contains exact interfaces without runtime acceptance', async t => {
  const f = await fixture(t);
  const before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
  assert.deepEqual(freezeGameFunctionalSliceContract(f.store, f.input), f.pointer);
  assert.deepEqual(originalGameFunctionalSliceContract(f.store, 'owner', f.task, f.text), f.record);
  assert.deepEqual(f.record.definitions.slices[0].declaration, f.c.functionalSlices[0]);
  assert.deepEqual(f.record.definitions.slices[0].events[0].interface, f.c.events.hit);
  assert.equal(f.record.definitions.slices[0].sha256, hash(f.c.functionalSlices[0]));
  const requirements = gameFunctionalSliceRequirements(f.record, f.task.writePaths);
  assert.equal(requirements.slices.length, 1);
  assert(requirements.slices[0].checks.every(check => check.status === 'unknown'));
  assert.equal(requirements.wholeGameVerified, false);
  assert.equal(requirements.grantsAcceptance, false); assert.equal(requirements.grantsPermissions, false);
  assert.deepEqual(gameFunctionalSliceRequirements(f.record, ['unrelated/file.js']).slices, []);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before,
    'original readers and repeated freezing cannot modify authentic records');
  assert.throws(() => f.store.put(gameFunctionalSliceContractKind, 'owner', { ...f.record, createdAt: 'changed' }),
    /immutable functional slice/u);
  assert.throws(() => f.store.remove(gameFunctionalSliceContractKind, f.record.id, 'owner'),
    /immutable functional slice/u);
});
for (const field of ['ownerId', 'orchestrationId', 'projectId', 'sessionId', 'goalId',
  'goalContractHash', 'contractSha256', 'originalSourceSha256'] as const)
  test('original slice contract refuses foreign binding ' + field, async t => {
    const f = await fixture(t);
    assert.throws(() => readGameFunctionalSliceContract(f.store, 'owner', f.pointer, f.text,
      { ...f.input, [field]: 'foreign' }), /功能切片/u);
  });
test('changed declaration, interface or concrete role cannot replace the original dispatch', async t => {
  const f = await fixture(t);
  for (const mutate of [
    (c: any) => { c.functionalSlices[0].checks[0].assertion.value = 2; },
    (c: any) => { c.events.hit.payload.timeSeconds = 'number; milliseconds'; },
    (c: any) => { c.modules.rules.owner = 'framework'; },
  ]) {
    const c = structuredClone(f.c); mutate(c);
    assert.throws(() => readGameFunctionalSliceContract(f.store, 'owner', f.pointer,
      JSON.stringify(c), f.input), /合同字节/u);
  }
  assert.throws(() => freezeGameFunctionalSliceContract(f.store, { ...f.input,
    roles: f.input.roles.map(role => role.id === 'gameplay' ? { ...role, name: 'Replacement actor view' } : role) }),
  /不能改写/u);
  assert.throws(() => originalGameFunctionalSliceContract(f.store, 'owner',
    { ...f.task, writePaths: ['gameplay/other.js'] }, f.text), /职责/u);
  assert.equal(originalGameFunctionalSliceContract(f.store, 'owner',
    { ...f.task, orchestrationId: 'legacy-dispatch' }, f.text), undefined);
});
test('incomplete or substituted source packets cannot freeze a slice', async t => {
  const f = await fixture(t);
  for (const snapshot of [{ ...f.input.snapshot, excludedCount: 1 },
    { ...f.input.snapshot, excluded: ['unread.js'] },
    { ...f.input.snapshot, totalBytes: f.input.snapshot.totalBytes + 1 },
    { ...f.input.snapshot, files: [] }, { ...f.input.snapshot, sha256: sha('foreign') }])
    assert.throws(() => freezeGameFunctionalSliceContract(f.store, { ...f.input,
      orchestrationId: 'new-dispatch', snapshot }), /完整派工快照/u);
});
test('legacy undeclared contracts do not acquire synthetic slice records', async t => {
  const f = await fixture(t), c = structuredClone(f.c);
  delete c.functionalSlices;
  assert.equal(freezeGameFunctionalSliceContract(f.store,
    { ...f.input, contractText: JSON.stringify(c), orchestrationId: 'legacy' }), undefined);
  assert.equal(f.store.list(gameFunctionalSliceContractKind, 'owner').length, 1);
});
test('damaged original records and missing interfaces fail without repairing the source receipt', async t => {
  const f = await fixture(t);
  const before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
  for (const mutate of [
    (r: any) => { r.definitions.slices[0].sha256 = sha('foreign'); },
    (r: any) => { delete r.definitions.slices[0].events[0].interface.payload; },
    (r: any) => { r.grantsAcceptance = true; },
  ]) {
    const damaged = structuredClone(f.record); mutate(damaged);
    const fake = { get: () => damaged, list: () => [damaged] };
    assert.throws(() => readGameFunctionalSliceContract(fake as any, 'owner',
      f.pointer, f.text, f.input), /无法认证/u);
  }
  assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
});
