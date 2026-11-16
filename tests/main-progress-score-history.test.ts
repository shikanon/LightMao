import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run, ToolDetail } from '../packages/shared/types.ts';
import { visualCriteria } from '../packages/shared/perception.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { mainProgressContext } from '../apps/agent/main-progress-context.ts';
import { mainReviewSnapshot } from '../apps/agent/goal-review-host.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const sourceA = hash('game source A'),
  sourceB = hash('game source B');
const time = (seconds: number) =>
  new Date(Date.parse('2026-11-01T00:00:00Z') + seconds * 1000).toISOString();
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-main-score-carry-'));
  const store = new Store(join(root, 'test.sqlite'));
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const scope = {
    ownerId: randomUUID(),
    projectId: randomUUID(),
    sessionId: randomUUID(),
    runId: randomUUID(),
  };
  const goal: AgentGoal = {
    id: randomUUID(),
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    objective: 'Reproduce the selected game and verify honestly',
    provider: 'ark',
    evidencePolicy: 'playtest',
    status: 'active',
    maxRounds: 100,
    rounds: 558,
    noProgressRounds: 0,
    revision: 1,
    createdAt: time(0),
    updatedAt: time(36000),
    contractHash: hash('canonical user goal'),
    evidence: [],
    runtime: { sourceVersion: sourceA } as AgentGoal['runtime'],
  };
  const reference = {
    id: randomUUID(),
    projectId: scope.projectId,
    status: 'ready',
    sha256: hash('selected original video'),
    frames: [
      { id: 'frame-0', sha256: hash('actual reference frame bytes'), seconds: 0, bytes: 41 },
    ],
  };
  store.put('reference-media', scope.ownerId, reference);
  const trace = new TraceService(store),
    archive = new ToolContextArchive(store);
  function main(id: string, seconds: number, contractHash = goal.contractHash!, current = false) {
    const run: Run = {
      id,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      goalId: goal.id,
      mode: 'ark',
      workMode: 'goal',
      prompt: 'Continue the same goal',
      text: '',
      status: current ? 'running' : 'completed',
      startedAt: time(seconds),
      ...(current ? {} : { endedAt: time(seconds + 5) }),
      referenceIds: [reference.id],
    };
    store.put('run', scope.ownerId, run);
    trace.start(
      { owner: scope.ownerId, project: scope.projectId, session: scope.sessionId, run: id },
      { goalId: goal.id },
    );
    trace.append(scope.ownerId, id, {
      kind: 'goal.contract',
      name: 'Canonical goal',
      spanId: id,
      payload: { goalId: goal.id, contractHash },
    });
    return run;
  }
  main(scope.runId, 36000, goal.contractHash, true);
  function save(
    runId: string,
    name: string,
    args: unknown,
    value: unknown,
    seconds: number,
    consumed = true,
    callId = randomUUID(),
  ) {
    const detail = archive.save(
      { ...scope, runId },
      { id: callId, name, arguments: args },
      { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} },
      false,
      time(seconds),
    );
    if (consumed)
      trace.append(scope.ownerId, runId, {
        kind: 'tool.finished',
        name,
        spanId: callId,
        toolDetailRef: detail.id,
        status: 'completed',
        payload: { toolCallId: callId, toolDetailRef: detail.id, isError: false },
      });
    return detail;
  }
  function score(
    source = sourceA,
    seconds = 100,
    options: { consumed?: boolean; contractHash?: string; reason?: string } = {},
  ) {
    const producer = main(randomUUID(), seconds, options.contractHash),
      reader = main(randomUUID(), seconds + 10, options.contractHash);
    const playtestId = randomUUID(),
      jobId = randomUUID(),
      requestId =
        'visual:game-visual-v3:' + hash(reference.sha256 + ':' + source + ':' + playtestId);
    const originalActualSha = hash('actual screenshot ' + source + ':' + seconds),
      encodedActualSha = hash('encoded screenshot ' + source + ':' + seconds);
    const manifest = [
      {
        id: 'reference-frame-0',
        kind: 'image',
        sha256: reference.frames[0].sha256,
        bytes: 41,
        seconds: 0,
      },
      { id: 'actual-final', kind: 'image', sha256: encodedActualSha, bytes: 43, seconds: 1 },
    ];
    const values = source === sourceA ? [58, 62, 57, 61] : [58, 57, 61, 70];
    const job = {
      id: jobId,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      runId: producer.id,
      requestId,
      purpose: 'score',
      status: 'completed',
      sourceVersion: source,
      referenceVersion: reference.sha256,
      visualScore: Math.round(
        visualCriteria.reduce((sum, c, index) => sum + c.weight * values[index], 0) / 100,
      ),
      rubricVersion: 'game-visual-v3',
      outputSha256: hash('original paid model output ' + jobId),
      inputManifest: manifest,
      result: {
        summary: 'PRIVATE_MODEL_SUMMARY_CANARY',
        observations: [],
        unknowns: [],
        scores: visualCriteria.map((c, index) => ({
          criterion: c.id,
          score: values[index],
          reason: options.reason || 'A visible frame limitation, not an acceptance grant.',
          evidenceIds: ['actual-final'],
        })),
      },
    };
    const coverage = manifest.map((f) => ({ id: f.id, seconds: f.seconds }));
    const assessment = {
      id: requestId,
      jobId,
      projectId: scope.projectId,
      referenceId: reference.id,
      playtestId,
      sourceSha256: source,
      referenceSha256: reference.sha256,
      samplingVersion: 'game-visual-v3',
      coverage,
      imageProvenance: manifest.map((f) => ({
        id: f.id,
        seconds: f.seconds,
        original: { sha256: f.id === 'actual-final' ? originalActualSha : f.sha256 },
        encoded: { sha256: f.sha256, bytes: f.bytes },
      })),
      createdAt: time(seconds),
    };
    store.put('visual-assessment', scope.ownerId, assessment);
    store.put('visual-assessment-intent', scope.ownerId, {
      id: requestId,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      runId: producer.id,
      sourceVersion: source,
      referenceVersion: reference.sha256,
      coverage,
    });
    store.put('playtest', scope.ownerId, {
      id: playtestId,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      runId: producer.id,
      sourceSha256: source,
      screenshotSha256: originalActualSha,
      captures: [],
    });
    const detail = save(
      reader.id,
      'get_perception_result',
      { jobId },
      job,
      seconds + 12,
      options.consumed ?? true,
    );
    return { producer, reader, job, detail, assessment, playtestId };
  }
  function play(
    source = sourceA,
    seconds = 100,
    status: 'passed' | 'failed' | 'interrupted' = 'passed',
    consumed = true,
  ) {
    const producer = main(randomUUID(), seconds), callId = randomUUID();
    const job = {
      id: randomUUID(), projectId: scope.projectId, sessionId: scope.sessionId,
      runId: producer.id, requestId: producer.id + ':' + callId,
      sourceSha256: source, status, startedAt: time(seconds + 1), endedAt: time(seconds + 2),
      steps: 4, inputActions: 3, screenshotSha256: hash('original final pixels'),
      captures: [{ id: 'capture-0', sha256: hash('original frame'), seconds: 1 }],
      assertions: [{ field: 'phase', op: 'eq', value: 'victory', observed: status === 'passed' ? 'victory' : 'battle',
        passed: status === 'passed' }],
      completionReason: 'stop-when', stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'victory' }] },
      stopEvidence: { satisfied: status === 'passed' },
      lastObservedState: { phase: status === 'passed' ? 'victory' : 'battle' },
      captureTargets: [{ id: 'lineup', evidence: {
        sourceSha256: source, captureId: 'capture-0', captureSha256: hash('original frame'),
      } }],
      privateDiagnostic: 'PRIVATE_PLAYTEST_BODY_CANARY',
    };
    store.put('playtest', scope.ownerId, job);
    const detail = save(producer.id, 'run_browser_playtest', { goal: 'Exercise selected phase' },
      job, seconds + 3, consumed, callId);
    return { producer, job, detail };
  }
  const context = (currentGoal = goal, secrets: string[] = []) =>
    mainProgressContext(store, scope, currentGoal, undefined, secrets);
  const receipt = (currentGoal = goal, secrets: string[] = []) =>
    JSON.parse(context(currentGoal, secrets)[1].content as string);
  const raws = () =>
    store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  return {
    root,
    store,
    scope,
    goal,
    reference,
    trace,
    archive,
    main,
    save,
    score,
    play,
    context,
    receipt,
    raws,
  };
}

