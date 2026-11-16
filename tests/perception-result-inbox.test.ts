import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { mainProgressContext } from '../apps/agent/main-progress-context.ts';
import { mainReviewSnapshot } from '../apps/agent/goal-review-host.ts';
import {
  PERCEPTION_RESULT_INBOX_KIND,
  PERCEPTION_RESULT_INBOX_POLL_KIND,
  PERCEPTION_RESULT_INBOX_RESPONSE_KIND,
  observePerceptionResultInbox,
  readPerceptionResultInbox,
  type PerceptionResultInboxOptions,
} from '../apps/agent/perception-result-inbox.ts';
import type { Run, AgentGoal } from '../packages/shared/types.ts';
import type { PerceptionJob } from '../packages/shared/perception.ts';
import { visualCriteria } from '../packages/shared/perception.ts';
import {
  referenceWindowObservationIntentSchema,
  type ReferenceWindowObservationIntent,
} from '../apps/agent/reference-window-contract.ts';

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sourceA = hash('original source'),
  sourceB = hash('later Main edit');
const time = (value: string) => '2026-11-04T' + value + '.000Z';
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-perception-inbox-'));
  const path = join(dir, 'local.sqlite');
  const store = new Store(path);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const ownerId = randomUUID(),
    projectId = randomUUID(),
    sessionId = randomUUID();
  const workflows = new WorkflowService(store);
  const goal = workflows.create(
    ownerId,
    sessionId,
    projectId,
    '复刻所选游戏并保持真实未知回执',
    'ark',
    { evidencePolicy: 'playtest' },
  );
  goal.runtime = { sourceVersion: sourceA } as typeof goal.runtime;
  store.put('agent-goal', ownerId, goal);
  const scope = {
    ownerId,
    projectId,
    sessionId,
    runId: randomUUID(),
    goalId: goal.id,
    contractHash: goal.contractHash!,
    currentSourceSha256: sourceA,
  };
  const trace = new TraceService(store),
    archive = new ToolContextArchive(store);
  const reference = {
    id: randomUUID(),
    projectId,
    status: 'ready',
    width: 640,
    height: 360,
    sha256: hash('original reference video'),
    frames: [{ id: 'frame-0', seconds: 0, sha256: hash('original reference pixels'), bytes: 41 }],
  };
  store.put('reference-media', ownerId, reference);
  const runIds = new Set<string>();
  function main(runId: string, startedAt = time('18:21:00'), contractHash = goal.contractHash!) {
    const run: Run = {
      id: runId,
      projectId,
      sessionId,
      goalId: goal.id,
      mode: 'ark',
      workMode: 'goal',
      prompt: '继续',
      text: '',
      status: 'running',
      startedAt,
      referenceIds: [reference.id],
    };
    store.put('run', ownerId, run);
    runIds.add(runId);
    trace.start(
      { owner: ownerId, project: projectId, session: sessionId, run: runId },
      { goalId: goal.id },
    );
    trace.append(ownerId, runId, {
      kind: 'goal.contract',
      name: 'Canonical goal',
      spanId: runId,
      payload: { goalId: goal.id, contractHash },
    });
    return run;
  }
  main(scope.runId, time('18:25:00'));
  const jobs = new Map<string, PerceptionJob>();
  function addScore(
    source = sourceA,
    reason = '当前像素显示身份、场景或层级仍有差距；不等于验收。',
    priorTools = 0,
  ) {
    const producer = main(randomUUID()),
      playtestId = randomUUID(),
      jobId = randomUUID();
    const requestId =
      'visual:game-visual-v3:' +
      createHash('sha256')
        .update(reference.sha256 + ':' + source + ':' + playtestId)
        .digest('hex');
    const actualOriginal = hash('actual original ' + jobId),
      actualEncoded = hash('encoded ' + jobId);
    const manifest = [
      {
        id: 'reference-frame-0',
        kind: 'image' as const,
        sha256: reference.frames[0].sha256,
        bytes: 41,
        seconds: 0,
      },
      { id: 'actual-final', kind: 'image' as const, sha256: actualEncoded, bytes: 43, seconds: 1 },
    ];
    const coverage = manifest.map(({ id, seconds }) => ({ id, seconds }));
    const imageProvenance = manifest.map((m) => ({
      id: m.id,
      seconds: m.seconds,
      version: 'perception-image-transport-v1',
      original: {
        sha256: m.id === 'actual-final' ? actualOriginal : m.sha256,
        bytes: m.id === 'actual-final' ? 45 : m.bytes,
        mime: 'image/png',
      },
      encoded: { sha256: m.sha256, bytes: m.bytes, mime: 'image/png' },
      method: m.id === 'actual-final' ? 'png-reencode' : 'original',
      alpha: 'preserved',
    }));
    const intent = {
      id: requestId,
      projectId,
      sessionId,
      runId: producer.id,
      sourceVersion: source,
      referenceVersion: reference.sha256,
      coverage,
      imageProvenance,
      samplingVersion: 'game-visual-v3',
    };
    const assessment = {
      id: requestId,
      jobId,
      projectId,
      referenceId: reference.id,
      playtestId,
      sourceSha256: source,
      referenceSha256: reference.sha256,
      samplingVersion: 'game-visual-v3',
      coverage,
      imageProvenance,
      createdAt: time('18:21:47'),
    };
    store.put('visual-assessment-intent', ownerId, intent);
    store.put('visual-assessment', ownerId, assessment);
    store.put('playtest', ownerId, {
      id: playtestId,
      projectId,
      sessionId,
      runId: producer.id,
      sourceSha256: source,
      status: 'passed',
      startedAt: time('18:20:00'),
      endedAt: time('18:21:00'),
      screenshotSha256: actualOriginal,
      finalCaptureSeconds: 1,
      captures: [],
      inputActions: 2,
      assertions: [{ field: 'phase', op: 'eq', value: 'won', passed: true }],
    });
    const queued: PerceptionJob = {
      id: jobId,
      projectId,
      sessionId,
      runId: producer.id,
      requestId,
      purpose: 'score',
      model: 'uninvoked-fixture',
      status: 'queued',
      createdAt: time('18:21:47'),
      updatedAt: time('18:21:47'),
      inputSha256: hash('original immutable input ' + jobId),
      sourceVersion: source,
      referenceVersion: reference.sha256,
      inputManifest: manifest,
      rubricVersion: 'game-visual-v3',
    };
    jobs.set(jobId, queued);
    for (let i = 0; i < priorTools; i++)
      archive.save(
        { ...scope, runId: producer.id },
        {
          id: randomUUID(),
          name: 'evaluate_game_visuals',
          arguments: { playtestId: randomUUID(), referenceId: reference.id },
        },
        {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ...queued, requestId: 'unrelated-' + i, id: randomUUID() }),
            },
          ],
          details: {},
        },
        false,
        time('18:21:46'),
      );
    const detail = archive.save(
      { ...scope, runId: producer.id },
      {
        id: randomUUID(),
        name: 'evaluate_game_visuals',
        arguments: { playtestId, referenceId: reference.id },
      },
      { content: [{ type: 'text', text: JSON.stringify(queued) }], details: {} },
      false,
      time('18:21:47'),
    );
    trace.append(ownerId, producer.id, {
      kind: 'tool.finished',
      name: detail.name,
      spanId: detail.toolCallId,
      toolDetailRef: detail.id,
      status: 'completed',
      payload: { toolDetailRef: detail.id, toolCallId: detail.toolCallId, isError: false },
    });
    const completed: PerceptionJob = {
      ...queued,
      status: 'completed',
      updatedAt: time('18:22:23'),
      outputSha256: hash('original raw text, not normalized JSON ' + jobId),
      usageId: randomUUID(),
      visualScore: 65,
      result: {
        summary: 'PRIVATE_RAW_RESULT_NOT_FOR_SUPERVISOR',
        observations: [],
        unknowns: ['PRIVATE_UNKNOWN_NOT_FOR_SUPERVISOR'],
        scores: visualCriteria.map((c, i) => ({
          criterion: c.id,
          score: [62, 63, 66, 72][i],
          reason,
          evidenceIds: ['actual-final'],
        })),
      },
    };
    return { queued, completed, detail, intent, assessment, producer };
  }
  const score = addScore();
  const calls: string[] = [];
  const options: PerceptionResultInboxOptions = {
    store,
    scope,
    runIds,
    sessionsInGoal: new Set([sessionId]),
    referenceSources: [{ id: reference.id, sha256: reference.sha256 }],
    recentJobs: [],
    get: async (path) => {
      calls.push(path);
      assert.match(path, /^\/api\/perception\//);
      const native = path.split('/').at(-1)!;
      const job = jobs.get(native);
      if (!job) throw Object.assign(Error('not found'), { statusCode: 404 });
      return structuredClone(job);
    },
  };
  const originalRows = () =>
    store.db
      .prepare('SELECT kind,id,owner,data FROM records WHERE kind NOT IN (?,?,?) ORDER BY kind,id')
      .all(
        PERCEPTION_RESULT_INBOX_KIND,
        PERCEPTION_RESULT_INBOX_POLL_KIND,
        PERCEPTION_RESULT_INBOX_RESPONSE_KIND,
      );
  return {
    store,
    path,
    scope,
    goal,
    reference,
    score,
    jobs,
    calls,
    options,
    addScore,
    main,
    trace,
    archive,
    originalRows,
  };
}

