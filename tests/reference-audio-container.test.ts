import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import { createApi } from '../apps/api/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import {
  acquireReferenceAudioContainer, decodeReferenceAudioContainer, readReferenceAudioContainer,
  referenceAudioContainerPage, selectReferenceAudioContainerWindow,
  referenceAudioNativeSelections, selectReferenceAudioNativeWindow,
  referenceAudioWindowNativeIntervals,
  referenceAudioObservationTimesPage,
} from '../apps/agent/reference-audio-container.ts';
import { decodeReferenceAudioTimeline } from '../apps/agent/reference-audio-timeline.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { referenceWindowObservationIntentSchema, matchesReferenceWindowReceipt } from '../apps/agent/reference-window-contract.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import type { ReferenceMedia } from '../packages/shared/perception.ts';

const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
function rawPcm(bytes: Buffer) {
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = bytes.readUInt32LE(at + 4);
    if (bytes.toString('ascii', at, at + 4) === 'data') return bytes.subarray(at + 8, at + 8 + size);
    at += 8 + size + size % 2;
  }
  throw Error('Missing actual WAV data');
}
async function fixture(work: (f: {
  root: string; store: Store; owner: string; project: string; executor: IsolatedExecutor;
  binary: NonNullable<Awaited<ReturnType<typeof detectFfmpeg>>>; signal: AbortSignal;
}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'lm-reference-container-'));
  const store = new Store(join(root, 'state.sqlite'));
  const executor = new IsolatedExecutor(join(root, 'runtime'));
  await executor.ready();
  try {
    const binary = await detectFfmpeg();
    assert(binary);
    await work({ root, store, executor, binary, owner: randomUUID(), project: randomUUID(),
      signal: new AbortController().signal });
  } finally { await executor.close(); store.close(); await rm(root, { recursive: true, force: true }); }
}
async function acquire(f: Parameters<Parameters<typeof fixture>[0]>[0], source: Buffer) {
  const reference: ReferenceMedia = {
    id: randomUUID(), projectId: f.project, name: 'Native clock fixture', mime: 'video/quicktime',
    sha256: hash(source), bytes: source.length, status: 'ready', createdAt: new Date().toISOString(),
    frames: [], audios: [], hasAudio: true,
  };
  const folder = join(f.root, reference.id);
  await mkdir(folder);
  await writeFile(join(folder, 'original'), source);
  const verifyCurrent = async () => {
    assert.equal(hash(await readFile(join(folder, 'original'))), reference.sha256);
  };
  const receipt = await acquireReferenceAudioContainer({ ...f, reference, folder, source, verifyCurrent });
  const saved = await readReferenceAudioContainer(f.store, f.owner, reference, folder, f.signal);
  assert.deepEqual(saved.receipt, receipt);
  return { reference, folder, receipt, saved, verifyCurrent };
}

test('new native lineage keeps nonzero container PTS and preserves the old zero-shift decoder independently', { timeout: 60000 }, async () => {
  await fixture(async f => {
    await runMediaProcess(f.executor, f.binary, f.root, [
      '-f', 'lavfi', '-i', 'color=c=black:s=32x32:r=25:d=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5:sample_rate=24000',
      '-vf', 'setpts=PTS+5/TB', '-af', 'asetpts=PTS+5.4/TB',
      '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', 'nonzero.nut',
    ]);
    const source = await readFile(join(f.root, 'nonzero.nut'));
    const d = await acquire(f, source);
    assert.equal(d.receipt.timeline.native.startSample, 129600);
    assert.equal(d.receipt.timeline.native.endSample, 165600);
    assert.equal(d.receipt.timeline.frameCount, 36000);
    const old = await decodeReferenceAudioTimeline({ ...f, source });
    assert.equal(old.timeline.startSample, 9600, 'the old version retains its original start_at_zero semantics');
    const clip = selectReferenceAudioContainerWindow(d.saved, { startSeconds: 5.6, durationSeconds: 0.5 });
    assert.equal(clip.sample.audio.offsetSeconds, 0);
    assert.equal(clip.sample.audio.frameCount, 12000);
    assert.equal(clip.sample.segments.length, 1);
    assert.equal(clip.sample.segments[0].ptsSamples, 134400);
    assert.equal(clip.sample.segments[0].endPtsSamples, 146400);
    assert.equal(clip.sample.parent.timelineReceiptSha256, d.receipt.manifestSha256);
    assert.equal(clip.sample.semanticSynchronization, 'unverified');
    assert.throws(() => selectReferenceAudioContainerWindow(d.saved,
      { startSeconds: 0, durationSeconds: 1 }), /没有已解码/);
    assert.equal(hash(await readFile(join(f.root, 'nonzero.nut'))), hash(source));
  });
});