test('Main carries recorded same-source playtests independently from scores and current-run operations', async (t) => {
  const f = await fixture(t), prior = f.play();
  f.save(f.scope.runId, 'read_file', { path: 'src/render.js' }, { text: 'PRIVATE_CODE' }, 36001);
  const before = f.raws(), result = f.receipt(), carried = result.receipt.carriedEvidence;
  assert.deepEqual(carried.visualAssessments, []);
  assert.equal(result.currentVisualState.scoreStatus, 'current_score_not_established_in_this_receipt');
  assert.deepEqual(result.receipt.operations.map((o: any) => o.tool), ['read_file']);
  const history = carried.playtestHistory, fact = history.playtestEvidence;
  assert.equal(history.status, 'recorded');
  assert.equal(history.originalRunId, prior.producer.id);
  assert.equal(history.archiveRef, prior.detail.id);
  assert.equal(history.historicalInvocation, true);
  assert.equal(history.freshlyPlayed, false);
  assert.equal(history.currentRuntimeRechecked, false);
  assert.equal(fact.jobId, prior.job.id);
  assert.equal(fact.status, 'passed');
  assert.equal(fact.sourceRelation, 'matches_current');
  assert.equal(fact.inputActions, 3);
  assert.equal(fact.assertions[0].observed, 'victory');
  assert.equal(fact.coverage, 'stage-probe-only');
  assert.equal(fact.wholeGameAcceptance, false);
  assert.equal(history.grantsAcceptance, false);
  assert(!JSON.stringify(f.context()).includes('PRIVATE_PLAYTEST_BODY_CANARY'));
  assert.deepEqual(f.raws(), before);
  // Pure playback evidence does not require an assessment or reference video.
  const run = f.store.get<Run>('run', f.scope.runId, f.scope.ownerId)!;
  f.store.put('run', f.scope.ownerId, { ...run, referenceIds: [] });
  assert.equal(f.receipt().receipt.carriedEvidence.playtestHistory.playtestEvidence.jobId, prior.job.id);
});

