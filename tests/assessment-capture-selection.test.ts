import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectAssessmentCaptures, selectGameplayAssessmentCaptures, selectReferenceScoreFrames } from '../apps/agent/reference-media.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { proposeScoreStagePairs, referenceScoreStages, type ReferenceScoreStage } from '../apps/agent/reference-score-stages.ts';
import type { GameVisualSelection } from '../apps/agent/assessment-sampling.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { Store } from '../packages/shared/store.ts';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { Worker } from 'node:worker_threads';
import type { ProjectService } from '../apps/agent/projects.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { PlaytestJob } from '../packages/shared/types.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import {
  perceptionInput,
  type PerceptionInput,
  type PerceptionJob,
  type ReferenceMedia,
} from '../packages/shared/perception.ts';

const stageData = [
  [0, 'title', 0, 1, 0, 0],
  [1, 'meta', 0, 1, 0, 0],
  [3, 'preselect', 1, 1, 0, 0],
  [8, 'preselect', 1, 2, 0, 2],
  [9, 'preselect', 1, 3, 0, 4],
  [14, 'preselect', 1, 5, 0, 8],
  [16, 'battle', 1, 6, 0, 10],
  [17, 'draft', 1, 6, 0, 10],
  [18, 'battle', 2, 6, 0, 11],
  [20, 'draft', 2, 6, 0, 11],
  [21, 'battle', 3, 6, 0, 12],
  [23, 'draft', 3, 6, 0, 12],
  [26, 'battle', 4, 6, 0, 13],
  [27, 'battle', 5, 6, 3, 13],
  [28, 'victory', 5, 6, 3, 13],
  [29, 'victory', 5, 6, 3, 13],
] as const;
const stages = stageData.map(([step, phase, wave, preRound, bossLayer, drafts]) => ({
  id: 'capture-' + step,
  seconds: step,
  phase,
  wave,
  preRound,
  bossLayer,
  drafts,
}));
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const fixtureJpeg = (label: string) =>
  Buffer.concat([
    Buffer.from(
      '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYxLjE5LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAACAAIDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAFF/f//Z',
      'base64',
    ),
    Buffer.from(label),
  ]);
const fixtureFinalPng = encodePng({
  width: 1,
  height: 1,
  data: new Uint8Array([120, 80, 33, 255]),
});
test('visual assessment selects phase evidence across late gameplay without overflowing the frame budget or rewriting originals', () => {
  const captures = Array.from({ length: 40 }, (_, i) => ({
    id: 'capture-' + i,
    seconds: i,
    phase: ['title', 'home', 'preselect', 'battle', 'upgrade', 'boss', 'victory'][
      Math.min(6, Math.floor(i / 6))
    ],
    sha256: String(i),
  }));
  const before = structuredClone(captures);
  const picked = selectAssessmentCaptures(captures, 5);
  assert.equal(picked.length, 5);
  assert.equal(picked[0].phase, 'title');
  assert.equal(picked.at(-1)?.phase, 'victory');
  assert(picked.some((c) => c.phase === 'boss'));
  assert.equal(new Set(picked.map((c) => c.id)).size, 5);
  assert.deepEqual(captures, before);
  assert(
    picked.every((c) => captures.includes(c)),
    'every selection refers to an existing unmodified actual capture',
  );
  const single = selectAssessmentCaptures(
    captures.filter((c) => c.phase === 'battle'),
    5,
  );
  assert(
    single.some((c) => c.id === 'capture-23'),
    'same phase still retains the recent frame',
  );
  assert.deepEqual(selectAssessmentCaptures([], 5), []);
});

test('bound numeric markers locate a late Boss that shares the battle phase without preferring outcome or high-score claims', () => {
  const before = structuredClone(stages);
  const markers = new Map(stages.map((stage) => [stage.id, stage]));
  const picked = selectAssessmentCaptures(stages, 6, markers);
  assert.deepEqual(
    picked.map((value) => value.id),
    ['capture-0', 'capture-14', 'capture-23', 'capture-26', 'capture-27', 'capture-29'],
  );
  assert(
    picked.includes(stages.find((value) => value.id === 'capture-27')!),
    'victory retaining bossLayer=3 must not substitute for a visible Boss fight',
  );
  assert.deepEqual(stages, before);
  assert.equal(selectAssessmentCaptures(stages, 0, markers).length, 0);
  assert.equal(selectAssessmentCaptures(stages, 100, markers).length, 6);
});

test('a completed run with a bound return-to-lineup final uses its sample slots for distinct gameplay stages', () => {
  const captures = [
    { id: 'loading', seconds: 0, phase: 'loading' },
    { id: 'lineup', seconds: 1, phase: 'lineup' },
    { id: 'pre1', seconds: 2, phase: 'draft', draftRound: 1 },
    { id: 'pre5', seconds: 3, phase: 'draft', draftRound: 5 },
    { id: 'skill', seconds: 4, phase: 'battle', wave: 1, battlePending: 1 as const },
    { id: 'mid', seconds: 5, phase: 'battle', wave: 4, battlePending: 0 as const },
    { id: 'boss', seconds: 6, phase: 'battle', wave: 5, battlePending: 0 as const },
    { id: 'win', seconds: 7, phase: 'result' },
    { id: 'reopen', seconds: 8, phase: 'lineup' },
  ];
  const bound = new Map(captures.map((frame) => [frame.id, frame]));
  assert.deepEqual(
    selectGameplayAssessmentCaptures(captures, 5, bound, 'lineup').map(({ id }) => id),
    ['pre5', 'skill', 'mid', 'boss', 'win'],
  );
  assert(selectGameplayAssessmentCaptures(captures, 5, bound).some(({ id }) => id === 'lineup'));
  assert.deepEqual(
    selectGameplayAssessmentCaptures(captures, 5, new Map()),
    selectAssessmentCaptures(captures, 5),
    'missing phase receipts keep the original chronology fallback',
  );
});