function addAudio(f: Awaited<ReturnType<typeof fixture>>) {
  const producer = f.main(randomUUID()),
    id = hash('sealed audio intent'),
    jobId = randomUUID();
  const audio = {
    id: 'actual-audio',
    sha256: hash('actual captured WAV'),
    bytes: 48044,
    mime: 'audio/wav',
    offsetSeconds: 12.5,
    durationSeconds: 1,
    playtestId: randomUUID(),
    clipId: 'audio-1',
    manifestSha256: hash('sealed audio manifest'),
  };
  const intent = {
    id,
    ownerId: f.scope.ownerId,
    projectId: f.scope.projectId,
    sessionId: f.scope.sessionId,
    runId: producer.id,
    purpose: 'audio',
    requestId: 'playtest-audio-observation:' + id,
    sourceVersion: sourceB,
    sha256: audio.sha256,
    audio,
    jobId,
  };
  f.store.put('playtest-audio-observation-intent', f.scope.ownerId, intent);
  const queued: PerceptionJob = {
    ...f.score.queued,
    id: jobId,
    runId: producer.id,
    requestId: intent.requestId,
    purpose: 'audio',
    sourceVersion: sourceB,
    referenceVersion: undefined,
    inputSha256: hash('native audio request, distinct from WAV'),
    inputManifest: [
      {
        id: audio.id,
        kind: 'audio',
        sha256: audio.sha256,
        bytes: audio.bytes,
        seconds: audio.offsetSeconds,
        durationSeconds: audio.durationSeconds,
      },
    ],
  };
  f.jobs.set(jobId, queued);
  return { intent, queued };
}

function addRecording(
  f: Awaited<ReturnType<typeof fixture>>,
  purpose: 'vision' | 'audio' = 'vision',
) {
  const producer = f.main(randomUUID()),
    jobId = randomUUID();
  const ref = {
    ...f.reference,
    audios: [
      {
        id: 'audio-0',
        offsetSeconds: 0,
        durationSeconds: 1,
        sha256: hash('original WAV'),
        bytes: 48044,
      },
    ],
    analyses: [{ purpose, jobId, status: 'queued' }],
  };
  f.store.put('reference-media', f.scope.ownerId, ref);
  const queued: PerceptionJob = {
    ...f.score.queued,
    id: jobId,
    runId: producer.id,
    purpose,
    requestId: 'reference:' + ref.id + ':' + purpose,
    sourceVersion: ref.sha256,
    referenceVersion: undefined,
    inputSha256: hash('original recording input ' + jobId),
    inputManifest:
      purpose === 'vision'
        ? ref.frames.map((m) => ({
            id: 'reference-' + m.id,
            kind: 'image',
            sha256: m.sha256,
            bytes: m.bytes,
            seconds: m.seconds,
          }))
        : ref.audios.map((m) => ({
            id: m.id,
            kind: 'audio',
            sha256: m.sha256,
            bytes: m.bytes,
            seconds: m.offsetSeconds,
            durationSeconds: m.durationSeconds,
          })),
  };
  const detail = f.archive.save(
    { ...f.scope, runId: producer.id },
    {
      id: randomUUID(),
      name: 'analyze_reference',
      arguments: { referenceId: ref.id, purpose },
    },
    { content: [{ type: 'text', text: JSON.stringify(queued) }], details: {} },
    false,
    time('18:21:47'),
  );
  f.trace.append(f.scope.ownerId, producer.id, {
    kind: 'tool.finished',
    name: detail.name,
    spanId: detail.toolCallId,
    toolDetailRef: detail.id,
    status: 'completed',
    payload: { toolDetailRef: detail.id, toolCallId: detail.toolCallId, isError: false },
  });
  const completed: PerceptionJob = {
    ...queued,
    status: 'completed',
    updatedAt: time('18:22:23'),
    outputSha256: hash('actual original recording output'),
    result: {
      summary:
        purpose === 'vision'
          ? '视频中可见五轮预选与战斗，结算未知'
          : '音轨中有音乐和技能音效，未辨明语音',
      observations: [],
      unknowns: ['完整还原未验收'],
    },
  };
  f.jobs.set(jobId, completed);
  return { ref, producer, queued, completed, detail };
}

function addReferenceWindow(
  f: Awaited<ReturnType<typeof fixture>>,
  purpose: 'vision' | 'audio',
  archived = true,
) {
  const producer = f.main(randomUUID()), jobId = randomUUID();
  const id = hash('original decoded window ' + jobId);
  const common = {
    id, ownerId: f.scope.ownerId, projectId: f.scope.projectId,
    sessionId: f.scope.sessionId, runId: producer.id, referenceId: f.reference.id,
    sourceVersion: f.reference.sha256, requestId: 'reference-window:' + id,
    ...(archived ? { jobId } : {}),
  };
  const intent: ReferenceWindowObservationIntent = referenceWindowObservationIntentSchema.parse(
    purpose === 'audio' ? {
      ...common, purpose,
      sample: {
        pipelineVersion: 'reference-audio-window-v1', sourceSha256: f.reference.sha256,
        decoderSha256: hash('native decoder'), window: { startSeconds: 2, durationSeconds: 0.5 },
        audio: { id: 'reference-audio', offsetSeconds: 2, durationSeconds: 0.5,
          sha256: hash('original audio ' + jobId), bytes: 24044, sampleRate: 24000,
          channels: 1, frameCount: 12000, rms: 0.1, peak: 0.3, silent: false },
      },
    } : {
      ...common, purpose,
      sample: {
        pipelineVersion: 'attachment-video-visible-v1', sourceSha256: f.reference.sha256,
        decoderSha256: hash('native decoder'), durationSeconds: 4,
        width: f.reference.width, height: f.reference.height, samplesOnly: true, audioAnalyzed: false,
        window: { startSeconds: 2, durationSeconds: 0.5, frameCount: 2, focus: 'Observed motion' },
        frames: [2, 2.25].map(seconds => ({
          seconds, requestedSeconds: seconds, sha256: hash('original frame ' + jobId + seconds), bytes: 99,
        })),
      },
    },
  );
  f.store.put('reference-window-observation-intent', f.scope.ownerId, intent);
  const queued: PerceptionJob = {
    ...f.score.queued, id: jobId, runId: producer.id, requestId: intent.requestId,
    purpose, sourceVersion: intent.sourceVersion, referenceVersion: undefined,
    rubricVersion: undefined, inputSha256: hash('original window request ' + jobId),
    inputManifest: intent.purpose === 'audio' ? [{
      id: intent.sample.audio.id, kind: 'audio', sha256: intent.sample.audio.sha256,
      bytes: intent.sample.audio.bytes, seconds: intent.sample.audio.offsetSeconds,
      durationSeconds: intent.sample.audio.durationSeconds,
    }] : intent.sample.frames.map((frame, index) => ({
      id: 'reference-motion-' + index, kind: 'image', sha256: frame.sha256,
      bytes: frame.bytes, seconds: frame.seconds,
    })),
  };
  let detail;
  if (archived) {
    detail = f.archive.save({ ...f.scope, runId: producer.id }, {
      id: randomUUID(), name: 'analyze_reference', arguments: {
        referenceId: f.reference.id, purpose,
        [purpose === 'audio' ? 'audioWindow' : 'window']: intent.sample.window,
      },
    }, { content: [{ type: 'text', text: JSON.stringify(queued) }], details: {} }, false, time('18:21:47'));
    f.trace.append(f.scope.ownerId, producer.id, {
      kind: 'tool.finished', name: detail.name, spanId: detail.toolCallId,
      toolDetailRef: detail.id, status: 'completed',
      payload: { toolDetailRef: detail.id, toolCallId: detail.toolCallId, isError: false },
    });
  }
  const completed: PerceptionJob = {
    ...queued, status: 'completed', updatedAt: time('18:22:23'),
    outputSha256: hash('actual original window output ' + jobId),
    result: { summary: 'Only the original decoded window was observed', observations: [], unknowns: ['Full game unverified'] },
  };
  f.jobs.set(jobId, queued);
  return { intent, queued, completed, detail, producer };
}

for (const purpose of ['vision', 'audio'] as const)
  test(`reference window ${purpose} queued-to-completed handoff preserves original history and reference identity`, async (t) => {
    const f = await fixture(t), window = addReferenceWindow(f, purpose), before = f.originalRows();
    let read = await observePerceptionResultInbox(f.options);
    assert.equal(read.items.find(i => i.nativeJobId === window.queued.id)?.status, 'queued');
    f.jobs.set(window.completed.id, window.completed);
    read = await observePerceptionResultInbox(f.options);
    const item = read.items.find(i => i.nativeJobId === window.completed.id)!;
    assert(item);
    assert.equal(item.status, 'completed');
    assert.equal(item.sourceRelation, 'reference_bytes');
    assert.equal(item.referenceId, f.reference.id);
    assert.equal(item.sourceVersion, f.reference.sha256);
    assert.equal(item.terminalUpdatedAt, window.completed.updatedAt);
    assert.equal(item.originalSubmission.intentKind, 'reference-window-observation-intent');
    assert.equal(item.originalSubmission.archiveRef, window.detail!.id);
    assert.deepEqual(item.read, { tool: 'get_perception_result', parameters: { jobId: window.completed.id } });
    assert.equal(read.scoreFacts.length, 0);
    assert.equal(read.grantsAcceptance, false);
    assert.equal(read.grantsPermissions, false);
    const changed = readPerceptionResultInbox({ store: f.store, scope: { ...f.scope, currentSourceSha256: sourceB } });
    assert.equal(changed.items.find(i => i.nativeJobId === window.completed.id)?.sourceRelation, 'reference_bytes');
    const report = JSON.parse(mainProgressContext(f.store, f.scope, f.goal)[1].content as string);
    assert.equal(report.receipt.perceptionResultInbox.items.find((i: any) => i.nativeJobId === window.completed.id).status, 'completed');
    assert.equal(report.receipt.operations.length, 0);
    assert.deepEqual(f.originalRows(), before);
    assert.equal(f.calls.filter(p => p === '/api/perception/' + window.completed.id).length, 2);
  });

for (const purpose of ['vision', 'audio'] as const)
  test(`reference window ${purpose} missing UUID is recovered only through its exact authenticated request`, async (t) => {
    const f = await fixture(t), window = addReferenceWindow(f, purpose, false), before = f.originalRows();
    const paths: string[] = [];
    const options = { ...f.options, get: async (path: string) => {
      if (!path.startsWith('/api/perception/by-request?')) return f.options.get(path, AbortSignal.timeout(1000));
      paths.push(path);
      const query = new URL('http://fixture' + path).searchParams;
      assert.equal(query.get('requestId'), window.intent.requestId);
      assert.equal(query.get('projectId'), f.scope.projectId);
      assert.equal(query.get('sessionId'), f.scope.sessionId);
      assert.equal(query.get('runId'), window.producer.id);
      return structuredClone(window.completed);
    } };
    const read = await observePerceptionResultInbox(options);
    assert.equal(paths.length, 1);
    const item = read.items.find(i => i.nativeJobId === window.completed.id)!;
    assert(item);
    assert.equal(item.status, 'completed');
    assert.equal(item.sourceRelation, 'reference_bytes');
    assert.equal(item.referenceId, f.reference.id);
    assert.equal(item.terminalUpdatedAt, window.completed.updatedAt);
    assert.equal(item.originalSubmission.archiveRef, undefined);
    assert.equal(f.calls.length, 1, 'The original score and request lookup share the same four GET budget');
    assert.deepEqual(f.originalRows(), before);
  });

