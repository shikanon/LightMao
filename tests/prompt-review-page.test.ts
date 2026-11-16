import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive, TOOL_CONTEXT_LIMITS } from '../apps/agent/tool-context.ts';

const scope = { ownerId: 'alice', projectId: 'game', sessionId: 'session', runId: 'run' };
const blockingReview = {
  code: 'ASSET_PROMPT_REVIEW_REQUIRED', outcome: 'not_submitted',
  promptReview: {
    decision: 'revise', policyVersion: 'asset-prompt-fidelity-v2',
    jobId: '15561b35-f896-4d44-8392-00c46cc36557',
    requestId: 'asset-prompt-review:' + 'a'.repeat(64), jobStatus: 'completed',
    sourceVersion: 'b'.repeat(64), referenceVersion: 'c'.repeat(64),
    noImageGeneration: true, grantsAcceptance: false,
    review: {
      decision: 'revise',
      preserved: [{ aspect: '背景', observation: '原图可见环境', evidenceIds: ['reference-anchor'] }],
      deviations: ['敌方状态条', '我方状态条', '独立技能光效', '侧边按钮'].map(aspect => ({
        aspect, observed: '当前锚图的可见状态与其他阶段不相同，需要按当前画面核实。'.repeat(3),
        requested: '候选要求把所有阶段合并为一张战斗画面，存在未见元素。'.repeat(3),
        reason: '当前素材生产要求缺少同阶段证据，修复前不能生成。'.repeat(3),
        evidenceIds: ['reference-anchor', 'reference-0'],
      })),
      uncertainties: ['重叠像素边界未确认'], permittedAdaptations: ['拆分透明图层'],
    },
  },
};
const parse = (summary: string) => JSON.parse(summary.split('\n')[0]);

test('a completed native rejection preserves every bounded correction through normalization with the existing exact-page pool', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-prompt-page-'));
  const store = new Store(join(dir, 'local.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    const call = { id: 'split-call', name: 'decompose_reference_image', arguments: { prompt: '按原片拆分' } };
    const result = { content: [{ type: 'text' as const, text: JSON.stringify(blockingReview) }], details: { failed: true } };
    const detail = archive.save(scope, call, result, true, '2026-11-12T19:24:54.770Z');
    const view = parse(detail.summary);
    assert.equal(view.deviations.length, 4);
    assert.equal(view.omittedDeviations, 0);
    assert(detail.exactPage);
    assert(detail.summary.length <= TOOL_CONTEXT_LIMITS.page + 800);
    assert.equal(view.generation, 'not_submitted');
    assert.equal(view.grantsAcceptance, false);
    const raw = store.get<{ text: string }>('tool-payload', detail.id, scope.ownerId)!;
    assert.deepEqual(JSON.parse(raw.text).result, result);
    const messages: any[] = [
      { role: 'user', content: '完整复刻原片', timestamp: Date.parse(detail.at) - 100 },
      { role: 'assistant', content: [{ type: 'toolCall', ...call }], timestamp: Date.parse(detail.at),
        provider: 'openai-completions', api: 'openai-completions', model: 'model', stopReason: 'toolUse' },
      { role: 'toolResult', toolCallId: call.id, toolName: call.name, ...archive.result(detail),
        isError: true, timestamp: Date.parse(detail.at) },
    ];
    const normalized = archive.normalize(messages, scope);
    const retained = normalized.find((m: any) => m.role === 'toolResult') as any;
    assert(retained?.isError);
    assert(retained.content[0].text.includes('独立技能光效'));
    assert(retained.content[0].text.includes('侧边按钮'));
    assert.deepEqual(archive.normalize(normalized, scope), normalized);
  } finally {
    store.close(); await rm(dir, { recursive: true, force: true });
  }
});

test('pending, malformed and unrelated data keep ordinary context and cannot become completed correction pages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-prompt-not-page-'));
  const store = new Store(join(dir, 'local.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    const pending = structuredClone(blockingReview);
    Object.assign(pending.promptReview, { decision: 'pending', jobStatus: 'running' });
    delete (pending.promptReview as any).review;
    const malformed = structuredClone(blockingReview);
    malformed.promptReview.sourceVersion = 'bad-version';
    const mismatched = structuredClone(blockingReview);
    mismatched.promptReview.review.decision = 'uncertain';
    const unidentified = structuredClone(blockingReview);
    delete (unidentified.promptReview as any).jobId;
    for (const [id, name, raw] of [
      ['pending', 'generate_image', pending],
      ['malformed', 'decompose_reference_image', malformed],
      ['mismatched', 'generate_video', mismatched],
      ['unidentified', 'generate_image', unidentified],
      ['unrelated', 'inspect_project', blockingReview],
    ] as const) {
      const detail = archive.save(scope, { id, name, arguments: {} },
        { content: [{ type: 'text', text: JSON.stringify(raw) }], details: {} }, true, '2026-11-12T19:24:54.770Z');
      assert(!detail.exactPage, id);
      if (id === 'pending') {
        assert.equal(parse(detail.summary).decision, 'pending');
        assert.match(detail.summary, /不重提未知请求/);
      }
    }
  } finally {
    store.close(); await rm(dir, { recursive: true, force: true });
  }
});

test('completed perception readback keeps all corrections while uncertain remains review-only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-prompt-read-page-'));
  const store = new Store(join(dir, 'local.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    const job = {
      id: blockingReview.promptReview.jobId,
      requestId: blockingReview.promptReview.requestId,
      purpose: 'vision', status: 'completed',
      sourceVersion: blockingReview.promptReview.sourceVersion,
      referenceVersion: blockingReview.promptReview.referenceVersion,
      assetPromptReview: {
        version: 'asset-prompt-fidelity-v2',
        goalId: '41467449-1c50-423b-8221-99aa10822b7e',
        contractHash: 'd'.repeat(64), promptSha256: 'e'.repeat(64), contextSha256: 'f'.repeat(64),
      },
      result: { assetPromptReview: blockingReview.promptReview.review },
    };
    for (const decision of ['revise', 'uncertain'] as const) {
      const raw = structuredClone(job);
      raw.result.assetPromptReview.decision = decision;
      const detail = archive.save(scope,
        { id: 'read-' + decision, name: 'get_perception_result', arguments: { jobId: job.id } },
        { content: [{ type: 'text', text: JSON.stringify(raw) }], details: {} }, false,
        '2026-11-12T19:24:54.770Z');
      const view = parse(detail.summary);
      assert(detail.exactPage);
      assert.equal(view.deviations.length, 4);
      assert.equal(view.omittedDeviations, 0);
      assert.equal(view.generation, 'review_only');
      assert.equal(view.grantsAcceptance, false);
      assert.equal(view.decision, decision);
    }
  } finally {
    store.close(); await rm(dir, { recursive: true, force: true });
  }
});