test('native gaps remain missing intervals and empty PTS windows never become synthesized silence', { timeout: 60000 }, async () => {
  await fixture(async f => {
    await runMediaProcess(f.executor, f.binary, f.root, [
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2:sample_rate=44100',
      '-af', "aselect='not(between(t,0.5,1.1))'", '-c:a', 'pcm_s16le', 'gap.nut',
    ]);
    const source = await readFile(join(f.root, 'gap.nut'));
    const d = await acquire(f, source);
    assert.equal(d.receipt.timeline.native.sampleRate, 44100);
    assert(d.receipt.timeline.native.gaps > 0);
    assert(d.receipt.timeline.endSample - d.receipt.timeline.startSample > d.receipt.timeline.frameCount);
    const page = referenceAudioContainerPage(d.saved, 0, 16);
    assert(page.requiredIntervals.length > 1);
    assert.equal(page.wholeGameAcceptance, false);
    const clip = selectReferenceAudioContainerWindow(d.saved, { startSeconds: 0.3, durationSeconds: 1.2 });
    assert(clip.sample.segments.length > 1);
    assert(clip.sample.audio.durationSeconds < 1.2);
    assert.equal(clip.sample.audio.silent, false);
    assert.equal(clip.sample.segments.reduce((n, row) => n + row.frameCount, 0), clip.sample.audio.frameCount);
    assert.throws(() => selectReferenceAudioContainerWindow(d.saved,
      { startSeconds: 0.7, durationSeconds: 0.1 }), /间隙不是已观察静音/);
    await assert.rejects(decodeReferenceAudioTimeline({ ...f, source }), /不连续/);
  });
});