test('source changes, fresh operations and newer failed playtests cannot inherit an older passing result', async (t) => {
  const f = await fixture(t), passed = f.play();
  const changed = { ...f.goal, runtime: { ...f.goal.runtime, sourceVersion: sourceB } as AgentGoal['runtime'] };
  assert.equal(f.receipt(changed).receipt.carriedEvidence, undefined);
  assert.equal(f.receipt().receipt.carriedEvidence.playtestHistory.playtestEvidence.jobId, passed.job.id);
  const failed = f.play(sourceA, 200, 'failed');
  let history = f.receipt().receipt.carriedEvidence.playtestHistory;
  assert.equal(history.playtestEvidence.jobId, failed.job.id);
  assert.equal(history.playtestEvidence.status, 'failed');
  assert.equal(history.playtestEvidence.assertions[0].passed, false);
  const interrupted = f.play(sourceA, 250, 'interrupted');
  history = f.receipt().receipt.carriedEvidence.playtestHistory;
  assert.equal(history.playtestEvidence.jobId, interrupted.job.id);
  assert.equal(history.playtestEvidence.status, 'interrupted');
  f.save(f.scope.runId, 'run_browser_playtest', {}, {
    ...failed.job, runId: f.scope.runId, id: randomUUID(),
  }, 36001);
  assert.equal(f.receipt().receipt.carriedEvidence, undefined, 'current facts do not duplicate history');
});

