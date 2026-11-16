import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import { visualCriteria } from '../packages/shared/perception.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { mainProgressContext } from '../apps/agent/main-progress-context.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const currentSource = sha('current game source');
const historicalSource = sha('different old game source');
async function fixture(fn: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup();
  try {
    await fn(f);
  } finally {
    await f.close();
  }
}
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'lm-main-current-vision-'));
  const store = new Store(join(dir, 'test.sqlite'));
  const scope = {
    ownerId: randomUUID(),
    projectId: randomUUID(),
    sessionId: randomUUID(),
    runId: randomUUID(),
  };
  const created = new WorkflowService(store).create(
    scope.ownerId,
    scope.sessionId,
    scope.projectId,
    '复刻游戏并核对素材与实际画面',
    'ark',
    {},
  );
  const goal: AgentGoal = {
    ...created,
    runtime: { sourceVersion: currentSource } as AgentGoal['runtime'],
  };
  store.put('agent-goal', scope.ownerId, goal);
  const run: Run = {
    id: scope.runId,
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    goalId: goal.id,
    mode: 'ark',
    workMode: 'goal',
    status: 'running',
    prompt: '继续',
    text: '',
    startedAt: new Date().toISOString(),
  };
  store.put('run', scope.ownerId, run);
  const archive = new ToolContextArchive(store);
  let sequence = 0;
  const save = (name: string, args: unknown, value: unknown, error = false) =>
    archive.save(
      scope,
      { id: randomUUID(), name, arguments: args },
      { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} },
      error,
      new Date(Date.now() + sequence++).toISOString(),
    );
  const report = (source = currentSource) => {
    const messages = mainProgressContext(store, scope, {
      ...goal,
      runtime: { ...goal.runtime!, sourceVersion: source },
    });
    return { messages, input: JSON.parse(messages[1].content as string) };
  };
  function image(label = 'CURRENT_FAILURE_FRAME_NOT_BOSS') {
    const originalSha = sha('original ' + label),
      encodedSha = sha('encoded ' + label),
      key = sha(label),
      jobId = randomUUID(),
      playtestId = randomUUID();
    const capture = {
      id: 'capture-38',
      seconds: 54.074,
      phase: 'lost',
      phaseProvenance: 'game-declared-untrusted',
      sourceSha256: currentSource,
      sha256: originalSha,
      bytes: 100,
    };
    const job = {
      id: jobId,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      runId: scope.runId,
      requestId: 'image-observation:' + key,
      purpose: 'vision',
      model: 'unbilled-vision-fixture',
      status: 'completed',
      sourceVersion: currentSource,
      inputSha256: sha('request ' + label),
      outputSha256: sha('output ' + label),
      inputManifest: [
        { id: 'actual-frame', kind: 'image', sha256: encodedSha, bytes: 90, seconds: 0 },
      ],
      result: {
        summary: label,
        observations: [
          {
            evidenceId: 'actual-frame',
            text: 'The actual frame displays a failure dialog, not a Boss.',
            confidence: 1,
          },
        ],
        unknowns: ['One frame does not prove continuous animation or audio.'],
      },
    };
    const intent = {
      id: key,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      runId: scope.runId,
      sourceVersion: currentSource,
      sha256: originalSha,
      jobId,
      transport: {
        version: 'perception-image-transport-v1',
        original: { sha256: originalSha, bytes: 100, mime: 'image/png' },
        encoded: { sha256: encodedSha, bytes: 90, mime: 'image/jpeg' },
        method: 'png-to-jpeg',
        alpha: 'white',
      },
    };
    store.put('image-observation-intent', scope.ownerId, intent);
    store.put('playtest', scope.ownerId, {
      id: playtestId,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      runId: scope.runId,
      sourceSha256: currentSource,
      status: 'passed',
      captures: [{ ...capture }],
    });
    return {
      key,
      intent,
      job,
      args: { playtestId, captureId: capture.id },
      value: {
        playtestId,
        capture,
        sourceVersion: currentSource,
        imageBytes: 100,
        observation: job,
      },
    };
  }
  function score() {
    const id = randomUUID();
    return {
      id,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      purpose: 'score',
      status: 'completed',
      sourceVersion: historicalSource,
      referenceVersion: sha('reference'),
      visualScore: 57,
      rubricVersion: 'game-visual-v3',
      outputSha256: sha('old output'),
      inputManifest: [
        { id: 'reference-frame-0', kind: 'image', sha256: sha('reference frame') },
        { id: 'actual-final', kind: 'image', sha256: sha('old actual frame') },
      ],
      result: {
        summary: 'OLD_SUMMARY_NOT_CURRENT',
        observations: [],
        unknowns: [],
        scores: visualCriteria.map((c) => ({
          criterion: c.id,
          score: 57,
          reason: 'OLD_BOSS_DESCRIPTION_NOT_CURRENT',
          evidenceIds: ['actual-final'],
        })),
      },
    };
  }
  return {
    store,
    scope,
    goal,
    run,
    image,
    score,
    save,
    report,
    snapshot: () =>
      JSON.stringify(
        store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
      ),
    async close() {
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('current image understanding survives the report boundary without promoting an old score or failure frame into current Boss evidence', async () =>
  fixture(async (f) => {
    const im = f.image();
    f.save('inspect_playtest_capture', im.args, im.value);
    const old = f.score();
    f.save('get_perception_result', { jobId: old.id }, old);
    const before = f.snapshot(),
      { input } = f.report();
    const fact = input.receipt.operations[0].visualObservation;
    assert.equal(fact.summary, 'CURRENT_FAILURE_FRAME_NOT_BOSS');
    assert.equal(fact.sourceRelation, 'matches_current');
    assert.equal(fact.capture.id, 'capture-38');
    assert.equal(fact.capture.declaredPhase, 'lost');
    assert.equal(fact.capture.sha256, im.intent.sha256);
    assert.equal(fact.image.encodedSha256, im.job.inputManifest[0].sha256);
    assert.equal(fact.grantsAcceptance, false);
    assert(!Object.hasOwn(fact, 'visualScore'));
    assert.equal(
      input.currentVisualState.scoreStatus,
      'current_score_not_established_in_this_receipt',
    );
    assert.deepEqual(input.currentVisualState.currentAssessments, []);
    assert.equal(input.currentVisualState.historicalAssessments[0].visualScore, 57);
    assert.equal(
      input.currentVisualState.historicalAssessments[0].sourceRelation,
      'different_source',
    );
    assert.equal(input.currentVisualState.imageObservations[0].capture.id, 'capture-38');
    assert.equal(
      f.snapshot(),
      before,
      'report projection never rewrites Main, Goal, original captures or model results',
    );
  }));

test('get_perception_result keeps the original image identity but cannot invent a capture location or fresh score', async () =>
  fixture(async (f) => {
    const im = f.image();
    f.save('get_perception_result', { jobId: im.job.id }, im.job);
    const fact = f.report().input.receipt.operations[0].visualObservation;
    assert.equal(fact.jobId, im.job.id);
    assert.equal(fact.image.originalSha256, im.intent.sha256);
    assert.equal(fact.capture, undefined);
    assert.equal(fact.visualScore, undefined);
    assert.match(fact.coverage, /not a score/);
    f.save('get_perception_result', { jobId: randomUUID() }, im.job);
    assert.equal(f.report().input.receipt.operations[1].visualObservation, undefined);
  }));

test('a later code version labels the same image observation as historical and keeps current scoring unestablished', async () =>
  fixture(async (f) => {
    const im = f.image();
    f.save('inspect_playtest_capture', im.args, im.value);
    const { input } = f.report(historicalSource);
    assert.equal(input.receipt.operations[0].visualObservation.sourceRelation, 'different_source');
    assert.equal(input.currentVisualState.imageObservations[0].sourceRelation, 'different_source');
    assert.equal(
      input.currentVisualState.scoreStatus,
      'current_score_not_established_in_this_receipt',
    );
  }));

for (const selector of ['stop', 'target:combat'])
  test('native ' + selector + ' resolves its original saved image in the Main report', async () =>
    fixture(async (f) => {
      const im = f.image();
      const job = f.store.get<any>('playtest', im.args.playtestId, f.scope.ownerId)!;
      const evidence = {
        observationId: 'native-observation', sourceSha256: currentSource,
        captureId: im.value.capture.id, captureSha256: im.value.capture.sha256,
        captureKind: 'sample-jpeg', provenance: 'game-declared-untrusted',
      };
      job.captures[0].observationId = evidence.observationId;
      Object.assign(im.value.capture, { observationId: evidence.observationId });
      Object.assign(im.args, { captureId: selector });
      Object.assign(im.value, {
        selectedCaptureId: evidence.captureId, stageProvenance: 'game-declared-untrusted',
      });
      if (selector === 'stop') {
        job.stopWhen = { all: [{ field: 'phase', op: 'eq', value: 'lost' }] };
        job.stopEvidence = { match: evidence, satisfied: true };
        Object.assign(im.value, { stageEvidence: job.stopEvidence });
      } else {
        job.captureTargets = [{ id: 'combat', all: [{ field: 'phase', op: 'eq', value: 'lost' }], evidence }];
        Object.assign(im.value, { stageEvidence: evidence, captureTarget: selector });
      }
      f.store.put('playtest', f.scope.ownerId, job);
      f.save('inspect_playtest_capture', im.args, im.value);
      const fact = f.report().input.receipt.operations[0].visualObservation;
      assert(fact);
      assert.equal(fact.capture.id, evidence.captureId);
      assert.equal(fact.capture.requestedSelector, selector);
      assert.equal(fact.capture.sha256, evidence.captureSha256);
      assert.equal(fact.sourceRelation, 'matches_current');
      assert.equal(fact.grantsAcceptance, false);
      assert.equal(f.report(historicalSource).input.receipt.operations[0].visualObservation.sourceRelation,
        'different_source');
    }));

test('native default final image binds its original screenshot even when the tool omitted capture metadata', async () =>
  fixture(async (f) => {
    const im = f.image();
    const job = f.store.get<any>('playtest', im.args.playtestId, f.scope.ownerId)!;
    job.screenshotSha256 = im.intent.sha256;
    job.finalCaptureSeconds = 55;
    f.store.put('playtest', f.scope.ownerId, job);
    const { capture: _capture, ...value } = im.value;
    f.save('inspect_playtest_capture', { playtestId: im.args.playtestId }, value);
    const fact = f.report().input.receipt.operations[0].visualObservation;
    assert(fact);
    assert.equal(fact.capture.id, 'final');
    assert.equal(fact.capture.seconds, 55);
    assert.equal(fact.capture.sha256, im.intent.sha256);
    assert.equal(fact.capture.declaredPhase, undefined, 'sample capture phase cannot label the final screenshot');
    assert.equal(fact.image.encodedSha256, im.job.inputManifest[0].sha256);
  }));

test('encoded byte length is never substituted for the native original screenshot length', async () =>
  fixture(async (f) => {
    const im = f.image();
    im.value.imageBytes = 90;
    f.save('inspect_playtest_capture', im.args, im.value);
    assert.equal(f.report().input.receipt.operations[0].visualObservation, undefined);
  }));

test('foreign or conflicting job, original intent, transform and capture identities cannot become report facts', async (t) => {
  const cases: [
    string,
    (
      f: Awaited<ReturnType<typeof setup>>,
      im: ReturnType<Awaited<ReturnType<typeof setup>>['image']>,
    ) => void,
  ][] = [
    [
      'job-project',
      (_f, im) => {
        im.job.projectId = randomUUID();
      },
    ],
    [
      'job-run',
      (_f, im) => {
        im.job.runId = randomUUID();
      },
    ],
    [
      'job-status',
      (_f, im) => {
        im.job.status = 'unknown';
      },
    ],
    [
      'job-output',
      (_f, im) => {
        im.job.outputSha256 = 'bad';
      },
    ],
    [
      'manifest-sha',
      (_f, im) => {
        im.job.inputManifest[0].sha256 = sha('substituted bytes');
      },
    ],
    [
      'unbound-evidence',
      (_f, im) => {
        im.job.result.observations[0].evidenceId = 'another-image';
      },
    ],
    [
      'capture-id',
      (_f, im) => {
        im.value.capture.id = 'capture-99';
      },
    ],
    [
      'capture-source',
      (_f, im) => {
        im.value.capture.sourceSha256 = historicalSource;
      },
    ],
    [
      'capture-sha',
      (_f, im) => {
        im.value.capture.sha256 = sha('another capture');
      },
    ],
    [
      'capture-time',
      (_f, im) => {
        im.value.capture.seconds = 999;
      },
    ],
    [
      'rendering-route',
      (_f, im) => {
        Object.assign(im.args, { captureKind: 'rendering' });
      },
    ],
    [
      'intent-owner',
      (f, im) => {
        f.store.db
          .prepare("DELETE FROM records WHERE kind='image-observation-intent' AND owner=? AND id=?")
          .run(f.scope.ownerId, im.key);
        f.store.put('image-observation-intent', randomUUID(), im.intent);
      },
    ],
    [
      'producer-goal',
      (f) => {
        f.store.put('run', f.scope.ownerId, { ...f.run, goalId: randomUUID() });
      },
    ],
  ];
  for (const [name, mutate] of cases)
    await t.test(name, async () =>
      fixture(async (f) => {
        const im = f.image();
        mutate(f, im);
        f.save('inspect_playtest_capture', im.args, im.value);
        assert.equal(f.report().input.receipt.operations[0].visualObservation, undefined);
      }),
    );
});

test('current-frame facts are bounded, redacted, and selected without scanning all owner tool history', async () =>
  fixture(async (f) => {
    const secret = 'private-current-vision-canary';
    for (let i = 0; i < 8; i++) {
      const im = f.image('CURRENT_' + i + '_' + secret + '_' + '画面事实'.repeat(150));
      f.save('inspect_playtest_capture', im.args, im.value);
    }
    f.store.list = () => {
      throw Error('owner-wide list must not run on report projection');
    };
    const messages = mainProgressContext(f.store, f.scope, f.goal, undefined, [secret]);
    const input = JSON.parse(messages[1].content as string);
    assert(!JSON.stringify(messages).includes(secret));
    assert(input.receipt.omittedFacts > 0);
    assert(input.receipt.operations.some((op: any) => op.visualObservation));
    assert(input.currentVisualState.imageObservations.length <= 3);
    const factBytes = input.receipt.operations.reduce(
      (n: number, op: any) =>
        n +
        (op.visualObservation
          ? Buffer.byteLength(JSON.stringify({ visualObservation: op.visualObservation }))
          : 0),
      0,
    );
    assert(factBytes <= 12000);
  }));

const realFixture = process.env.LIGHTMAO_MAIN_VISION_REAL_FIXTURE;
test(
  'the real R1014 current selection and failure screenshots survive while the original report input had silently omitted both',
  { skip: !realFixture },
  async () => {
    const file = JSON.parse(await readFile(realFixture!, 'utf8'));
    assert.equal(file.protocol, 'source49-real-current-vision-report-fixture-v1');
    assert.equal(
      file.originalReportInput.receipt.operations.filter((op: any) => op.visualObservation).length,
      0,
    );
    assert.equal(
      file.originalReportInput.receipt.perceptionResultInbox.scoreFacts[0].sourceRelation,
      'different_source',
    );
    const dir = await mkdtemp(join(tmpdir(), 'lm-real-main-vision-')),
      store = new Store(join(dir, 'test.sqlite'));
    try {
      for (const row of file.records) store.put(row.kind, row.owner, JSON.parse(row.data));
      const original = store.get<AgentGoal>('agent-goal', file.goalId, file.scope.ownerId)!;
      const goal = {
        ...original,
        runtime: { ...original.runtime!, sourceVersion: file.currentSourceVersionAtReport },
      };
      const before = JSON.stringify(
        store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
      );
      const input = JSON.parse(mainProgressContext(store, file.scope, goal)[1].content as string);
      const facts = input.receipt.operations.flatMap((op: any) =>
        op.visualObservation ? [op.visualObservation] : [],
      );
      assert.equal(facts.length, 2);
      assert.deepEqual(
        facts.map((f: any) => f.capture.id),
        ['capture-8', 'capture-38'],
      );
      assert(facts[0].summary.includes('战前技能选择'));
      assert(facts[1].summary.includes('挑战失败'));
      assert(
        facts.every(
          (f: any) => f.sourceRelation === 'matches_current' && f.grantsAcceptance === false,
        ),
      );
      assert.equal(
        input.currentVisualState.scoreStatus,
        'current_score_not_established_in_this_receipt',
      );
      assert.equal(input.receipt.invalidArchives, 0);
      assert.equal(input.receipt.omittedFacts, 0);
      assert.equal(
        JSON.stringify(
          store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
        ),
        before,
      );
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