test('reference window missing request lookup stays unresolved without submitting or rewriting original records', async (t) => {
  const f = await fixture(t), window = addReferenceWindow(f, 'audio', false), before = f.originalRows();
  for (const get of [
    async () => { throw Object.assign(Error('unsupported exact lookup'), { statusCode: 404 }); },
    async () => ({ ...window.completed, inputManifest: [{ ...window.completed.inputManifest[0], sha256: hash('other audio') }] }),
  ]) {
    const read = await observePerceptionResultInbox({ ...f.options, get });
    assert(!read.items.some(i => i.nativeJobId === window.completed.id));
    assert.equal(read.scoreFacts.length, 0);
    assert.equal(read.grantsAcceptance, false);
  }
  assert.deepEqual(f.originalRows(), before);
});

test('reference window binding rejects foreign or changed originals before publication and on reread', async (t) => {
  for (const purpose of ['vision', 'audio'] as const) {
    for (const change of ['owner', 'project', 'session', 'producer-goal', 'producer-contract', 'selected-reference',
      'reference-sha', 'reference-owner', 'reference-project', 'reference-status', 'width', 'height', 'archive'] as const) {
      if (purpose === 'audio' && (change === 'width' || change === 'height')) continue;
      await t.test(purpose + ':' + change, async (t) => {
        const f = await fixture(t), window = addReferenceWindow(f, purpose);
        f.jobs.set(window.completed.id, window.completed);
        await observePerceptionResultInbox(f.options);
        assert.equal(readPerceptionResultInbox({ store: f.store, scope: f.scope })
          .items.find(i => i.nativeJobId === window.completed.id)?.status, 'completed');
        const altered: any = structuredClone(window.intent);
        switch (change) {
          case 'owner': altered.ownerId = randomUUID(); break;
          case 'project': altered.projectId = randomUUID(); break;
          case 'session': altered.sessionId = randomUUID(); break;
          case 'producer-goal':
            window.producer.goalId = randomUUID();
            f.store.put('run', f.scope.ownerId, window.producer); break;
          case 'producer-contract':
            altered.runId = f.main(randomUUID(), time('18:23:00'), hash('different producer contract')).id;
            break;
          case 'selected-reference': {
            const run = f.store.get<Run>('run', f.scope.runId, f.scope.ownerId)!;
            f.store.put('run', f.scope.ownerId, { ...run, referenceIds: [] }); break;
          }
          case 'reference-sha':
          case 'reference-owner':
          case 'reference-project':
          case 'reference-status': {
            const key = { 'reference-sha': 'sha256', 'reference-owner': 'ownerId',
              'reference-project': 'projectId', 'reference-status': 'status' }[change];
            f.store.put('reference-media', f.scope.ownerId, { ...f.reference,
              [key]: change === 'reference-status' ? 'failed' : change === 'reference-sha' ? hash('changed original') : randomUUID() });
            break;
          }
          case 'width': altered.sample.width++; break;
          case 'height': altered.sample.height++; break;
          case 'archive':
            f.store.put('tool-payload', f.scope.ownerId, { id: window.detail!.id, text: '{}' }); break;
        }
        f.store.put('reference-window-observation-intent', f.scope.ownerId, altered);
        const before = f.originalRows(), calls = f.calls.length;
        const reread = readPerceptionResultInbox({ store: f.store, scope: f.scope });
        assert(!reread.items.some(i => i.nativeJobId === window.completed.id));
        const next = await observePerceptionResultInbox(f.options);
        assert(!next.items.some(i => i.nativeJobId === window.completed.id));
        assert.equal(f.calls.slice(calls).filter(p => p.endsWith(window.completed.id)).length, 0);
        assert.deepEqual(f.originalRows(), before);
        assert.equal(next.grantsAcceptance, false);
      });
    }
  }
});

test('reference window exact GET rejects changed task identity, sample manifest, time, order and score assertions', async (t) => {
  for (const purpose of ['vision', 'audio'] as const)
    for (const change of ['owner', 'project', 'session', 'run', 'job', 'request', 'purpose',
      'source', 'input', 'reference', 'sample-sha', 'bytes', 'time', 'duration', 'order', 'score', 'scores'] as const) {
      if (purpose === 'vision' && change === 'duration' || purpose === 'audio' && change === 'order') continue;
      await t.test(purpose + ':' + change, async (t) => {
        const f = await fixture(t), window = addReferenceWindow(f, purpose);
        const job: any = structuredClone(window.completed);
        switch (change) {
          case 'owner': job.ownerId = randomUUID(); break;
          case 'project': job.projectId = randomUUID(); break;
          case 'session': job.sessionId = randomUUID(); break;
          case 'run': job.runId = randomUUID(); break;
          case 'job': job.id = randomUUID(); break;
          case 'request': job.requestId = 'reference-window:' + hash('other request'); break;
          case 'purpose': job.purpose = purpose === 'audio' ? 'vision' : 'audio'; break;
          case 'source': job.sourceVersion = sourceA; break;
          case 'input': job.inputSha256 = hash('different submitted input'); break;
          case 'reference': job.referenceVersion = f.reference.sha256; break;
          case 'sample-sha': job.inputManifest[0].sha256 = hash('other decoded bytes'); break;
          case 'bytes': job.inputManifest[0].bytes++; break;
          case 'time': job.inputManifest[0].seconds += 0.01; break;
          case 'duration': job.inputManifest[0].durationSeconds += 0.01; break;
          case 'order': job.inputManifest.reverse(); break;
          case 'score': job.visualScore = 100; break;
          case 'scores': job.result.scores = []; break;
        }
        f.jobs.set(window.queued.id, job);
        const before = f.originalRows(), read = await observePerceptionResultInbox(f.options);
        assert(!read.items.some(i => i.nativeJobId === window.completed.id && i.status === 'completed'));
        assert.equal(read.scoreFacts.length, 0);
        assert.equal(read.grantsAcceptance, false);
        assert.deepEqual(f.originalRows(), before);
      });
    }
});

test('reference windows share the existing four GET limit and bounded UTF8 report with explicit omissions', async (t) => {
  const f = await fixture(t);
  const windows = Array.from({ length: 10 }, (_, i) => addReferenceWindow(f, i % 2 ? 'audio' : 'vision'));
  windows.forEach(w => f.jobs.set(w.completed.id, w.completed));
  const found = new Set<string>();
  for (let pass = 0; pass < 4; pass++) {
    const prior = f.calls.length, read = await observePerceptionResultInbox(f.options);
    assert(f.calls.length - prior <= 4);
    assert(Buffer.byteLength(JSON.stringify(readPerceptionResultInbox({ store: f.store, scope: f.scope }))) <= 8000);
    assert(JSON.parse(read.text).omitted > 0);
    f.store.list<any>(PERCEPTION_RESULT_INBOX_KIND, f.scope.ownerId).forEach(i => {
      if (i.intentKind === 'reference-window-observation-intent') found.add(i.nativeJobId);
    });
  }
  assert.equal(found.size, windows.length, 'Fair bounded batches eventually expose every original window');
});

for (const purpose of ['vision', 'audio'] as const)
  test(`original recording ${purpose} completion supersedes its old queued submission without changing history or claiming a current-game score`, async (t) => {
    const f = await fixture(t),
      recording = addRecording(f, purpose),
      before = f.originalRows();
    const observed = await observePerceptionResultInbox(f.options);
    const read = readPerceptionResultInbox({ store: f.store, scope: f.scope });
    const item = read.items.find((i) => i.nativeJobId === recording.completed.id)!;
    assert(item);
    assert.equal(item.status, 'completed');
    assert.equal(item.sourceRelation, 'reference_bytes');
    assert.equal(item.referenceId, f.reference.id);
    assert.equal(item.terminalUpdatedAt, recording.completed.updatedAt);
    assert.equal(read.currentScorePresent, false);
    assert.equal(read.grantsAcceptance, false);
    assert.equal(read.grantsPermissions, false);
    assert.equal(
      f.calls.filter((p) => p === '/api/perception/' + recording.completed.id).length,
      1,
    );
    assert(f.calls.length <= 4);
    assert.deepEqual(f.originalRows(), before);
    const goal = { ...f.goal, runtime: { ...f.goal.runtime, sourceVersion: sourceB } } as AgentGoal;
    f.store.put('agent-goal', f.scope.ownerId, goal);
    const messages = mainProgressContext(f.store, f.scope, goal);
    const report = JSON.parse((messages[1] as { content: string }).content);
    const fact = report.receipt.perceptionResultInbox.items.find(
      (i: any) => i.nativeJobId === recording.completed.id,
    );
    assert.equal(fact.status, 'completed');
    assert.equal(
      fact.sourceRelation,
      'reference_bytes',
      'Game code edits cannot make original reference bytes stale',
    );
    assert.equal(
      report.receipt.operations.length,
      0,
      'Host readback is never invented as a Main tool operation',
    );
    assert.match(observed.text, /reference_bytes/);
  });

