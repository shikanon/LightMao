import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { playtestExecution, recordPlaytestInput } from '../apps/agent/execution-observation.ts';
import { goalDigest, normalizedFailure, reviewCheckpoint } from '../apps/agent/long-horizon.ts';
import type { GoalRuntimeState } from '../packages/shared/long-horizon.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import type { PlaytestJob } from '../packages/shared/types.ts';

function failed(): PlaytestJob {
  return {
    id: randomUUID(),
    projectId: randomUUID(),
    sessionId: randomUUID(),
    runId: randomUUID(),
    requestId: randomUUID(),
    status: 'failed',
    sourceSha256: 'a'.repeat(64),
    previewId: randomUUID(),
    goal: 'Reach the next wave with real inputs',
    startedAt: new Date().toISOString(),
    steps: 16,
    inputActions: 15,
    requestIds: [randomUUID()],
    lastObservedState: { phase: 'battle', wave: 3, enemies: [{ hp: 166 }], elapsed: 10.79 },
    assertions: [{ field: 'wave', op: 'gte', value: 4, observed: 3, passed: false }],
    error: '实际试玩未达到断言',
  };
}
test('repeating the same failed battle with new IDs, steps and clocks is the same execution; changed health or assertion observations are new evidence', () => {
  const a = failed(),
    b = failed();
  b.steps = 64;
  b.lastObservedState = { elapsed: 999, enemies: [{ hp: 166 }], wave: 3, phase: 'battle' };
  assert.equal(playtestExecution(a).signature, playtestExecution(b).signature);
  b.lastObservedState.enemies = [{ hp: 80 }];
  assert.notEqual(playtestExecution(a).signature, playtestExecution(b).signature);
  b.lastObservedState = a.lastObservedState;
  b.assertions[0].observed = 4;
  assert.notEqual(playtestExecution(a).signature, playtestExecution(b).signature);
});
test('large playtest results keep directly observed failed assertions and useful runtime findings in the main conversation', () => {
  const job = failed();
  const summary = summarizeToolOutput(
    'run_browser_playtest',
    JSON.stringify({
      id: job.id,
      error: job.error,
      runtimeSummary: {
        ...job,
        runtimeDiagnostics: {
          captureId: 'final',
          captureSha256: 'b'.repeat(64),
          findings: [{ code: 'image_overflow', naturalWidth: 512, parentWidth: 96 }],
        },
      },
      logs: 'unimportant '.repeat(8000),
    }),
    true,
  );
  assert.match(summary, /"observed": 3/);
  assert.match(summary, /"expected": 4/);
  assert.match(summary, /image_overflow/);
  assert.match(summary, /512/);
  assert.match(summary, /96/);
  assert.match(summary, /a{64}/);
  assert(summary.length <= 1580);
});

test('incidental animation, currency, requested stop settings and passing values never renew failed diagnostics', () => {
  const a = failed(), b = failed();
  b.lastObservedState = {
    ...b.lastObservedState, coin: 17, random: randomUUID(), background: { x: 82 },
    enemies: [{ hp: 166, id: randomUUID(), x: 914 }],
  };
  b.stopWhen = { all: [{ field: 'coin', op: 'gte', value: 14 }] };
  b.assertions.push({ field: 'coin', op: 'gte', value: 0, observed: 17, passed: true });
  assert.equal(playtestExecution(b).signature, playtestExecution(a).signature);
  b.assertions[1].value = 20;
  b.assertions[1].passed = false;
  assert.notEqual(playtestExecution(b).signature, playtestExecution(a).signature);
  const previous = playtestExecution(b).signature;
  b.assertions[1].observed = 18;
  assert.notEqual(playtestExecution(b).signature, previous);
});

function passed(): PlaytestJob {
  return {
    ...failed(), status: 'passed', error: undefined,
    assertions: [{ field: 'wave', op: 'gte', value: 3, observed: 3, passed: true }],
  };
}
test('failure normalization collapses moved source lines but preserves different status codes', () => {
  assert.equal(normalizedFailure('failed at index.js:12:45'), normalizedFailure('failed at index.js:99:2'));
  assert.notEqual(normalizedFailure('upstream status:403'), normalizedFailure('upstream status:404'));
});
function checkpoint(previous: GoalRuntimeState | undefined, job: PlaytestJob, verified = true,
  environmentVersion = goalDigest('environment')) {
  const execution = playtestExecution(job);
  const sourceVersion = execution.sourceVersion;
  return reviewCheckpoint(previous, {
    phase: 'tool', sourceVersion, environmentVersion,
    operation: { name: 'run_browser_playtest', succeeded: true, argsSha256: goalDigest('same') },
    execution,
    verifiedEvidence: verified ? [{
      kind: 'playtest', ref: job.id, sha256: sourceVersion, sourceVersion, environmentVersion,
    }] : [],
  }, {
    checkpointId: job.id, planRevision: 1, evidencePolicy: 'playtest', at: job.startedAt,
  });
}

