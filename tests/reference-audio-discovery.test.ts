import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { referenceAudioWindowRow, referenceAudioWindowPage, referenceAudioObservationPage } from '../apps/agent/reference-audio-page.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import { nativeAudioWindowVersion } from '../packages/shared/reference-audio-selection.ts';
import { referenceAudioManifest } from '../apps/agent/reference-window-contract.ts';

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
function fixture(native: boolean) {
  const reference: any = { id: randomUUID(), projectId: randomUUID(), sha256: sha('source') };
  const window = native ? { native: { timelineReceiptId: sha('receipt'), timelineReceiptSha256: sha('manifest'),
    sampleRate: 48000, startPtsSample: 1001, endPtsSample: 2900, firstSample: 1001 } }
    : { startSeconds: .2, durationSeconds: 11.8, focus: '布阵界面与对决转场、战斗开始后的配乐风格、乐器、节奏BPM、音效触发点' };
  const sample: any = { pipelineVersion: native ? nativeAudioWindowVersion : 'reference-audio-window-v1',
    sourceSha256: reference.sha256, decoderSha256: sha('decoder'), window,
    audio: { id: 'reference-audio', sha256: sha('wav'), bytes: 566478, sampleRate: 24000,
      offsetSeconds: native ? 0 : .2, durationSeconds: native ? .0395 : 11.8, frameCount: native ? 948 : 283200 },
    ...(native ? { mappingSha256: sha('mapping'), clock: 'decoded-frame-order', originalClock: 'original-container-pts',
      maximumModelSampleRoundingSeconds: 1 / 24000, semanticSynchronization: 'unverified', parent: {
      timelineReceiptId: sha('receipt'), timelineReceiptSha256: sha('manifest'),
      frameCount: 120000, nativeSampleRate: 48000, pcmSha256: sha('pcm'), decodedFramesSha256: sha('frames'),
    }, segments: [{ modelStartSample: 0, modelEndSample: 948, parentStartSample: 500,
      parentEndSample: 1448, ptsSamples: 1001, endPtsSamples: 2900, frameCount: 948 }] } : {}),
  };
  const intent: any = { id: sha('intent'), referenceId: reference.id, sourceVersion: reference.sha256,
    projectId: reference.projectId, sessionId: randomUUID(), runId: randomUUID(), purpose: 'audio',
    jobId: randomUUID(), sample, requestId: 'reference-window:' + sha('intent') };
  const manifest = referenceAudioManifest(sample);
  const job: any = { id: intent.jobId, projectId: intent.projectId, sessionId: intent.sessionId,
    runId: intent.runId, requestId: intent.requestId, purpose: 'audio', sourceVersion: intent.sourceVersion,
    status: 'completed', inputSha256: sha('input'), outputSha256: sha('output'),
    inputManifest: [{ kind: 'audio', id: manifest.id, sha256: manifest.sha256, bytes: manifest.bytes,
      seconds: manifest.offsetSeconds, durationSeconds: manifest.durationSeconds, clock: manifest.clock }],
    result: { summary: 'Authored data, no fidelity verdict',
      observations: Array.from({ length: 16 }, (_, i) => ({ evidenceId: 'reference-audio',
        text: '原始观测'.repeat(15) + i, confidence: .5, startSeconds: .2 + i * .01 })),
      unknowns: ['来源不明', '完整音轨未听', '语义同步未知', '模型精度未知'] },
    normalizationNotes: ['original normalization 0', 'original normalization 1'],
  };
  return { reference, intent, job };
}
for (const native of [false, true]) {
  test(`audio discovery preserves complete rows under ordinary Main budget (${native ? 'native' : 'legacy'})`, () => {
    const { reference, intent, job } = fixture(native);
    const row = referenceAudioWindowRow(reference, intent);
    const page = referenceAudioWindowPage(reference, [row, row], {});
    const compact = JSON.parse(summarizeToolOutput('list_references', JSON.stringify(page), false, 1580));
    assert(compact.rows.length > 0, JSON.stringify(compact));
    assert.deepEqual(compact.rows[0], page.rows[0]); assert.equal(compact.nextOffset, 1);
    assert.equal(compact.rows[0].nativePtsAvailable, native);
    assert.equal(compact.rows[0].savedInputValidation, native ? 'sealed-pcm-and-source' : 'source-and-manifest-only');
    const seen: any[] = []; let offset = 0, inventorySha256: string | undefined;
    do {
      const p = referenceAudioObservationPage(reference, intent, job, { offset, inventorySha256 });
      const c = JSON.parse(summarizeToolOutput('list_references', JSON.stringify(p), false, 1580));
      assert(c.rows.length > 0); assert(JSON.stringify(c).length <= 1580);
      assert.equal(c.nextOffset, c.offset + c.rows.length < c.total ? c.offset + c.rows.length : null);
      assert.deepEqual(c.rows, p.rows.slice(0, c.rows.length));
      seen.push(...c.rows); inventorySha256 = c.inventorySha256; offset += c.rows.length;
    } while (offset < 22);
    assert.equal(seen.filter(r => r.kind === 'observation').length, 16);
    assert.equal(seen.filter(r => r.kind === 'unknown').length, 4);
    assert.equal(seen.filter(r => r.kind === 'normalization').length, 2);
    assert.deepEqual(seen.map(r => r.index), Array.from({ length: 22 }, (_, i) => i));
    assert.throws(() => referenceAudioObservationPage(reference, intent, job, { offset: 1 }), /缺少/);
    assert.throws(() => referenceAudioObservationPage(reference, intent,
      { ...job, normalizationNotes: ['changed'] }, { offset: 1, inventorySha256 }), /inventory变化/);
  });
}
test('audio discovery refuses wrong receipts and completed jobs without original output; unknown jobs grant no observations', () => {
  const { reference, intent, job } = fixture(false);
  for (const altered of [{ ...job, outputSha256: undefined }, { ...job, referenceVersion: sha('other') },
    { ...job, sessionId: randomUUID() }, { ...job, inputManifest: [] },
    { ...job, audioFidelityReview: {} }, { ...job, visualScore: {} }])
    assert.throws(() => referenceAudioObservationPage(reference, intent, altered, {}));
  const p = referenceAudioObservationPage(reference, intent, { ...job, status: 'unknown' }, {});
  assert.equal(p.observationCount, 0); assert.equal(p.unknownCount, 0); assert.equal(p.acceptance, false);
  assert(p.rows.every(r => r.kind === 'normalization'));
  const long = structuredClone(job); long.result.observations[0].text = '完整原观测'.repeat(150);
  const page = referenceAudioObservationPage(reference, intent, long, {});
  const compact = JSON.parse(summarizeToolOutput('list_references', JSON.stringify(page), false, 600));
  assert.equal(compact.rows.length, 0); assert.equal(compact.nextOffset, 0);
  assert.equal(page.rows[0].kind === 'observation' && page.rows[0].observation.text, long.result.observations[0].text);
});
