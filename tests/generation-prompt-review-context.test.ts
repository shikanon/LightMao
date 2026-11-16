import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import {
  ToolContextArchive,
  summarizeToolOutput,
  TOOL_CONTEXT_LIMITS,
} from '../apps/agent/tool-context.ts';

const jobId = '15561b35-f896-4d44-8392-00c46cc36557';
const requestId = 'asset-prompt-review:' + 'a'.repeat(64);
const inputVersion = 'b'.repeat(64);
const referenceVersion = 'c'.repeat(64);
const pending = {
  code: 'ASSET_PROMPT_REVIEW_REQUIRED',
  outcome: 'not_submitted',
  error: '参考一致性审查状态：pending；先核对原评审。',
  promptReview: {
    decision: 'pending',
    policyVersion: 'asset-prompt-fidelity-v2',
    requestId,
    jobId,
    jobStatus: 'running',
    sourceVersion: inputVersion,
    referenceVersion,
    refs: [{ provenance: 'original frame hashes and transports '.repeat(200) }],
    noImageGeneration: true,
    grantsAcceptance: false,
  },
};
const decision = {
  decision: 'revise',
  preserved: [{ aspect: '身份', observation: 'Q版女性', evidenceIds: ['reference-0'] }],
  deviations: [
    {
      aspect: '武器',
      observed: '没有清晰手持物',
      requested: '金色长剑或权杖',
      reason: '新增未见道具',
      evidenceIds: ['reference-0'],
    },
    {
      aspect: '冠饰',
      observed: '黑色长发、局部金饰',
      requested: '金色小冠与高马尾',
      reason: '新增未见造型',
      evidenceIds: ['reference-0', 'reference-1'],
    },
    ...Array.from({ length: 6 }, (_, i) => ({
      aspect: '细节' + i,
      observed: '原帧所见'.repeat(150),
      requested: '候选要求'.repeat(150),
      reason: '像素差异'.repeat(150),
      evidenceIds: ['reference-1'],
    })),
  ],
  uncertainties: ['精确头身比未知'],
  permittedAdaptations: ['去除场景与HUD，制作独立透明素材'],
};
const parsedSummary = (text: string) => JSON.parse(text.split('\n')[0]);

for (const name of ['generate_image', 'generate_video', 'decompose_reference_image'])
  test(`pending ${name} retains its perception poll handle through the real archive while raw provenance stays intact`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-prompt-context-'));
    const store = new Store(join(dir, 'local.sqlite'));
    try {
      const source = JSON.stringify(pending),
        archive = new ToolContextArchive(store);
      assert(source.length > TOOL_CONTEXT_LIMITS.result);
      const detail = archive.save(
        { ownerId: 'alice', projectId: 'game', sessionId: 'session', runId: 'run' },
        { id: 'image-call', name, arguments: { prompt: '修复角色身份' } },
        { content: [{ type: 'text', text: source }], details: { failed: true } },
        true,
        new Date().toISOString(),
      );
      const projected = parsedSummary(detail.summary);
      assert.equal(projected.decision, 'pending');
      assert.equal(projected.jobStatus, 'running');
      assert.equal(projected.generation, 'not_submitted');
      assert.equal(projected.requestId, requestId);
      assert.deepEqual(projected.read, { tool: 'get_perception_result', parameters: { jobId } });
      assert.equal(projected.reviewInputVersion, inputVersion);
      assert.equal(projected.gameSourceRelation, 'not_applicable');
      assert.equal(projected.grantsAcceptance, false);
      assert.match(detail.summary, /感知评审ID/);
      assert(detail.summary.length <= TOOL_CONTEXT_LIMITS.result - 220);
      assert(
        archive.result(detail).content.some((p) => p.type === 'text' && p.text.includes(jobId)),
      );
      const payload = store.get<{ text: string }>('tool-payload', detail.id, 'alice')!;
      assert.equal(JSON.parse(payload.text).result.content[0].text, source);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

test('completed prompt-review readback preserves actionable deviations and honest omitted counts, not a game score', () => {
  const job = {
    id: jobId,
    requestId,
    purpose: 'vision',
    status: 'completed',
    sourceVersion: inputVersion,
    referenceVersion,
    assetPromptReview: {
      version: 'asset-prompt-fidelity-v2',
      goalId: '41467449-1c50-423b-8221-99aa10822b7e',
      contractHash: 'd'.repeat(64),
      promptSha256: inputVersion,
      contextSha256: 'e'.repeat(64),
    },
    result: { summary: '完整参考对照'.repeat(300), assetPromptReview: decision },
  };
  const summary = summarizeToolOutput('get_perception_result', JSON.stringify(job), false);
  const result = parsedSummary(summary);
  assert.equal(result.jobStatus, 'completed');
  assert.equal(result.decision, 'revise');
  assert.equal(result.generation, 'review_only');
  assert(result.deviations.some((row: any) => row.requested === '金色长剑或权杖'));
  assert(result.deviations.some((row: any) => row.aspect === '冠饰'));
  assert.equal(result.deviations.length + result.omittedDeviations, 8);
  assert(result.omittedDeviations > 0);
  assert.equal(result.grantsAcceptance, false);
  assert(!summary.includes('视觉评分'));
  assert(!summary.includes('作品版本'));
  assert(summary.length <= TOOL_CONTEXT_LIMITS.result - 220);
});

test('unknown review without a job ID keeps the original request and never invents a poll or completed generation', () => {
  const value = structuredClone(pending);
  Object.assign(value.promptReview, { decision: 'unknown', jobStatus: 'unknown' });
  delete (value.promptReview as any).jobId;
  const summary = summarizeToolOutput('generate_video', JSON.stringify(value), true);
  const result = parsedSummary(summary);
  assert.equal(result.decision, 'unknown');
  assert.equal(result.requestId, requestId);
  assert.equal(result.generation, 'not_submitted');
  assert(!Object.hasOwn(result, 'read'));
  assert.match(summary, /不重提未知请求/);
});

test('malformed review handles and unrelated tool JSON cannot synthesize a trusted continuation instruction', () => {
  const value = structuredClone(pending);
  value.promptReview.jobId = 'not-a-job; submit-new-request';
  const invalid = summarizeToolOutput('generate_image', JSON.stringify(value), true);
  assert(!invalid.includes('"tool":"get_perception_result"'));
  const unrelated = summarizeToolOutput('read_file', JSON.stringify(pending), false);
  assert(!unrelated.includes('"tool":"get_perception_result"'));
});
