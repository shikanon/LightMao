import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import type { AgentGoal, PlaytestJob, Run } from '../packages/shared/types.ts';
import {
  perceptionResult,
  visualCriteria,
  type PerceptionJob,
  type ReferenceMedia,
} from '../packages/shared/perception.ts';
import {
  loadRemainingGameEvidence,
  type RemainingGameEvidenceOptions,
} from '../apps/agent/remaining-game-evidence.ts';

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const source = digest('host-injected current fingerprint'),
  owner = 'owner',
  project = 'project',
  session = 'session';
const originalImage = (value: number) =>
  encodePng({ width: 1, height: 1, data: new Uint8Array([value, 40, 80, 255]) });
async function fixture(
  fn: (f: {
    store: Store;
    goal: AgentGoal;
    reference: ReferenceMedia;
    playtest: PlaytestJob;
    assessment: any;
    intent: any;
    job: PerceptionJob;
    options: RemainingGameEvidenceOptions;
    calls: { method: string; path: string }[];
    reset: () => void;
    database: () => string;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'lm-remaining-evidence-')),
    store = new Store(join(root, 'records.sqlite'));
  const now = '2026-11-04T00:00:00.000Z',
    mainId = randomUUID();
  const goal: AgentGoal = {
    id: randomUUID(),
    sessionId: session,
    projectId: project,
    objective: '继续真实制作与验收',
    provider: 'ark',
    evidencePolicy: 'playtest',
    visualMinScore: 85,
    status: 'active',
    contractHash: digest('canonical goal'),
    maxRounds: 12,
    rounds: 200,
    noProgressRounds: 0,
    revision: 10,
    createdAt: now,
    updatedAt: now,
    evidence: [],
  };
  const refBytes = originalImage(10),
    actualBytes = originalImage(190);
  const reference: ReferenceMedia = {
    id: randomUUID(),
    projectId: project,
    name: 'private reference name',
    mime: 'video/mp4',
    bytes: 123,
    sha256: digest('actual original video'),
    createdAt: now,
    status: 'ready',
    frames: [{ id: 'frame-0', seconds: 0, sha256: digest(refBytes), bytes: refBytes.length }],
    audios: [],
  };
  const playtest: PlaytestJob = {
    id: randomUUID(),
    projectId: project,
    sessionId: session,
    runId: mainId,
    requestId: 'actual-playtest',
    status: 'failed',
    goal: 'PRIVATE_GAME_DECLARED_SUMMARY',
    startedAt: now,
    endedAt: '2026-11-04T00:00:05.000Z',
    previewId: randomUUID(),
    sourceSha256: source,
    steps: 2,
    inputActions: 1,
    requestIds: ['actual-decision-receipt'],
    assertions: [{ field: 'phase', op: 'eq', value: 'won', passed: false, observed: 'not won' }],
    screenshotSha256: digest(actualBytes),
    finalCaptureSeconds: 2,
    captures: [],
  };
  const imageProvenance = [
    { id: 'reference-frame-0', seconds: 0, bytes: refBytes },
    { id: 'actual-final', seconds: 2, bytes: actualBytes },
  ].map((f) => ({
    id: f.id,
    seconds: f.seconds,
    version: 'perception-image-transport-v1',
    original: { sha256: digest(f.bytes), bytes: f.bytes.length, mime: 'image/png' },
    encoded: { sha256: digest(f.bytes), bytes: f.bytes.length, mime: 'image/png' },
    method: 'original',
    alpha: 'unchanged',
  }));
  const assessmentId =
    'visual:game-visual-v3:' + digest(reference.sha256 + ':' + source + ':' + playtest.id);
  const job: PerceptionJob = {
    id: randomUUID(),
    requestId: assessmentId,
    projectId: project,
    sessionId: session,
    runId: mainId,
    purpose: 'score',
    status: 'completed',
    model: 'fixture-vision',
    createdAt: now,
    updatedAt: now,
    inputSha256: digest('backend attested input'),
    sourceVersion: source,
    referenceVersion: reference.sha256,
    visualScore: 40,
    rubricVersion: 'game-visual-v2',
    outputSha256: digest('original model response, not a recomputed response'),
    inputManifest: imageProvenance.map((p) => ({
      id: p.id,
      kind: 'image',
      sha256: p.encoded.sha256,
      bytes: p.encoded.bytes,
      seconds: p.seconds,
    })),
    result: {
      summary: 'PRIVATE_MODEL_SUMMARY_NOT_AUTHORIZATION',
      unknowns: ['PRIVATE_UNKNOWNS_NOT_EXPORTED'],
      observations: [],
      scores: visualCriteria.map((c) => ({
        criterion: c.id,
        score: 40,
        evidenceIds: ['actual-final'],
        reason: 'Visible current work is below the target criterion.',
      })),
    },
  };
  const assessment = {
    id: assessmentId,
    projectId: project,
    jobId: job.id,
    referenceId: reference.id,
    playtestId: playtest.id,
    sourceSha256: source,
    referenceSha256: reference.sha256,
    coverage: imageProvenance.map(({ id, seconds }) => ({ id, seconds })),
    imageProvenance,
    samplingVersion: 'game-visual-v3',
    createdAt: now,
  };
  const intent = {
    id: assessmentId,
    sessionId: session,
    coverage: assessment.coverage,
    imageProvenance,
    samplingVersion: 'game-visual-v3',
  };
  const run: Run = {
    id: mainId,
    sessionId: session,
    projectId: project,
    goalId: goal.id,
    status: 'completed',
    mode: 'ark',
    workMode: 'goal',
    prompt: goal.objective,
    text: 'PRIVATE_MAIN_TEXT_NOT_EXPORTED',
    startedAt: now,
  };
  const seeds: [string, any][] = [
    ['agent-goal', goal],
    ['run', run],
    ['reference-media', reference],
    ['playtest', playtest],
    ['visual-assessment', assessment],
    ['visual-assessment-intent', intent],
  ];
  const baseline = structuredClone(seeds);
  const reset = () => {
    for (const [kind, value] of baseline) store.put(kind, owner, value);
    Object.assign(job, structuredClone(backendBaseline));
  };
  const backendBaseline = structuredClone(job);
  const calls: { method: string; path: string }[] = [];
  const upstream = createServer(async (request, response) => {
    calls.push({ method: request.method!, path: request.url! });
    if (
      request.method !== 'GET' ||
      request.headers.authorization !== 'Bearer owner-scoped-fixture' ||
      request.url !== '/api/perception/' + job.id
    ) {
      response.writeHead(404);
      response.end('{}');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ...job, secretTransport: 'PRIVATE_TRANSPORT_NOT_EXPORTED' }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const options: RemainingGameEvidenceOptions = {
    store,
    owner,
    goal,
    projectId: project,
    sessionId: session,
    currentSourceSha256: source,
    referenceSources: [{ id: reference.id, sha256: reference.sha256 }],
    externalStateConfirmed: true,
    getPerception: async (id) => {
      const response = await fetch(baseUrl + '/api/perception/' + encodeURIComponent(id), {
        method: 'GET',
        headers: { authorization: 'Bearer owner-scoped-fixture' },
        redirect: 'error',
      });
      if (!response.ok) throw Error('scoped GET denied');
      return response.json();
    },
  };
  try {
    reset();
    await fn({
      store,
      goal,
      reference,
      playtest,
      assessment,
      intent,
      job,
      options,
      calls,
      reset,
      database: () =>
        JSON.stringify(
          store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
        ),
    });
    assert(
      calls.every((c) => c.method === 'GET'),
      'evidence inspection must never submit/revalidate a task',
    );
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('one authenticated existing-job GET validates actual image lineage and current low-score evidence without exporting private text or mutating records', () =>
  fixture(async (f) => {
    const before = f.database(),
      evidence = await loadRemainingGameEvidence(f.options);
    assert(evidence);
    assert.equal(evidence.score, 40);
    assert.equal(evidence.threshold, 85);
    assert.equal(evidence.assessmentId, f.job.id);
    assert.equal(evidence.playtestId, f.playtest.id);
    assert.equal(evidence.sourceSha256, source);
    assert.equal(evidence.originalOutputSha256, f.job.outputSha256);
    assert.equal(
      evidence.resultSha256,
      digest(JSON.stringify(perceptionResult.parse(f.job.result))),
    );
    assert.deepEqual(evidence.referenceSources, [
      { id: f.reference.id, sha256: f.reference.sha256 },
    ]);
    assert.equal(evidence.inputImages.length, 2);
    assert.equal(evidence.criteria.length, 4);
    for (const canary of [
      'PRIVATE_MODEL_SUMMARY',
      'PRIVATE_UNKNOWNS',
      'PRIVATE_GAME_DECLARED',
      'PRIVATE_MAIN_TEXT',
      'PRIVATE_TRANSPORT',
      'private reference name',
    ])
      assert(!JSON.stringify(evidence).includes(canary));
    assert.equal(f.calls.length, 1);
    assert.equal(f.database(), before);
    assert(!('completed' in evidence));
  }));

test('unknown independent operations do not block authenticated read-only score planning or get settled by it', () =>
  fixture(async (f) => {
    const original = {
      id: 'old-unknown-image',
      projectId: project,
      sessionId: session,
      state: 'unknown',
      requestId: 'image-observation:original',
    };
    f.store.put('image-observation-intent', owner, original);
    const before = f.database();
    const evidence = await loadRemainingGameEvidence({
      ...f.options,
      externalStateConfirmed: false,
    });
    assert(evidence);
    assert.equal(evidence.score, 40);
    assert.equal(f.database(), before, 'no original intent, quarantine, fee or Goal mutation');
    assert.deepEqual(f.store.get('image-observation-intent', original.id, owner), original);
    assert(f.calls.every((call) => call.method === 'GET'));
    assert.equal(f.calls.length, 1);
    assert(!('completed' in evidence));
  }));

test('foreign and stale local scope or missing/forged image ancestry is refused before any network lookup', () =>
  fixture(async (f) => {
    const cases: [string, () => RemainingGameEvidenceOptions][] = [
      ['wrong owner', () => ({ ...f.options, owner: 'foreign' })],
      [
        'old fingerprint',
        () => ({ ...f.options, currentSourceSha256: digest('new actual source') }),
      ],
      [
        'changed selected reference',
        () => ({
          ...f.options,
          referenceSources: [{ id: f.reference.id, sha256: digest('new ref') }],
        }),
      ],
      [
        'paused Goal',
        () => {
          f.store.put('agent-goal', owner, { ...f.goal, status: 'paused' });
          return f.options;
        },
      ],
      [
        'unknown credit',
        () => {
          f.store.put('agent-goal', owner, { ...f.goal, creditState: { status: 'unknown' } });
          return f.options;
        },
      ],
      [
        'foreign playtest session',
        () => {
          f.store.put('playtest', owner, { ...f.playtest, sessionId: 'foreign' });
          return f.options;
        },
      ],
      [
        'interrupted playtest',
        () => {
          f.store.put('playtest', owner, { ...f.playtest, status: 'interrupted' });
          return f.options;
        },
      ],
      [
        'running playtest',
        () => {
          f.store.put('playtest', owner, { ...f.playtest, status: 'running' });
          return f.options;
        },
      ],
      [
        'missing real terminal',
        () => {
          f.store.put('playtest', owner, { ...f.playtest, endedAt: undefined });
          return f.options;
        },
      ],
      [
        'foreign parent Goal',
        () => {
          const run = f.store.get<Run>('run', f.playtest.runId!, owner)!;
          f.store.put('run', owner, { ...run, goalId: 'foreign' });
          return f.options;
        },
      ],
      [
        'missing intent',
        () => {
          f.store.remove('visual-assessment-intent', f.intent.id, owner);
          return f.options;
        },
      ],
      [
        'missing provenance',
        () => {
          f.store.put('visual-assessment', owner, { ...f.assessment, imageProvenance: undefined });
          return f.options;
        },
      ],
      [
        'fake actual original SHA',
        () => {
          const p = structuredClone(f.assessment.imageProvenance);
          p[1].original.sha256 = digest('fake capture');
          f.store.put('visual-assessment', owner, { ...f.assessment, imageProvenance: p });
          f.store.put('visual-assessment-intent', owner, { ...f.intent, imageProvenance: p });
          return f.options;
        },
      ],
    ];
    for (const [name, mutate] of cases) {
      f.reset();
      const options = mutate(),
        before = f.database(),
        count = f.calls.length;
      assert.equal(await loadRemainingGameEvidence(options), undefined, name);
      assert.equal(f.calls.length, count, name);
      assert.equal(f.database(), before);
    }
  }));

test('backend completion, scores, exact weighted total, output identity and every encoded image/evidence citation must match', () =>
  fixture(async (f) => {
    const cases: [string, () => void][] = [
      [
        'running',
        () => {
          f.job.status = 'running';
        },
      ],
      [
        'wrong purpose',
        () => {
          f.job.purpose = 'vision';
        },
      ],
      [
        'foreign project',
        () => {
          f.job.projectId = 'foreign';
        },
      ],
      [
        'foreign session',
        () => {
          f.job.sessionId = 'foreign';
        },
      ],
      [
        'foreign run',
        () => {
          f.job.runId = 'foreign';
        },
      ],
      [
        'wrong request',
        () => {
          f.job.requestId = 'another request';
        },
      ],
      [
        'stale source',
        () => {
          f.job.sourceVersion = digest('old source');
        },
      ],
      [
        'stale ref',
        () => {
          f.job.referenceVersion = digest('old ref');
        },
      ],
      [
        'missing raw output identity',
        () => {
          f.job.outputSha256 = undefined;
        },
      ],
      [
        'wrong weighted score',
        () => {
          f.job.visualScore = 41;
        },
      ],
      [
        'missing criterion',
        () => {
          f.job.result!.scores!.pop();
        },
      ],
      [
        'unknown score field',
        () => {
          Object.assign(f.job.result!.scores![0], { invented: 'untrusted' });
        },
      ],
      [
        'invented citation',
        () => {
          f.job.result!.scores![0].evidenceIds = ['actual-invented'];
        },
      ],
      [
        'reference-only citation',
        () => {
          f.job.result!.scores![0].evidenceIds = ['reference-frame-0'];
        },
      ],
      [
        'fake encoded pixels',
        () => {
          f.job.inputManifest[0].sha256 = digest('different image');
        },
      ],
      [
        'fake image size',
        () => {
          f.job.inputManifest[0].bytes++;
        },
      ],
      [
        'duplicate input',
        () => {
          f.job.inputManifest[1] = { ...f.job.inputManifest[0] };
        },
      ],
    ];
    for (const [name, mutate] of cases) {
      f.reset();
      mutate();
      const before = f.database(),
        count = f.calls.length;
      assert.equal(await loadRemainingGameEvidence(f.options), undefined, name);
      assert.equal(f.calls.length, count + 1, name);
      assert.equal(f.database(), before);
    }
  }));

test('same-Goal child run ownership is read from the actual task and parent, and drift while the GET is in flight invalidates the observation', () =>
  fixture(async (f) => {
    const child = randomUUID();
    f.store.put('subagent-task', owner, {
      id: child,
      sessionId: session,
      projectId: project,
      parentRunId: f.playtest.runId,
      goalBinding: { goalId: f.goal.id, contractHash: f.goal.contractHash },
    });
    f.job.runId = child;
    assert(await loadRemainingGameEvidence(f.options));
    f.store.put('subagent-task', owner, {
      id: child,
      sessionId: session,
      projectId: project,
      parentRunId: f.playtest.runId,
      goalBinding: { goalId: f.goal.id, contractHash: digest('stale contract') },
    });
    assert.equal(await loadRemainingGameEvidence(f.options), undefined);
    f.reset();
    const original = f.options.getPerception;
    assert.equal(
      await loadRemainingGameEvidence({
        ...f.options,
        getPerception: async (id) => {
          const job = await original(id);
          f.store.put('reference-media', owner, {
            ...f.reference,
            sha256: digest('changed while reading'),
          });
          return job;
        },
      }),
      undefined,
    );
  }));

test('a valid current score at or above the Goal threshold is not a remaining-work signal', () =>
  fixture(async (f) => {
    f.job.visualScore = 95;
    f.job.result!.scores = f.job.result!.scores!.map((score) => ({ ...score, score: 95 }));
    const before = f.database();
    assert.equal(await loadRemainingGameEvidence(f.options), undefined);
    assert.equal(f.calls.length, 1);
    assert.equal(f.database(), before);
  }));

test('the original feedback motion finding reaches dispatch with reference and actual evidence', () =>
  fixture(async (f) => {
    const feedback = f.job.result!.scores!.find(s => s.criterion === 'feedback')!;
    feedback.motionGap = true;
    feedback.evidenceIds.push('reference-frame-0');
    f.job.outputSha256 = digest(JSON.stringify(f.job.result));
    const evidence = await loadRemainingGameEvidence(f.options);
    assert.equal(evidence?.criteria.find(c => c.criterion === 'feedback')?.motionGap, true);
  }));

test('new assessment UUIDs and model wording do not change the source/reference/criterion gap facts used for dispatch deduplication', () =>
  fixture(async (f) => {
    const first = await loadRemainingGameEvidence(f.options);
    assert(first);
    f.job.id = randomUUID();
    f.job.result!.summary = 'A reworded summary, not a new source or gap';
    for (const score of f.job.result!.scores!)
      score.reason = 'The same missing visual feature, stated differently.';
    f.job.outputSha256 = digest(JSON.stringify(f.job.result));
    f.store.put('visual-assessment', owner, { ...f.assessment, jobId: f.job.id });
    const second = await loadRemainingGameEvidence(f.options);
    assert(second);
    assert.notEqual(first.assessmentId, second.assessmentId);
    assert.notEqual(first.resultSha256, second.resultSha256);
    const facts = (e: typeof first) => ({
      goal: e.goalId,
      contract: e.goalContractHash,
      source: e.sourceSha256,
      references: e.referenceSources,
      images: e.inputImages,
      score: e.score,
      threshold: e.threshold,
      criteria: e.criteria.map((c) => ({
        criterion: c.criterion,
        score: c.score,
        evidenceIds: c.evidenceIds,
      })),
    });
    assert.deepEqual(facts(first), facts(second));
    assert.equal(f.calls.length, 2, 'each invocation only reads its existing attested job');
  }));

test('a later valid high score of the same current source supersedes an earlier low assessment instead of falling back to old work', () =>
  fixture(async (f) => {
    const latestPlaytest = { ...f.playtest, id: randomUUID() };
    const requestId =
      'visual:game-visual-v3:' +
      digest(f.reference.sha256 + ':' + source + ':' + latestPlaytest.id);
    f.job.id = randomUUID();
    f.job.requestId = requestId;
    f.job.visualScore = 95;
    f.job.result!.scores = f.job.result!.scores!.map((c) => ({ ...c, score: 95 }));
    f.store.put('playtest', owner, latestPlaytest);
    f.store.put('visual-assessment', owner, {
      ...f.assessment,
      id: requestId,
      jobId: f.job.id,
      playtestId: latestPlaytest.id,
      createdAt: '2026-11-04T00:01:00.000Z',
    });
    f.store.put('visual-assessment-intent', owner, { ...f.intent, id: requestId });
    assert.equal(await loadRemainingGameEvidence(f.options), undefined);
    assert.equal(
      f.calls.length,
      1,
      'the superseded low assessment must not be queried after a valid newer high score',
    );
  }));
