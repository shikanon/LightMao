import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal } from '../packages/shared/types.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { mainProgressContext } from '../apps/agent/main-progress-context.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), 'lm-negative-playtest-'));
  const store = new Store(join(directory, 'isolated.sqlite'));
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const scope = {
    ownerId: randomUUID(),
    projectId: randomUUID(),
    sessionId: randomUUID(),
    runId: randomUUID(),
  };
  const goal = new WorkflowService(store).create(
    scope.ownerId,
    scope.sessionId,
    scope.projectId,
    'Create and actually validate the requested game.',
    'ark',
    {},
  );
  goal.runtime = { ...goal.runtime, sourceVersion: 'a'.repeat(64) } as AgentGoal['runtime'];
  const archive = new ToolContextArchive(store);
  const job = {
    id: randomUUID(),
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    sourceSha256: 'a'.repeat(64),
    status: 'failed',
    steps: 44,
    inputActions: 26,
    error: 'A terminal assertion failed.',
    assertions: [
      { field: 'wave', op: 'gte', value: 5, observed: 5, passed: true },
      { field: 'bossLayer', op: 'gte', value: 2, observed: 0, passed: false },
    ],
    screenshotSha256: 'b'.repeat(64),
  };
  const save = (value: unknown, name = 'run_browser_playtest', failed = true) =>
    archive.save(
      scope,
      { id: randomUUID(), name, arguments: {} },
      { content: [{ type: 'text', text: JSON.stringify(value) }], details: { failed } },
      failed,
      new Date().toISOString(),
    );
  const receipt = () =>
    JSON.parse(mainProgressContext(store, scope, goal)[1].content as string).receipt;
  return { store, scope, goal, job, save, receipt };
}

test('a failed native playtest keeps its real UUID, current source and negative terminal assertion in the Main handoff', async (t) => {
  const f = await fixture(t);
  f.save(f.job);
  const operation = f.receipt().operations[0],
    fact = operation.playtestEvidence;
  assert.equal(operation.isError, true);
  assert.equal(operation.recordedState, 'failed');
  assert.equal(fact.jobId, f.job.id);
  assert.notEqual(fact.jobId, operation.archiveRef);
  assert.equal(fact.status, 'failed');
  assert.equal(fact.sourceRelation, 'matches_current');
  assert.equal(fact.assertions[0].passed, true);
  assert.equal(fact.assertions[1].expected, 2);
  assert.equal(fact.assertions[1].observed, 0);
  assert.equal(fact.assertions[1].passed, false);
  assert.equal(fact.assertionProvenance, 'game-declared-untrusted');
  assert.equal(fact.acceptance, 'recorded-playtest-only');
});

test('Main receives source-bound zero-input host failure without inventing a screenshot or a game diagnosis', async (t) => {
  const f = await fixture(t);
  const browserFailure = {
    protocol: 'browser-rpc-failure-v1', provenance: 'host-browser-rpc', boundary: 'worker',
    commandId: 1, operation: 'init', stage: 'observer-observe', reason: 'observer-exception',
    outcome: 'not_executed', observedAt: '2026-11-14T00:00:00Z', acceptance: false,
    playtestId: f.job.id, sourceSha256: f.job.sourceSha256, step: 0, disposition: 'stopped',
  };
  const { screenshotSha256, ...job } = f.job;
  const saved = f.save({ ...job, steps: 0, inputActions: 0,
    browserFailures: [browserFailure, { ...browserFailure, sourceSha256: 'b'.repeat(64) }],
    browserFailureCount: 2 });
  assert(saved.summary.includes('observer-observe'));
  const fact = f.receipt().operations[0].playtestEvidence;
  assert.equal(fact.inputActions, 0);
  assert.deepEqual(fact.browserFailures, [browserFailure]);
  assert.equal(fact.status, 'failed');
  assert.equal(fact.acceptance, 'recorded-playtest-only');
});

