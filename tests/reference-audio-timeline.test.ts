import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { decodeReferenceAudioTimeline } from '../apps/agent/reference-audio-timeline.ts';
import type { ReferenceMedia } from '../packages/shared/perception.ts';
import { sampleReferenceAudioWindow } from '../apps/agent/reference-audio-window.ts';

const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
async function fixture(work: (f: {
  root: string; executor: IsolatedExecutor; binary: NonNullable<Awaited<ReturnType<typeof detectFfmpeg>>>;
}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'lm-audio-timeline-'));
  const executor = new IsolatedExecutor(join(root, 'runtime'));
  await executor.ready();
  try {
    const binary = await detectFfmpeg();
    assert(binary, 'the native media decoder is required');
    await work({ root, executor, binary });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('full native decode uses actual PCM endpoints, retains silence, and rejects timestamp gaps', { timeout: 60000 }, async () => {
  await fixture(async ({ root, executor, binary }) => {
    const signal = new AbortController().signal;
    for (const [file, filter] of [
      ['tone.wav', 'sine=frequency=440:duration=2.137:sample_rate=24000'],
      ['silence.wav', 'anullsrc=r=24000:cl=mono:d=0.5'],
    ]) {
      await runMediaProcess(executor, binary, root, ['-f', 'lavfi', '-i', filter!, '-c:a', 'pcm_s16le', file!]);
      const source = await readFile(join(root, file!));
      const decoded = await decodeReferenceAudioTimeline({ executor, binary, source, signal });
      assert.equal(decoded.timeline.startSample, 0);
      assert.equal(decoded.timeline.sampleRate, 24000);
      assert.equal(decoded.timeline.sourceSha256, hash(source));
      assert.equal(decoded.timeline.decoderSha256, binary.sha256);
      assert.equal(decoded.timeline.endSample, file === 'tone.wav' ? 51288 : 12000);
      assert.equal(decoded.timeline.frameCount, decoded.timeline.endSample);
      assert.equal(decoded.timeline.durationSeconds, decoded.timeline.frameCount / 24000);
      assert.equal(decoded.timeline.pcmSha256, hash(decoded.bytes));
      assert.equal(decoded.timeline.silent, file === 'silence.wav');
    }
    await runMediaProcess(executor, binary, root, [
      '-f', 'lavfi', '-i', 'color=c=black:s=32x32:r=25:d=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5:sample_rate=24000',
      '-af', 'asetpts=PTS+0.4/TB', '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', 'delayed.nut',
    ]);
    const delayed = await decodeReferenceAudioTimeline({
      executor, binary, source: await readFile(join(root, 'delayed.nut')), signal,
    });
    assert.equal(delayed.timeline.startSample, 9600, 'an audio start delay is not synthesized silence');
    assert.equal(delayed.timeline.endSample, 45600);
    await runMediaProcess(executor, binary, root, [
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1:sample_rate=24000',
      '-af', "aselect='not(between(t,0.3,0.6))'", '-c:a', 'pcm_s16le', 'gap.nut',
    ]);
    await assert.rejects(decodeReferenceAudioTimeline({
      executor, binary, source: await readFile(join(root, 'gap.nut')), signal,
    }), /不连续/);
  });
});

test('selected legacy references acquire an immutable timeline without perception and reject changed original or saved bytes', { timeout: 60000 }, async () => {
  await fixture(async ({ root, executor, binary }) => {
    const store = new Store(join(root, 'state.sqlite'));
    const owner = randomUUID(), project = randomUUID(), session = randomUUID(), run = randomUUID();
    const references = new ReferenceMediaService(
      store, root, { requireAccess: async () => {} } as any, executor,
      'http://127.0.0.1:1', new TraceService(store), binary.path,
    );
    try {
      await runMediaProcess(executor, binary, root, [
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.137:sample_rate=24000',
        '-c:a', 'pcm_s16le', 'legacy.wav',
      ]);
      const source = await readFile(join(root, 'legacy.wav'));
      const reference: ReferenceMedia = {
        id: randomUUID(), projectId: project, name: 'Legacy reference', mime: 'audio/wav',
        bytes: source.length, sha256: hash(source), status: 'ready',
        createdAt: new Date().toISOString(), frames: [], audios: [], hasAudio: true,
        durationSeconds: 2.14,
      };
      store.put('reference-media', owner, { ...reference, ownerId: owner });
      const folder = join(root, 'reference-media', hash(owner), reference.id);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'original'), source);
      const [tool] = createPerceptionTools({
        references, playtests: {} as any, owner, project, session, run,
        token: 'unused-no-network', allowed: ['list_references'], runs: new Set([run]),
        referenceIds: new Set([reference.id]),
      });
      const args = { view: 'audio_timeline', referenceId: reference.id };
      const first = await tool!.execute('acquire', args);
      assert.notEqual(first.details?.failed, true, first.content[0]?.type === 'text' ? first.content[0].text : '');
      const result = JSON.parse((first.content[0] as { text: string }).text);
      assert.equal(result.timeline.endSample, 51288);
      assert.equal(result.timeline.durationSeconds, 2.137, 'rounded container duration is not coverage');
      assert.deepEqual(result.requiredIntervals, [{ startSample: 0, endSample: 51288 }]);
      assert.equal(result.timeline.clock, 'original-container-pts');
      assert.equal(result.timeline.pcmClock, 'decoded-frame-order');
      assert.equal(result.wholeGameAcceptance, false);
      assert.equal(result.suggestedWindows[0].durationSeconds, 2.137);
      assert.deepEqual(await references.audioTimeline(owner, project, reference.id), result.timeline);
      assert.equal(store.list('reference-audio-timeline', owner).length, 1);
      assert.deepEqual(references.get(owner, reference.id), reference, 'the old reference receipt is not rewritten');
      const denied = createPerceptionTools({
        references, playtests: {} as any, owner, project, session, run,
        token: 'unused', allowed: ['list_references'], runs: new Set([run]), referenceIds: new Set(),
      })[0]!;
      assert.equal((await denied.execute('deny', args)).details?.failed, true);
      await writeFile(join(folder, 'original'), Buffer.alloc(source.length));
      await assert.rejects(references.audioTimeline(owner, project, reference.id), /哈希/);
      await writeFile(join(folder, 'original'), source);
      const pcmPath = join(folder, 'audio-container-v2', 'audio.wav');
      const pcm = await readFile(pcmPath);
      await writeFile(pcmPath, Buffer.alloc(pcm.length));
      await assert.rejects(references.audioTimeline(owner, project, reference.id), /哈希/);
      assert.equal(store.list('reference-audio-timeline', owner).length, 1);
    } finally {
      await references.close();
      store.close();
    }
  });
});