test('unselected, foreign-goal, changed-media and damaged recording submissions cannot authorize reference readback', async (t) => {
  for (const reason of [
    'unselected',
    'foreign-goal',
    'changed-media',
    'damaged-submission',
    'different-marker',
  ] as const) {
    const f = await fixture(t),
      recording = addRecording(f);
    if (reason === 'unselected') {
      const run = f.store.get<Run>('run', f.scope.runId, f.scope.ownerId)!;
      f.store.put('run', f.scope.ownerId, { ...run, referenceIds: [] });
    } else if (reason === 'foreign-goal') {
      f.store.put('run', f.scope.ownerId, { ...recording.producer, goalId: randomUUID() });
    } else if (reason === 'changed-media') {
      f.store.put('reference-media', f.scope.ownerId, {
        ...recording.ref,
        frames: [{ ...recording.ref.frames[0], sha256: hash('changed pixels') }],
      });
    } else if (reason === 'different-marker') {
      f.store.put('reference-media', f.scope.ownerId, {
        ...recording.ref,
        analyses: [{ purpose: 'vision', jobId: randomUUID(), status: 'completed' }],
      });
    } else {
      const row = f.store.get<{ id: string; text: string }>(
        'tool-payload',
        recording.detail.id,
        f.scope.ownerId,
      )!;
      f.store.put('tool-payload', f.scope.ownerId, { ...row, text: row.text + ' ' });
    }
    await observePerceptionResultInbox(f.options);
    assert(!f.calls.includes('/api/perception/' + recording.completed.id), reason);
    const read = readPerceptionResultInbox({ store: f.store, scope: f.scope });
    assert(!read.items.some((i) => i.nativeJobId === recording.completed.id), reason);
  }
});

test('a mismatched recording GET remains unresolved and cannot overwrite a queued original or become completed', async (t) => {
  const f = await fixture(t),
    recording = addRecording(f),
    before = f.originalRows();
  f.jobs.set(recording.completed.id, {
    ...recording.completed,
    inputSha256: hash('different native input'),
  });
  await observePerceptionResultInbox(f.options);
  const read = readPerceptionResultInbox({ store: f.store, scope: f.scope });
  assert(!read.items.some((i) => i.nativeJobId === recording.completed.id));
  assert.deepEqual(f.originalRows(), before);
});

function addAssetComparison(f: Awaited<ReturnType<typeof fixture>>, layered = false) {
  const producer = f.main(randomUUID()),
    assetId = randomUUID(),
    referenceAssetId = randomUUID(),
    sourceSha256 = hash('generated character bytes'),
    referenceSha256 = hash('cropped reference bytes'),
    question = '对比角色服装与附属物，不把同题材当作还原',
    layerComparison = layered
      ? {
          generationJobId: randomUUID(),
          zIndex: 2,
          baseWidth: 300,
          baseHeight: 230,
          absoluteBBox: [10, 12, 110, 132],
          assetSha256: sourceSha256,
          referenceSha256,
        }
      : undefined,
    intentId = hash([
      f.scope.ownerId,
      f.scope.projectId,
      assetId,
      sourceSha256,
      question,
      referenceAssetId,
      referenceSha256,
      'visible-comparison-v1',
      ...(layerComparison ? ['visible-layer-v1', layerComparison] : []),
    ]),
    jobId = randomUUID();
  const manifest = {
    version: 'reference-frame-png-v1',
    referenceId: f.reference.id,
    sourceSha256: f.reference.sha256,
    frameId: f.reference.frames[0].id,
    frameSha256: f.reference.frames[0].sha256,
    seconds: f.reference.frames[0].seconds,
    sourceFrameDimensions: { width: 720, height: 1558 },
    crop: { x: 20, y: 600, width: 300, height: 230 },
    outputSha256: referenceSha256,
    outputBytes: 400,
    width: 300,
    height: 230,
    ffmpegSha256: hash('fixture decoder'),
  };
  const grant = {
    id: referenceAssetId,
    ownerId: f.scope.ownerId,
    projectId: f.scope.projectId,
    sessionId: f.scope.sessionId,
    runId: producer.id,
    scope: 'model-reference-only',
    manifest,
    manifestSha256: hash(manifest),
    createdAt: time('18:20:00'),
  };
  f.store.put('reference-derived-asset-grant', f.scope.ownerId, grant);
  const intent = {
    id: intentId,
    ownerId: f.scope.ownerId,
    projectId: f.scope.projectId,
    sessionId: f.scope.sessionId,
    runId: producer.id,
    assetId,
    sourceSha256,
    referenceAssetId,
    referenceSha256,
    requestId: 'attachment:' + intentId,
    question,
    state: 'submitted',
    jobId,
    createdAt: time('18:21:00'),
    ...(layerComparison ? { layerComparison } : {}),
  };
  const queued: PerceptionJob = {
    ...f.score.queued,
    id: jobId,
    runId: producer.id,
    purpose: 'vision',
    requestId: intent.requestId,
    sourceVersion: sourceSha256,
    referenceVersion: referenceSha256,
    rubricVersion: undefined,
    inputSha256: hash('paired request ' + jobId),
    inputManifest: [
      {
        id: 'reference-attachment-' + referenceAssetId,
        kind: 'image',
        sha256: hash('encoded reference'),
        bytes: 80,
        seconds: 0,
      },
      {
        id: 'actual-attachment-' + assetId,
        kind: 'image',
        sha256: hash('encoded actual'),
        bytes: 90,
        seconds: 0,
      },
    ],
  };
  f.store.put('attachment-perception-intent', f.scope.ownerId, {
    ...intent,
    ...(layerComparison
      ? { sampledFrames: queued.inputManifest.map(({ kind: _kind, ...sample }) => sample) }
      : {}),
  });
  const detail = f.archive.save(
    { ...f.scope, runId: producer.id },
    {
      id: randomUUID(),
      name: 'analyze_attachment',
      arguments: { assetId, referenceAssetId, question },
    },
    { content: [{ type: 'text', text: JSON.stringify(queued) }], details: {} },
    false,
    time('18:21:47'),
  );
  f.trace.append(f.scope.ownerId, producer.id, {
    kind: 'tool.finished',
    name: detail.name,
    spanId: detail.toolCallId,
    toolDetailRef: detail.id,
    status: 'completed',
    payload: { toolDetailRef: detail.id, toolCallId: detail.toolCallId, isError: false },
  });
  const completed: PerceptionJob = {
    ...queued,
    status: 'completed',
    updatedAt: time('18:22:23'),
    outputSha256: hash('real paired comparison response'),
    result: {
      summary: '只有题材相似；角色的头饰、服装和金龙位置存在明显差异，应先修订再制作动画。',
      observations: [
        {
          evidenceId: 'actual-attachment-' + assetId,
          text: '实际角色的袖口和裙摆配色与参考裁片不同。',
          confidence: 0.9,
        },
      ],
      unknowns: ['本次只比较一张图，不判断透明度和攻击动作。'],
    },
  };
  f.jobs.set(jobId, queued);
  return { intent, grant, queued, completed, detail };
}

test('paired asset comparison survives game-source changes and carries concrete differences from cropped reference bytes', async (t) => {
  const f = await fixture(t),
    comparison = addAssetComparison(f),
    before = f.originalRows();
  let read = await observePerceptionResultInbox(f.options);
  assert.equal(read.assetComparisons.length, 0, 'Queued is not a completed comparison');
  assert.equal(
    read.items.find((item) => item.nativeJobId === comparison.queued.id)?.sourceRelation,
    'asset_bytes',
  );
  f.jobs.set(comparison.completed.id, comparison.completed);
  read = await observePerceptionResultInbox({
    ...f.options,
    scope: { ...f.scope, currentSourceSha256: sourceB },
  });
  const fact = read.assetComparisons[0];
  assert(fact, 'The reference crop SHA must not be rejected for differing from its parent video');
  assert.equal(fact.jobId, comparison.completed.id);
  assert.equal(fact.actual.sha256, comparison.intent.sourceSha256);
  assert.equal(fact.reference.sha256, comparison.intent.referenceSha256);
  assert.notEqual(fact.reference.sha256, f.reference.sha256);
  assert.equal(fact.gameSourceRelation, 'not_applicable');
  assert.match(fact.summary, /头饰、服装和金龙位置/);
  assert.match(fact.observations[0].text, /袖口和裙摆/);
  assert.equal(fact.grantsAcceptance, false);
  assert.equal(fact.freshlyEvaluated, false);
  assert(
    JSON.parse(read.text).assetComparisons.some(
      (item: any) => item.jobId === comparison.completed.id,
    ),
    'Main must receive the actual comparison before its next tool action, not only in a later report',
  );
  assert.equal(read.currentScorePresent, false);
  assert.deepEqual(
    f.originalRows(),
    before,
    'Original intent, queued tool and Trace remain unchanged',
  );
  const report = mainProgressContext(f.store, f.scope, {
    ...f.goal,
    runtime: { sourceVersion: sourceB } as AgentGoal['runtime'],
  });
  const input = JSON.parse(report[1].content as string);
  assert.equal(
    input.receipt.perceptionResultInbox.assetComparisons[0].jobId,
    comparison.completed.id,
  );
  assert.match(report[0].content as string, /不能与游戏源码SHA比较后宣布已失效/);
  const supervisor = mainReviewSnapshot(f.goal, undefined, []);
  assert(
    !JSON.stringify(supervisor).includes(comparison.completed.result!.summary),
    'Raw tool comparisons stay in Main handoff, not direct supervisor input',
  );
});

test('layer comparison reaches Main with its original layer scope and exact cropped input', async (t) => {
  const f = await fixture(t);
  const comparison = addAssetComparison(f, true);
  const native = comparison.completed;
  f.jobs.set(native.id, {
    ...native,
    inputManifest: [
      { ...native.inputManifest[0], sha256: hash('different encoded region') },
      native.inputManifest[1],
    ],
  });
  let read = await observePerceptionResultInbox(f.options);
  assert(!read.assetComparisons.some((fact) => fact.jobId === native.id));
  f.jobs.set(native.id, native);
  read = await observePerceptionResultInbox(f.options);
  const fact = read.assetComparisons.find((item) => item.jobId === native.id);
  assert.deepEqual(fact?.layer, {
    generationJobId: comparison.intent.layerComparison!.generationJobId,
    zIndex: 2,
    absoluteBBox: [10, 12, 110, 132],
  });
  assert.equal(fact?.grantsAcceptance, false);
  assert.equal(read.scoreFacts.length, 0);
});