test('failure metadata can never turn a claimed passed job or another failed capability into success facts', async (t) => {
  const f = await fixture(t);
  f.save({
    ...f.job,
    status: 'passed',
    assertions: [{ field: 'wave', op: 'gte', value: 5, observed: 5, passed: true }],
  });
  f.save(
    { ...f.job, id: randomUUID(), purpose: 'score', visualScore: 100 },
    'get_perception_result',
  );
  for (const operation of f.receipt().operations) {
    assert.equal(operation.isError, true);
    assert.equal(operation.playtestEvidence, undefined);
    assert.equal(operation.visualAssessment, undefined);
  }
});

test('the Main handoff preserves a same-source rule gap without treating it as a game failure diagnosis', async (t) => {
  const f = await fixture(t);
  const gap = {
    sourceSha256: f.job.sourceSha256,
    firstObservationId: randomUUID(),
    lastObservationId: randomUUID(),
    stateSha256: hash('stable observed stage'),
    phase: 'draft',
    field: 'round',
    observedValue: 5,
    ruleValues: [0, 1, 2, 3, 4, 6],
    confirmedInputActions: f.job.inputActions,
    unchangedMs: 4010,
    observedInputActionIds: ['game:pick:0', 'game:confirm'],
    omittedActionCount: 0,
  };
  const result = { ...f.job, lastObservedState: { phase: 'draft', round: 5 } };
  f.save({ ...result, stageRuleGap: gap });
  f.save({ ...result, id: randomUUID(), stageRuleGap: { ...gap, sourceSha256: hash('stale') } });
  f.save({ ...result, id: randomUUID(), stageRuleGap: { ...gap, observedValue: 6 } });
  const [actual, stale, mismatched] = f.receipt().operations.map((op: any) => op.playtestEvidence);
  assert.deepEqual(actual.stageRuleGap, { ...gap, diagnosticOnly: true });
  assert.equal(stale.stageRuleGap, undefined);
  assert.equal(mismatched.stageRuleGap, undefined);
  assert.equal(mismatched.status, 'failed');
});

test('the Main handoff distinguishes a stalled rule effect from a gameplay assertion', async (t) => {
  const f = await fixture(t);
  const gap = {
    sourceSha256: f.job.sourceSha256,
    firstObservationId: randomUUID(),
    lastObservationId: randomUUID(),
    inputObservationId: randomUUID(),
    stateSha256: hash('stable after confirmed input'),
    ruleIndex: 1,
    actionId: 'game:pick-first',
    confirmedInputActions: f.job.inputActions,
    unchangedMs: 4010,
    observedInputActionIds: ['game:pick-first', 'game:pick-second'],
    omittedActionCount: 0,
  };
  f.save({ ...f.job, ruleEffectGap: gap });
  f.save({
    ...f.job,
    id: randomUUID(),
    ruleEffectGap: { ...gap, confirmedInputActions: gap.confirmedInputActions + 1 },
  });
  const [actual, invalid] = f.receipt().operations.map((op: any) => op.playtestEvidence);
  assert.deepEqual(actual.ruleEffectGap, { ...gap, diagnosticOnly: true });
  assert.equal(invalid.ruleEffectGap, undefined);
  assert.equal(actual.status, 'failed');
});

test('an interrupted replay can hand off an earlier same-source recipe without claiming acceptance', async (t) => {
  const f = await fixture(t);
  const prior = { playtestId: randomUUID(), inputActions: 22, sourceSha256: f.job.sourceSha256 };
  f.save({ ...f.job, status: 'interrupted', priorRulePass: prior });
  f.save({
    ...f.job,
    id: randomUUID(),
    priorRulePass: { ...prior, sourceSha256: hash('different source') },
  });
  const [actual, invalid] = f.receipt().operations.map((op: any) => op.playtestEvidence);
  assert.deepEqual(actual.priorRulePass, {
    ...prior,
    historical: true,
    grantsAcceptance: false,
  });
  assert.equal(actual.status, 'interrupted');
  assert.equal(invalid.priorRulePass, undefined);
});