test('provided game recording has a complete native audio timeline independent of overview labels', { timeout: 60000 }, async () => {
  await fixture(async ({ executor, binary }) => {
    const source = await readFile(new URL('../examples/游戏录屏.mp4', import.meta.url));
    const decoded = await decodeReferenceAudioTimeline({
      executor, binary, source, signal: new AbortController().signal,
    });
    assert.equal(decoded.timeline.sourceSha256, hash(source));
    assert(decoded.timeline.frameCount > 20 * 24000);
    assert(decoded.timeline.frameCount < 22 * 24000);
    assert.equal(decoded.timeline.endSample - decoded.timeline.startSample, decoded.timeline.frameCount);
    assert.equal(decoded.timeline.silent, false);
    assert(decoded.timeline.decodedFrameCount > 1);
    const windows = [];
    for (const window of [{ startSeconds: 0, durationSeconds: 12 }, { startSeconds: 12, durationSeconds: 9.106 }]) {
      const clip = await sampleReferenceAudioWindow({ executor, binary, source, window, signal: new AbortController().signal });
      const startSample = clip.sample.audio.offsetSeconds * 24000;
      windows.push({ startSample, endSample: startSample + clip.sample.audio.frameCount });
    }
    assert.deepEqual(windows, [
      { startSample: 0, endSample: 288000 }, { startSample: 288000, endSample: decoded.timeline.endSample },
    ]);
  });
});

test('raw native timestamp observation remains bounded beyond the ordinary stderr limit', { timeout: 60000 }, async () => {
  await fixture(async ({ root, executor, binary }) => {
    await runMediaProcess(executor, binary, root, [
      '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono:d=90', '-c:a', 'pcm_s16le', 'long.wav',
    ]);
    const decoded = await decodeReferenceAudioTimeline({
      executor, binary, source: await readFile(join(root, 'long.wav')), signal: new AbortController().signal,
    });
    assert.equal(decoded.timeline.frameCount, 90 * 24000);
    assert(decoded.timeline.decodedFrameCount > 1000, 'all raw frames survive the former256KB stderr cap');
    assert.equal(decoded.timeline.silent, true);
  });
});