test('asset comparison rejects altered crop provenance and foreign observations without making up acceptance', async (t) => {
  for (const corruption of [
    'crop-hash',
    'parent-project',
    'intent-question',
    'foreign-evidence',
    'missing-pair',
    'foreign-run',
  ]) {
    await t.test(corruption, async (child) => {
      const f = await fixture(child),
        c = addAssetComparison(f);
      f.jobs.set(c.completed.id, c.completed);
      if (corruption === 'crop-hash')
        f.store.put('reference-derived-asset-grant', f.scope.ownerId, {
          ...c.grant,
          manifest: { ...c.grant.manifest, outputSha256: hash('replaced crop') },
        });
      if (corruption === 'parent-project')
        f.store.put('reference-derived-asset-grant', f.scope.ownerId, {
          ...c.grant,
          projectId: randomUUID(),
        });
      if (corruption === 'intent-question')
        f.store.put('attachment-perception-intent', f.scope.ownerId, {
          ...c.intent,
          question: 'different unbound request',
        });
      if (corruption === 'foreign-evidence')
        c.completed.result!.observations[0].evidenceId = 'unrelated-image';
      if (corruption === 'missing-pair')
        c.completed.inputManifest = c.completed.inputManifest!.slice(1);
      if (corruption === 'foreign-run') c.completed.runId = randomUUID();
      const read = await observePerceptionResultInbox(f.options);
      assert.equal(read.assetComparisons.length, 0);
      assert.equal(read.currentScorePresent, false);
    });
  }
});

test('asset feedback obeys UTF8 handoff budget and records omitted detail instead of silently inventing a score', async (t) => {
  const f = await fixture(t),
    c = addAssetComparison(f);
  c.completed.result = {
    summary: '角色差异。'.repeat(600),
    observations: Array.from({ length: 10 }, () => ({
      evidenceId: 'actual-attachment-' + c.intent.assetId,
      text: '服装不一致。'.repeat(100),
      confidence: 0.9,
    })),
    unknowns: ['音频未知', '动画未知', '透明度待检查', '游戏组装未知'],
  };
  f.jobs.set(c.completed.id, c.completed);
  const read = await observePerceptionResultInbox(f.options);
  assert(
    Buffer.byteLength(
      JSON.stringify(readPerceptionResultInbox({ store: f.store, scope: f.scope })),
    ) <= 8000,
  );
  assert.equal(read.assetComparisons[0].summaryTruncated, true);
  assert.equal(read.assetComparisons[0].omittedObservations, 6);
  assert.equal(read.assetComparisons[0].omittedUnknowns, 1);
  const small = readPerceptionResultInbox({ store: f.store, scope: f.scope, maxBytes: 1024 });
  assert(Buffer.byteLength(JSON.stringify(small)) <= 1024);
  assert.equal(small.assetComparisons.length, 0);
  assert.equal(small.omittedAssetComparisons, 1);
  assert.equal(small.currentScorePresent, false);
  const tiny = await observePerceptionResultInbox({ ...f.options, maxChars: 512 });
  assert(Buffer.byteLength(tiny.text) <= 512);
  assert.equal(JSON.parse(tiny.text).omittedAssetComparisons, 1);
});

test('queued audio completion reaches the next Main inbox through exact GET without rewriting original receipt or claiming audio acceptance', async (t) => {
  const f = await fixture(t),
    audio = addAudio(f),
    before = f.originalRows();
  let read = await observePerceptionResultInbox(f.options);
  assert.equal(read.items.find((item) => item.nativeJobId === audio.queued.id)?.status, 'queued');
  const completed: PerceptionJob = {
    ...audio.queued,
    status: 'completed',
    updatedAt: time('18:23:00'),
    outputSha256: hash('audio answer'),
    result: {
      summary: 'Bounded captured audio contains an attack tone.',
      observations: [
        { evidenceId: 'actual-audio', text: 'A short synthesized attack sound.', confidence: 0.8 },
      ],
      unknowns: ['Does not cover later waves, music fidelity or the complete game.'],
    },
  };
  f.jobs.set(completed.id, completed);
  read = await observePerceptionResultInbox(f.options);
  const item = read.items.find((item) => item.nativeJobId === completed.id)!;
  assert.equal(item.purpose, 'audio');
  assert.equal(item.status, 'completed');
  assert.equal(item.sourceRelation, 'different_source');
  assert.equal(item.fees, 'unverified');
  assert.equal(item.freshlyEvaluated, false);
  assert.deepEqual(item.read, {
    tool: 'get_perception_result',
    parameters: { jobId: completed.id },
  });
  assert.equal(read.scoreFacts.length, 0);
  assert.equal(read.grantsAcceptance, false);
  const report = JSON.parse(mainProgressContext(f.store, f.scope, f.goal)[1].content as string);
  assert.equal(
    report.receipt.perceptionResultInbox.items.find((i: any) => i.nativeJobId === completed.id)
      .status,
    'completed',
  );
  assert.equal(report.receipt.operations.length, 0, 'Host GET is not a fabricated Main tool call');
  assert(
    !JSON.stringify(report).includes(completed.result!.summary),
    'Inbox points Main to the original audio result, never raw automatic detail',
  );
  assert.deepEqual(f.originalRows(), before);
  assert(f.calls.filter((path) => path === '/api/perception/' + completed.id).length === 2);
});

test('audio inbox rejects a native answer for different captured bytes while preserving unresolved fees and the original intent', async (t) => {
  const f = await fixture(t),
    audio = addAudio(f),
    before = f.originalRows();
  f.jobs.set(audio.queued.id, {
    ...audio.queued,
    status: 'completed',
    outputSha256: hash('wrong audio result'),
    inputManifest: audio.queued.inputManifest!.map((part) => ({
      ...part,
      sha256: hash('foreign WAV'),
    })),
    result: { summary: 'Do not promote this foreign audio result', observations: [], unknowns: [] },
  });
  const read = await observePerceptionResultInbox(f.options);
  assert(
    !read.items.some((item) => item.nativeJobId === audio.queued.id && item.status === 'completed'),
  );
  assert.equal(read.grantsAcceptance, false);
  assert.equal(read.scoreFacts.length, 0);
  assert.deepEqual(f.originalRows(), before);
});

test('paired audio reaches Main only when both native clips match the sealed comparison', async (t) => {
  const f = await fixture(t);
  const audio = addAudio(f);
  const referenceAudio = {
    id: 'reference-audio',
    offsetSeconds: 2,
    durationSeconds: 0.5,
    sha256: hash('reference window PCM'),
    bytes: 24044,
    sampleRate: 24000,
    channels: 1,
    frameCount: 12000,
    rms: 0.1,
    peak: 0.3,
    silent: false,
  };
  f.store.put('playtest-audio-observation-intent', f.scope.ownerId, {
    ...audio.intent,
    referenceVersion: f.reference.sha256,
    reference: {
      referenceId: f.reference.id,
      sample: {
        pipelineVersion: 'reference-audio-window-v1',
        sourceSha256: f.reference.sha256,
        decoderSha256: hash('known decoder'),
        window: { startSeconds: 2, durationSeconds: 0.5 },
        audio: referenceAudio,
      },
    },
  });
  const referencePart = {
    id: referenceAudio.id,
    kind: 'audio' as const,
    sha256: referenceAudio.sha256,
    bytes: referenceAudio.bytes,
    seconds: referenceAudio.offsetSeconds,
    durationSeconds: referenceAudio.durationSeconds,
  };
  const native: PerceptionJob = {
    ...audio.queued,
    status: 'completed',
    referenceVersion: f.reference.sha256,
    inputManifest: [...audio.queued.inputManifest, referencePart],
    outputSha256: hash('paired result'),
    result: { summary: 'Compared two bounded samples', observations: [], unknowns: [] },
  };
  f.jobs.set(native.id, {
    ...native,
    inputManifest: [native.inputManifest[0], { ...referencePart, sha256: hash('unrelated PCM') }],
  });
  let read = await observePerceptionResultInbox(f.options);
  assert(!read.items.some((item) => item.nativeJobId === native.id && item.status === 'completed'));
  f.jobs.set(native.id, native);
  read = await observePerceptionResultInbox(f.options);
  assert.equal(read.items.find((item) => item.nativeJobId === native.id)?.status, 'completed');
  assert.equal(read.grantsAcceptance, false);
  assert.equal(read.scoreFacts.length, 0);
});

test('queued18:21 -> completed18:22 -> next Main/report65 is a separate host GET receipt; original tool and monitor boundary remain exact', async (t) => {
  const f = await fixture(t),
    before = f.originalRows();
  const pending = await observePerceptionResultInbox(f.options);
  assert.equal(pending.items[0].status, 'queued');
  assert.equal(pending.scoreFacts.length, 0);
  f.jobs.set(f.score.completed.id, f.score.completed);
  const result = await observePerceptionResultInbox(f.options);
  assert.equal(result.currentScorePresent, true);
  assert.equal(result.scoreFacts[0].visualScore, 65);
  assert.equal(result.scoreFacts[0].criteria.length, 4);
  assert.equal(result.items[0].nativeJobId, f.score.completed.id);
  assert.equal(result.items[0].read!.parameters.jobId, f.score.completed.id);
  assert.equal(result.items[0].terminalUpdatedAt, time('18:22:23'));
  assert.equal(result.items[0].freshlyEvaluated, false);
  assert.equal(result.items[0].fees, 'unverified');
  assert.equal(f.calls.length, 2, 'Each observation shares its exact GET with the reconciler');
  assert.deepEqual(f.originalRows(), before);
  const report = JSON.parse(mainProgressContext(f.store, f.scope, f.goal)[1].content as string);
  assert.equal(report.receipt.perceptionResultInbox.currentScorePresent, true);
  assert.equal(report.receipt.perceptionResultInbox.scoreFacts[0].visualScore, 65);
  assert.equal(
    report.receipt.operations.length,
    0,
    'No synthetic Main get/evaluate tool operation',
  );
  const original = f.store.get<{ text: string }>(
    'tool-payload',
    f.score.detail.id,
    f.scope.ownerId,
  )!;
  assert.equal(JSON.parse(JSON.parse(original.text).result.content[0].text).status, 'queued');
  const monitor = JSON.stringify(mainReviewSnapshot(f.goal, undefined, []));
  for (const secret of [
    f.score.completed.id,
    'PRIVATE_RAW_RESULT_NOT_FOR_SUPERVISOR',
    'PRIVATE_UNKNOWN_NOT_FOR_SUPERVISOR',
  ])
    assert(!monitor.includes(secret));
  assert(
    !JSON.stringify(report.receipt.perceptionResultInbox).includes(
      'PRIVATE_RAW_RESULT_NOT_FOR_SUPERVISOR',
    ),
  );
  assert.notEqual(
    hash(f.score.completed.result),
    f.score.completed.outputSha256,
    'Backend outputSHA binds raw text, not normalized JSON',
  );
});

