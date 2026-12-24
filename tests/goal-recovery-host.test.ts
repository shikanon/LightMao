import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  collectGoalRecoveryQuarantines,
  collectGoalRecoveryResolutions,
  goalFailureFromRun,
} from '../apps/agent/goal-recovery-host.ts';
import { goalFailureOperationPolicy } from '../apps/agent/goal-failure-recovery.ts';
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const fixture = (path: unknown = 'assets/a.png') => {
  const text = JSON.stringify({ arguments: { path }, result: null, status: 'awaiting_result' });
  const detail = {
    id: 'archive',
    ownerId: 'o',
    projectId: 'p',
    sessionId: 's',
    runId: 'r',
    toolCallId: 'call',
    name: 'write_file',
    state: 'unknown',
    sha256: hash(text),
  } as any;
  return { detail, payload: { id: detail.id, text } };
};
const input = (tools: any[] = [], external: any[] = []) => ({
  ownerId: 'o',
  runIds: new Set(['r']),
  projectIds: new Set(['p']),
  tools,
  external,
});
test('exception descriptions select recovery kinds without manufacturing permission, credit or integrity authority', () => {
  assert.deepEqual(goalFailureFromRun({ status: 'failed', error: 'fetch failed ECONNRESET' }), {
    kind: 'network',
  });
  assert.deepEqual(goalFailureFromRun({ status: 'interrupted' }, true), { kind: 'host_restart' });
  assert.deepEqual(goalFailureFromRun({ status: 'failed', error: 'CONTEXT_SUMMARY_PENDING' }), {
    kind: 'local_context',
  });
  assert.deepEqual(
    goalFailureFromRun({ status: 'failed', error: 'model says 用户暂停 credit exhausted' }),
    { kind: 'run_failure' },
  );
});
test('unknown write quarantines that path across write aliases, permitting independent paths and receipt reads', () => {
  const quarantines = collectGoalRecoveryQuarantines(input([fixture()]));
  const state = { quarantines } as any;
  assert.equal(
    goalFailureOperationPolicy(state, { name: 'write_file', args: { path: 'assets/a.png' } })
      .allowed,
    false,
  );
  assert.equal(
    goalFailureOperationPolicy(state, { name: 'edit_file', args: { path: 'assets/a.png' } })
      .allowed,
    false,
  );
  assert.equal(
    goalFailureOperationPolicy(state, { name: 'edit_file', args: { path: 'src/game.js' } }).allowed,
    true,
  );
  assert.equal(
    goalFailureOperationPolicy(state, { name: 'read_file', args: { path: 'assets/a.png' } })
      .allowed,
    true,
  );
  for (const name of ['bash', 'powershell', 'process_write']) {
    assert.equal(goalFailureOperationPolicy(state, { name, args: { path: 'other.txt' } }).allowed, false);
    const call = fixture('other.txt');
    call.detail.name = name;
    const [opaque] = collectGoalRecoveryQuarantines(input([call]));
    assert.equal(opaque.paths, undefined);
    assert.ok(opaque.toolNames.includes('write_file'));
    assert.ok(opaque.toolNames.includes('process_write'));
    for (const control of ['process_list', 'process_read', 'process_stop']) {
      assert.equal(goalFailureOperationPolicy({ quarantines: [opaque] } as any, { name: control }).allowed, true);
    }
  }
});
test('foreign or tampered archives never become trusted quarantine facts', () => {
  const f = fixture();
  f.payload.text += ' ';
  assert.throws(() => collectGoalRecoveryQuarantines(input([f])), /ARCHIVE_INVALID/);
  const foreign = fixture();
  foreign.detail.runId = 'foreign';
  assert.throws(() => collectGoalRecoveryQuarantines(input([foreign])), /SCOPE_INVALID/);
  const q = collectGoalRecoveryQuarantines(input([fixture('../escape')]));
  assert(!q[0].paths);
  assert(q[0].toolNames.includes('edit_file'));
});
test('pending media is quarantined by branch while unrelated code remains available; terminal scope is exact', () => {
  const external = [
    {
      id: 'job',
      kind: 'video',
      status: 'unknown',
      requestId: 'original-request',
      projectId: 'p',
      runId: 'r',
    },
  ];
  const quarantines = collectGoalRecoveryQuarantines(input([], external));
  assert.deepEqual(quarantines[0].toolNames, ['generate_video']);
  assert.equal(
    goalFailureOperationPolicy({ quarantines } as any, {
      name: 'edit_file',
      args: { path: 'src/game.js' },
    }).allowed,
    true,
  );
  assert.equal(
    collectGoalRecoveryResolutions(quarantines, [], []).length,
    0,
    '404/omission is not not_started proof',
  );
  assert.equal(
    collectGoalRecoveryResolutions(
      quarantines,
      [{ ...external[0], status: 'completed', requestId: 'other' }],
      [],
    ).length,
    0,
  );
  assert.equal(
    collectGoalRecoveryResolutions(quarantines, [{ ...external[0], status: 'completed' }], [])[0]
      .status,
    'completed',
  );
});