test('a private role reads only its selected parent original timeline without Main fidelity authority', { timeout: 60000 }, async () => {
  await fixture(async ({ root, executor, binary }) => {
    const store = new Store(join(root, 'state.sqlite'));
    const owner = randomUUID(), parentProject = randomUUID(), childProject = randomUUID();
    let accessRevoked = false, accessChecks = 0, fidelityCalls = 0;
    const references = new ReferenceMediaService(store, root, {
      requireAccess: async (project: string, user: string) => {
        accessChecks++;
        assert.equal(project, parentProject);
        assert.equal(user, owner);
        if (accessRevoked) throw Error('parent access revoked');
      },
    } as any, executor, 'http://127.0.0.1:1', new TraceService(store), binary.path);
    try {
      const source = await readFile(new URL('../examples/游戏录屏.mp4', import.meta.url));
      const reference: ReferenceMedia = {
        id: randomUUID(), projectId: parentProject, name: 'Original recording', mime: 'video/mp4',
        bytes: source.length, sha256: hash(source), status: 'ready', createdAt: new Date().toISOString(),
        frames: [], audios: [], hasAudio: true, durationSeconds: 21.106,
      };
      store.put('reference-media', owner, { ...reference, ownerId: owner });
      const folder = join(root, 'reference-media', hash(owner), reference.id);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'original'), source);
      const makeTool = (overrides: Partial<Parameters<typeof createPerceptionTools>[0]> = {}) =>
        createPerceptionTools({
          references, playtests: {} as any, owner, project: childProject,
          referenceProject: parentProject, session: childProject, run: randomUUID(),
          token: 'unused-no-network', allowed: ['list_references'], runs: new Set(),
          referenceIds: new Set([reference.id]), ...overrides,
        }).find(tool => tool.name === 'list_references')!;
      const value = (result: Awaited<ReturnType<ReturnType<typeof makeTool>['execute']>>) =>
        JSON.parse((result.content[0] as { text: string }).text);
      const args = { view: 'audio_timeline', referenceId: reference.id, offset: 0, limit: 16 };
      const first = await makeTool().execute('child-timeline', args);
      assert.notEqual(first.details?.failed, true, JSON.stringify(value(first)));
      const page = value(first);
      assert.equal(page.timeline.sourceSha256, hash(source));
      assert.equal(page.timeline.sourceBytes, source.length);
      assert.equal(page.timeline.frameCount, 506532);
      assert.equal(page.wholeGameAcceptance, false);
      assert.equal(page.audioAssessmentRef, undefined);
      assert.equal(accessChecks, 2, 'access is checked before decoding and before sealing');
      const pcmPath = join(folder, 'audio-container-v2', 'audio.wav');
      const pcm = await readFile(pcmPath);
      assert.equal(hash(pcm), page.timeline.pcmSha256);
      const receipt = store.list<any>('reference-audio-timeline', owner)[0]!;
      assert.equal(receipt.projectId, parentProject);
      assert.equal(receipt.referenceId, reference.id);
      assert.deepEqual(references.get(owner, reference.id), reference);
      const main = await makeTool({ project: parentProject }).execute('main-timeline', args);
      assert.notEqual(main.details?.failed, true);
      assert.deepEqual(value(main), page);
      assert.equal(store.list('reference-audio-timeline', owner).length, 1);
      for (const referenceIds of [undefined, new Set<string>(), new Set([randomUUID()])]) {
        const before: number = accessChecks;
        const denied = await makeTool({ referenceIds }).execute('unselected', args);
        assert.equal(denied.details?.failed, true);
        assert.match(value(denied).error, /明确选定/);
        assert.equal(accessChecks, before);
      }
      const foreignId = randomUUID();
      store.put('reference-media', owner, { ...reference, id: foreignId,
        projectId: randomUUID(), ownerId: owner });
      const foreign = await makeTool({ referenceIds: new Set([foreignId]) }).execute('foreign',
        { ...args, referenceId: foreignId });
      assert.equal(foreign.details?.failed, true);
      assert.match(value(foreign).error, /不属于当前项目/);
      const otherOwner = await makeTool({ owner: randomUUID() }).execute('foreign-owner', args);
      assert.equal(otherOwner.details?.failed, true);
      accessRevoked = true;
      const revoked = await makeTool().execute('revoked', args);
      assert.equal(revoked.details?.failed, true);
      assert.match(value(revoked).error, /access revoked/);
      accessRevoked = false;
      await writeFile(join(folder, 'original'), Buffer.alloc(source.length));
      const changedSource = await makeTool().execute('changed-source', args);
      assert.equal(changedSource.details?.failed, true);
      assert.match(value(changedSource).error, /哈希/);
      await writeFile(join(folder, 'original'), source);
      await writeFile(pcmPath, Buffer.alloc(pcm.length));
      const changedPcm = await makeTool().execute('changed-pcm', args);
      assert.equal(changedPcm.details?.failed, true);
      assert.match(value(changedPcm).error, /哈希/);
      await writeFile(pcmPath, pcm);
      const coverage = async () => { fidelityCalls++; return { wholeGameAcceptance: false }; };
      const fidelityArgs = { view: 'audio_fidelity', referenceId: reference.id };
      for (const audioFidelityCoverage of [undefined, coverage]) {
        const denied = await makeTool({ audioFidelityCoverage }).execute('child-fidelity', fidelityArgs);
        assert.equal(denied.details?.failed, true);
      }
      const noCoverage = await makeTool({ project: parentProject }).execute('no-main-coverage', fidelityArgs);
      assert.equal(noCoverage.details?.failed, true);
      assert.match(value(noCoverage).error, /主会话音轨覆盖核验权限/);
      assert.equal(fidelityCalls, 0);
      const mainCoverage = await makeTool({ project: parentProject, audioFidelityCoverage: coverage })
        .execute('main-fidelity', fidelityArgs);
      assert.notEqual(mainCoverage.details?.failed, true);
      assert.equal(fidelityCalls, 1);
      assert.equal(store.list('reference-audio-timeline', owner).length, 1);
      assert.equal(hash(await readFile(join(folder, 'original'))), reference.sha256);
    } finally {
      await references.close();
      store.close();
    }
  });
});