test('same-run code edits relabel a valid receipt historical; reopened readers retain terminal identity/time and never fetch', async (t) => {
  const f = await fixture(t);
  f.jobs.set(f.score.completed.id, f.score.completed);
  await observePerceptionResultInbox(f.options);
  const rows = f.store.list(PERCEPTION_RESULT_INBOX_KIND, f.scope.ownerId);
  const second = new Store(f.path);
  try {
    const read = readPerceptionResultInbox({
      store: second,
      scope: { ...f.scope, currentSourceSha256: sourceB },
    });
    assert.equal(read.invalidReceipts, 0);
    assert.equal(read.currentScorePresent, false);
    assert.equal(read.items[0].observedSourceSha256, sourceA);
    assert.equal(read.items[0].sourceRelation, 'different_source');
    assert.equal(read.scoreFacts[0].sourceRelation, 'different_source');
    assert.equal(read.items[0].terminalUpdatedAt, time('18:22:23'));
    assert.deepEqual(second.list(PERCEPTION_RESULT_INBOX_KIND, f.scope.ownerId), rows);
    assert.equal(f.calls.length, 1);
    assert.throws(
      () =>
        second.put(PERCEPTION_RESULT_INBOX_KIND, f.scope.ownerId, {
          ...(rows[0] as any),
          status: 'failed',
        }),
      /immutable/,
    );
    assert.throws(
      () => second.remove(PERCEPTION_RESULT_INBOX_KIND, (rows[0] as any).id, f.scope.ownerId),
      /immutable/,
    );
  } finally {
    second.close();
  }
});

for (const mismatch of [
  'owner',
  'goal',
  'contract',
  'session',
  'source',
  'input',
  'reference',
  'archive',
  'producer-contract',
  'selected-reference',
])
  test(`inbox rejects ${mismatch} mismatch without modifying original receipts or submitting`, async (t) => {
    const f = await fixture(t);
    f.jobs.set(f.score.completed.id, f.score.completed);
    if (mismatch === 'owner') f.options.scope = { ...f.scope, ownerId: randomUUID() };
    if (mismatch === 'goal') f.options.scope = { ...f.scope, goalId: randomUUID() };
    if (mismatch === 'contract') f.options.scope = { ...f.scope, contractHash: hash('foreign') };
    if (mismatch === 'session') f.options.scope = { ...f.scope, sessionId: randomUUID() };
    if (mismatch === 'source')
      f.jobs.set(f.score.completed.id, { ...f.score.completed, sourceVersion: sourceB });
    if (mismatch === 'input')
      f.jobs.set(f.score.completed.id, {
        ...f.score.completed,
        inputSha256: hash('foreign input'),
      });
    if (mismatch === 'reference')
      f.jobs.set(f.score.completed.id, {
        ...f.score.completed,
        referenceVersion: hash('foreign reference'),
      });
    if (mismatch === 'archive') {
      const raw = f.store.get<any>('tool-payload', f.score.detail.id, f.scope.ownerId)!;
      f.store.put('tool-payload', f.scope.ownerId, { ...raw, text: raw.text + ' ' });
    }
    if (mismatch === 'producer-contract') {
      const original = f.store.get<any>('run', f.score.producer.id, f.scope.ownerId)!;
      f.store.put('run', f.scope.ownerId, { ...original, goalId: randomUUID() });
    }
    if (mismatch === 'selected-reference') {
      const original = f.store.get<Run>('run', f.scope.runId, f.scope.ownerId)!;
      f.store.put('run', f.scope.ownerId, { ...original, referenceIds: [] });
    }
    const before = f.originalRows();
    try {
      const r = await observePerceptionResultInbox(f.options);
      assert.equal(r.scoreFacts.length, 0);
      assert.equal(r.receipts.length, 0);
    } catch (e) {
      assert.match(String(e), /范围|匹配|Trace|Goal/);
    }
    assert.deepEqual(f.originalRows(), before);
    assert.equal(f.store.list(PERCEPTION_RESULT_INBOX_KIND).length, 0);
    assert(f.calls.length <= 1);
  });

test('missing list entries are exactly read; stale completed lists cannot upgrade a queued GET, and notfound/unknown never imply free or resubmission', async (t) => {
  const f = await fixture(t);
  f.options.recentJobs = [f.score.completed];
  const queued = await observePerceptionResultInbox(f.options);
  assert.equal(queued.items[0].status, 'queued');
  assert.equal(queued.currentScorePresent, false);
  f.options.recentJobs = [];
  f.jobs.set(f.score.queued.id, { ...f.score.queued, status: 'unknown' });
  const unknown = await observePerceptionResultInbox(f.options);
  assert.equal(unknown.items[0].status, 'unknown');
  assert.equal(unknown.items[0].fees, 'unverified');
  assert.equal(unknown.scoreFacts.length, 0);
  const before = f.store.list(PERCEPTION_RESULT_INBOX_KIND);
  f.jobs.delete(f.score.queued.id);
  const missing = await observePerceptionResultInbox(f.options);
  assert.equal(missing.receipts.length, 0);
  assert.equal(missing.unresolved[0].status, 'unknown');
  assert.equal(missing.unresolved[0].fees, 'unverified');
  assert.deepEqual(f.store.list(PERCEPTION_RESULT_INBOX_KIND), before);
  assert(f.calls.every((p) => p === '/api/perception/' + f.score.queued.id));
});

test('a bounded candidate batch shares at most4 exact GETs and8000 UTF8 report bytes, preserving all four criteria and explicit omissions', async (t) => {
  const f = await fixture(t);
  const first = f.score;
  f.jobs.set(first.completed.id, first.completed);
  for (let i = 0; i < 7; i++) {
    const s = f.addScore(
      i === 0 ? sourceB : sourceA,
      '很长但仍然必须保留的可核对画面差距。'.repeat(50),
    );
    f.jobs.set(s.completed.id, s.completed);
  }
  const result = await observePerceptionResultInbox(f.options);
  assert.equal(f.calls.length, 4);
  assert.equal(result.diagnostics.lookups, 4);
  assert(result.diagnostics.omitted > 0);
  assert(result.currentScorePresent);
  assert(
    Buffer.byteLength(
      JSON.stringify(readPerceptionResultInbox({ store: f.store, scope: f.scope })),
    ) <= 8000,
  );
  assert(Buffer.byteLength(result.text) <= 4000);
  assert.equal(result.scoreFacts[0].criteria.length, 4);
  assert.equal(result.scoreFacts[0].sourceRelation, 'matches_current');
  assert.equal(result.scoreFacts[0].freshlyEvaluated, false);
  assert(result.items.every((i) => i.read?.parameters.jobId !== i.originalSubmission.archiveRef));
});

test('receipt mutation is detected after reopening; mutable head-like rows are ignored', async (t) => {
  const f = await fixture(t);
  f.jobs.set(f.score.completed.id, f.score.completed);
  const result = await observePerceptionResultInbox(f.options);
  f.store.put('perception-result-inbox-head', f.scope.ownerId, {
    id: f.scope.runId,
    visualScore: 100,
  });
  const row = f.store.get<any>(
    PERCEPTION_RESULT_INBOX_KIND,
    result.receipts[0].id,
    f.scope.ownerId,
  )!;
  f.store.db.exec('DROP TRIGGER immutable_perception_result_inbox_update');
  f.store.put(PERCEPTION_RESULT_INBOX_KIND, f.scope.ownerId, {
    ...row,
    scoreFact: { ...row.scoreFact, visualScore: 100 },
  });
  const read = readPerceptionResultInbox({ store: f.store, scope: f.scope });
  assert.equal(read.currentScorePresent, false);
  assert.equal(read.scoreFacts.length, 0);
  assert.equal(read.invalidReceipts, 1);
});

test('concurrent stores publish the same deterministic receipt once and preserve the first observation timestamp', async (t) => {
  const f = await fixture(t);
  f.jobs.set(f.score.completed.id, f.score.completed);
  const other = new Store(f.path);
  try {
    await Promise.all([
      observePerceptionResultInbox(f.options),
      observePerceptionResultInbox({ ...f.options, store: other }),
    ]);
    assert.equal(f.store.list(PERCEPTION_RESULT_INBOX_KIND).length, 1);
    const before = f.store.list(PERCEPTION_RESULT_INBOX_KIND);
    await observePerceptionResultInbox(f.options);
    assert.deepEqual(f.store.list(PERCEPTION_RESULT_INBOX_KIND), before);
  } finally {
    other.close();
  }
});

test('legacy score intents with source only on assessment outrank four newer vision observations', async (t) => {
  const f = await fixture(t);
  const { sourceVersion: _source, referenceVersion: _ref, ...legacy } = f.score.intent;
  f.store.put('visual-assessment-intent', f.scope.ownerId, legacy);
  f.jobs.set(f.score.completed.id, f.score.completed);
  for (let i = 0; i < 4; i++) {
    const producer = f.main(randomUUID()),
      intentId = hash('vision-' + i),
      nativeId = randomUUID();
    f.store.put('image-observation-intent', f.scope.ownerId, {
      id: intentId,
      projectId: f.scope.projectId,
      sessionId: f.scope.sessionId,
      runId: producer.id,
      sourceVersion: sourceA,
      sha256: hash('pixels ' + i),
      jobId: nativeId,
    });
    f.jobs.set(nativeId, {
      ...f.score.queued,
      id: nativeId,
      requestId: 'image-observation:' + intentId,
      runId: producer.id,
      purpose: 'vision',
      referenceVersion: undefined,
      inputManifest: [
        { id: 'actual-frame', kind: 'image', sha256: hash('pixels ' + i), bytes: 41, seconds: 0 },
      ],
    });
  }
  const read = await observePerceptionResultInbox(f.options);
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls[0], '/api/perception/' + f.score.completed.id);
  assert.equal(read.scoreFacts[0].visualScore, 65);
  assert.equal(read.currentScorePresent, true);
});