test('the Main handoff retains the named capture only when the recorded pixels match the playtest', async (t) => {
  const f = await fixture(t);
  const capture = { id: 'capture-7', sha256: hash('target pixels'), seconds: 2 };
  f.save({
    ...f.job,
    captures: [capture],
    captureTargets: [
      {
        id: 'real',
        evidence: {
          sourceSha256: f.job.sourceSha256,
          captureId: capture.id,
          captureSha256: capture.sha256,
        },
      },
      {
        id: 'wrong',
        evidence: {
          sourceSha256: f.job.sourceSha256,
          captureId: capture.id,
          captureSha256: hash('different pixels'),
        },
      },
      { id: 'never' },
    ],
  });
  assert.deepEqual(f.receipt().operations[0].playtestEvidence.captureTargets, [
    { selector: 'target:real', status: 'captured', captureId: capture.id },
    { selector: 'target:never', status: 'not_captured' },
  ]);
});

test('negative facts keep declared temporal scope, while malformed identities and foreign projects remain non-evidence', async (t) => {
  const f = await fixture(t);
  f.save({
    ...f.job,
    assertions: [
      { field: 'bossLayer', op: 'gte', value: 2, observed: 3, passed: true, timing: 'ever' },
    ],
  });
  f.save({ ...f.job, projectId: randomUUID() });
  f.save({ ...f.job, id: hash('archive-is-not-job') });
  const operations = f.receipt().operations;
  assert.equal(operations[0].playtestEvidence.status, 'failed');
  assert.equal(operations[0].playtestEvidence.assertions[0].timing, 'ever');
  assert.equal(operations[1].playtestEvidence, undefined);
  assert.equal(operations[2].playtestEvidence, undefined);
});

test('a successful stage probe remains scoped to its stop condition and cannot be reported as whole-game completion', async (t) => {
  const f = await fixture(t);
  const stage = {
    ...f.job,
    status: 'passed',
    completionReason: 'stop-when',
    stopWhen: { all: [{ field: 'bossLayer', op: 'gte', value: 2 }] },
    stopEvidence: { satisfied: true },
    lastObservedState: { phase: 'battle' },
    assertions: [{ field: 'bossLayer', op: 'gte', value: 2, observed: 3, passed: true }],
  };
  f.save(stage, 'run_browser_playtest', false);
  f.save(
    { ...stage, id: randomUUID(), stopEvidence: { satisfied: false } },
    'run_browser_playtest',
    false,
  );
  const operations = f.receipt().operations;
  assert.equal(operations[0].playtestEvidence.coverage, 'stage-probe-only');
  assert.equal(operations[0].playtestEvidence.wholeGameAcceptance, false);
  assert.equal(operations[0].playtestEvidence.lastObservedPhase, 'battle');
  assert.equal(operations[0].playtestEvidence.stopConditionSatisfied, true);
  assert.equal(operations[1].playtestEvidence, undefined);
});

const realFixture = process.env.LIGHTMAO_NEGATIVE_PLAYTEST_FACT_FIXTURE;
if (realFixture)
  test('the original R727 failed archive produces exact negative facts without modifying any original byte or replaying a job', async (t) => {
    const f = await fixture(t),
      source = JSON.parse(readFileSync(realFixture, 'utf8'));
    for (const row of source.records) {
      assert.equal(hash(row.data), row.dataSha256);
      f.store.db
        .prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)')
        .run(row.kind, row.id, row.owner, row.data);
    }
    const messages = mainProgressContext(f.store, source.scope, source.goalProjection);
    const receipt = JSON.parse(messages[1].content as string).receipt;
    const operation = receipt.operations.find(
      (op: { archiveRef: string }) => op.archiveRef === source.originalArchiveId,
    );
    assert(operation);
    assert.equal(operation.isError, true);
    assert.equal(operation.recordedState, 'failed');
    assert.equal(operation.playtestEvidence.jobId, source.originalJobId);
    assert.equal(operation.playtestEvidence.status, 'failed');
    const failed = operation.playtestEvidence.assertions.find(
      (a: { field: string }) => a.field === 'bossLayer',
    );
    assert.deepEqual(
      { expected: failed.expected, observed: failed.observed, passed: failed.passed },
      { expected: 2, observed: 0, passed: false },
    );
    for (const row of source.records) {
      const stored = f.store.db
        .prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
        .get(row.kind, row.id, row.owner) as { data: string };
      assert.equal(stored.data, row.data);
    }
  });
