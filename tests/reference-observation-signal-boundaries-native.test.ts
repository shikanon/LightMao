// Real native discontinuity recording, with explicitly authored saved GET
// receipts. This tests read authority, not actual model recognition.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, realpath, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { readReferenceAudioContainer, selectReferenceAudioContainerWindow,
  referenceAudioNativeSelections, selectReferenceAudioNativeWindow } from '../apps/agent/reference-audio-container.ts';
import { referenceAudioObservationSignalContext } from '../apps/agent/reference-audio-observation-signal.ts';
import { referenceWindowObservationIntentSchema, referenceAudioManifest } from '../apps/agent/reference-window-contract.ts';
import { sampleReferenceAudioWindow } from '../apps/agent/reference-audio-window.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
test('original observation addresses preserve native overlap branches, gaps, pagination and legacy unknowns',
  { timeout: 120000 }, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-reference-observation-signal-boundaries-'));
  const store = new Store(join(root, 'local.sqlite')), executor = new IsolatedExecutor(join(root, 'runtime'));
  await executor.ready(); const binary = await detectFfmpeg(); assert(binary);
  const jobs = new Map<string, any>(), gets: any[] = [];
  const upstream = createServer((req, res) => {
    assert.equal(req.method, 'GET'); const job = jobs.get(req.url!.split('/').at(-1)!); assert(job);
    const body = JSON.stringify(job); gets.push({ method: req.method, url: req.url, body, sha256: sha(body) });
    res.writeHead(200, { 'content-type': 'application/json' }).end(body);
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const backend = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const projects = new ProjectService(store, root), owner = randomUUID(), session = randomUUID(), run = randomUUID();
  const project = await projects.create(owner, { name: 'Unpaid original branch addresses',
    description: 'Explicit native branch and legacy read controls', engine: 'Web' });
  const references = new ReferenceMediaService(store, root, projects, executor, backend, new TraceService(store), binary.path);
  const monitored = ['apps/agent/reference-audio-observation-signal.ts', 'apps/agent/reference-audio-container.ts',
    'apps/agent/reference-original-audio.ts', 'apps/agent/reference-media.ts', 'apps/agent/perception-tools.ts',
    'apps/agent/tool-context.ts', 'apps/agent/reference-window-contract.ts', 'apps/agent/audiovisual-audio-signal.ts',
    'packages/shared/wav.ts', 'tests/reference-observation-signal-boundaries-native.test.ts'];
  const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
  const sourceAtStart = await sources(), controls: any[] = [], spawnCalls: any[] = [];
  let passed = false;
  try {
    await runMediaProcess(executor, binary, root, [
      '-f', 'lavfi', '-i', 'sine=frequency=880:duration=0.7:sample_rate=44100',
      '-af', "asetpts='PTS+0.008*mod(floor(N/1024),2)/TB'", '-c:a', 'pcm_s16le', 'gaps.nut',
    ], undefined, 60000, { maxOutputBytes: 1024 * 1024, stderrLine: () => {} });
    const refs = [];
    for (const [name, path] of [['real-native-discontinuity-control', join(root, 'gaps.nut')],
      ['legacy-supplied-recording-control', 'examples/游戏录屏.mp4']]) {
      const bytes = await readFile(path), reference = { id: randomUUID(), projectId: project.id, name,
        mime: name.startsWith('legacy') ? 'video/mp4' : 'audio/x-control', sha256: sha(bytes), bytes: bytes.length,
        createdAt: new Date().toISOString(), status: 'ready', hasAudio: true,
        durationSeconds: name.startsWith('legacy') ? 21.1 : .7, frames: [], audios: [] };
      const folder = join(root, 'reference-media', sha(owner), reference.id);
      await mkdir(folder, { recursive: true }); await writeFile(join(folder, 'original'), bytes);
      store.put('reference-media', owner, { ...reference, ownerId: owner });
      refs.push({ reference, folder, bytes });
    }
    const tool = createPerceptionTools({ references, playtests: {} as any, owner, project: project.id, session, run,
      referenceIds: new Set(refs.map(r => r.reference.id)), token: 'explicit-unpaid-native-get',
      allowed: ['list_references'], runs: new Set([run]),
    }).find(t => t.name === 'list_references')!;
    const read = async (args: any) => {
      const part = (await tool.execute('native-branch-control', args)).content[0]; assert(part.type === 'text');
      const v = JSON.parse(part.text);
      assert(!v.error, v.error); return v;
    };
    const seed = (reference: any, sample: any) => {
      const legacy = hash([owner, backend, project.id, session, reference.id, reference.sha256, sample.window, 'audio-v1']);
      const id = sample.pipelineVersion === 'reference-audio-window-v1' ? legacy : hash([sample.pipelineVersion, legacy]);
      const jobId = randomUUID();
      const intent = referenceWindowObservationIntentSchema.parse({ id, ownerId: owner, projectId: project.id,
        sessionId: session, runId: run, referenceId: reference.id, sourceVersion: reference.sha256,
        requestId: 'reference-window:' + id, purpose: 'audio', sample, jobId });
      store.put('reference-window-observation-intent', owner, intent);
      const result = { summary: 'Explicit authored saved response.',
        observations: [{ evidenceId: 'reference-audio', text: 'Authored full input interval.', confidence: .5,
          startSeconds: sample.audio.offsetSeconds, endSeconds: sample.audio.offsetSeconds + sample.audio.durationSeconds }],
        unknowns: ['Event and timing unknown.'] };
      const audio = referenceAudioManifest(sample);
      const manifest = [{ kind: 'audio', id: audio.id, sha256: audio.sha256, bytes: audio.bytes,
        seconds: audio.offsetSeconds, durationSeconds: audio.durationSeconds,
        ...('clock' in audio ? { clock: audio.clock } : {}) }];
      const job = { id: jobId, projectId: project.id, sessionId: session, runId: run, requestId: intent.requestId,
        purpose: 'audio', model: 'explicit-local-fixture', sourceVersion: reference.sha256, status: 'completed',
        inputManifest: manifest, inputSha256: hash(manifest), outputSha256: hash(result), result };
      jobs.set(jobId, job); return { intent, job };
    };
    const gap = refs[0];
    await references.audioTimelineReceipt(owner, project.id, gap.reference.id);
    const container = await readReferenceAudioContainer(store, owner, gap.reference as any, gap.folder);
    const parent = await read({ view: 'audio_signal_parent', referenceId: gap.reference.id });
    const interval = selectReferenceAudioContainerWindow(container, { startSeconds: 0, durationSeconds: .7 });
    const gapSeed = seed(gap.reference, interval.sample);
    const exact = selectReferenceAudioNativeWindow(container, referenceAudioNativeSelections(container)[1]);
    const exactSeed = seed(gap.reference, exact.sample);
    const legacy = refs[1];
    const old = await sampleReferenceAudioWindow({ executor, binary, source: legacy.bytes,
      window: { startSeconds: 0, durationSeconds: .1 }, signal: new AbortController().signal });
    await writeFile(join(legacy.folder, 'explicit-legacy-window.wav'), old.bytes);
    const legacySeed = seed(legacy.reference, old.sample);
    await read({ view: 'audio_signal_parent', referenceId: legacy.reference.id });
    const savedBefore = store.list('reference-window-observation-intent', owner);
    const originalBefore = store.list('reference-original-audio', owner), containersBefore = store.list('reference-audio-timeline', owner);
    await (references as any).readiness; (references as any).binary = undefined;
    const originalSpawn = executor.spawn;
    executor.spawn = ((...args: any[]) => { spawnCalls.push(args); assert.fail('Read cannot decode or spawn'); }) as typeof executor.spawn;
    for (const [name, r, saved] of [
      ['gap-overlap', gap, gapSeed], ['exact-overlap-branch', gap, exactSeed], ['legacy-v1', legacy, legacySeed],
    ] as const) {
      const pages = [], contexts = [], signals = [];
      for (let offset = 0; ;) {
        const p = await read({ view: 'audio_observation_signal', referenceId: r.reference.id,
          audioObservation: { jobId: saved.job.id, observationIndex: 0 }, offset, limit: 16 });
        pages.push(p);
        const compact = referenceAudioObservationSignalContext('list_references', p, 1580); assert(compact);
        const c = JSON.parse(compact); contexts.push(c);
        assert.equal(c.nextOffset, c.offset + c.rows.length < c.total ? c.offset + c.rows.length : null);
        if (p.nextOffset === null) break; offset = p.nextOffset;
      }
      const rows = pages.flatMap(p => p.rows);
      if (name === 'legacy-v1') {
        assert.equal(pages[0].reason, 'legacy-input-without-native-map'); assert.equal(rows.length, 0);
        assert.equal(pages[0].observation.text, 'Authored full input interval.');
      } else {
        assert(rows.every(row => row.status === 'mapped')); assert(rows.length > 0);
        for (const row of rows) {
          const signal = await read({ view: 'audio_signal', referenceId: r.reference.id,
            audioSignal: { ...row.audioSignal, blockSamples: 128, rmsThreshold: .02 }, limit: 16 });
          signals.push(signal);
          assert.equal(signal.rows[0].ptsStartSample, row.ptsStartSample);
          assert.equal(signal.rows.at(-1).ptsEndSample, row.ptsEndSample);
          assert.equal(signal.nextOffset, null);
        }
        if (name === 'gap-overlap') {
          assert(rows.length > 16); assert(rows.some(row => row.deltaFromPreviousSegmentSamples > 0));
          assert(rows.some(row => row.deltaFromPreviousSegmentSamples < 0));
          assert(contexts[0].rows.length > 0 && contexts[0].rows.length < pages[0].rows.length);
          let offset = 0; const displayed = [];
          for (let i = 0; i < 3; i++) {
            const p = await read({ view: 'audio_observation_signal', referenceId: r.reference.id,
              audioObservation: { jobId: saved.job.id, observationIndex: 0 }, offset, limit: 16 });
            const c = JSON.parse(referenceAudioObservationSignalContext('list_references', p, 1580)!);
            assert(c.rows.length > 0); assert.equal(c.offset, offset); displayed.push(c); offset = c.nextOffset;
          }
          contexts.push(...displayed);
        }
      }
      const files = await Promise.all(['original', 'reference-original-audio-v1/receipt.json',
        'reference-original-audio-v1/frames.json', 'reference-original-audio-v1/audio.wav',
        ...(name === 'legacy-v1' ? ['explicit-legacy-window.wav'] : ['audio-container-v2/receipt.json',
          'audio-container-v2/native-frames.json', 'audio-container-v2/audio.wav'])].map(async name => {
        const path = join(r.folder, name), b = await readFile(path); return { path, sha256: sha(b), bytes: b.length };
      }));
      controls.push({ name, reference: r.reference, ...saved, pages, contexts, signals, files });
    }
    assert.deepEqual(store.list('reference-window-observation-intent', owner), savedBefore);
    assert.deepEqual(store.list('reference-original-audio', owner), originalBefore);
    assert.deepEqual(store.list('reference-audio-timeline', owner), containersBefore);
    assert.deepEqual(spawnCalls, []); executor.spawn = originalSpawn; passed = true;
  } finally {
    await references.close(); await executor.close(); store.close();
    upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
    const sourceAtEnd = await sources(), evidence = join(root, 'evidence.json');
    await writeFile(evidence, JSON.stringify({ protocol: 'native-reference-observation-signal-boundaries-v1',
      root, backend, owner, project, controls, gets, sourceAtStart, sourceAtEnd, passed, spawnCalls,
      fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence, passed })); assert.deepEqual(sourceAtEnd, sourceAtStart);
  }
});
