import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PerceptionService, validatePerceptionOutput } from '../apps/api/perception.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import type { PerceptionJob, PerceptionResult } from '../packages/shared/perception.ts';
import { Store } from '../packages/shared/store.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
function sample() {
  const job: PerceptionJob = {
    id: randomUUID(),
    projectId: randomUUID(),
    sessionId: randomUUID(),
    runId: randomUUID(),
    requestId: 'audio-transcript-fixture',
    purpose: 'audio',
    model: 'synthetic-audio-response-fixture',
    status: 'failed',
    createdAt: '2026-11-07T00:00:00.000Z',
    updatedAt: '2026-11-07T00:00:01.000Z',
    inputSha256: hash('two actual sampled audio clips'),
    inputManifest: [
      {
        id: 'audio-0',
        kind: 'audio',
        sha256: hash('clip-0'),
        bytes: 100,
        seconds: 0,
        durationSeconds: 30,
      },
      {
        id: 'audio-1',
        kind: 'audio',
        sha256: hash('clip-1'),
        bytes: 100,
        seconds: 147.67,
        durationSeconds: 20,
      },
    ],
  };
  const output: PerceptionResult = {
    summary: '两个不连续采样中的音乐、提示音和语音观察，未覆盖中间片段。',
    observations: [
      {
        evidenceId: 'audio-0',
        text: '采样中的音乐。',
        confidence: 0.9,
        startSeconds: 0,
        endSeconds: 30,
      },
      {
        evidenceId: 'audio-0',
        text: '采样中的点击提示音。',
        confidence: 0.9,
        startSeconds: 0,
        endSeconds: 15,
      },
      {
        evidenceId: 'audio-0',
        text: '实际录音中的一句提示语。',
        confidence: 0.8,
        startSeconds: 18.5,
        endSeconds: 20,
        transcript: '新的挑战开始了。',
      },
      {
        evidenceId: 'audio-1',
        text: '另一段实际录音中的提示语。',
        confidence: 0.8,
        startSeconds: 156.5,
        endSeconds: 158.67,
        transcript: '继续下一波。',
      },
    ],
    unknowns: ['未采样的30至147.67秒没有听取证据。'],
  };
  return { job, output, raw: JSON.stringify(output) };
}

test('timed speech stays attached to each real audio input without stitching missing intervals', () => {
  const { job, output, raw } = sample();
  const checked = validatePerceptionOutput(job, raw);
  assert.deepEqual(checked.result, output);
  assert.equal(checked.outputSha256, hash(raw));
  assert.equal(checked.result.transcript, undefined, 'do not synthesize a continuous transcript');
  assert.equal(checked.visualScore, undefined);
  assert.equal(checked.normalizationNotes, undefined, 'the original words and fields are retained');
});

test('speech transcripts cannot bypass input identity, media kind, timestamps or strict field validation', () => {
  const { job, output } = sample();
  assert.throws(
    () => validatePerceptionOutput({ ...job, purpose: 'vision' }, JSON.stringify(output)),
    /音频证据/,
  );
  const imageManifest = job.inputManifest.map((e) => ({ ...e, kind: 'image' as const }));
  assert.throws(
    () =>
      validatePerceptionOutput({ ...job, inputManifest: imageManifest }, JSON.stringify(output)),
    /音频证据/,
  );
  for (const patch of [
    { evidenceId: 'invented-audio' },
    { startSeconds: 30.1, endSeconds: 31 },
    { startSeconds: 20, endSeconds: 18.5 },
    { transcript: { text: 'not a transcript string' } },
    { transcript: 'x'.repeat(10001) },
    { autoAccepted: true },
  ]) {
    const changed = structuredClone(output);
    Object.assign(changed.observations[2], patch);
    assert.throws(() => validatePerceptionOutput(job, JSON.stringify(changed)));
  }
});

test('clips tiny rounded endpoints to attested audio boundaries and rejects unsupported timing', () => {
  const { job } = sample();
  Object.assign(job.inputManifest[0]!, { seconds: 6.936, durationSeconds: 12.06 });
  const observation = { evidenceId: 'audio-0', text: '实际采样中的声音。', confidence: 1 };
  const validate = (times: { startSeconds?: number; endSeconds?: number }) => {
    const raw = JSON.stringify({
      summary: '只描述该采样窗口。', observations: [{ ...observation, ...times }], unknowns: [],
    });
    const result = validatePerceptionOutput(job, raw);
    assert.equal(result.outputSha256, hash(raw));
    return result;
  };
  const rounded = validate({ startSeconds: 6.935, endSeconds: 19 });
  assert.equal(rounded.result.observations[0]!.startSeconds, 6.936);
  assert.equal(rounded.result.observations[0]!.endSeconds, 6.936 + 12.06);
  assert.equal(rounded.normalizationNotes?.length, 2);
  for (const times of [
    { endSeconds: 19.01 }, { startSeconds: 20 }, { endSeconds: 6 },
    { startSeconds: 0, endSeconds: 12.06 }, { startSeconds: 19, endSeconds: 18.999 },
  ])
    assert.throws(() => validate(times), /模型音频/);
});

test('a completed response can be revalidated locally while preserving its failed-state receipt, raw bytes and usage', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-audio-transcript-'));
  const store = new Store(join(root, 'api.sqlite'));
  const service = new PerceptionService(store, { authorize: () => {} });
  const owner = randomUUID(),
    { job, raw } = sample(),
    usageId = randomUUID();
  const usage = {
    id: usageId,
    status: 'completed',
    model: job.model,
    nativeReceipt: 'synthetic-paid-response-fixture',
  };
  try {
    store.put('perception-job', owner, {
      ...job,
      ownerId: owner,
      key: hash(raw),
      usageId,
      error: 'Previous validator rejected observation.transcript',
    });
    store.put('perception-output', owner, { id: job.id, text: raw });
    store.put('usage', 'system', usage);
    const before = store.get('perception-output', job.id, owner);
    const result = service.revalidate(owner, job.id);
    assert.equal(result.id, job.id);
    assert.equal(result.status, 'completed');
    assert.equal(result.result?.observations[2].transcript, '新的挑战开始了。');
    assert.deepEqual(store.get('perception-output', job.id, owner), before);
    assert.deepEqual(store.get('usage', usageId, 'system'), usage);
    const validation = store.list<any>('perception-validation', owner);
    assert.equal(validation.length, 1);
    assert.equal(validation[0].previousStatus, 'failed');
    assert.match(validation[0].previousError, /Previous validator/);
    assert.equal(validation[0].networkRequests, 0);
    assert.equal(validation[0].outputSha256, hash(raw));
    assert.equal(store.list('perception-job', owner).length, 1);
    store.put('perception-job', owner, { ...job, ownerId: owner, key: hash(raw), usageId });
    store.put('usage', 'system', { ...usage, status: 'unknown' });
    assert.throws(() => service.revalidate(owner, job.id), /未知请求不重放/);
    assert.equal(store.list('perception-validation', owner).length, 1);
  } finally {
    await service.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('bounded tool context includes spoken lines even when earlier observations describe only music', () => {
  const { job, output } = sample();
  const summary = summarizeToolOutput(
    'get_perception_result',
    JSON.stringify({ ...job, status: 'completed', result: output }),
    false,
    900,
  );
  assert.match(summary, /audio-0 18.5–20秒（参考数据）：新的挑战开始了/);
  assert.match(summary, /audio-1 156.5–158.67秒（参考数据）：继续下一波/);
  assert.match(summary, /30至147.67秒/);
  assert(!summary.includes('视觉评分'));
});