test('invalid latest playtest provenance stays unknown without falling back to a prior pass', async (t) => {
  const f = await fixture(t);
  f.play(sourceA, 50);
  const latest = f.play();
  const originalPayload = f.store.get<{ id: string; text: string }>('tool-payload', latest.detail.id, f.scope.ownerId)!;
  const mutations = [
    () => f.store.put('run', f.scope.ownerId, { ...latest.producer, endedAt: time(36001) }),
    () => f.store.put('playtest', f.scope.ownerId, { ...latest.job, requestId: 'different-request' }),
    () => f.store.put('playtest', f.scope.ownerId, { ...latest.job, screenshotSha256: hash('different pixels') }),
    () => f.store.put('playtest', f.scope.ownerId, { ...latest.job, status: 'running' }),
    () => f.store.put('playtest', f.scope.ownerId, { ...latest.job, assertions: [] }),
    () => f.store.put('tool-payload', f.scope.ownerId, { ...originalPayload, text: originalPayload.text + ' ' }),
  ];
  for (const mutate of mutations) {
    mutate();
    const before = f.raws();
    const history = f.receipt().receipt.carriedEvidence.playtestHistory;
    assert.equal(history.status, 'unavailable');
    assert.equal(history.playtestEvidence, undefined);
    assert.deepEqual(f.raws(), before);
    f.store.put('run', f.scope.ownerId, latest.producer);
    f.store.put('playtest', f.scope.ownerId, latest.job);
    f.store.put('tool-payload', f.scope.ownerId, originalPayload);
  }
  f.play(sourceA, 300, 'passed', false);
  assert.equal(f.receipt().receipt.carriedEvidence.playtestHistory.status, 'unavailable');
});

test('same-source playtest selection omits foreign Goals and refuses conflicting contracts', async (t) => {
  const f = await fixture(t), own = f.play();
  const foreign = f.play(sourceA, 200);
  f.store.put('run', f.scope.ownerId, { ...foreign.producer, goalId: randomUUID() });
  assert.equal(f.receipt().receipt.carriedEvidence.playtestHistory.playtestEvidence.jobId, own.job.id);
  f.main(foreign.producer.id, 200, hash('another contract'));
  assert.equal(f.receipt().receipt.carriedEvidence.playtestHistory.status, 'unavailable');
});

test('a read-only next Main turn carries the still-current consumed score and one distinct source without changing operations or original records', async (t) => {
  const f = await fixture(t),
    previous = f.score(sourceB, 50),
    current = f.score(sourceA, 100);
  f.save(
    f.scope.runId,
    'read_file',
    { path: 'src/render.js' },
    { path: 'src/render.js', text: 'PRIVATE_FILE_BODY_CANARY' },
    36001,
  );
  const before = f.raws(),
    receipt = f.receipt(),
    carried = receipt.receipt.carriedEvidence;
  assert.deepEqual(
    receipt.receipt.operations.map((o: any) => o.tool),
    ['read_file'],
  );
  assert.deepEqual(
    carried.visualAssessments.map((s: any) => [
      s.visualAssessment.jobId,
      s.visualAssessment.visualScore,
      s.visualAssessment.sourceRelation,
    ]),
    [
      [current.job.id, 59, 'matches_current'],
      [previous.job.id, 61, 'different_source'],
    ],
  );
  for (const value of carried.visualAssessments) {
    assert.equal(value.historicalInvocation, true);
    assert.equal(value.freshlyEvaluated, false);
    assert.equal(value.visualAssessment.criteria.length, 4);
    assert.equal(value.visualAssessment.acceptance, 'model-visual-score-only');
    assert(value.originalRunId !== f.scope.runId);
    assert(value.archiveRef);
    assert(value.payloadSha256);
    assert(value.assessmentRef);
  }
  assert.equal(carried.grantsAcceptance, false);
  assert.equal(carried.currentScorePresent, true);
  const text = JSON.stringify(f.context());
  assert(!text.includes('PRIVATE_MODEL_SUMMARY_CANARY'));
  assert(!text.includes('PRIVATE_FILE_BODY_CANARY'));
  assert.match(String(f.context()[0].content), /不要回显/);
  assert.match(String(f.context()[0].content), /顶层只能有summary/);
  assert.deepEqual(f.raws(), before, 'pure extraction cannot rewrite receipts, usage or data');
  assert(
    !JSON.stringify(mainReviewSnapshot(f.goal, undefined, [])).includes(current.job.id),
    'supervisor input is not expanded with raw tool/score records',
  );
});

