import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import { summarizeToolOutput, TOOL_CONTEXT_LIMITS, ToolContextArchive } from '../apps/agent/tool-context.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function receipt(mode: 'reference' | 'playtest' = 'reference') {
  const referenceId = randomUUID(), jobId = randomUUID();
  const body = {
    version: 'video-observation-v1', ownerId: 'owner', backendSha256: sha('backend'),
    projectId: 'project', sessionId: 'session', mode, sourceVersion: sha('source'),
    originalSha256: sha('source'),
    ...(mode === 'playtest' ? { parentManifestSha256: sha('parent'),
      playtestId: randomUUID(), clipId: 'video-0' } : { referenceId }),
    window: { startSeconds: 8, durationSeconds: 6, fps: 5 },
  };
  const id = sha(JSON.stringify(body)), requestId = 'video-observation:' + id;
  const inputManifest = [{
    id: mode === 'reference' ? 'reference-video' : 'actual-video', kind: 'video',
    sha256: sha('clip'), bytes: 1500000, seconds: 8, durationSeconds: 6,
    video: { codec: 'h264', width: 474, height: 1024, frameCount: 180,
      modelSamplingFps: 5, timelineSha256: sha('timeline'), audioCaptured: false },
  }];
  const job = {
    id: jobId, projectId: body.projectId, sessionId: body.sessionId, runId: 'run',
    purpose: 'vision', requestId, model: 'doubao-seed-evolving', status: 'queued',
    sourceVersion: body.sourceVersion, inputSha256: sha('input'), inputManifest,
  };
  return { job, intent: { ...body, id, requestId, runId: job.runId, jobId, purpose: 'vision',
    windowManifestSha256: sha('window'), inputSha256: job.inputSha256, expectedManifest: inputManifest },
    coverage: 'bounded-video-model-samples', audioAnalyzed: false, acceptance: false };
}

test('continuous video first receipt preserves the real job and native clip for Main', () => {
  const value = receipt();
  const summary = summarizeToolOutput('analyze_reference', JSON.stringify(value), false);
  assert(summary.includes(`任务 ${value.job.id} · queued`), summary);
  assert(summary.includes('原片版本 ' + value.job.sourceVersion));
  assert(summary.includes('reference-video 8–14s'));
  assert(summary.includes('180帧'));
  assert(summary.includes('474×1024'));
  assert(summary.includes('最多5fps'));
  assert(summary.includes('无音频'));
  assert(summary.includes('windowIntentId=' + value.intent.id));
  assert(summary.includes('reference-video是连续片段'));
  assert(summary.includes('analyze_reference的window'));
  assert(!summary.includes('frameId=frame-N'));
  assert(summary.length <= TOOL_CONTEXT_LIMITS.result - 220);
});

test('later bare video job preserves bounded reference times and does not claim every frame was seen', () => {
  const { job } = receipt();
  for (const status of ['completed', 'unknown', 'interrupted', 'failed']) {
    const summary = summarizeToolOutput('get_perception_result', JSON.stringify({
      ...job, status,
      ...(status === 'completed' ? { result: { summary: 'Observed umbrella turn.',
        observations: [{ evidenceId: 'reference-video', text: 'The umbrella turns.',
          startSeconds: 8.4, endSeconds: 9, timeBasis: 'source-absolute' }],
        unknowns: ['Occluded hand'] } } : {}),
    }), status === 'failed');
    assert(summary.includes(`任务 ${job.id} · ${status}`), summary);
    assert(summary.includes('原片版本 ' + job.sourceVersion));
    assert(summary.includes('reference-video 8–14s'));
    assert(summary.includes('未采瞬间'));
    assert(summary.includes('不证明完整动作或验收'));
    if (status === 'completed') assert(summary.includes('reference-video [8.4–9s source-absolute]'));
    else assert(!summary.includes('Observed umbrella turn'));
  }
});

test('video playtest wrapper uses the game source and malformed wrappers do not gain native summary identity', () => {
  const value = receipt('playtest');
  const summary = summarizeToolOutput('inspect_playtest_capture', JSON.stringify(value), false);
  assert(summary.includes(`任务 ${value.job.id} · queued`), summary);
  assert(summary.includes('作品版本 ' + value.job.sourceVersion));
  assert(summary.includes('actual-video 8–14s'));
  assert(!summary.includes('frameId=frame-N'));
  assert(!summary.includes('reference-video是连续片段'));
  for (const change of [
    { job: { ...value.job, requestId: 'foreign-request' } },
    { intent: { ...value.intent, jobId: randomUUID() } },
    { coverage: 'all-frames-accepted', acceptance: true },
  ]) {
    const malformed = summarizeToolOutput('analyze_reference', JSON.stringify({ ...value, ...change }), false);
    assert(!malformed.includes('连续视频实采'), malformed);
    assert(!malformed.includes(`任务 ${value.job.id} · queued`));
  }
});

test('video summary leaves the full archived request and native reply unchanged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-video-summary-archive-'));
  const store = new Store(join(root, 'local.sqlite'));
  try {
    const value = receipt(), archive = new ToolContextArchive(store);
    assert('referenceId' in value.intent);
    const args = { referenceId: value.intent.referenceId, purpose: 'vision',
      videoWindow: value.intent.window };
    const result = { content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {} };
    const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
    const detail = archive.save(scope, { id: 'call', name: 'analyze_reference', arguments: args },
      result, false, new Date().toISOString());
    const raw = store.get<{ text: string }>('tool-payload', detail.id, scope.ownerId)!;
    assert.equal(sha(raw.text), detail.sha256);
    assert.deepEqual(JSON.parse(raw.text).arguments, args);
    assert.deepEqual(JSON.parse(raw.text).result, result);
    assert(detail.summary.includes(`任务 ${value.job.id} · queued`));
    assert(detail.summary.includes('无音频'));
    assert(archive.result(detail).content.some((item) =>
      item.type === 'text' && item.text.includes(value.job.id)));
    assert.equal(JSON.parse(raw.text).result.content[0].text, JSON.stringify(value));
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