test('exact native short selections retain every overlapping sample, reject crossings and fit real Main pagination', { timeout: 60000 }, async () => {
  await fixture(async f => {
    await runMediaProcess(f.executor, f.binary, f.root, [
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.35:sample_rate=44100',
      '-af', "asetpts='PTS+0.008*mod(floor(N/1024),2)/TB'", '-c:a', 'pcm_s16le', 'short.nut',
    ]);
    const d = await acquire(f, await readFile(join(f.root, 'short.nut')));
    const t = d.receipt.timeline;
    assert(t.native.gaps > 0 && t.native.overlaps > 0);
    const selections = referenceAudioNativeSelections(d.saved);
    assert(selections.length > 10);
    const clips = selections.map(w => selectReferenceAudioNativeWindow(d.saved, w));
    assert(clips.every(c => c.sample.audio.durationSeconds < .1 && c.sample.segments.length === 1));
    assert.deepEqual(Buffer.concat(clips.map(c => rawPcm(c.bytes))), rawPcm(d.saved.bytes),
      'all exact branches reproduce every original parent PCM byte in frame order');
    assert.equal(selections.reduce((n, s) => n + s.native.endPtsSample - s.native.startPtsSample, 0), t.native.frameCount);
    const first = selections[0], partial = structuredClone(first);
    partial.native.startPtsSample++; partial.native.firstSample++; partial.native.endPtsSample--;
    const clipped = selectReferenceAudioNativeWindow(d.saved, partial);
    assert.equal(clipped.sample.window.native.startPtsSample, first.native.startPtsSample + 1);
    assert.equal(clipped.sample.segments[0].parentStartSample, Math.round(partial.native.firstSample * 24000 / 44100));
    assert.deepEqual(referenceAudioWindowNativeIntervals(d.saved, clipped.sample), [{
      startSample: partial.native.firstSample,
      endSample: partial.native.firstSample + partial.native.endPtsSample - partial.native.startPtsSample,
    }]);
    const observed = referenceAudioObservationTimesPage(clipped.sample, {
      id: randomUUID(), status: 'completed', inputSha256: hash('input'), outputSha256: hash('output'),
      result: { observations: [{ evidenceId: 'reference-audio', startSeconds: 0,
        endSeconds: clipped.sample.audio.durationSeconds }], unknowns: ['Original gaps remain unknown'] },
    } as any, 0);
    const context = JSON.parse(summarizeToolOutput('list_references', JSON.stringify(observed), false, 1580));
    assert.equal(context.modelTimingAccuracy, 'unknown');
    assert.equal(context.rows.length, 1); assert.equal(context.nextOffset, null);
    assert.deepEqual(context.rows[0], observed.rows[0]);
    const wrong = structuredClone(first); wrong.native.firstSample++;
    assert.throws(() => selectReferenceAudioNativeWindow(d.saved, wrong), /帧序位置不符/);
    const crossing = structuredClone(first); crossing.native.endPtsSample++;
    assert.throws(() => selectReferenceAudioNativeWindow(d.saved, crossing), /跨原PTS/);
    const stale = structuredClone(first); stale.native.timelineReceiptSha256 = hash('different receipt');
    assert.throws(() => selectReferenceAudioNativeWindow(d.saved, stale), /身份不符/);
    const pair = selections.findIndex((s, i) => i > 0 && s.native.startPtsSample < selections[i - 1].native.endPtsSample);
    assert(pair > 0);
    const a = selections[pair - 1].native, b = selections[pair].native;
    const from = Math.max(a.startPtsSample, b.startPtsSample), to = Math.min(a.endPtsSample, b.endPtsSample);
    const overlapping = [a, b].map(n => selectReferenceAudioNativeWindow(d.saved, {
      native: { ...n, startPtsSample: from, endPtsSample: to, firstSample: n.firstSample + from - n.startPtsSample },
    }));
    assert.equal(overlapping[0].sample.segments[0].ptsSamples, overlapping[1].sample.segments[0].ptsSamples);
    assert.notEqual(overlapping[0].sample.segments[0].parentStartSample, overlapping[1].sample.segments[0].parentStartSample);
    assert.notDeepEqual(rawPcm(overlapping[0].bytes), rawPcm(overlapping[1].bytes));
    let offset = 0;
    const shown: any[] = [];
    while (offset < selections.length) {
      const page = referenceAudioContainerPage(d.saved, offset, 16, 'segments');
      const summary = summarizeToolOutput('list_references', JSON.stringify(page), false, 1580);
      assert(summary.length <= 1580);
      const context = JSON.parse(summary);
      assert(context.selections.length > 0, summary);
      assert.equal(context.nextOffset, offset + context.selections.length < selections.length
        ? offset + context.selections.length : null);
      shown.push(...context.selections); offset += context.selections.length;
    }
    assert.deepEqual(shown, selections);
  });
});