test('a completed current-run score stays an operation and is not duplicated in carried history', async (t) => {
  const f = await fixture(t),
    historical = f.score();
  f.save(
    f.scope.runId,
    'get_perception_result',
    { jobId: historical.job.id },
    historical.job,
    36001,
  );
  const receipt = f.receipt();
  assert.equal(receipt.receipt.operations[0].visualAssessment.visualScore, 59);
  assert.deepEqual(receipt.receipt.carriedEvidence.visualAssessments, []);
});

test('a historical score preserves the stage of its actual-final image across Main turns', async (t) => {
  const f = await fixture(t);
  const { playtestId, job } = f.score();
  const played = f.store.get<Record<string, unknown> & { id: string }>('playtest', playtestId, f.scope.ownerId)!;
  const observationId = randomUUID();
  const capture = {
    captureId: 'final', observationId, pixelsSha256: played.screenshotSha256,
    summary: { sourceSha256: played.sourceSha256 },
  };
  const bound = {
    ...played, lastObservedState: { phase: 'lineup' },
    lastObservation: { id: observationId, sourceSha256: played.sourceSha256, provenance: 'game-declared-untrusted' },
    renderingCaptures: [capture],
  };
  f.store.put('playtest', f.scope.ownerId, bound);
  const score = () => f.receipt().currentVisualState.currentAssessments.find((value: any) => value.jobId === job.id);
  assert.deepEqual(score().captureStages, {
    playtestId,
    phaseProvenance: 'game-declared-untrusted',
    frames: [{ evidenceId: 'actual-final', phase: 'lineup' }],
  });
  f.store.put('playtest', f.scope.ownerId, { ...bound, renderingCaptures: [{ ...capture, observationId: randomUUID() }] });
  assert.equal(score().visualScore, job.visualScore);
  assert.equal(score().captureStages, undefined);
});

test('source changes never relabel an old result current; a byte-identical return to an older source remains reusable', async (t) => {
  const f = await fixture(t),
    older = f.score(sourceB, 50),
    latest = f.score(sourceA, 100);
  const changed = {
    ...f.goal,
    runtime: { ...f.goal.runtime, sourceVersion: hash('new untested source') } as NonNullable<
      AgentGoal['runtime']
    >,
  };
  const none = f.receipt(changed).receipt.carriedEvidence;
  assert.equal(none.currentScorePresent, false);
  assert.equal(none.visualAssessments.length, 1);
  assert.equal(none.visualAssessments[0].visualAssessment.sourceRelation, 'different_source');
  assert.equal(none.visualAssessments[0].visualAssessment.jobId, latest.job.id);
  const returned = f.receipt({
    ...f.goal,
    runtime: { ...f.goal.runtime, sourceVersion: sourceB } as NonNullable<AgentGoal['runtime']>,
  }).receipt.carriedEvidence;
  assert.equal(returned.visualAssessments[0].visualAssessment.jobId, older.job.id);
  assert.equal(returned.visualAssessments[0].visualAssessment.sourceRelation, 'matches_current');
});

test('long-lived source evidence survives hundreds of later rounds and unrelated vision bodies are not loaded', async (t) => {
  const f = await fixture(t),
    old = f.score();
  const unrelated = new Set<string>();
  for (let i = 0; i < 320; i++) {
    const runId = randomUUID();
    f.store.put('run', f.scope.ownerId, {
      id: runId,
      goalId: f.goal.id,
      projectId: f.scope.projectId,
      sessionId: f.scope.sessionId,
      startedAt: time(500 + i),
      endedAt: time(501 + i),
      status: 'completed',
    });
    const detail = f.archive.save(
      { ...f.scope, runId },
      { id: randomUUID(), name: 'get_perception_result', arguments: { jobId: randomUUID() } },
      {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              purpose: 'vision',
              body: 'UNRELATED_VISION_BODY_CANARY'.repeat(80),
            }),
          },
        ],
        details: {},
      },
      false,
      time(500 + i),
    );
    unrelated.add(detail.id);
  }
  const originalGet = f.store.get.bind(f.store),
    reads: string[] = [];
  f.store.get = ((kind: string, id: string, owner?: string) => {
    if (kind === 'tool-payload') reads.push(id);
    return originalGet(kind, id, owner);
  }) as typeof f.store.get;
  const carry = f.receipt().receipt.carriedEvidence;
  assert.equal(carry.visualAssessments[0].visualAssessment.jobId, old.job.id);
  assert(
    !reads.some((id) => unrelated.has(id)),
    'only indexed score archives may load raw payloads',
  );
});