test('more than16 old intents remain observable with current/latest score reservations and two fair slots within4 GETs per batch', async (t) => {
  const f = await fixture(t),
    all = new Set([f.score.completed.id]);
  f.jobs.set(f.score.completed.id, f.score.completed);
  for (let i = 0; i < 20; i++) {
    const s = f.addScore(sourceB);
    f.jobs.set(s.completed.id, s.completed);
    all.add(s.completed.id);
  }
  const seen = new Set<string>();
  for (let i = 0; i < 10; i++) {
    const runId = randomUUID();
    f.main(runId);
    const start = f.calls.length;
    const result = await observePerceptionResultInbox({
      ...f.options,
      scope: { ...f.scope, runId },
    });
    assert(f.calls.length - start <= 4);
    for (const call of f.calls.slice(start)) seen.add(call.split('/').at(-1)!);
    assert.equal(result.diagnostics.candidates, 21);
  }
  assert(
    [...all].every((id) => seen.has(id)),
    'An old result is not permanently hidden behind a latest16 cutoff',
  );
});

function addGameComparison(f: Awaited<ReturnType<typeof fixture>>) {
  const { assessment, queued } = f.score;
  const playtestId = assessment.playtestId;
  const familyKey = createHash('sha256')
    .update(f.reference.sha256 + ':' + sourceA + ':' + playtestId)
    .digest('hex');
  const selection = { referenceFrameIds: ['frame-0'], includeFinal: true };
  const requestId =
    'comparison:game-comparison-v1:' +
    createHash('sha256')
      .update(familyKey + ':' + JSON.stringify(selection))
      .digest('hex');
  const jobId = randomUUID();
  const { rubricVersion: _scoreRubric, ...job } = queued;
  const submitted: PerceptionJob = {
    ...job,
    id: jobId,
    requestId,
    inputSha256: hash('original selected-frame input'),
    purpose: 'vision',
  };
  const intent = {
    ...f.score.intent,
    id: requestId,
    selection,
    analysisFamilyKey: familyKey,
    inputSha256: submitted.inputSha256,
    samplingVersion: 'game-comparison-v1',
    diagnosticOnly: true,
  };
  const { ownerId } = f.scope;
  f.store.put('visual-comparison-intent', ownerId, intent);
  f.store.put('visual-comparison', ownerId, {
    ...assessment,
    ...intent,
    jobId,
  });
  const detail = f.archive.save(
    { ...f.scope, runId: intent.runId },
    {
      id: randomUUID(),
      name: 'evaluate_game_visuals',
      arguments: { playtestId, referenceId: f.reference.id, ...selection },
    },
    { content: [{ type: 'text', text: JSON.stringify(submitted) }], details: {} },
    false,
    time('18:21:49'),
  );
  f.trace.append(ownerId, intent.runId, {
    kind: 'tool.finished',
    name: detail.name,
    spanId: detail.toolCallId,
    toolDetailRef: detail.id,
    status: 'completed',
    payload: { toolDetailRef: detail.id, toolCallId: detail.toolCallId, isError: false },
  });
  const completed: PerceptionJob = {
    ...submitted,
    status: 'completed',
    updatedAt: time('18:22:23'),
    outputSha256: hash('original comparison response'),
    result: {
      summary: '参考帧与实际帧阶段不同；实际帧可见角色比例偏大。',
      observations: [{ evidenceId: 'actual-final', confidence: 0.93, text: '角色比例偏大。' }],
      unknowns: ['其他阶段尚未对照。'],
    },
  };
  f.jobs.set(jobId, completed);
  return { assessment, playtestId, jobId, requestId, submitted, completed, intent, detail };
}

test('a Main tool completed comparison survives reporting before any host inbox poll without becoming a queued score', async (t) => {
  const f = await fixture(t);
  const comparison = addGameComparison(f);
  f.archive.save(
    f.scope,
    { id: randomUUID(), name: 'evaluate_game_visuals',
      arguments: { playtestId: comparison.playtestId, referenceId: f.reference.id } },
    { content: [{ type: 'text', text: JSON.stringify(comparison.submitted) }], details: {} },
    false, time('18:25:00'),
  );
  f.archive.save(
    f.scope,
    { id: randomUUID(), name: 'get_perception_result', arguments: { jobId: comparison.jobId } },
    { content: [{ type: 'text', text: JSON.stringify(comparison.completed) }], details: {} },
    false, time('18:25:01'),
  );
  const before = f.originalRows();
  const report = JSON.parse(mainProgressContext(f.store, f.scope, f.goal)[1].content as string);
  assert.equal(report.receipt.operations[0].jobStatus, 'queued', 'original submission remains unchanged');
  const fact = report.receipt.operations.find((op: any) => op.tool === 'get_perception_result').gameComparison;
  assert(fact, 'completed selected-frame results must not disappear at the report boundary');
  assert.equal(fact.origin, 'main_tool_result');
  assert.equal(fact.status, 'completed');
  assert.equal(fact.jobId, comparison.jobId);
  assert.equal(fact.scoring, 'not_scored');
  assert.equal(fact.grantsAcceptance, false);
  assert.equal(fact.sourceRelation, 'matches_current');
  assert.equal(fact.playtestId, comparison.playtestId);
  assert.match(fact.summary, /阶段不同/);
  assert.deepEqual(fact.unknowns, comparison.completed.result!.unknowns);
  assert.deepEqual(fact.frames, comparison.completed.inputManifest.map(({ id, seconds, sha256 }) => ({ id, seconds, sha256 })));
  assert.equal(report.currentVisualState.scoreStatus, 'current_score_not_established_in_this_receipt');
  assert.equal(report.currentVisualState.gameComparisons[0].jobId, comparison.jobId);
  assert.equal(report.receipt.perceptionResultInbox, undefined);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.originalRows(), before);
});

test('Main paired-frame facts reject changed identities, evidence, scores and original submission archives', async (t) => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  type Comparison = ReturnType<typeof addGameComparison>;
  const cases: [string, (f: Fixture, c: Comparison) => void][] = [
    ['unknown', (_f, c) => { c.completed.status = 'unknown'; }],
    ['foreign-job', (_f, c) => { c.completed.id = randomUUID(); }],
    ['foreign-project', (_f, c) => { c.completed.projectId = randomUUID(); }],
    ['foreign-run', (_f, c) => { c.completed.runId = randomUUID(); }],
    ['changed-source', (_f, c) => { c.completed.sourceVersion = sourceB; }],
    ['changed-reference', (_f, c) => { c.completed.referenceVersion = sourceB; }],
    ['changed-input', (_f, c) => { c.completed.inputSha256 = hash('other input'); }],
    ['changed-frame-sha', (_f, c) => { c.completed.inputManifest[0].sha256 = sourceB; }],
    ['changed-frame-time', (_f, c) => { c.completed.inputManifest[0].seconds += 1; }],
    ['foreign-observation', (_f, c) => { c.completed.result!.observations[0].evidenceId = 'foreign-frame'; }],
    ['invented-score', (_f, c) => { c.completed.visualScore = 99; }],
    ['submission-archive', (f, c) => {
      const payload = f.store.get<any>('tool-payload', c.detail.id, f.scope.ownerId)!;
      f.store.put('tool-payload', f.scope.ownerId, { ...payload, text: payload.text + ' ' });
    }],
    ['missing-reference-selection', (f) => {
      const run = f.store.get<Run>('run', f.scope.runId, f.scope.ownerId)!;
      f.store.put('run', f.scope.ownerId, { ...run, referenceIds: [] });
    }],
  ];
  for (const [name, mutate] of cases) await t.test(name, async (t) => {
    const f = await fixture(t), c = addGameComparison(f);
    mutate(f, c);
    f.archive.save(f.scope,
      { id: randomUUID(), name: 'get_perception_result', arguments: { jobId: c.jobId } },
      { content: [{ type: 'text', text: JSON.stringify(c.completed) }], details: {} },
      false, time('18:25:01'));
    const before = f.originalRows();
    const report = JSON.parse(mainProgressContext(f.store, f.scope, f.goal)[1].content as string);
    assert(!report.receipt.operations.some((op: any) => op.gameComparison));
    assert.deepEqual(report.currentVisualState.currentAssessments, []);
    assert.deepEqual(f.originalRows(), before);
    assert.equal(f.calls.length, 0);
  });
});

test('Main comparison text stays redacted and within the existing fact budget, and source changes stay historical', async (t) => {
  const f = await fixture(t), c = addGameComparison(f), secret = 'comparison-private-canary';
  c.completed.result!.summary = secret + '画面差距'.repeat(150);
  for (let i = 0; i < 10; i++) f.archive.save(f.scope,
    { id: randomUUID(), name: 'get_perception_result', arguments: { jobId: c.jobId } },
    { content: [{ type: 'text', text: JSON.stringify(c.completed) }], details: {} },
    false, time('18:25:' + String(i).padStart(2, '0')));
  const messages = mainProgressContext(f.store, f.scope, { ...f.goal,
    runtime: { ...f.goal.runtime!, sourceVersion: sourceB },
  }, undefined, [secret]);
  assert(!JSON.stringify(messages).includes(secret));
  const report = JSON.parse(messages[1].content as string);
  assert(report.receipt.omittedFacts > 0);
  const facts = report.receipt.operations.filter((op: any) => op.gameComparison);
  assert(facts.length > 0);
  assert(facts.every((op: any) => op.gameComparison.sourceRelation === 'different_source'));
  assert(facts.reduce((sum: number, op: any) =>
    sum + Buffer.byteLength(JSON.stringify({ gameComparison: op.gameComparison })), 0) <= 12000);
  assert.equal(report.currentVisualState.scoreStatus, 'current_score_not_established_in_this_receipt');
});