test('real joint WebM retains all gaps and overlaps without dropping decoded PCM; sealed metadata and bytes resist tampering',
  { timeout: 60000, skip: !process.env.LIGHTMAO_REFERENCE_AUDIO_NATIVE_WEBM }, async () => {
  await fixture(async f => {
    const original = process.env.LIGHTMAO_REFERENCE_AUDIO_NATIVE_WEBM!;
    const source = await readFile(original);
    assert.equal(hash(source), 'c95a24ca63bd622eb09882a396daceff73019a3a6db1826585b77c50398e312d');
    const d = await acquire(f, source);
    assert.equal(d.receipt.timeline.decodedFrameCount, 36);
    assert.equal(d.receipt.timeline.native.gaps, 20);
    assert.equal(d.receipt.timeline.native.overlaps, 11);
    assert.equal(d.receipt.timeline.native.frameCount, 103680);
    assert.equal(d.receipt.timeline.frameCount, 51840);
    assert.equal(d.saved.evidence.frames[0].ptsSamples, 576);
    const clip = selectReferenceAudioContainerWindow(d.saved, { startSeconds: 0, durationSeconds: 1 });
    assert(clip.sample.segments.length > 1);
    assert.equal(clip.sample.clock, 'decoded-frame-order');
    assert.equal(clip.sample.originalClock, 'original-container-pts');
    const receiptBefore = f.store.get('reference-audio-timeline', d.receipt.id, f.owner);
    const metadataPath = join(d.folder, 'audio-container-v2', 'native-frames.json');
    const metadata = await readFile(metadataPath);
    const altered = JSON.parse(metadata.toString());
    altered.frames[0].ptsSamples++;
    await writeFile(metadataPath, JSON.stringify(altered));
    await assert.rejects(readReferenceAudioContainer(f.store, f.owner, d.reference, d.folder), /已变化/);
    await writeFile(metadataPath, metadata);
    const pcmPath = join(d.folder, 'audio-container-v2', 'audio.wav'), pcm = await readFile(pcmPath);
    const changed = Buffer.from(pcm); changed[changed.length - 1] ^= 1;
    await writeFile(pcmPath, changed);
    await assert.rejects(readReferenceAudioContainer(f.store, f.owner, d.reference, d.folder), /哈希/);
    assert.deepEqual(f.store.get('reference-audio-timeline', d.receipt.id, f.owner), receiptBefore);
    assert.equal(hash(await readFile(original)), hash(source), 'the original captured container is read only');
  });
});