test('rotating successful receipts records repeatability, never resets stagnation, and permits new coverage', () => {
  const first = passed();
  let state = checkpoint(undefined, first);
  for (let i = 0; i < 5; i++) {
    const job = passed();
    job.steps += i;
    job.lastObservedState!.elapsed = 30 + i;
    job.lastObservedState!.coin = i;
    job.assertions[0].observed = 3 + i;
    job.stopWhen = { all: [{ field: 'coin', op: 'gte', value: i }] };
    job.assertions.push({ ...job.assertions[0] });
    state = checkpoint(state, job);
  }
  assert.equal(state.lastProgressCheckpointId, first.id);
  assert.equal(state.noProgressCheckpoints, 5);
  assert.equal(state.verifiedEvidence.length, 6);
  assert.equal(state.activity!.executionAttempts, 6);
  assert.equal(state.activity!.repeatedPlaytestPasses, 5);
  assert.equal(state.activity!.lastPlaytestValidationCheckpointId, first.id);
  assert.equal(state.activity!.checkpointsWithoutPlaytestValidation, 5);
  assert.equal(state.action, 'change_strategy');
  const newTest = passed();
  newTest.assertions.push({ field: 'phase', op: 'eq', value: 'battle', observed: 'battle', passed: true });
  const next = checkpoint(state, newTest);
  assert.equal(next.lastProgressCheckpointId, newTest.id);
  assert.equal(next.noProgressCheckpoints, 0);
  assert.equal(next.activity!.checkpointsWithoutPlaytestValidation, 0);
  assert.equal(next.executionResults!.length, 2);
  const reordered = { ...newTest, id: randomUUID(), assertions: [...newTest.assertions].reverse() };
  assert.equal(checkpoint(next, reordered).noProgressCheckpoints, 1);
  assert.equal(checkpoint(next, passed()).noProgressCheckpoints, 1);
  assert.equal(checkpoint(next, passed(), true, goalDigest('different env')).executionResults!.length, 3);
  assert.equal(checkpoint(next, { ...passed(), sourceSha256: goalDigest('other source') }).executionResults!.length, 3);
  for (let i = 0; i < 12; i++) state = checkpoint(state, passed());
  assert.equal(state.action, 'blocked');
  assert.equal(state.activity!.repeatedPlaytestPasses, 17);
  assert.equal(state.verifiedEvidence.length, 16);
  assert.equal(state.lastProgressCheckpointId, first.id);
});

test('a first verified success after a diagnostic is real progress, re-reading the same receipt is not a repeat trial', () => {
  const job = passed();
  const diagnostic = checkpoint(undefined, job, false);
  assert.equal(diagnostic.verifiedEvidence.length, 0);
  const accepted = checkpoint(diagnostic, job);
  assert.equal(accepted.activity!.lastPlaytestValidationCheckpointId, job.id);
  assert.equal(accepted.noProgressCheckpoints, 0);
  const again = checkpoint(accepted, job);
  assert.equal(again.noProgressCheckpoints, 1);
  assert.equal(again.activity!.repeatedPlaytestPasses ?? 0, 0);
  assert.equal(again.verifiedEvidence.length, 1);
});

test('A then B then A+B cover two checks; only confirmed controls, another entry or a new check extend the set', () => {
  const run = (entry = 'index.html', id = 'go') => {
    const job = passed();
    job.inputProfile = { entry, actions: [] };
    recordPlaytestInput(job, { operation: 'PRESS_KEY', actionId: id, key: 'Space' });
    return job;
  };
  const a = run(), b = run();
  b.assertions = [{ field: 'phase', op: 'eq', value: 'battle', observed: 'battle', passed: true }];
  const afterA = checkpoint(undefined, a), afterB = checkpoint(afterA, b);
  const both = run('./index.html');
  recordPlaytestInput(both, { operation: 'PRESS_KEY', actionId: 'go', key: 'Space' });
  both.actionRules = [{ actionId: 'never-executed', when: [{ field: 'wave', op: 'eq', value: 99 }] }];
  both.assertions.push(...b.assertions);
  const repeated = checkpoint(afterB, both);
  assert.equal(repeated.noProgressCheckpoints, 1);
  assert.equal(repeated.executionResults!.length, 2);
  assert.equal(repeated.verifiedExecutionResults!.length, 2);
  assert.equal(repeated.lastProgressCheckpointId, b.id);
  assert.equal(repeated.activity!.lastPlaytestValidationCheckpointId, b.id);
  assert.equal(checkpoint(repeated, run('other.html')).executionResults!.length, 3);
  assert.equal(checkpoint(repeated, run('index.html', 'upgrade')).executionResults!.length, 3);
  const changed = run();
  changed.assertions[0].timing = 'ever';
  assert.equal(checkpoint(repeated, changed).executionResults!.length, 3);
});