test('a completed selected-frame diagnosis carries its real frames and source without becoming a score', async (t) => {
  const f = await fixture(t);
  const { assessment, completed, jobId, playtestId, requestId, intent, submitted } = addGameComparison(f);
  const { ownerId } = f.scope;
  const original = f.originalRows();
  const result = await observePerceptionResultInbox(f.options);
  assert.equal(result.gameComparisons.length, 1);
  const [comparison] = result.gameComparisons;
  assert.equal(comparison.jobId, jobId);
  assert.equal(comparison.playtestId, playtestId);
  assert.equal(comparison.coverage, 'selected-frames-diagnostic-only');
  assert.equal(comparison.scoring, 'not_scored');
  assert.equal(comparison.grantsAcceptance, false);
  assert.equal(comparison.sourceRelation, 'matches_current');
  assert.deepEqual(
    comparison.frames,
    completed.inputManifest.map(({ id, seconds, sha256 }) => ({
      id,
      seconds,
      sha256,
    })),
  );
  assert.match(comparison.summary, /阶段不同/);
  assert.equal(result.currentScorePresent, false);
  assert.deepEqual(result.scoreFacts, []);
  assert.equal(result.visualScoreCandidate, undefined, 'an existing score must be reconciled');
  assert.deepEqual(JSON.parse(result.text).gameComparisons, [comparison]);
  assert.equal(f.calls.filter((path) => path.endsWith(jobId)).length, 1);
  assert.deepEqual(f.originalRows(), original);

  const report = JSON.parse(mainProgressContext(f.store, f.scope, f.goal)[1].content as string);
  assert.deepEqual(report.receipt.perceptionResultInbox.gameComparisons, [comparison]);
  const historical = readPerceptionResultInbox({
    store: f.store,
    scope: { ...f.scope, currentSourceSha256: sourceB },
  });
  assert.equal(historical.gameComparisons[0].sourceRelation, 'different_source');
  assert.equal(historical.visualScoreCandidate, undefined);

  f.store.remove('visual-assessment-intent', assessment.id, ownerId);
  f.store.remove('visual-assessment', assessment.id, ownerId);
  const playtest = f.store.get<Record<string, unknown>>('playtest', playtestId, ownerId)!;
  f.store.put('playtest', ownerId, {
    ...playtest,
    id: playtestId,
    captures: [
      { id: 'capture-2', seconds: 0.25, sha256: hash('first capture') },
      { id: 'capture-5', seconds: 0.75, sha256: hash('second capture') },
    ],
  });
  const available = readPerceptionResultInbox({ store: f.store, scope: f.scope });
  assert.equal(available.visualScoreCandidate?.tool, 'evaluate_game_visuals');
  assert.deepEqual(available.visualScoreCandidate?.parameters, { playtestId, referenceId: f.reference.id });
  assert.equal(available.visualScoreCandidate?.sourceVersion, sourceA);
  assert.equal(available.visualScoreCandidate?.grantsAcceptance, false);
  assert.equal(available.currentScorePresent, false);
  assert.deepEqual(available.scoreFacts, []);

  const nextRun = f.main(randomUUID());
  f.jobs.set(jobId, {
    ...completed,
    inputManifest: completed.inputManifest.map((frame) => ({ ...frame, sha256: sourceB })),
  });
  const mismatch = await observePerceptionResultInbox({
    ...f.options,
    scope: { ...f.scope, runId: nextRun.id },
  });
  assert.deepEqual(mismatch.gameComparisons, []);
  assert(mismatch.unresolved.some((entry) => entry.intentId === requestId));
});

test('a failed current score reserves the latest historical63 before old0 and65 while fair slots keep reading older results', async (t) => {
  const f = await fixture(t);
  f.jobs.set(f.score.queued.id, {
    ...f.score.queued,
    status: 'failed',
    updatedAt: time('18:22:00'),
  });
  const history = [
    [hash('oldest source'), 0],
    [hash('near historical source'), 65],
    [hash('latest historical source'), 63],
  ] as const;
  const oldJobs: string[] = [];
  for (const [source, value] of history) {
    const s = f.addScore(source);
    oldJobs.push(s.completed.id);
    f.jobs.set(s.completed.id, {
      ...s.completed,
      visualScore: value,
      result: {
        ...s.completed.result!,
        scores: s.completed.result!.scores!.map((criterion) => ({ ...criterion, score: value })),
      },
    });
  }
  const original = f.originalRows();
  const result = await observePerceptionResultInbox(f.options);
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls[0], '/api/perception/' + f.score.queued.id);
  assert.equal(f.calls[1], '/api/perception/' + oldJobs[2]);
  assert.equal(result.scoreFacts[0].jobId, oldJobs[2]);
  assert.equal(result.scoreFacts[0].visualScore, 63);
  assert.equal(result.scoreFacts[0].sourceRelation, 'different_source');
  assert.equal(result.currentScorePresent, false);
  assert(oldJobs.every((jobId) => f.calls.includes('/api/perception/' + jobId)));
  assert.deepEqual(f.originalRows(), original);
});

test('score submission after24 unrelated calls is exactly located before loading a raw payload', async (t) => {
  const f = await fixture(t),
    late = f.addScore(sourceA, 'Actual25th submission', 25);
  f.jobs.set(f.score.completed.id, f.score.completed);
  f.jobs.set(late.completed.id, late.completed);
  const original = f.store.get.bind(f.store),
    reads: string[] = [];
  f.store.get = ((kind: string, id: string, owner?: string) => {
    if (kind === 'tool-payload') reads.push(id);
    return original(kind, id, owner);
  }) as typeof f.store.get;
  const result = await observePerceptionResultInbox(f.options);
  assert(result.items.some((item) => item.nativeJobId === late.completed.id));
  assert(reads.includes(late.detail.id));
  assert(new Set(reads).size <= 2, 'Unrelated preceding evaluate payloads are not read');
});

test('actual new-source get63 remains the report operation while earlier host65 is historical and cannot displace its four criteria', async (t) => {
  const f = await fixture(t);
  f.jobs.set(f.score.completed.id, f.score.completed);
  await observePerceptionResultInbox(f.options);
  const next = f.addScore(sourceB),
    values = [58, 61, 63, 72];
  const completed = {
    ...next.completed,
    visualScore: 63,
    result: {
      ...next.completed.result!,
      scores: visualCriteria.map((c, i) => ({
        criterion: c.id,
        score: values[i],
        reason: 'Actual new source observation',
        evidenceIds: ['actual-final'],
      })),
    },
  };
  f.archive.save(
    f.scope,
    { id: randomUUID(), name: 'get_perception_result', arguments: { jobId: completed.id } },
    { content: [{ type: 'text', text: JSON.stringify(completed) }], details: {} },
    false,
    time('18:26:00'),
  );
  const goal: AgentGoal = { ...f.goal, runtime: { ...f.goal.runtime!, sourceVersion: sourceB } };
  f.store.put('agent-goal', f.scope.ownerId, goal);
  const report = JSON.parse(mainProgressContext(f.store, f.scope, goal)[1].content as string);
  const actual = report.receipt.operations.find(
    (operation: any) => operation.visualAssessment?.jobId === completed.id,
  )?.visualAssessment;
  assert(actual);
  assert.equal(actual.visualScore, 63);
  assert.equal(actual.sourceRelation, 'matches_current');
  assert.equal(actual.criteria.length, 4);
  const inbox = report.receipt.perceptionResultInbox;
  assert.equal(inbox.currentScorePresent, false);
  assert(inbox.scoreFacts.every((score: any) => score.sourceRelation === 'different_source'));
  assert(Buffer.byteLength(JSON.stringify(inbox)) <= 8000);
});

test('recomputed receipt seals cannot forge65 to100 against its immutable original public GET response', async (t) => {
  const f = await fixture(t);
  f.jobs.set(f.score.completed.id, f.score.completed);
  const observed = await observePerceptionResultInbox(f.options);
  const row = f.store.get<any>(
    PERCEPTION_RESULT_INBOX_KIND,
    observed.receipts[0].id,
    f.scope.ownerId,
  )!;
  const { id: _id, sha256: _sha, ...body } = row;
  body.scoreFact = {
    ...body.scoreFact,
    visualScore: 100,
    criteria: body.scoreFact.criteria.map((criterion: any) => ({ ...criterion, score: 100 })),
  };
  const { observedAt: _at, ...identity } = body;
  const forged = { id: hash(identity), ...body };
  f.store.db.exec('DROP TRIGGER immutable_perception_result_inbox_update');
  f.store.put(PERCEPTION_RESULT_INBOX_KIND, f.scope.ownerId, { ...forged, sha256: hash(forged) });
  const read = readPerceptionResultInbox({ store: f.store, scope: f.scope });
  assert.equal(read.invalidReceipts, 1);
  assert.equal(read.scoreFacts[0].visualScore, 65);
  assert.throws(
    () => f.store.remove(PERCEPTION_RESULT_INBOX_RESPONSE_KIND, row.responseRef, f.scope.ownerId),
    /immutable/,
  );
  f.store.db.exec('DROP TRIGGER immutable_perception_result_inbox_delete');
  f.store.remove(PERCEPTION_RESULT_INBOX_RESPONSE_KIND, row.responseRef, f.scope.ownerId);
  assert.equal(readPerceptionResultInbox({ store: f.store, scope: f.scope }).scoreFacts.length, 0);
});

test('native job identity cannot change input after restart even when only a bound visual-assessment remains', async (t) => {
  const f = await fixture(t);
  f.jobs.set(f.score.completed.id, f.score.completed);
  await observePerceptionResultInbox(f.options);
  const before = f.store.list(PERCEPTION_RESULT_INBOX_KIND);
  // The local assessment remains the legitimate alternative provenance route;
  // dropping a disposable tool detail must not erase the previously pinned input.
  f.store.remove('tool-detail', f.score.detail.id, f.scope.ownerId);
  f.jobs.set(f.score.completed.id, {
    ...f.score.completed,
    inputSha256: hash('different provider input'),
  });
  await assert.rejects(() => observePerceptionResultInbox(f.options), /同一原生ID/);
  assert.deepEqual(f.store.list(PERCEPTION_RESULT_INBOX_KIND), before);
});