async function assessmentFixture(
  fn: (context: {
    service: ReferenceMediaService;
    playtests: PlaytestService;
    traces: TraceService;
    store: Store;
    job: PlaytestJob;
    wire: { method: string; url: URL; body?: PerceptionInput }[];
    evaluate: (selection?: GameVisualSelection) => Promise<PerceptionJob>;
    dropNext: (retain: boolean) => void;
    appendBoss: (overrides: object) => void;
    corruptCapture: () => Promise<void>;
    padTerminalJobs: (count: number) => void;
    cloudStatus: (status: PerceptionJob['status']) => void;
    cloudPatch: (patch: Partial<PerceptionJob>) => void;
    setOverview: (patch?: (job: PerceptionJob) => PerceptionJob) => string;
    patchNextAck: (patch: (value: PerceptionJob) => PerceptionJob | Promise<PerceptionJob>) => void;
    attestStop: (captureId: 'capture-27' | 'final', targetId?: string) => Promise<void>;
    raceProcesses: () => Promise<{ status: string; error?: string }[]>;
    apiUrl: string;
  }) => Promise<void>,
  omitBoss = false,
) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-assessment-v2-')),
    store = new Store(join(dir, 'db'));
  const owner = 'owner',
    project = 'project',
    referenceId = 'reference',
    run = 'run',
    session = 'session';
  const traces = new TraceService(store),
    source = digest('actual source'),
    reference = digest('reference source');
  const projects = {
    requireAccess: async () => ({ root: join(dir, 'project') }),
  } as unknown as ProjectService;
  const snapshotFiles = [{ path: 'index.html', bytes: 4, sha256: source }];
  const snapshot = {
    files: snapshotFiles,
    totalBytes: 4,
    sha256: digest(JSON.stringify(snapshotFiles)),
    excluded: [],
    excludedCount: 0,
  };
  const executor = { file: async () => snapshot } as unknown as IsolatedExecutor;
  const captures = stages.map((stage) => {
    const bytes = fixtureJpeg(stage.id);
    return {
      id: stage.id,
      phase: stage.phase,
      phaseProvenance: 'game-declared-untrusted' as const,
      sourceSha256: source,
      observationId: 'observation-' + stage.id,
      seconds: stage.seconds,
      bytes: bytes.length,
      sha256: digest(bytes),
    };
  });
  const finalBytes = fixtureFinalPng;
  const job: PlaytestJob = {
    id: 'playtest',
    projectId: project,
    sessionId: session,
    runId: run,
    requestId: 'original-playtest',
    status: 'passed',
    goal: 'Actual fixture',
    startedAt: '2026-11-02T00:00:00Z',
    endedAt: '2026-11-02T00:00:30Z',
    finalCaptureSeconds: 29.75,
    previewId: 'preview',
    sourceSha256: source,
    steps: 29,
    inputActions: 14,
    requestIds: [],
    captures,
    screenshotSha256: digest(finalBytes),
    assertions: [],
  };
  store.put('playtest', owner, job);
  store.put('game-preview', owner, { id: 'preview', snapshot });
  const folder = join(dir, 'playtests', owner, job.id),
    refs = join(dir, 'reference-media', digest(owner), referenceId);
  await mkdir(folder, { recursive: true });
  await mkdir(refs, { recursive: true });
  for (const capture of captures)
    await writeFile(join(folder, capture.id + '.jpg'), fixtureJpeg(capture.id));
  await writeFile(join(folder, 'screenshot.png'), finalBytes);
  const referenceFrames = Array.from({ length: 12 }, (_, index) => {
    const bytes = fixtureJpeg('reference-' + index);
    return { id: 'frame-' + index, seconds: index, bytes: bytes.length, sha256: digest(bytes) };
  });
  for (const frame of referenceFrames)
    await writeFile(join(refs, frame.id + '.jpg'), fixtureJpeg('reference-' + frame.id.slice(6)));
  store.put('reference-media', owner, {
    id: referenceId,
    ownerId: owner,
    projectId: project,
    name: 'reference recording',
    mime: 'video/mp4',
    bytes: 10,
    sha256: reference,
    status: 'ready',
    createdAt: job.startedAt,
    frames: referenceFrames,
    audios: [],
  });
  traces.start({ owner, project, session, run });
  const observation = (stage: (typeof stages)[number], overrides: object = {}) =>
    traces.observation(owner, run, '浏览器实际观测', {
      playtestId: job.id,
      sourceVersion: source,
      capture: captures.find((value) => value.id === stage.id),
      observation: { id: 'observation-' + stage.id, gameState: stage },
      ...overrides,
    });
  for (const stage of stages) if (!omitBoss || stage.id !== 'capture-27') observation(stage);
  const wire: { method: string; url: URL; body?: PerceptionInput }[] = [];
  let dropped: { retain: boolean } | undefined;
  let score: PerceptionJob | undefined;
  let overview: PerceptionJob | undefined;
  const submitted: PerceptionJob[] = [];
  let posts = 0;
  let patchAck: ((value: PerceptionJob) => PerceptionJob | Promise<PerceptionJob>) | undefined;
  const newerScores: PerceptionJob[] = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const url = new URL(request.url!, 'http://fixture.local'),
      method = request.method!,
      body = text ? perceptionInput.parse(JSON.parse(text)) : undefined;
    wire.push({ method, url, body });
    response.setHeader('content-type', 'application/json');
    if (request.headers.authorization !== 'Bearer local-unbilled') {
      response.writeHead(401);
      response.end('{"error":"fixture unauthorized"}');
      return;
    }
    if (method === 'POST' && url.pathname === '/api/perception') {
      const input = body!,
        at = new Date().toISOString();
      const result: PerceptionJob = {
        id: ++posts === 1 ? 'score-v2' : 'score-v2-' + posts,
        projectId: project,
        sessionId: input.sessionId,
        runId: input.runId,
        requestId: input.requestId,
        purpose: input.purpose,
        model: 'local-vision-fixture',
        status: 'completed',
        sourceVersion: input.sourceVersion,
        referenceVersion: input.referenceVersion,
        createdAt: at,
        updatedAt: at,
        inputSha256: digest(JSON.stringify({ ...input, requestId: undefined })),
        inputManifest: input.frames.map((frame) => ({
          id: frame.id,
          kind: 'image',
          seconds: frame.seconds,
          bytes: Buffer.from(frame.data, 'base64').length,
          sha256: digest(Buffer.from(frame.data, 'base64')),
        })),
        visualScore: 46,
      };
      const drop = dropped;
      dropped = undefined;
      if (!drop || drop.retain) {
        score = result;
        submitted.push(result);
      }
      if (drop) {
        response.destroy();
        return;
      }
      const patch = patchAck;
      patchAck = undefined;
      const ack = patch ? await patch(structuredClone(result)) : result;
      response.end(JSON.stringify(ack));
      return;
    }
    const all = [...submitted, ...newerScores];
    if (method === 'GET' && url.pathname === '/api/perception') {
      const scoped = all.filter(
        (value) =>
          (!url.searchParams.has('projectId') ||
            value.projectId === url.searchParams.get('projectId')) &&
          (!url.searchParams.has('sessionId') ||
            value.sessionId === url.searchParams.get('sessionId')),
      );
      response.end(
        JSON.stringify(
          scoped.filter(
            (value, index) =>
              index >= scoped.length - 80 || !['completed', 'failed'].includes(value.status),
          ),
        ),
      );
      return;
    }
    if (method === 'GET' && url.pathname === '/api/perception/by-request') {
      const matches = all.filter(
        (value) =>
          value.projectId === url.searchParams.get('projectId') &&
          value.requestId === url.searchParams.get('requestId') &&
          (!url.searchParams.has('sessionId') ||
            value.sessionId === url.searchParams.get('sessionId')) &&
          (!url.searchParams.has('runId') || value.runId === url.searchParams.get('runId')),
      );
      if (matches.length !== 1) {
        response.writeHead(matches.length ? 409 : 404);
        response.end('{"error":"no unique owner-scoped original request"}');
        return;
      }
      response.end(JSON.stringify(matches[0]));
      return;
    }
    const exact = [...all, ...(overview ? [overview] : [])]
      .find((job) => url.pathname === '/api/perception/' + job.id);
    if (method === 'GET' && exact) {
      response.end(JSON.stringify(exact));
      return;
    }
    response.writeHead(404);
    response.end('{"error":"original receipt not found"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const service = new ReferenceMediaService(
    store,
    dir,
    projects,
    executor,
    apiUrl,
    traces,
    '/usr/bin/true',
  );
  const playtests = new PlaytestService(store, dir, executor, projects, apiUrl);
  const evaluate = (selection?: GameVisualSelection) =>
    service.evaluate(
      owner,
      project,
      referenceId,
      job.id,
      'local-unbilled',
      session,
      run,
      playtests,
      undefined,
      selection,
    );
  try {
    await fn({
      service,
      playtests,
      traces,
      store,
      job,
      wire,
      evaluate,
      dropNext: (retain) => {
        dropped = { retain };
      },
      appendBoss: (overrides) => {
        observation(
          stages.find((stage) => stage.id === 'capture-27')!,
          overrides,
        );
      },
      corruptCapture: async () => {
        await writeFile(join(folder, 'capture-27.jpg'), 'tampered image');
      },
      padTerminalJobs: (count) => {
        assert(score);
        for (let index = 0; index < count; index++)
          newerScores.push({
            ...score,
            id: 'newer-score-' + index,
            requestId: 'newer-request-' + index,
            createdAt: '2026-11-01T00:00:00.000Z',
          });
      },
      cloudStatus: (status) => {
        assert(score);
        score.status = status;
      },
      cloudPatch: (patch) => {
        assert(score);
        Object.assign(score, patch);
      },
      setOverview: (patch) => {
        const id = '0cc5539d-078d-4b26-909d-49ed0432e66a';
        const original = store.get<ReferenceMedia>('reference-media', referenceId, owner)!;
        const fixture: PerceptionJob = {
          id, projectId: project, sessionId: session, runId: run, purpose: 'vision',
          requestId: 'reference:' + referenceId + ':vision', status: 'completed', model: 'local-vision-fixture',
          createdAt: job.startedAt, updatedAt: job.endedAt!, inputSha256: digest('overview'),
          sourceVersion: reference,
          inputManifest: referenceFrames.map((frame) => ({
            ...frame, id: 'reference-' + frame.id, kind: 'image',
          })),
          result: {
            summary: 'Roster, pre-battle selection and combat, followed by a system screen.',
            observations: [
              { evidenceId: 'reference-frame-0', text: '0秒时处于布阵界面，雪地上有五名角色。', confidence: 0.95 },
              { evidenceId: 'reference-frame-1', text: '画面进入战斗前强化选择，提示请选择2个技能。', confidence: 0.96 },
              { evidenceId: 'reference-frame-2', text: '6.033秒已进入战斗界面，波次为1/5波。', confidence: 0.95 },
              { evidenceId: 'reference-frame-10', text: '战斗推进到5/5波，大型敌人可见。', confidence: 0.93 },
              { evidenceId: 'reference-frame-11', text: '21.033秒游戏画面被手机系统控制中心覆盖。', confidence: 0.99 },
            ],
            unknowns: [],
          },
        };
        overview = patch?.(fixture) ?? fixture;
        store.put('reference-media', owner, {
          ...original, analyses: [{ jobId: id, purpose: 'vision', status: 'completed' }],
        });
        return id;
      },
      patchNextAck: (patch) => {
        patchAck = patch;
      },
      attestStop: async (captureId, targetId) => {
        const observedAt = '2026-11-02T00:00:27Z',
          observationId = 'saved-boss-observation';
        const observed = {
          version: 'playtest-observed-state-v1',
          provenance: 'game-declared-untrusted',
          playtestId: job.id,
          projectId: project,
          sessionId: session,
          runId: run,
          sourceSha256: source,
          observationId,
          observedAt,
          step: 27,
          state: { phase: 'battle', wave: 5 },
        };
        const raw = JSON.stringify(observed),
          capture = job.captures!.find((c) => c.id === captureId);
        if (capture) {
          capture.sourceSha256 = source;
          capture.observationId = observationId;
        }
        const all = [{ field: 'wave', op: 'eq' as const, value: 5 }];
        const evidence = {
          provenance: 'game-declared-untrusted' as const,
          observationId,
          observedAt,
          step: 27,
          sourceSha256: source,
          evidenceRef: targetId ? 'capture-target-' + targetId + '.json' : 'stop-match.json',
          evidenceBytes: Buffer.byteLength(raw),
          evidenceSha256: digest(raw),
          captureId,
          captureSha256: captureId === 'final' ? job.screenshotSha256! : capture!.sha256,
          captureKind: captureId === 'final' ? ('final-png' as const) : ('sample-jpeg' as const),
        };
        if (targetId) job.captureTargets = [{ id: targetId, all, evidence }];
        else {
          job.stopWhen = { all };
          job.stopEvidence = {
            match: evidence,
            satisfied: true,
            requestedHoldMs: 0,
            holdObservedMs: 0,
            holdSamples: 1,
            timing: 'observation-and-capture; sampled-hold',
            lastObservationId: observationId,
          };
        }
        store.put('playtest', owner, job);
        await writeFile(join(folder, evidence.evidenceRef), raw);
      },
      raceProcesses: async () => {
        const file = join(dir, 'separate-stores.mjs');
        await writeFile(
          file,
          `
import {register} from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))};register();
import {parentPort,workerData} from 'node:worker_threads';
const {Store}=await import(${JSON.stringify(new URL('../packages/shared/store.ts', import.meta.url).href)});
const {ReferenceMediaService}=await import(${JSON.stringify(new URL('../apps/agent/reference-media.ts', import.meta.url).href)});
const {PlaytestService}=await import(${JSON.stringify(new URL('../apps/agent/playtests.ts', import.meta.url).href)});
const {TraceService}=await import(${JSON.stringify(new URL('../apps/agent/trace.ts', import.meta.url).href)});
const d=workerData,store=new Store(d.db),traces=new TraceService(store);
const projects={requireAccess:async()=>({root:d.root})},executor={file:async()=>d.snapshot};
const refs=new ReferenceMediaService(store,d.dir,projects,executor,d.api,traces,'/usr/bin/true');
const playtests=new PlaytestService(store,d.dir,executor,projects,d.api);
const nativeExec=store.db.exec.bind(store.db),gate=new Int32Array(d.gate);
store.db.exec=(sql)=>{if(sql==='BEGIN IMMEDIATE'){parentPort.postMessage({ready:true});Atomics.wait(gate,0,0);}return nativeExec(sql);};
let result;
try{await refs.evaluate('owner','project','reference','playtest','local-unbilled','session','run',playtests,undefined,{pairs:[d.pair]});result={status:'fulfilled'};}
catch(error){result={status:'rejected',error:error.message};}
finally{await refs.close();await playtests.close();traces.close();store.close();}
parentPort.postMessage({result});
`,
          { flag: 'wx' },
        );
        const gate = new SharedArrayBuffer(4),
          array = new Int32Array(gate),
          workers: Worker[] = [];
        let ready = 0;
        const promises = [
          { referenceFrameId: 'frame-9', actualCaptureId: 'capture-27' },
          { referenceFrameId: 'frame-8', actualCaptureId: 'capture-26' },
        ].map(
          (pair) =>
            new Promise<{ status: string; error?: string }>((resolve, reject) => {
              const worker = new Worker(file, {
                workerData: {
                  db: join(dir, 'db'),
                  dir,
                  root: join(dir, 'project'),
                  snapshot,
                  api: apiUrl,
                  gate,
                  pair,
                },
              });
              workers.push(worker);
              let result: { status: string; error?: string } | undefined;
              worker.on('message', (message) => {
                if (message.ready && ++ready === 2) {
                  Atomics.store(array, 0, 1);
                  Atomics.notify(array, 0, 2);
                }
                if (message.result) result = message.result;
              });
              worker.on('error', reject);
              worker.on('exit', (code) =>
                result && code === 0
                  ? resolve(result)
                  : reject(Error('Isolated Store worker failed: ' + code)),
              );
            }),
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            Promise.all(promises),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(Error('Isolated Store admission timed out')), 15000);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
          await Promise.all(workers.map((worker) => worker.terminate()));
        }
      },
      apiUrl,
    });
  } finally {
    await service.close();
    await playtests.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    traces.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('a closing supplement is selected while the original overview keeps its exact frame identities', () => {
  const ordinary = [0, 3, 6, 9].map((seconds, index) => ({
    id: 'frame-' + index, seconds, bytes: 100, sha256: digest('frame-' + index),
  }));
  const tail = {
    id: 'frame-4', seconds: 7.5, bytes: 100, sha256: digest('closing'),
    sampling: 'score-tail-v1' as const,
  };
  const ref = { id: 'ref', projectId: 'project', sha256: digest('source'), frames: [...ordinary, tail] };
  const overview: PerceptionJob = {
    id: 'overview', requestId: 'reference:ref:vision', projectId: ref.projectId,
    sourceVersion: ref.sha256, purpose: 'vision', status: 'completed', model: 'fixture',
    createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
    inputSha256: digest('overview input'),
    inputManifest: ordinary.map((frame) => ({ ...frame, id: 'reference-' + frame.id, kind: 'image' })),
    result: {
      summary: '阵容、战斗和系统遮罩。', unknowns: [],
      observations: [
        { evidenceId: 'reference-frame-0', text: '布阵界面', confidence: 0.98 },
        { evidenceId: 'reference-frame-3', text: '游戏画面被手机系统控制中心覆盖', confidence: 0.98 },
        { evidenceId: 'reference-frame-4', text: '胜利结算', confidence: 0.99 },
      ],
    },
  };
  const hints = referenceScoreStages(ref, overview.id, overview);
  assert.deepEqual(hints.map(({ stage }) => stage), ['lineup', 'outside']);
  assert.deepEqual(selectReferenceScoreFrames(ref.frames, hints, 2).map(({ id }) => id), ['frame-0', 'frame-4']);
});

test('the default score keeps representative gameplay evidence when no overview is available', () =>
  assessmentFixture(async ({ evaluate, wire, store, job }) => {
    store.put('visual-assessment', 'owner', {
      id: 'visual:' + digest(digest('reference source') + ':' + job.sourceSha256 + ':' + job.id),
      jobId: 'old-v1-score',
    });
    const result = await evaluate();
    assert.equal(result.visualScore, 46, 'sampling never rewrites the model score');
    const sent = wire.find((value) => value.method === 'POST')!.body!;
    assert.match(sent.requestId, /game-visual-v9/);
    assert.equal(sent.frames.length, 12);
    assert.equal(sent.frames.filter((frame) => frame.id.startsWith('reference-')).length, 6);
    assert(sent.frames.some((frame) => frame.id === 'reference-frame-9'));
    assert.deepEqual(
      sent.frames
        .filter((frame) => frame.id.startsWith('actual-') && frame.id !== 'actual-final')
        .map((frame) => frame.id),
      [
        'actual-capture-0',
        'actual-capture-14',
        'actual-capture-17',
        'actual-capture-27',
        'actual-capture-29',
      ],
    );
    assert.equal(sent.frames.at(-1)?.id, 'actual-final');
    assert.equal(sent.frames.at(-1)?.seconds, 29.75);
    assert.deepEqual(Buffer.from(sent.frames.at(-1)!.data, 'base64'), fixtureFinalPng);
    assert.match(sent.question, /标记仅定位|仅供定位/);
    assert(sent.question.includes('"bossLayer":3'));
    await evaluate();
    assert.equal(
      wire.filter((value) => value.method === 'POST').length,
      1,
      'the versioned existing score is GET-only',
    );
  }));

test('a sparse score sample keeps the opening combat frames and pairs later combat separately', () => {
  const frames = [0, 3.033, 6.033, 9.033, 12.033, 15.033, 18.033, 21.033].map((seconds, n) =>
    ({ id: 'frame-' + n, seconds, sha256: digest(String(n)), bytes: 32 }));
  const reference = [...frames, { id: 'frame-8', seconds: 19.533, sha256: digest('ending'), bytes: 32,
    sampling: 'score-tail-v1' as const }];
  const hints: ReferenceScoreStage[] = [
    { frameId: 'frame-0', stage: 'lineup', confidence: 0.96 },
    ...frames.slice(2, 4).map(({ id }) => ({ frameId: id, stage: 'combat' as const, confidence: 0.94 })),
    { frameId: 'frame-7', stage: 'outside', confidence: 0.97 },
  ];
  const legacy = selectReferenceScoreFrames(reference, hints, 6, false).map(({ id }) => id);
  assert(!legacy.includes('frame-2'));
  const selected = selectReferenceScoreFrames(reference, hints, 6).map(({ id }) => id);
  assert(selected.includes('frame-2') && selected.includes('frame-3') &&
    selected.includes('frame-8') && !selected.includes('frame-7'));
  assert.equal(selected.length, 6);

  const actual = ['lineup', 'transition', 'battle', 'battle', 'battle', 'result'].map((phase, n) =>
    ({ id: 'capture-' + n, phase, seconds: n * 2 }));
  const markers = new Map(actual.map(({ id, phase }) => [id, { phase }]));
  const picked = selectGameplayAssessmentCaptures(actual, 4, markers, undefined, hints);
  assert(picked.some(({ id }) => id === 'capture-2'));
  const pairs = proposeScoreStagePairs(hints, picked.map(({ id, phase }) => ({
    id, stage: phase === 'battle' ? 'combat' : phase === 'lineup' ? 'lineup' : undefined,
  })));
  assert.deepEqual(pairs, [
    { referenceFrameId: 'frame-0', actualCaptureId: 'capture-0' },
    { referenceFrameId: 'frame-2', actualCaptureId: 'capture-2' },
    { referenceFrameId: 'frame-3', actualCaptureId: 'capture-3' },
  ]);
  assert.deepEqual(proposeScoreStagePairs(
    hints.slice(1, 3).map((hint, n) => ({ ...hint, seconds: 6 + n * 3 })),
    [4.1, 6.7, 18].map((seconds, n) => ({ id: 'fight-' + n, stage: 'combat' as const, seconds })),
  ), [
    { referenceFrameId: 'frame-2', actualCaptureId: 'fight-0' },
    { referenceFrameId: 'frame-3', actualCaptureId: 'fight-1' },
  ]);
});

test('a bound overview keeps the omitted pre-battle frame, excludes system UI and pairs the real gameplay phase', () =>
  assessmentFixture(async ({ evaluate, setOverview, store, wire }) => {
    const jobId = setOverview();
    await evaluate();
    const sent = wire.find(({ method }) => method === 'POST')!.body!;
    const referenceIds = sent.frames.filter(({ id }) => id.startsWith('reference-')).map(({ id }) => id);
    assert.deepEqual(referenceIds, [0, 1, 2, 5, 7, 10].map((index) => 'reference-frame-' + index));
    assert.equal(sent.frames.length, 12);
    assert.equal(Buffer.from(sent.frames[1].data, 'base64').compare(fixtureJpeg('reference-1')), 0);
    assert(sent.question.includes('"referenceFrameId":"frame-1","actualCaptureId":"capture-14"'));
    assert(sent.question.includes('"referenceFrameId":"frame-2","actualCaptureId":"capture-16"'));
    assert(sent.question.includes('"referenceFrameId":"frame-10","actualCaptureId":"capture-27"'));
    assert(!sent.frames.some(({ id }) => id === 'actual-capture-17'));
    const intent = store.get<any>('visual-assessment-intent', sent.requestId, 'owner');
    assert.equal(intent.referenceStages.overviewJobId, jobId);
    assert.deepEqual(intent.referenceStages.skippedOutside, ['frame-11']);
    await evaluate();
    assert.deepEqual(wire.map(({ method, url }) => method + ' ' + url.pathname), [
      'GET /api/perception/' + jobId, 'POST /api/perception', 'GET /api/perception/score-v2',
    ]);
  }));

test('when the original shows a combat choice, pair its overlay with the in-combat draft rather than the opening draft', () =>
  assessmentFixture(async ({ evaluate, setOverview, wire }) => {
    setOverview((job) => {
      job.result!.observations.find(({ evidenceId }) => evidenceId === 'reference-frame-2')!.text =
        '第1/5波战斗中弹出技能选择面板。';
      return job;
    });
    await evaluate();
    const sent = wire.find(({ method }) => method === 'POST')!.body!;
    assert(sent.question.includes('"referenceFrameId":"frame-1","actualCaptureId":"capture-14"'));
    assert(sent.question.includes('"referenceFrameId":"frame-2","actualCaptureId":"capture-17"'));
  }));

test('an overview with substituted image bytes cannot influence the reference sample', () =>
  assessmentFixture(async ({ evaluate, setOverview, wire }) => {
    setOverview((job) => {
      job.inputManifest[1].sha256 = digest('wrong reference image');
      return job;
    });
    await evaluate();
    const sent = wire.find(({ method }) => method === 'POST')!.body!;
    assert(!sent.frames.some(({ id }) => id === 'reference-frame-1'));
    assert(sent.frames.some(({ id }) => id === 'reference-frame-11'));
    assert(!sent.question.includes('"referenceStages"'));
  }));

test('foreign-playtest or stale-source marker receipts cannot promote a battle frame into Boss evidence', () =>
  assessmentFixture(async ({ evaluate, wire, appendBoss }) => {
    appendBoss({ playtestId: 'foreign-job' });
    appendBoss({ sourceVersion: digest('old-source') });
    await evaluate();
    assert(
      !wire
        .find((value) => value.method === 'POST')!
        .body!.frames.some((frame) => frame.id === 'actual-capture-27'),
    );
  }, true));

test('capture file tampering rejects scoring before a model POST despite a matching immutable marker receipt', () =>
  assessmentFixture(async ({ evaluate, wire, corruptCapture }) => {
    await corruptCapture();
    await assert.rejects(evaluate(), /哈希不符|清单不符/);
    assert.equal(wire.filter((value) => value.method === 'POST').length, 0);
  }));

test('a lost v2 submission response is reconciled by original requestId without repeating the score POST', () =>
  assessmentFixture(async ({ evaluate, wire, dropNext, padTerminalJobs, apiUrl }) => {
    dropNext(true);
    await assert.rejects(evaluate(), /fetch|network|socket/i);
    const original = wire.find((value) => value.method === 'POST')!.body!;
    padTerminalJobs(82);
    const recent = await fetch(apiUrl + '/api/perception?projectId=project&sessionId=session', {
      headers: { authorization: 'Bearer local-unbilled' },
    });
    const recentJobs = (await recent.json()) as PerceptionJob[];
    assert.equal(recentJobs.length, 80);
    assert(!recentJobs.some((job) => job.requestId === original.requestId));
    const recoveryStart = wire.length;
    const restored = await evaluate();
    assert.equal(restored.id, 'score-v2');
    assert.equal(wire.filter((value) => value.method === 'POST').length, 1);
    assert(
      wire
        .slice(recoveryStart)
        .some(
          (value) => value.method === 'GET' && value.url.pathname === '/api/perception/by-request',
        ),
    );
    assert(!wire.slice(recoveryStart).some((value) => value.url.pathname === '/api/perception'));
    assert.equal(restored.visualScore, 46);
    assert.equal(restored.sourceVersion, original.sourceVersion);
    assert.equal(restored.referenceVersion, original.referenceVersion);
    const lookup = wire
      .slice(recoveryStart)
      .find((value) => value.url.pathname === '/api/perception/by-request')!;
    for (const field of ['projectId', 'sessionId', 'runId', 'requestId'] as const)
      assert.equal(lookup.url.searchParams.get(field), original[field]);
  }));

test('an undiscoverable v2 score submission remains unknown across retries and is never reposted', () =>
  assessmentFixture(async ({ evaluate, wire, dropNext }) => {
    dropNext(false);
    await assert.rejects(evaluate(), /fetch|network|socket/i);
    await assert.rejects(evaluate(), /待核对|未知/);
    await assert.rejects(evaluate(), /待核对|未知/);
    assert.equal(wire.filter((value) => value.method === 'POST').length, 1);
    assert.equal(
      wire.filter(
        (value) => value.method === 'GET' && value.url.pathname === '/api/perception/by-request',
      ).length,
      2,
    );
  }));

test('explicit phase pairs diagnose only selected pixels, keep the original score untouched and reuse the same selection', () =>
  assessmentFixture(async ({ evaluate, wire, store }) => {
    const full = await evaluate();
    const original = JSON.stringify(store.list('visual-assessment', 'owner'));
    const pairs = [
      { referenceFrameId: 'frame-9', actualCaptureId: 'capture-27' },
      { referenceFrameId: 'frame-4', actualCaptureId: 'capture-23' },
    ];
    const result = await evaluate({ pairs });
    assert.equal(result.purpose, 'vision');
    const sent = wire.filter((item) => item.method === 'POST').at(-1)!.body!;
    assert.match(sent.requestId, /^comparison:game-comparison-v1:/);
    assert.deepEqual(
      sent.frames.map((frame) => frame.id),
      ['reference-frame-4', 'reference-frame-9', 'actual-capture-23', 'actual-capture-27'],
    );
    assert(!sent.frames.some((frame) => frame.id === 'actual-final'));
    assert.equal(store.list('visual-assessment', 'owner').length, 1);
    assert.equal(JSON.stringify(store.list('visual-assessment', 'owner')), original);
    assert.equal(store.list<any>('visual-comparison', 'owner')[0].diagnosticOnly, true);
    assert.equal((await evaluate({ pairs: pairs.toReversed() })).id, result.id);
    assert.equal((await evaluate()).id, full.id);
    assert.equal(wire.filter((item) => item.method === 'POST').length, 2);
  }));

test('phase conditions select the actual wave-five battle bytes rather than wave four or victory', () =>
  assessmentFixture(async ({ evaluate, wire }) => {
    const result = await evaluate({
      stagePairs: [{ referenceFrameId: 'frame-9', actualStage: { phase: 'battle', wave: 5 } }],
    });
    const submitted = wire.find((item) => item.method === 'POST')!.body!;
    assert.equal(result.purpose, 'vision');
    assert.deepEqual(
      submitted.frames.map((frame) => frame.id),
      ['reference-frame-9', 'actual-capture-27'],
    );
    assert.equal(
      (await evaluate({ pairs: [{ referenceFrameId: 'frame-9', actualCaptureId: 'capture-27' }] })).id,
      result.id,
    );
    assert.equal(wire.filter((item) => item.method === 'POST').length, 1);
  }));

test('an unverified phase capture cannot fall back to a different picture or charge for analysis', () =>
  assessmentFixture(async ({ evaluate, wire, appendBoss }) => {
    appendBoss({ sourceVersion: 'foreign' });
    await assert.rejects(
      evaluate({
        stagePairs: [{ referenceFrameId: 'frame-9', actualStage: { phase: 'battle', wave: 5 } }],
      }),
      { code: 'PLAYTEST_STAGE_CAPTURE_MISSING', submission: 'not_started' },
    );
    assert.deepEqual(wire, []);
  }, true));

test('observed scalar conditions resolve nested game events to exact bytes and reuse their capture pair request', () =>
  assessmentFixture(async ({ evaluate, wire, appendBoss }) => {
    appendBoss({ observation: { id: 'observation-capture-27', gameState: {
      phase: 'battle', cardOpen: 1, cutin: 0, units: [{ animation: 'attack' }],
    } } });
    const result = await evaluate({ stagePairs: [{ referenceFrameId: 'frame-9', actualWhen: { all: [
      { field: 'phase', op: 'eq', value: 'battle' },
      { field: 'cardOpen', op: 'eq', value: 1 },
      { field: 'cutin', op: 'eq', value: 0 },
      { field: 'units.0.animation', op: 'eq', value: 'attack' },
    ] } }] });
    assert.equal(result.purpose, 'vision');
    const submitted = wire.find(item => item.method === 'POST')!.body!;
    assert.deepEqual(submitted.frames.map(frame => frame.id), ['reference-frame-9', 'actual-capture-27']);
    assert.equal(digest(Buffer.from(submitted.frames[1].data, 'base64')), digest(fixtureJpeg('capture-27')));
    assert.equal((await evaluate({ pairs: [
      { referenceFrameId: 'frame-9', actualCaptureId: 'capture-27' },
    ] })).id, result.id);
    assert.equal(wire.filter(item => item.method === 'POST').length, 1);
  }, true));

test('state-condition selection rejects absent, foreign, mismatched and conflicting observations before any model request', async () => {
  const selection: GameVisualSelection = { stagePairs: [{ referenceFrameId: 'frame-9', actualWhen: { all: [
    { field: 'phase', op: 'eq', value: 'battle' }, { field: 'cardOpen', op: 'eq', value: 1 },
  ] } }] };
  for (const mode of ['absent', 'foreign', 'wrong-id', 'conflict', 'tampered']) {
    await assessmentFixture(async ({ evaluate, wire, appendBoss, corruptCapture }) => {
      const observation = { id: 'observation-capture-27', gameState: { phase: 'battle', cardOpen: 1 } };
      if (mode !== 'absent') appendBoss({
        observation: mode === 'wrong-id' ? { ...observation, id: 'different-observation' } : observation,
        ...(mode === 'foreign' ? { sourceVersion: 'foreign' } : {}),
      });
      if (mode === 'conflict') appendBoss({ observation: {
        ...observation, gameState: { phase: 'battle', cardOpen: 0 },
      } });
      if (mode === 'tampered') await corruptCapture();
      await assert.rejects(evaluate(selection), mode === 'tampered' ? /哈希不符/ :
        { code: 'PLAYTEST_STAGE_CAPTURE_MISSING', submission: 'not_started' });
      assert.deepEqual(wire, []);
    }, true);
  }
});

test('a lost observed-condition diagnostic response reconciles the original capture request without another POST', () =>
  assessmentFixture(async ({ evaluate, wire, appendBoss, dropNext }) => {
    appendBoss({ observation: { id: 'observation-capture-27', gameState: { phase: 'battle', cutin: 1 } } });
    const selection: GameVisualSelection = { stagePairs: [{ referenceFrameId: 'frame-8', actualWhen: { all: [
      { field: 'phase', op: 'eq', value: 'battle' }, { field: 'cutin', op: 'truthy' },
    ] } }] };
    dropNext(true);
    await assert.rejects(evaluate(selection), /fetch failed/);
    const result = await evaluate(selection);
    assert.equal(result.status, 'completed');
    assert.equal(wire.filter(item => item.method === 'POST').length, 1);
  }, true));

test('missing and tampered explicit frames reject before any perception submission', () =>
  assessmentFixture(async ({ evaluate, wire, corruptCapture }) => {
    await assert.rejects(
      evaluate({ pairs: [{ referenceFrameId: 'frame-404', actualCaptureId: 'capture-27' }] }),
      /does not exist/,
    );
    await assert.rejects(
      evaluate({ pairs: [{ referenceFrameId: 'frame-9', actualCaptureId: 'capture-404' }] }),
      /不存在/,
    );
    await assert.rejects(
      evaluate({ pairs: [{ referenceFrameId: 'frame-9', actualCaptureId: 'stop' }] }),
      /未回退|没有已封存/,
    );
    await corruptCapture();
    await assert.rejects(
      evaluate({ pairs: [{ referenceFrameId: 'frame-9', actualCaptureId: 'capture-27' }] }),
      /哈希不符/,
    );
    assert.equal(wire.filter((item) => item.method === 'POST').length, 0);
  }));

test('changing selected frames cannot evade an uncertain prior diagnostic request', () =>
  assessmentFixture(async ({ evaluate, wire, dropNext }) => {
    const selection = { pairs: [{ referenceFrameId: 'frame-9', actualCaptureId: 'capture-27' }] };
    dropNext(false);
    await assert.rejects(evaluate(selection), /fetch|network|socket/i);
    await assert.rejects(
      evaluate({ pairs: [{ referenceFrameId: 'frame-8', actualCaptureId: 'capture-26' }] }),
      /前一组.*待核对/,
    );
    await assert.rejects(evaluate(), /前一组.*待核对/);
    await assert.rejects(evaluate(selection), /待核对|未知/);
    assert.equal(wire.filter((item) => item.method === 'POST').length, 1);
  }));

test('lost diagnostic acknowledgement reconciles only the exact original request and images', () =>
  assessmentFixture(async ({ evaluate, wire, store, dropNext }) => {
    const selection = { pairs: [{ referenceFrameId: 'frame-9', actualCaptureId: 'capture-27' }] };
    dropNext(true);
    await assert.rejects(evaluate(selection), /fetch|network|socket/i);
    const job = await evaluate(selection);
    assert.equal(job.purpose, 'vision');
    assert.equal(wire.filter((item) => item.method === 'POST').length, 1);
    assert.equal(store.list('visual-assessment', 'owner').length, 0);
    assert.equal(store.list('visual-comparison', 'owner').length, 1);
  }));

test('old default receipts remain GET-only and unresolved legacy status blocks a new selected-frame task', async () => {
  for (const version of ['v3', 'v4', 'v5', 'v6', 'v7', 'v8']) await assessmentFixture(async ({ evaluate, wire, store, job, cloudPatch }) => {
    const score = await evaluate();
    const legacy =
      'visual:game-visual-' + version + ':' +
      digest(digest('reference source') + ':' + job.sourceSha256 + ':' + job.id);
    const original = store.list<any>('visual-assessment-intent', 'owner')[0];
    store.remove('visual-assessment-intent', original.id, 'owner');
    store.remove('visual-assessment', original.id, 'owner');
    store.put('visual-assessment-intent', 'owner', { ...original, id: legacy });
    store.put('visual-assessment', 'owner', { id: legacy, jobId: score.id });
    cloudPatch({ status: 'unknown', requestId: legacy });
    assert.equal((await evaluate()).id, score.id);
    await assert.rejects(
      evaluate({ pairs: [{ referenceFrameId: 'frame-9', actualCaptureId: 'capture-27' }] }),
      /原画面评分.*未确定/,
    );
    assert.equal(wire.filter((item) => item.method === 'POST').length, 1);
  });
});

test('simultaneous different selected-frame submissions admit one intent before either request can be evaded', () =>
  assessmentFixture(async ({ evaluate, wire, dropNext }) => {
    dropNext(false);
    const results = await Promise.allSettled([
      evaluate({ pairs: [{ referenceFrameId: 'frame-9', actualCaptureId: 'capture-27' }] }),
      evaluate({ pairs: [{ referenceFrameId: 'frame-8', actualCaptureId: 'capture-26' }] }),
    ]);
    assert(results.every((result) => result.status === 'rejected'));
    assert(
      results.some(
        (result) =>
          result.status === 'rejected' &&
          /准备期间已变化|前一组.*待核对/.test(result.reason.message),
      ),
    );
    assert.equal(wire.filter((item) => item.method === 'POST').length, 1);
  }));

test('stop aliases resolve exact attested pixels, reject duplicate aliases, and preserve final PNG encoding', async () => {
  for (const captureId of ['capture-27', 'final'] as const)
    await assessmentFixture(async ({ evaluate, wire, attestStop }) => {
      await attestStop(captureId);
      if (captureId === 'capture-27')
        await assert.rejects(evaluate({ actualCaptureIds: ['stop', 'capture-27'] }), /重复截图/);
      else
        await assert.rejects(
          evaluate({ actualCaptureIds: ['stop'], includeFinal: true }),
          /最终截图.*重复/,
        );
      const result = await evaluate({
        pairs: [{ referenceFrameId: 'frame-9', actualCaptureId: 'stop' }],
      });
      assert.equal(result.purpose, 'vision');
      const sent = wire.find((item) => item.method === 'POST')!.body!;
      assert.equal(sent.frames.length, 2);
      assert.equal(sent.frames[1].id, 'actual-' + captureId);
      assert.equal(sent.frames[1].mime, captureId === 'final' ? 'image/png' : 'image/jpeg');
      assert.deepEqual(
        Buffer.from(sent.frames[1].data, 'base64'),
        captureId === 'final' ? fixtureFinalPng : fixtureJpeg(captureId),
      );
      assert(sent.question.includes('"actualCaptureId":"' + captureId + '"'));
    });
});

test('a named capture uses its sealed pixels for paired diagnosis and never falls back', () =>
  assessmentFixture(async ({ evaluate, wire, attestStop }) => {
    const pairs = [{ referenceFrameId: 'frame-9', actualCaptureId: 'target:late-combat' }];
    await assert.rejects(evaluate({ pairs }), /没有已封存截图/u);
    assert.equal(wire.filter((item) => item.method === 'POST').length, 0);
    await attestStop('capture-27', 'late-combat');
    await assert.rejects(
      evaluate({ actualCaptureIds: ['target:late-combat', 'capture-27'] }),
      /重复截图/u,
    );
    const result = await evaluate({ pairs });
    assert.equal(result.purpose, 'vision');
    const sent = wire.find((item) => item.method === 'POST')!.body!;
    assert.deepEqual(sent.frames.map((frame: { id: string }) => frame.id), [
      'reference-frame-9',
      'actual-capture-27',
    ]);
    assert.deepEqual(Buffer.from(sent.frames[1].data, 'base64'), fixtureJpeg('capture-27'));
    assert(sent.question.includes('"actualCaptureId":"capture-27"'));
  }));

test('separate JavaScript isolates and SQLite connections serialize different selections with no duplicated model POST', () =>
  assessmentFixture(async ({ raceProcesses, wire, store }) => {
    const results = await raceProcesses();
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(
      results.filter(
        (result) => result.status === 'rejected' && /准备期间已变化/.test(result.error || ''),
      ).length,
      1,
    );
    assert.equal(wire.filter((item) => item.method === 'POST').length, 1);
    assert.equal(store.list('visual-comparison-intent', 'owner').length, 1);
    assert.equal(store.list('visual-comparison', 'owner').length, 1);
  }));

test('mismatched first ACKs remain original intents, block new selections, and recover only from the real original request', async () => {
  const patches: ((job: PerceptionJob) => PerceptionJob)[] = [
    (job) => ({ ...job, requestId: 'foreign-request' }),
    (job) => ({ ...job, projectId: 'foreign-project' }),
    (job) => ({ ...job, sessionId: 'foreign-session' }),
    (job) => ({ ...job, runId: 'foreign-run' }),
    (job) => ({ ...job, purpose: 'score' }),
    (job) => ({ ...job, sourceVersion: digest('stale-source') }),
    (job) => ({ ...job, referenceVersion: digest('stale-reference') }),
    (job) => ({ ...job, inputSha256: digest('different-input') }),
    (job) => ({
      ...job,
      inputManifest: job.inputManifest.map((image, index) =>
        index ? image : { ...image, sha256: digest('wrong-pixels') },
      ),
    }),
  ];
  for (const patch of patches)
    await assessmentFixture(async ({ evaluate, patchNextAck, store, wire }) => {
      const selection = { pairs: [{ referenceFrameId: 'frame-9', actualCaptureId: 'capture-27' }] };
      patchNextAck(patch);
      await assert.rejects(evaluate(selection), /待核对/);
      assert.equal(store.list('visual-comparison', 'owner').length, 0);
      assert.equal(store.list('visual-comparison-intent', 'owner').length, 1);
      await assert.rejects(
        evaluate({ pairs: [{ referenceFrameId: 'frame-8', actualCaptureId: 'capture-26' }] }),
        /前一组.*待核对/,
      );
      assert.equal((await evaluate(selection)).status, 'completed');
      assert.equal(wire.filter((item) => item.method === 'POST').length, 1);
    });
});

test('cached direct GET must still match its immutable intent before it can permit another comparison', () =>
  assessmentFixture(async ({ evaluate, cloudPatch, wire }) => {
    const selection = { pairs: [{ referenceFrameId: 'frame-9', actualCaptureId: 'capture-27' }] };
    await evaluate(selection);
    cloudPatch({ requestId: 'different-original' });
    await assert.rejects(evaluate(selection), /待核对/);
    await assert.rejects(
      evaluate({ pairs: [{ referenceFrameId: 'frame-8', actualCaptureId: 'capture-26' }] }),
      /待核对/,
    );
    assert.equal(wire.filter((item) => item.method === 'POST').length, 1);
  }));

test('a delayed mismatched POST UUID cannot overwrite a concurrently recovered original UUID', () =>
  assessmentFixture(async ({ evaluate, patchNextAck, store, wire }) => {
    const selection = { pairs: [{ referenceFrameId: 'frame-9', actualCaptureId: 'capture-27' }] };
    let release!: () => void, ackReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      ackReady = resolve;
    });
    patchNextAck(
      (job) =>
        new Promise((resolve) => {
          release = () => resolve({ ...job, id: 'wrong-delayed-uuid' });
          ackReady();
        }),
    );
    const original = evaluate(selection);
    await ready;
    let before: string;
    try {
      assert.equal((await evaluate(selection)).id, 'score-v2');
      before = JSON.stringify(store.list('visual-comparison', 'owner'));
    } finally {
      release();
    }
    await assert.rejects(original, /另一原始任务UUID/);
    assert.equal(JSON.stringify(store.list('visual-comparison', 'owner')), before!);
    assert.equal((await evaluate(selection)).id, 'score-v2');
    assert.equal(wire.filter((item) => item.method === 'POST').length, 1);
  }));
