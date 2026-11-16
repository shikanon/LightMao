import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm, unlink, symlink, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, PlaytestJob } from '../packages/shared/types.ts';
import type { GoalQualityAttestation, GoalQualityState } from '../packages/shared/goal-quality.ts';
import type { PerceptionJob } from '../packages/shared/perception.ts';
import { visualCriteria } from '../packages/shared/perception.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { GoalQualityLedger, GOAL_QUALITY_ATTEMPT_KIND } from '../apps/agent/goal-quality.ts';
import { loadRemainingGameEvidence } from '../apps/agent/remaining-game-evidence.ts';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const hash = (value: unknown) => sha(JSON.stringify(value));
const owner = 'quality-owner',
  project = 'quality-project',
  session = 'quality-session';
const png = (color: number) =>
  encodePng({ width: 1, height: 1, data: new Uint8Array([color % 256, 60, 90, 255]) });

test('verified current-source assessment scheduling survives repeat reads and random recaptures without minting more implementation identities', async (t) => {
  const f = await fixture(t),
    a = await f.candidate({ code: 'stable game', score: 50 });
  const current = () => f.store.get<AgentGoal>('agent-goal', f.goal.id, owner)!;
  const setSource = (source: string) =>
    f.store.put('agent-goal', owner, {
      ...current(),
      runtime: { ...current().runtime!, sourceVersion: source },
    });
  setSource(a.source);
  assert.equal(f.ledger.coordinationKey(owner, current()), undefined);
  await f.observe(a);
  const key = f.ledger.coordinationKey(owner, current());
  assert(key);
  const before = JSON.stringify(
    f.store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
  );
  assert.equal(f.ledger.coordinationKey(owner, current()), key);
  assert.equal(
    JSON.stringify(
      f.store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
    ),
    before,
  );
  const b = await f.candidate({ code: 'stable game', score: 60, randomFrame: 80 });
  await f.observe(b);
  assert.equal(
    f.ledger.coordinationKey(owner, current()),
    key,
    'new job/capture/score wording is the same implementation',
  );
  const stale = current();
  const c = await f.candidate({ code: 'actual new game', score: 58 });
  setSource(c.source);
  assert.equal(f.ledger.coordinationKey(owner, stale), undefined);
  assert.equal(f.ledger.coordinationKey(owner, current()), undefined);
  await f.observe(c);
  assert.notEqual(f.ledger.coordinationKey(owner, current()), key);
  f.store.put('agent-goal', owner, { ...current(), status: 'paused' });
  assert.equal(f.ledger.coordinationKey(owner, current()), undefined);
  f.store.put('agent-goal', owner, { ...current(), status: 'active' });
  f.store.remove('visual-assessment', c.assessment.id, owner);
  assert.throws(() => f.ledger.coordinationKey(owner, current()), /原件/);
});
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'lm-goal-quality-')),
    previewRoot = join(root, 'playtests'),
    store = new Store(join(root, 'private.sqlite'));
  let clock = Date.parse('2026-11-04T01:00:00.000Z'),
    counter = 0;
  const goal: AgentGoal = {
    id: randomUUID(),
    projectId: project,
    sessionId: session,
    objective: 'Build a game with real visual validation.',
    provider: 'ark',
    evidencePolicy: 'playtest',
    executionPolicy: 'continuous-v1',
    status: 'active',
    visualMinScore: 85,
    contractHash: sha('unaltered user contract'),
    maxRounds: 1,
    rounds: 350,
    noProgressRounds: 7,
    revision: 9,
    createdAt: new Date(clock).toISOString(),
    updatedAt: new Date(clock).toISOString(),
    evidence: [],
    runtime: {
      checkpointId: 'existing-core-checkpoint',
      action: 'continue',
      repeatedOperation: 2,
      repeatedFailure: 2,
      noProgressCheckpoints: 7,
      validationDebt: 1,
      verifiedEvidence: [],
      activeErrors: [],
      unresolvedChildren: 0,
      conflictedLeases: 0,
      strategyRevision: 3,
      cycle: ['core-loop-sentinel'],
      readCoverage: [
        {
          path: 'render.js',
          fileSha256: sha('known source'),
          totalChars: 80,
          ranges: [[0, 80]],
          archiveRefs: ['original-archive'],
        },
      ],
      findings: [],
      strategyAttempt: { reviewId: 'original-review', status: 'pending' },
    },
  };
  store.put('agent-goal', owner, goal);
  const refBytes = png(10),
    reference = {
      id: randomUUID(),
      projectId: project,
      status: 'ready',
      sha256: sha('original reference video'),
      frames: [{ id: 'frame-0', seconds: 0, bytes: refBytes.length, sha256: sha(refBytes) }],
    };
  store.put('reference-media', owner, reference);
  const jobs = new Map<string, PerceptionJob>(),
    calls: { method: string; url: string }[] = [];
  const server = createServer((req, res) => {
    calls.push({ method: req.method!, url: req.url! });
    const job = jobs.get(req.url?.slice('/api/perception/'.length) || '');
    if (
      req.method !== 'GET' ||
      req.headers.authorization !== 'Bearer scoped-fixture' ||
      !req.url?.startsWith('/api/perception/') ||
      !job
    ) {
      res.writeHead(404);
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...job, transportPrivate: 'CANARY_PRIVATE_TRANSPORT' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const ledger = new GoalQualityLedger({ store, previewRoot, clock: () => clock++ });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  async function candidate(
    options: {
      code?: string;
      score?: number;
      passed?: boolean;
      model?: string;
      rubric?: string;
      randomFrame?: number;
      path?: string;
    } = {},
  ) {
    const index = ++counter,
      text = options.code ?? 'render({ y: ' + index + ' })',
      bytes = Buffer.from(text),
      previewId = randomUUID(),
      folder = join(previewRoot, owner, previewId),
      relative = options.path ?? 'render.js',
      sourceFile = join(folder, 'project', relative);
    await mkdir(dirname(sourceFile), { recursive: true });
    await writeFile(sourceFile, bytes);
    const files = [{ path: relative, bytes: bytes.length, sha256: sha(bytes) }],
      source = hash(files),
      runId = randomUUID(),
      playtestId = randomUUID(),
      passed = options.passed ?? true,
      endedAt = new Date(clock + index * 1000).toISOString(),
      actual = png(options.randomFrame ?? index),
      value = options.score ?? 68;
    const play: PlaytestJob = {
      id: playtestId,
      projectId: project,
      sessionId: session,
      runId,
      requestId: randomUUID(),
      status: passed ? 'passed' : 'failed',
      goal: 'CANARY_GAME_SELF_REPORT',
      startedAt: new Date(clock).toISOString(),
      endedAt,
      previewId,
      sourceSha256: source,
      steps: 2,
      inputActions: 1,
      requestIds: [],
      assertions: [{ field: 'phase', op: 'eq', value: 'won', passed }],
      captures: [],
      screenshotSha256: sha(actual),
      finalCaptureSeconds: index + 0.1,
    };
    const imageProvenance = [
      { id: 'reference-frame-0', seconds: 0, bytes: refBytes },
      { id: 'actual-final', seconds: play.finalCaptureSeconds!, bytes: actual },
    ].map((f) => ({
      id: f.id,
      seconds: f.seconds,
      version: 'perception-image-transport-v1',
      original: { sha256: sha(f.bytes), bytes: f.bytes.length, mime: 'image/png' },
      encoded: { sha256: sha(f.bytes), bytes: f.bytes.length, mime: 'image/png' },
      method: 'original',
      alpha: 'unchanged',
    }));
    const assessmentId =
        'visual:game-visual-v3:' + sha(reference.sha256 + ':' + source + ':' + playtestId),
      job: PerceptionJob = {
        id: randomUUID(),
        requestId: assessmentId,
        projectId: project,
        sessionId: session,
        runId,
        purpose: 'score',
        model: options.model ?? 'fixture-vision',
        status: 'completed',
        createdAt: endedAt,
        updatedAt: endedAt,
        inputSha256: sha('input ' + index),
        sourceVersion: source,
        referenceVersion: reference.sha256,
        visualScore: value,
        rubricVersion: options.rubric ?? 'game-visual-v3',
        outputSha256: sha('exact original model response ' + index),
        inputManifest: imageProvenance.map((p) => ({
          id: p.id,
          seconds: p.seconds,
          kind: 'image',
          sha256: p.encoded.sha256,
          bytes: p.encoded.bytes,
        })),
        result: {
          summary: 'CANARY_MODEL_SUMMARY',
          unknowns: ['CANARY_MODEL_UNKNOWNS'],
          observations: [],
          scores: visualCriteria.map((c) => ({
            criterion: c.id,
            score: value,
            evidenceIds: ['actual-final'],
            reason: 'Observed visual criterion only.',
          })),
        },
      };
    const assessment = {
      id: assessmentId,
      projectId: project,
      jobId: job.id,
      referenceId: reference.id,
      playtestId,
      sourceSha256: source,
      referenceSha256: reference.sha256,
      coverage: imageProvenance.map(({ id, seconds }) => ({ id, seconds })),
      imageProvenance,
      samplingVersion: 'game-visual-v3',
      createdAt: endedAt,
    };
    store.put('run', owner, {
      id: runId,
      projectId: project,
      sessionId: session,
      goalId: goal.id,
      status: 'completed',
    });
    store.put('playtest', owner, play);
    store.put('visual-assessment', owner, assessment);
    store.put('visual-assessment-intent', owner, {
      id: assessmentId,
      sessionId: session,
      coverage: assessment.coverage,
      imageProvenance,
    });
    store.put('game-preview', owner, {
      id: previewId,
      ownerId: owner,
      projectId: project,
      sessionId: session,
      folder,
      sourceSha256: source,
      snapshot: { sha256: source, files },
    });
    jobs.set(job.id, job);
    const optionsForLoader = {
      store,
      owner,
      goal,
      projectId: project,
      sessionId: session,
      currentSourceSha256: source,
      referenceSources: [{ id: reference.id, sha256: reference.sha256 }],
      externalStateConfirmed: true,
      getPerception: async (id: string) => {
        const r = await fetch(url + '/api/perception/' + encodeURIComponent(id), {
          method: 'GET',
          headers: { authorization: 'Bearer scoped-fixture' },
          redirect: 'error',
        });
        if (!r.ok) throw Error('GET refused');
        return r.json();
      },
    };
    return { source, play, job, assessment, sourceFile, text, options: optionsForLoader };
  }
  async function observe(c: Awaited<ReturnType<typeof candidate>>, customLedger = ledger) {
    let state: GoalQualityState | undefined, attestation: GoalQualityAttestation | undefined;
    const remaining = await loadRemainingGameEvidence({
      ...c.options,
      onVerifiedAssessment: async (a) => {
        attestation = a;
        state = await customLedger.record(owner, a);
      },
    });
    return { remaining, state, attestation };
  }
  const scope = (source?: string) => ({
    goalId: goal.id,
    projectId: project,
    sessionId: session,
    contractHash: goal.contractHash!,
    currentSourceSha256: source,
  });
  return {
    root,
    previewRoot,
    store,
    goal,
    reference,
    ledger,
    calls,
    jobs,
    candidate,
    observe,
    scope,
  };
}

test('actual authenticated GET callback records high and low scores only after complete receipt verification, with immutable diagnostic scope and no Goal changes', async (t) => {
  const f = await fixture(t),
    c = await f.candidate(),
    before = JSON.stringify(f.store.get('agent-goal', f.goal.id, owner)),
    r = await f.observe(c);
  assert(r.state && r.remaining && r.attestation);
  assert.equal(r.state.latest.playtestId, c.play.id);
  assert.equal(r.state.latest.jobId, c.job.id);
  assert.deepEqual(
    r.state.latest.diagnostics?.criteria.map(({ id, reason, evidenceIds }) => ({
      id,
      reason,
      evidenceIds,
    })),
    c.job.result!.scores!.map(({ criterion, reason, evidenceIds }) => ({
      id: criterion,
      reason,
      evidenceIds,
    })),
  );
  assert.deepEqual(r.state.latest.diagnostics?.referenceFrames, r.attestation.referenceFrames);
  assert.deepEqual(r.state.latest.diagnostics?.actualFrames, r.attestation.actualFrames);
  assert.equal(r.state.lowScoreDistinctSources, 1);
  assert.equal(r.state.comparisonLevel, 'family_only');
  assert.equal(r.state.bestObservedArtifact.status, 'available');
  for (const key of [
    'CANARY_MODEL_SUMMARY',
    'CANARY_MODEL_UNKNOWNS',
    'CANARY_GAME_SELF_REPORT',
    'CANARY_PRIVATE_TRANSPORT',
  ])
    assert(!JSON.stringify(r.state).includes(key));
  assert.equal(JSON.stringify(f.store.get('agent-goal', f.goal.id, owner)), before);
  assert.equal(f.calls.length, 1);
  assert(f.calls.every((c) => c.method === 'GET'));
  const high = await f.candidate({ score: 90 }),
    h = await f.observe(high);
  assert(h.state && h.attestation);
  assert.equal(h.remaining, undefined);
  assert.equal(h.state.latest.score, 90);
  assert.equal(h.state.lowScoreDistinctSources, 0);
  assert(!('completed' in h.state));
  assert.equal(h.state.diagnosticOnly, true);
  assert.equal(f.store.get<AgentGoal>('agent-goal', f.goal.id, owner)!.status, 'active');
  const row = f.store.list<{ id: string }>(GOAL_QUALITY_ATTEMPT_KIND, owner)[0];
  assert.throws(() => f.store.remove(GOAL_QUALITY_ATTEMPT_KIND, row.id, owner), /immutable/);
});

test('diagnostic projection survives restart with the exact original reason hash, UTF8 excerpts and no rewriting of historical attempts or Goal progress', async (t) => {
  const f = await fixture(t),
    c = await f.candidate(),
    reason = '中文😀参考构图与主体比例仍待同阶段核对。'.repeat(40);
  for (const score of c.job.result!.scores!) score.reason = reason;
  const goalBefore = JSON.stringify(f.store.get('agent-goal', f.goal.id, owner));
  const observed = await f.observe(c);
  assert(observed.state);
  const original = f.store.db
    .prepare('SELECT data FROM records WHERE kind=? AND owner=?')
    .all(GOAL_QUALITY_ATTEMPT_KIND, owner);
  const d = observed.state.latest.diagnostics!;
  assert(
    d.criteria.every(
      (c) =>
        Buffer.byteLength(c.reason) <= 600 &&
        c.excerptOnly &&
        c.originalBytes === Buffer.byteLength(reason) &&
        c.reasonSha256 === sha(reason) &&
        !c.reason.includes('\uFFFD'),
    ),
  );
  assert.deepEqual(
    d.actualFrames.map((f) => ({ id: f.id, sha256: f.sha256, seconds: f.seconds })),
    observed.attestation!.actualFrames.map((f) => ({
      id: f.id,
      sha256: f.sha256,
      seconds: f.seconds,
    })),
  );
  const reloaded = await new GoalQualityLedger({
    store: f.store,
    previewRoot: f.previewRoot,
  }).state(owner, f.scope(c.source));
  assert.deepEqual(reloaded!.latest.diagnostics, d);
  assert.deepEqual(reloaded!.diagnosisPlan, observed.state.diagnosisPlan);
  assert.equal(reloaded!.diagnosisPlan!.sourceVersion, c.source);
  assert.deepEqual(reloaded!.diagnosisPlan!.order, [
    'phase-alignment',
    'resource-assembly',
    'composition',
    'asset-technical-qa',
    'presentation',
  ]);
  assert.deepEqual(
    f.store.db
      .prepare('SELECT data FROM records WHERE kind=? AND owner=?')
      .all(GOAL_QUALITY_ATTEMPT_KIND, owner),
    original,
  );
  assert.equal(JSON.stringify(f.store.get('agent-goal', f.goal.id, owner)), goalBefore);
  d.actualFrames[0].sha256 = '0'.repeat(64);
  assert.notDeepEqual(
    (await f.ledger.state(owner, f.scope(c.source)))!.latest.diagnostics!.actualFrames,
    d.actualFrames,
    'Returned arrays cannot mutate the immutable evidence',
  );
  assert.equal(
    f.calls.length,
    1,
    'Restart projection does not make a new provider or receipt request',
  );
});

test('geometry edits and real new-source low scores do not wash quality stagnation; more than 64 implementations continue without a Goal limit', async (t) => {
  const f = await fixture(t),
    before = JSON.stringify(f.goal);
  let state: GoalQualityState | undefined, firstSignal: string | undefined;
  for (let i = 0; i < 65; i++) {
    const c = await f.candidate({
        code: 'geometry.y=' + i,
        score: i === 0 ? 68 : i === 1 ? 61 : 62,
      }),
      r = await f.observe(c);
    state = r.state;
    assert(state);
    assert.equal(state.lowScoreDistinctSources, i + 1);
    assert.equal(state.distinctSources, i + 1);
    if (i >= 2) {
      assert.equal(state.signal, 'change_strategy');
      firstSignal ??= state.signalKey;
      assert.equal(state.signalKey, firstSignal);
    }
  }
  assert.equal(state!.bestObserved!.score, 68);
  assert.equal(state!.latest.score, 62);
  assert.equal(state!.trend, 'apparent_regression');
  assert.equal(state!.comparisonLevel, 'family_only');
  assert.equal(JSON.stringify(f.store.get('agent-goal', f.goal.id, owner)), before);
  assert.equal(f.goal.maxRounds, 1);
  assert.equal(f.goal.rounds, 350);
  assert(f.calls.every((c) => c.method === 'GET'));
});

test('same source with new job UUID, random frames or response wording remains one implementation; replay and restart preserve immutable observations and streaks', async (t) => {
  const f = await fixture(t),
    a = await f.candidate({ code: 'same geometry', score: 68 }),
    first = await f.observe(a);
  assert(first.state && first.attestation);
  const raw = JSON.stringify(f.store.list(GOAL_QUALITY_ATTEMPT_KIND, owner));
  await f.ledger.record(owner, first.attestation);
  assert.equal(JSON.stringify(f.store.list(GOAL_QUALITY_ATTEMPT_KIND, owner)), raw);
  for (let i = 0; i < 5; i++) {
    const other = await f.candidate({
        code: 'same geometry',
        score: i === 4 ? 91 : 60,
        randomFrame: 100 + i,
      }),
      r = await f.observe(other);
    assert(r.state);
    assert.equal(r.state.distinctSources, 1);
    assert.equal(r.state.lowScoreDistinctSources, 1);
    assert.equal(r.state.signal, 'none');
  }
  const restarted = new GoalQualityLedger({ store: f.store, previewRoot: f.previewRoot });
  const state = await restarted.state(owner, f.scope(a.source));
  assert(state);
  assert.equal(state.distinctSources, 1);
  assert.equal(state.lowScoreDistinctSources, 1);
  assert.equal(state.observations, 6);
  assert.equal(f.store.list(GOAL_QUALITY_ATTEMPT_KIND, owner).length, 6);
});

test('sampling differences stay family-only; judge/rubric changes create separate families, and a high failed playtest cannot displace a playable candidate', async (t) => {
  const f = await fixture(t),
    a = await f.candidate({ score: 68 }),
    r1 = await f.observe(a),
    b = await f.candidate({ score: 61, randomFrame: 90 }),
    r2 = await f.observe(b);
  assert(r1.state && r2.state);
  assert.equal(r1.state.familyKey, r2.state.familyKey);
  assert.equal(r2.state.comparisonLevel, 'family_only');
  const failed = await f.observe(await f.candidate({ score: 99, passed: false }));
  assert(failed.state);
  assert.equal(failed.state.latest.playtestPassed, false);
  assert.equal(failed.state.bestObserved!.score, 68);
  const different = await f.observe(await f.candidate({ model: 'another-judge', score: 40 }));
  assert(different.state);
  assert.notEqual(different.state.familyKey, r1.state.familyKey);
  assert.equal(different.state.distinctSources, 1);
  const rubric = await f.observe(await f.candidate({ rubric: 'game-visual-v4', score: 40 }));
  assert(rubric.state);
  assert.notEqual(rubric.state.familyKey, r1.state.familyKey);
});

test('tool prose/serialized or mutated attestations, missing originals, foreign owner/contract and stale local source bindings cannot record scores', async (t) => {
  const f = await fixture(t),
    c = await f.candidate();
  let attestation: GoalQualityAttestation | undefined;
  await loadRemainingGameEvidence({
    ...c.options,
    onVerifiedAssessment: (a) => {
      attestation = a;
    },
  });
  assert(attestation);
  await assert.rejects(f.ledger.record(owner, JSON.parse(JSON.stringify(attestation))), /宿主/);
  await assert.rejects(f.ledger.record('foreign-owner', attestation), /owner/);
  const cloned = structuredClone(attestation);
  cloned.evidence.score = 99;
  await assert.rejects(f.ledger.record(owner, cloned), /宿主/);
  attestation.model = 'forged model';
  await assert.rejects(f.ledger.record(owner, attestation), /宿主/);
  await loadRemainingGameEvidence({
    ...c.options,
    onVerifiedAssessment: (a) => {
      attestation = a;
    },
  });
  assert(attestation);
  f.store.remove('visual-assessment', c.assessment.id, owner);
  await assert.rejects(f.ledger.record(owner, attestation), /原件/);
  f.store.put('visual-assessment', owner, c.assessment);
  f.store.put('agent-goal', owner, { ...f.goal, contractHash: sha('new contract') });
  await assert.rejects(f.ledger.record(owner, attestation), /契约/);
  f.store.put('agent-goal', owner, f.goal);
  f.store.put('agent-goal', owner, { ...f.goal, projectId: 'foreign-project' });
  await assert.rejects(f.ledger.record(owner, attestation), /项目/);
  f.store.put('agent-goal', owner, { ...f.goal, sessionId: 'foreign-session' });
  await assert.rejects(f.ledger.record(owner, attestation), /会话/);
  f.store.put('agent-goal', owner, f.goal);
  f.store.put('playtest', owner, { ...c.play, sourceSha256: sha('changed source') });
  await assert.rejects(f.ledger.record(owner, attestation), /原件/);
  assert.equal(f.store.list(GOAL_QUALITY_ATTEMPT_KIND, owner).length, 0);
});

test('unknown or malformed remote output and fake image ancestry never reach the quality callback or trigger a retry', async (t) => {
  const f = await fixture(t);
  let callbacks = 0;
  for (const kind of [
    'unknown',
    'missing-output',
    'bad-score',
    'bad-weighted-score',
    'wrong-source',
    'bad-image',
  ]) {
    const c = await f.candidate();
    if (kind === 'unknown') c.job.status = 'unknown';
    if (kind === 'missing-output') delete c.job.outputSha256;
    if (kind === 'bad-score') c.job.result!.scores!.pop();
    if (kind === 'bad-weighted-score') c.job.visualScore = 99;
    if (kind === 'wrong-source') c.job.sourceVersion = sha('other source');
    if (kind === 'bad-image') c.job.inputManifest[1].sha256 = sha('false pixel');
    const before = f.calls.length,
      result = await loadRemainingGameEvidence({
        ...c.options,
        onVerifiedAssessment: () => {
          callbacks++;
        },
      });
    assert.equal(result, undefined);
    assert.equal(f.calls.length, before + 1);
  }
  assert.equal(callbacks, 0);
  assert.equal(f.store.list(GOAL_QUALITY_ATTEMPT_KIND, owner).length, 0);
  assert(f.calls.every((c) => c.method === 'GET'));
});

test('best-source byte verification is cached only while actual stat/path proofs hold; changed, missing and symlinked bytes become unavailable', async (t) => {
  const f = await fixture(t),
    c = await f.candidate(),
    r = await f.observe(c);
  assert(r.state);
  assert.equal(r.state.bestObservedArtifact.status, 'available');
  assert.equal(
    (await f.ledger.state(owner, f.scope(c.source)))!.bestObservedArtifact.status,
    'available',
  );
  const preview = f.store.get<any>('game-preview', c.play.previewId, owner);
  f.store.put('game-preview', owner, { ...preview, ownerId: 'foreign-owner' });
  assert.equal(
    (await f.ledger.state(owner, f.scope(c.source)))!.bestObservedArtifact.status,
    'unavailable',
  );
  f.store.put('game-preview', owner, preview);
  f.store.remove('visual-assessment', c.assessment.id, owner);
  assert.equal(
    (await f.ledger.state(owner, f.scope(c.source)))!.bestObservedArtifact.status,
    'unavailable',
  );
  f.store.put('visual-assessment', owner, c.assessment);
  await writeFile(c.sourceFile, 'x'.repeat(Buffer.byteLength(c.text)));
  assert.equal(
    (await f.ledger.state(owner, f.scope(c.source)))!.bestObservedArtifact.status,
    'unavailable',
  );
  await writeFile(c.sourceFile, c.text);
  assert.equal(
    (await f.ledger.state(owner, f.scope(c.source)))!.bestObservedArtifact.status,
    'available',
  );
  await unlink(c.sourceFile);
  assert.equal(
    (await f.ledger.state(owner, f.scope(c.source)))!.bestObservedArtifact.status,
    'unavailable',
  );
  const outside = join(f.root, 'external.js');
  await writeFile(outside, c.text);
  await symlink(outside, c.sourceFile);
  assert.equal(
    (await f.ledger.state(owner, f.scope(c.source)))!.bestObservedArtifact.status,
    'unavailable',
  );
  assert.equal(await readFile(outside, 'utf8'), c.text);
  const noVerifier = new GoalQualityLedger({ store: f.store });
  assert.equal(
    (await noVerifier.state(owner, f.scope(c.source)))!.bestObservedArtifact.status,
    'unavailable',
  );
});

test('historical high-scoring source is not current acceptance and no state change, external overwrite or automatic rollback occurs', async (t) => {
  const f = await fixture(t),
    c = await f.candidate({ score: 90 }),
    r = await f.observe(c);
  assert(r.state);
  const workspace = join(f.root, 'external-workspace.js');
  await writeFile(workspace, 'NEW_EXTERNAL_USER_EDIT');
  const state = await f.ledger.state(owner, f.scope(sha('new current source')));
  assert(state);
  assert.equal(state.currentRelation, 'historical_only');
  assert.equal(state.diagnosticOnly, true);
  assert.equal(state.bestObserved!.sourceVersion, c.source);
  assert.equal(state.bestObserved!.playtestId, c.play.id);
  assert(!('verifiedEvidence' in state));
  assert(!('candidate' in state));
  assert.equal(f.store.get<AgentGoal>('agent-goal', f.goal.id, owner)!.status, 'active');
  assert.equal(await readFile(workspace, 'utf8'), 'NEW_EXTERNAL_USER_EDIT');
  assert.equal(await readFile(c.sourceFile, 'utf8'), c.text);
  assert(r.attestation);
  const changedGoal = f.store.get<AgentGoal>('agent-goal', f.goal.id, owner)!;
  changedGoal.runtime!.sourceVersion = sha('host observed a new current source');
  f.store.put('agent-goal', owner, changedGoal);
  const before = JSON.stringify(changedGoal),
    late = await f.ledger.record(owner, r.attestation);
  assert.equal(late.currentRelation, 'historical_only');
  assert.equal(JSON.stringify(f.store.get('agent-goal', f.goal.id, owner)), before);
  await assert.rejects(f.ledger.state('another-owner', f.scope(c.source)), /owner/);
});

test('an internal ancestor symlink cannot reuse a cached available artifact even when its leaf inode and bytes are unchanged', async (t) => {
  const f = await fixture(t),
    c = await f.candidate({ path: 'nested/render.js' }),
    r = await f.observe(c);
  assert(r.state);
  assert.equal(r.state.bestObservedArtifact.status, 'available');
  const original = dirname(c.sourceFile),
    actual = join(dirname(original), 'actual');
  await rename(original, actual);
  await symlink(actual, original, 'dir');
  const state = await f.ledger.state(owner, f.scope(c.source));
  assert(state);
  assert.equal(state.bestObservedArtifact.status, 'unavailable');
  assert.equal(await readFile(join(actual, 'render.js'), 'utf8'), c.text);
});

test('historical-diagnostic only mints fully verified callbacks, never dispatches old-source work, and backfill preserves actual test chronology', async (t) => {
  const f = await fixture(t),
    old = await f.candidate({ score: 61 }),
    current = await f.candidate({ score: 90 });
  const present = await f.observe(current);
  assert(present.state);
  assert.equal(present.state.lowScoreDistinctSources, 0);
  let calls = 0;
  const result = await loadRemainingGameEvidence({
    ...old.options,
    sourceMode: 'historical-diagnostic',
    onVerifiedAssessment: async (a) => {
      calls++;
      await f.ledger.record(owner, a);
    },
  });
  assert.equal(result, undefined);
  assert.equal(calls, 1);
  const state = await f.ledger.state(owner, f.scope(current.source));
  assert(state);
  assert.equal(state.latest.sourceVersion, current.source);
  assert.equal(state.latest.score, 90);
  assert.equal(state.lowScoreDistinctSources, 0);
  assert.equal(state.currentRelation, 'matches_current');
  assert.equal(state.distinctSources, 2);
  const normal = await loadRemainingGameEvidence(old.options);
  assert(normal);
  assert.equal(normal.sourceSha256, old.source);
  old.job.sourceVersion = sha('forged historical source');
  assert.equal(
    await loadRemainingGameEvidence({
      ...old.options,
      sourceMode: 'historical-diagnostic',
      onVerifiedAssessment: () => {
        calls++;
      },
    }),
    undefined,
  );
  assert.equal(calls, 1);
});

test('late backfill of an older judge/rubric family does not replace the default current tested family', async (t) => {
  const f = await fixture(t),
    old = await f.candidate({ model: 'old-judge', rubric: 'game-visual-v2', score: 40 }),
    current = await f.candidate({ model: 'current-judge', score: 90 });
  const present = await f.observe(current);
  assert(present.state);
  await f.observe(old);
  const defaultState = await f.ledger.state(owner, f.scope(current.source));
  assert(defaultState);
  assert.equal(defaultState.familyKey, present.state.familyKey);
  assert.equal(defaultState.latest.jobId, current.job.id);
  assert.equal(defaultState.lowScoreDistinctSources, 0);
});

test('ledger tampering is rejected, while legitimate new reference analyses do not invalidate the original pixel identity', async (t) => {
  const f = await fixture(t),
    c = await f.candidate(),
    r = await f.observe(c);
  assert(r.state);
  f.store.put('reference-media', owner, {
    ...f.reference,
    analyses: [{ id: 'new-nonpixel-analysis' }],
  });
  const again = await f.observe(c);
  assert(again.state);
  assert.equal(again.state.distinctSources, 1);
  assert.equal(f.store.list(GOAL_QUALITY_ATTEMPT_KIND, owner).length, 1);
  const row = f.store.list<{ id: string }>(GOAL_QUALITY_ATTEMPT_KIND, owner)[0];
  assert.throws(() => f.store.put(GOAL_QUALITY_ATTEMPT_KIND, owner, row), /immutable/);
  f.store.db.exec('DROP TRIGGER immutable_goal_quality_update');
  const original = f.store.get<any>(GOAL_QUALITY_ATTEMPT_KIND, row.id, owner);
  original.evidence.score = 1;
  f.store.put(GOAL_QUALITY_ATTEMPT_KIND, owner, original);
  await assert.rejects(f.ledger.state(owner, f.scope(c.source)), /hash/);
});