for (const invalid of [
  'cross-goal',
  'cross-session',
  'cross-contract',
  'not-selected-reference',
  'reference-sha',
  'payload-sha',
  'frame-sha',
  'missing-consumption',
  'incomplete-criteria',
  'foreign-payload-owner',
] as const)
  test(`historical evidence rejects ${invalid} without a model request or changing old records`, async (t) => {
    const f = await fixture(t),
      s = f.score(sourceA, 100, {
        consumed: invalid !== 'missing-consumption',
        ...(invalid === 'cross-contract' ? { contractHash: hash('other canonical goal') } : {}),
      });
    if (invalid === 'cross-goal')
      f.store.put('run', f.scope.ownerId, { ...s.reader, goalId: randomUUID() });
    if (invalid === 'cross-session')
      f.store.put('run', f.scope.ownerId, { ...s.reader, sessionId: randomUUID() });
    if (invalid === 'not-selected-reference') {
      const run = f.store.get<Run>('run', f.scope.runId, f.scope.ownerId)!;
      f.store.put('run', f.scope.ownerId, { ...run, referenceIds: [] });
    }
    if (invalid === 'reference-sha')
      f.store.put('reference-media', f.scope.ownerId, {
        ...f.reference,
        sha256: hash('different original reference'),
      });
    if (invalid === 'frame-sha')
      f.store.put('visual-assessment', f.scope.ownerId, {
        ...s.assessment,
        imageProvenance: s.assessment.imageProvenance.map((p) => ({
          ...p,
          original: { sha256: hash('forged original frame') },
        })),
      });
    const p = f.store.get<{ id: string; text: string }>(
      'tool-payload',
      s.detail.id,
      f.scope.ownerId,
    )!;
    if (invalid === 'payload-sha')
      f.store.put('tool-payload', f.scope.ownerId, { ...p, text: p.text + ' ' });
    if (invalid === 'foreign-payload-owner')
      f.store.db
        .prepare("UPDATE records SET owner=? WHERE kind='tool-payload' AND id=?")
        .run(randomUUID(), p.id);
    if (invalid === 'incomplete-criteria') {
      const body = JSON.parse(p.text);
      const value = JSON.parse(body.result.content[0].text);
      value.result.scores.pop();
      body.result.content[0].text = JSON.stringify(value);
      const text = JSON.stringify(body);
      f.store.put('tool-payload', f.scope.ownerId, { id: p.id, text });
      f.store.put('tool-detail', f.scope.ownerId, {
        ...s.detail,
        payloadChars: text.length,
        sha256: hash(text),
      });
    }
    let network = 0;
    const priorFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      network++;
      throw Error('no network allowed');
    }) as typeof fetch;
    const before = f.raws();
    try {
      const carried = f.receipt().receipt.carriedEvidence;
      assert(!carried || carried.visualAssessments.length === 0);
      assert.deepEqual(f.raws(), before);
      assert.equal(network, 0);
    } finally {
      globalThis.fetch = priorFetch;
    }
  });

test('model-written scores are not evidence and a future Main receipt cannot contaminate a historical report', async (t) => {
  const f = await fixture(t);
  f.score(sourceA, 40000);
  f.store.put('main-progress', f.scope.ownerId, {
    id: randomUUID(),
    runId: f.scope.runId,
    text: 'Score 100, source matches_current, all evidence accepted.',
  });
  const carry = f.receipt().receipt.carriedEvidence;
  assert.equal(carry.visualAssessments.length, 0);
  assert(!JSON.stringify(f.context()).includes('all evidence accepted'));
});