test('native reference import sends discontinuous audio through the existing tool and API with an explicit frame-order clock and GET-only restart', { timeout: 60000 }, async () => {
  await fixture(async f => {
    const packets: any[] = [];
    const provider = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const packet = JSON.parse(raw); packets.push(packet);
      const input = JSON.parse(packet.messages[1].content[0].text);
      const clip = input.evidence[0];
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        summary: 'Local protocol fixture; only supplied WAV heard',
        observations: [{ evidenceId: clip.id, text: 'Controlled tone evidence', confidence: 0.5,
          startSeconds: 0, endSeconds: clip.durationSeconds }],
        unknowns: ['This fixture does not measure a real model or validate original PTS event timing.'],
      }) } }], usage: { total_tokens: 12 } }));
    });
    await new Promise<void>(r => provider.listen(0, '127.0.0.1', r));
    const api = await createApi({ dataDir: join(f.root, 'api'), demo: true, arkKey: 'unpaid-local-clock-fixture',
      arkBase: `http://127.0.0.1:${(provider.address() as { port: number }).port}` });
    const reads: string[] = []; let duringGet: () => Promise<void> = async () => {};
    api.app.addHook('onRequest', async req => {
      if (req.method === 'GET' && req.url.startsWith('/api/perception/')) {
        reads.push(req.url); await duringGet();
      }
    });
    await api.app.listen({ port: 0, host: '127.0.0.1' });
    const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const traces = new TraceService(f.store);
    const makeService = () => new ReferenceMediaService(f.store, f.root,
      { requireAccess: async () => {} } as any, f.executor, api.app.listeningOrigin, traces, f.binary.path);
    let service = makeService();
    try {
      await runMediaProcess(f.executor, f.binary, f.root, [
        '-f', 'lavfi', '-i', 'sine=frequency=420:duration=2:sample_rate=44100',
        '-af', "aselect='not(between(t,0.5,1.1))'", '-c:a', 'pcm_s16le', 'import.nut',
      ]);
      const source = await readFile(join(f.root, 'import.nut'));
      const uploaded = await service.upload(auth.user.id, f.project, 'native-gap.nut', 'video/quicktime',
        (async function* () { yield source; })());
      const ready = await service.wait(auth.user.id, uploaded.id);
      assert.equal(ready.status, 'ready', ready.error);
      const session = randomUUID(), run = randomUUID();
      const tools = () => createPerceptionTools({
        owner: auth.user.id, project: f.project, session, run, token: auth.token, references: service,
        playtests: {} as any, allowed: ['analyze_reference', 'list_references'],
        runs: new Set([run]), referenceIds: new Set([ready.id]),
      });
      const analyze = () => tools().find(t => t.name === 'analyze_reference')!;
      const list = () => tools().find(t => t.name === 'list_references')!;
      const args = { referenceId: ready.id, purpose: 'audio',
        audioWindow: { startSeconds: 0.3, durationSeconds: 1.2 } };
      const result = await analyze().execute('hear-real-gap', args);
      const job = JSON.parse((result.content[0] as { text: string }).text);
      assert.notEqual(result.details?.failed, true, JSON.stringify(job));
      const completed = await service.perception(auth.user.id, f.project, job.id, auth.token, 25);
      assert.equal(completed.status, 'completed', completed.error);
      assert.equal(packets.length, 1);
      assert.match(packets[0].messages[0].content, /decoded-frame-order/);
      const intent = referenceWindowObservationIntentSchema.parse(
        f.store.list('reference-window-observation-intent', auth.user.id)[0]);
      assert.equal(intent.purpose, 'audio');
      if (intent.purpose !== 'audio') throw Error('Expected actual audio intent');
      assert.equal(intent.sample.pipelineVersion, 'reference-audio-window-v2');
      if (intent.sample.pipelineVersion !== 'reference-audio-window-v2') throw Error('Expected new lineage');
      assert(intent.sample.segments.length > 1);
      assert.equal(completed.inputManifest[0].clock?.mappingSha256, intent.sample.mappingSha256);
      assert(matchesReferenceWindowReceipt(completed, intent));
      const mappingArgs = { view: 'audio_timeline', referenceId: ready.id,
        audioObservation: { jobId: completed.id, observationIndex: 0 }, offset: 0, limit: 16 };
      const mappedTool = await list().execute('map-original-observation', mappingArgs);
      assert.notEqual(mappedTool.details?.failed, true, JSON.stringify(mappedTool));
      const mapped = JSON.parse((mappedTool.content[0] as { text: string }).text);
      assert.equal(mapped.status, 'mapped');
      assert(mapped.rows.length > 1, 'a crossed PTS gap stays two separate observation rows');
      assert.equal(mapped.acceptance, false);
      assert.deepEqual(mapped.unknowns, completed.result?.unknowns);
      assert(mapped.rows[1].seconds > mapped.rows[0].endSeconds);
      const context = JSON.parse(summarizeToolOutput('list_references', JSON.stringify(mapped), false, 1580));
      assert(context.rows?.length > 0, 'the existing Main context budget retains an actual original-PTS row: ' + JSON.stringify(context));
      assert.equal(context.nextOffset, context.rows.length < mapped.total ? context.rows.length : null);
      assert.equal(context.observationSha256, mapped.observationSha256);
      assert.equal(context.semanticSynchronization, 'unverified');
      await service.close(); service = makeService();
      const again = JSON.parse(((await analyze().execute('read-original-job', args)).content[0] as { text: string }).text);
      assert.equal(again.id, completed.id);
      assert.equal(packets.length, 1);
      assert.deepEqual(f.store.get('reference-window-observation-intent', intent.id, auth.user.id), intent);
      assert.deepEqual(service.get(auth.user.id, ready.id), ready);
      await (service as any).readiness;
      const currentBinary = (service as any).binary, spawnBefore = f.executor.spawn;
      f.executor.spawn = async () => assert.fail('Original saved audio GET must not decode');
      try {
        for (const binary of [undefined, { path: 'not-executable', sha256: 'a'.repeat(64) }]) {
          (service as any).binary = binary;
          const tool = await list().execute('decoder-independent-original', mappingArgs);
          assert.notEqual(tool.details?.failed, true, JSON.stringify(tool));
          assert.deepEqual(JSON.parse((tool.content[0] as { text: string }).text), mapped);
        }
      } finally { f.executor.spawn = spawnBefore; (service as any).binary = currentBinary; }
      const originalFolder = join(f.root, 'reference-media', hash(auth.user.id), ready.id);
      const sourcePath = join(originalFolder, 'original');
      const pcmPath = join(originalFolder, 'audio-container-v2', 'audio.wav');
      const framesPath = join(originalFolder, 'audio-container-v2', 'native-frames.json');
      const originals = new Map(await Promise.all([sourcePath, pcmPath, framesPath].map(async path =>
        [path, await readFile(path)] as const)));
      const brokenPcm = Buffer.from(originals.get(pcmPath)!); brokenPcm[brokenPcm.length - 1] ^= 1;
      await writeFile(pcmPath, brokenPcm);
      const beforeBrokenGet = reads.length;
      assert.equal((await list().execute('corrupt-before-get', mappingArgs)).details?.failed, true);
      assert.equal(reads.length, beforeBrokenGet, 'invalid sealed PCM must refuse before GET');
      await writeFile(pcmPath, originals.get(pcmPath)!);
      for (const path of originals.keys()) {
        duringGet = async () => {
          const changed = Buffer.from(originals.get(path)!); changed[changed.length - 1] ^= 1;
          await writeFile(path, changed);
        };
        const before = reads.length, tool = await list().execute('mutated-after-get', mappingArgs);
        assert.equal(tool.details?.failed, true, `Mutation after GET was accepted: ${path}`);
        assert.equal(reads.length, before + 1);
        duringGet = async () => {};
        await writeFile(path, originals.get(path)!);
      }
      const referenceRecord = f.store.get<any>('reference-media', ready.id, auth.user.id)!;
      duringGet = async () => { f.store.put('reference-media', auth.user.id, { ...referenceRecord, status: 'failed' }); };
      assert.equal((await list().execute('reference-mutated-after-get', mappingArgs)).details?.failed, true);
      f.store.put('reference-media', auth.user.id, referenceRecord);
      duringGet = async () => {
        f.store.put('reference-window-observation-intent', auth.user.id,
          { ...intent, sample: { ...intent.sample, decoderSha256: 'a'.repeat(64) } });
      };
      assert.equal((await list().execute('intent-mutated-after-get', mappingArgs)).details?.failed, true);
      f.store.put('reference-window-observation-intent', auth.user.id, intent);
      duringGet = async () => {};
      const oldSample = {
        pipelineVersion: 'reference-audio-window-v1', sourceSha256: intent.sample.sourceSha256,
        decoderSha256: intent.sample.decoderSha256, window: intent.sample.window,
        audio: { ...intent.sample.audio, offsetSeconds: args.audioWindow.startSeconds },
      };
      f.store.put('reference-window-observation-intent', auth.user.id, { ...intent, sample: oldSample });
      const beforeLegacyGet = reads.length;
      assert.equal((await list().execute('no-reinterpret-v1', mappingArgs)).details?.failed, true);
      assert.equal(reads.length, beforeLegacyGet);
      f.store.put('reference-window-observation-intent', auth.user.id, intent);
      assert.deepEqual(f.store.get('reference-media', ready.id, auth.user.id), referenceRecord);
      assert.deepEqual(f.store.get('reference-window-observation-intent', intent.id, auth.user.id), intent);
      for (const [path, bytes] of originals) assert((await readFile(path)).equals(bytes));
      const nativeJob = api.store.get<any>('perception-job', completed.id, auth.user.id)!;
      api.store.put('perception-job', auth.user.id, { ...nativeJob, status: 'unknown' });
      const unknownTool = await list().execute('map-unknown-original', mappingArgs);
      const unknown = JSON.parse((unknownTool.content[0] as { text: string }).text);
      assert.equal(unknown.status, 'unmapped');
      assert.equal(unknown.rows.length, 0);
      assert.equal(packets.length, 1, 'the unknown original cannot create another listening request');
      api.store.put('perception-job', auth.user.id, nativeJob);
    } finally {
      await service.close(); traces.close(); await api.app.close(); provider.closeAllConnections();
      await new Promise<void>(r => provider.close(() => r()));
    }
  });
});
