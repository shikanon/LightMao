import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, probeMedia, runMediaProcess } from '../apps/agent/media-runtime.ts';

test('missing WebM duration observes native nonzero endpoints and gaps without treating decoded length as coverage',
  { timeout: 60000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-container-duration-'));
    const executor = new IsolatedExecutor(join(root, 'sandbox'));
    try {
      assert.equal((await executor.ready()).available, true);
      const binary = await detectFfmpeg(); assert(binary);
      await runMediaProcess(executor, binary, root, [
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2:sample_rate=48000',
        '-af', "aselect='not(between(t,0.5,1.1))',asetpts=PTS+5.4/TB",
        '-c:a', 'libopus', '-live', '1', 'native.webm',
      ]);
      const source = await readFile(join(root, 'native.webm'));
      const probe = await probeMedia(executor, binary, root, 'native.webm');
      assert(probe.hasAudio && !probe.hasVideo);
      assert(probe.durationEvidence);
      const d = probe.durationEvidence;
      assert.equal(d.sourceSha256, createHash('sha256').update(source).digest('hex'));
      assert.equal(d.decoderSha256, binary.sha256);
      assert.equal(d.clock, 'original-container-pts'); assert.equal(d.observation, 'decoded-to-eof');
      assert.equal(d.continuousCoverage, false); assert.equal(d.containerDuration, 'unknown');
      assert.equal(d.audio?.sampleRate, 48000);
      assert(d.audio!.firstPts > 5 * 48000);
      assert(d.audio!.endPts - d.audio!.firstPts > d.audio!.sampleCount);
      assert.equal(probe.durationSeconds, d.audio!.endPts / 48000);
      assert(source.equals(await readFile(join(root, 'native.webm'))));
    } finally { await executor.close(); await rm(root, { recursive: true, force: true }); }
  });

test('missing-duration EOF observation still enforces the source PTS budget',
  { timeout: 60000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-container-duration-limit-'));
    const executor = new IsolatedExecutor(join(root, 'sandbox'));
    try {
      assert.equal((await executor.ready()).available, true);
      const binary = await detectFfmpeg(); assert(binary);
      await runMediaProcess(executor, binary, root, [
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.2:sample_rate=48000',
        '-af', 'asetpts=PTS+1800.5/TB', '-c:a', 'libopus', '-live', '1', 'over-budget.webm',
      ]);
      await assert.rejects(probeMedia(executor, binary, root, 'over-budget.webm'), /30分钟预算/u);
    } finally { await executor.close(); await rm(root, { recursive: true, force: true }); }
  });

test('declared-duration inputs retain their original metadata without new lineage fields',
  { timeout: 60000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-container-declared-'));
    const executor = new IsolatedExecutor(join(root, 'sandbox'));
    try {
      assert.equal((await executor.ready()).available, true);
      const binary = await detectFfmpeg(); assert(binary);
      await runMediaProcess(executor, binary, root, [
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4:sample_rate=24000',
        '-c:a', 'pcm_s16le', 'declared.wav',
      ]);
      const probe = await probeMedia(executor, binary, root, 'declared.wav');
      assert.deepEqual(probe, {
        durationSeconds: .4, width: undefined, height: undefined, hasAudio: true, hasVideo: false,
      });
    } finally { await executor.close(); await rm(root, { recursive: true, force: true }); }
  });