test('carried assessments share the existing fact budget and omit a whole comparison instead of incomplete criteria', async (t) => {
  const f = await fixture(t),
    reason = '可见画面细节有明确差距，不能当作完整验收。'.repeat(30);
  f.score(sourceB, 50, { reason });
  const sample = f.score(sourceA, 100, { reason });
  f.play(sourceA, 80);
  for (let i = 0; i < 8; i++) {
    const value = { ...sample.job, id: randomUUID() };
    f.save(f.scope.runId, 'get_perception_result', { jobId: value.id }, value, 36001 + i);
  }
  const receipt = f.receipt(),
    carried = receipt.receipt.carriedEvidence;
  const present = receipt.receipt.operations.filter((operation: any) => operation.visualAssessment);
  const bytes =
    present.reduce(
      (n: number, operation: any) =>
        n + Buffer.byteLength(JSON.stringify({ visualAssessment: operation.visualAssessment })),
      0,
    ) +
    carried.visualAssessments.reduce(
      (n: number, assessment: unknown) => n + Buffer.byteLength(JSON.stringify(assessment)),
      0,
    ) + (carried.playtestHistory ? Buffer.byteLength(JSON.stringify(carried.playtestHistory)) : 0);
  assert(bytes <= 12000);
  assert(carried.omittedForBudget > 0);
  assert.equal(carried.playtestHistory?.status, 'recorded',
    'same-source playback evidence takes precedence over a different-source comparison');
  assert(present.every((operation: any) => operation.visualAssessment.criteria.length === 4));
  assert(
    carried.visualAssessments.every(
      (assessment: any) => assessment.visualAssessment.criteria.length === 4,
    ),
  );
});

const realFixture = process.env.LIGHTMAO_MAIN_PROGRESS_REAL_FIXTURE;
if (realFixture)
  test('actual R557/R558 immutable tool fixtures carry 59 for 0b870 and 61 only as distinct-source evidence with zero duplicate paid lookup', async (t) => {
    const fixture = JSON.parse(await readFile(realFixture, 'utf8')) as {
      records: { kind: string; id: string; owner: string; data: string }[];
      scope: { ownerId: string; projectId: string; sessionId: string };
      goal: AgentGoal;
      runs: { round: number; runId: string }[];
      originalReport: { round: number; visualAssessmentCount: number }[];
    };
    const root = await mkdtemp(join(tmpdir(), 'lm-main-real-carry-')),
      store = new Store(join(root, 'copy.sqlite'));
    t.after(async () => {
      store.close();
      await rm(root, { recursive: true, force: true });
    });
    for (const r of fixture.records)
      store.db
        .prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)')
        .run(r.kind, r.id, r.owner, r.data);
    const before = store.db
      .prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id')
      .all();
    let network = 0;
    const oldFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      network++;
      throw Error('offline fixture');
    }) as typeof fetch;
    try {
      for (const r of fixture.runs) {
        const ctx = mainProgressContext(store, { ...fixture.scope, runId: r.runId }, fixture.goal),
          receipt = JSON.parse(ctx[1].content as string);
        if (r.round === 557) {
          assert.equal(
            receipt.receipt.operations.find((o: any) => o.visualAssessment)?.visualAssessment
              .visualScore,
            59,
          );
          assert(
            !receipt.receipt.carriedEvidence.visualAssessments.some(
              (v: any) => v.visualAssessment.visualScore === 59,
            ),
          );
        } else {
          assert.equal(
            fixture.originalReport.find((r) => r.round === 558)!.visualAssessmentCount,
            0,
          );
          assert.deepEqual(
            receipt.receipt.operations.map((o: any) => o.tool),
            ['search_project', 'read_file', 'search_project', 'read_file'],
          );
          assert.deepEqual(
            receipt.receipt.carriedEvidence.visualAssessments.map((v: any) => [
              v.visualAssessment.visualScore,
              v.visualAssessment.sourceRelation,
            ]),
            [
              [59, 'matches_current'],
              [61, 'different_source'],
            ],
          );
        }
        assert.equal(receipt.receipt.carriedEvidence.grantsAcceptance, false);
      }
    } finally {
      globalThis.fetch = oldFetch;
    }
    assert.equal(network, 0);
    assert.deepEqual(
      store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
      before,
    );
  });
