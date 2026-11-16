import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { Agent } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import {
  ToolContextArchive,
  TOOL_CONTEXT_LIMITS,
} from '../apps/agent/tool-context.ts';
import {
  generationPromptReviewContext,
  generationPromptReviewPageContext,
} from '../apps/agent/generation-prompt-review-context.ts';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import type { GenerationPromptReviewResult } from '../apps/agent/generation-prompt-review.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';

const jobId = '15561b35-f896-4d44-8392-00c46cc36557';
const referenceId = '0873781f-94ab-4b3d-ad44-8083e02aca9e';
const assetId = '959677f5-d3d9-5005-9b7a-bb4c4bb26c26';
const tailId = '4bb17bd6-b65c-4bf0-bcf8-8e67c72be15f';
const extraId = '5aac89f4-618c-4f8f-bb49-aa4ea567b7f6';
const sha = 'a'.repeat(64);
const transport = { original: { sha256: sha } };
const source = (evidenceId: string, frameId: string, seconds: number) => ({
  evidenceId, frameId, seconds, transport,
});
const anchor = (asset: string, label: string, seconds: number, frameId: string) => ({
  assetId: asset,
  transport,
  canonical: {
    evidenceId: label,
    grantId: asset,
    manifestSha256: sha,
    manifest: {
      version: 'reference-frame-png-v2',
      referenceId, sourceSha256: sha, frameId, frameSha256: sha, seconds,
      outputSha256: sha,
      crop: null,
    },
  },
});
const review = () => ({
  decision: 'revise',
  preserved: [{ aspect: '战斗界面', observation: '原片角色与卡牌', evidenceIds: ['reference-anchor'] }],
  deviations: [{
    aspect: '其他时刻特效',
    observed: 'reference-anchor没有大型特效；reference-1是另一时刻。',
    requested: '把其他时刻特效加进当前截图分层',
    reason: '应保持当前输入图的相位，或另选原片帧生产独立特效。',
    evidenceIds: ['reference-anchor', 'reference-1'],
  }],
  uncertainties: ['遮挡部位的完整像素未知'],
  permittedAdaptations: ['去除UI后透明分层'],
});
const blocked = () => ({
  code: 'ASSET_PROMPT_REVIEW_REQUIRED',
  outcome: 'not_submitted',
  promptReview: {
    decision: 'revise',
    jobId,
    jobStatus: 'completed',
    requestId: 'asset-prompt-review:' + sha,
    policyVersion: 'asset-prompt-fidelity-v2',
    sourceVersion: sha,
    referenceVersion: sha,
    refs: [{
      referenceId, sourceSha256: sha, totalFrames: 9, omittedFrames: 6,
      selected: [
        source('reference-0', 'frame-0', 0),
        source('reference-1', 'frame-4', 12.033333),
        source('reference-2', 'frame-8', 21.033333),
      ],
    }],
    proof: { anchor: anchor(assetId, 'reference-anchor', 6.033333, 'frame-2') },
    review: review(),
    noImageGeneration: true,
    grantsAcceptance: false,
  },
});
const parse = (text: string | undefined) => {
  assert(text);
  return JSON.parse(text.split('\n')[0]);
};
const sourceById = (value: any, id: string) =>
  value.evidenceSources?.find((row: any) => row.evidenceId === id);

test('real archive correction page preserves distinct current-input and supporting-frame identities without changing raw review or budgets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-prompt-frame-context-'));
  const store = new Store(join(dir, 'local.sqlite'));
  try {
    const raw = blocked();
    const archive = new ToolContextArchive(store);
    const detail = archive.save(
      { ownerId: 'owner', projectId: 'game', sessionId: 'session', runId: 'run' },
      { id: 'layer-call', name: 'decompose_reference_image', arguments: { referenceAssetId: assetId } },
      { content: [{ type: 'text', text: JSON.stringify(raw) }], details: { failed: true } },
      true,
      new Date().toISOString(),
    );
    const page = (archive.result(detail).content[0] as { text: string }).text;
    assert(page.length <= TOOL_CONTEXT_LIMITS.page + 800 + 220);
    assert.match(page, /"seconds":6\.033333/u);
    assert.match(page, /"seconds":12\.033333/u);
    const projected = parse(generationPromptReviewPageContext('decompose_reference_image', raw, 4800));
    assert.deepEqual(sourceById(projected, 'reference-anchor'), {
      evidenceId: 'reference-anchor', inputRole: 'generation-input', origin: 'original-reference',
      assetId, referenceId, frameId: 'frame-2', seconds: 6.033333,
    });
    assert.deepEqual(sourceById(projected, 'reference-1'), {
      evidenceId: 'reference-1', inputRole: 'review-support', origin: 'original-reference',
      referenceId, frameId: 'frame-4', seconds: 12.033333,
    });
    assert.equal(projected.deviations[0].observed, raw.promptReview.review.deviations[0].observed);
    assert.equal(projected.omittedDeviations, 0);
    assert.equal(projected.omittedEvidenceSources, 0);
    assert.equal(projected.generation, 'not_submitted');
    assert.equal(projected.grantsAcceptance, false);
    assert.equal(
      JSON.parse(store.get<{ text: string }>('tool-payload', detail.id, 'owner')!.text).result.content[0].text,
      JSON.stringify(raw),
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('perception readback uses actual manifest times without inventing source frame or asset handles', () => {
  const value = {
    id: jobId, requestId: 'asset-prompt-review:' + sha, purpose: 'vision', status: 'completed',
    sourceVersion: sha, referenceVersion: sha,
    assetPromptReview: {
      version: 'asset-prompt-fidelity-v2',
      goalId: '41467449-1c50-423b-8221-99aa10822b7e',
      contractHash: sha, promptSha256: sha, contextSha256: sha,
    },
    inputManifest: [
      { id: 'reference-1', kind: 'image', sha256: sha, bytes: 128, seconds: 12.033333 },
      { id: 'reference-anchor', kind: 'image', sha256: sha, bytes: 128, seconds: 6.033333 },
      { id: 'input-extra-anchor-1', kind: 'image', sha256: sha, bytes: 128, seconds: 0 },
    ],
    result: { assetPromptReview: review() },
  };
  const projected = parse(generationPromptReviewPageContext('get_perception_result', value, 4800));
  assert.deepEqual(sourceById(projected, 'reference-anchor'), {
    evidenceId: 'reference-anchor', inputRole: 'generation-input',
    origin: 'original-reference', seconds: 6.033333,
  });
  assert.deepEqual(sourceById(projected, 'input-extra-anchor-1'), {
    evidenceId: 'input-extra-anchor-1', inputRole: 'generation-input', origin: 'candidate',
  });
  assert(projected.evidenceSources.every((row: any) =>
    !Object.hasOwn(row, 'frameId') && !Object.hasOwn(row, 'assetId') && !Object.hasOwn(row, 'referenceId')));
  assert.deepEqual(projected.read, { tool: 'get_perception_result', parameters: { jobId } });
  assert.equal(projected.generation, 'review_only');
});

test('main and tail inputs keep crop and window lineage while generated candidate remains candidate', () => {
  const value = blocked() as any;
  value.promptReview.proof.anchor.canonical.manifest.crop = { x: 10, y: 20, width: 120, height: 160 };
  value.promptReview.proof.anchor.canonical.manifest.version = 'reference-frame-png-v3';
  value.promptReview.proof.anchor.canonical.manifest.window = { intentId: sha };
  value.promptReview.proof.tailAnchor = { assetId: tailId, transport };
  const projected = parse(generationPromptReviewPageContext('generate_video', value, 4800));
  const inputs = projected.evidenceSources.filter((row: any) => row.inputRole === 'generation-input');
  assert.deepEqual(inputs.map((row: any) => row.evidenceId), [
    'reference-anchor', 'input-tail-anchor',
  ]);
  assert.deepEqual(inputs[0].crop, { x: 10, y: 20, width: 120, height: 160 });
  assert.equal(inputs[0].windowIntentId, sha);
  assert.deepEqual(inputs[1], {
    evidenceId: 'input-tail-anchor', inputRole: 'generation-input', origin: 'candidate', assetId: tailId,
  });
  const small = parse(generationPromptReviewContext('generate_video', value, 1580));
  assert.equal(small.evidenceSources.length + small.omittedEvidenceSources, 5);
  assert.equal(small.deviations.length + small.omittedDeviations, 1);
  assert(generationPromptReviewContext('generate_video', value, 1580)!.length <= 1580);
});

test('additional image inputs retain their order and actual original frame rather than becoming overview images', () => {
  const value = blocked() as any;
  value.promptReview.proof.additionalAnchors = [
    anchor(extraId, 'reference-extra-anchor-1', 12.033333, 'frame-4'),
    { assetId: tailId, transport },
  ];
  const projected = parse(generationPromptReviewPageContext('generate_image', value, 4800));
  const inputs = projected.evidenceSources.filter((row: any) => row.inputRole === 'generation-input');
  assert.deepEqual(inputs.map((row: any) => row.evidenceId), [
    'reference-anchor', 'reference-extra-anchor-1', 'input-extra-anchor-2',
  ]);
  assert.equal(inputs[1].frameId, 'frame-4');
  assert.equal(inputs[2].origin, 'candidate');
  assert(!Object.hasOwn(inputs[2], 'seconds'));
});

test('missing or malformed source data never acquires identities from review prose or mismatched canonical labels', () => {
  const missing = blocked() as any;
  delete missing.promptReview.refs;
  delete missing.promptReview.proof;
  const plain = parse(generationPromptReviewPageContext('generate_image', missing, 4800));
  assert(!plain.evidenceSources?.length);
  assert.equal(plain.decision, 'revise');
  const invalid = blocked() as any;
  invalid.promptReview.refs[0].selected.push(source('reference-1', 'frame-9', 99));
  invalid.promptReview.proof.anchor.canonical.evidenceId = 'reference-tail-anchor';
  const rejected = parse(generationPromptReviewPageContext('generate_image', invalid, 4800));
  assert(!sourceById(rejected, 'reference-1'));
  assert(!sourceById(rejected, 'reference-anchor'));
  assert(!sourceById(rejected, 'input-anchor'), 'invalid canonical data cannot be relabelled as candidate');
  assert.equal(rejected.generation, 'not_submitted');
  assert.equal(rejected.grantsAcceptance, false);
});

test('Pi continuation receives the actual blocked media correction page over HTTP and submits no generation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-prompt-frame-pi-'));
  const store = new Store(join(dir, 'local.sqlite'));
  const archive = new ToolContextArchive(store);
  const scope = { ownerId: 'owner', projectId: 'game', sessionId: 'session', runId: 'run' };
  const requests: any[] = [];
  const rejected = blocked();
  let generationRequests = 0;
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (req.url !== '/api/v1/chat/completions') {
      generationRequests++;
      res.writeHead(500).end('{}');
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    const delta = requests.length === 1
      ? { role: 'assistant', tool_calls: [{
          index: 0, id: 'phase-image-call', type: 'function',
          function: { name: 'generate_image', arguments: JSON.stringify({
            name: 'phase asset', referenceAssetId: assetId, prompt: 'Extract the current phase faithfully.',
          }) },
        }] }
      : { role: 'assistant', content: 'PHASE_SOURCES_RECEIVED' };
    const event = (value: unknown, reason: string | null) => 'data: ' + JSON.stringify({
      id: 'local-phase-fixture', object: 'chat.completion.chunk', created: 1, model: 'phase-fixture',
      choices: [{ index: 0, delta: value, finish_reason: reason }],
    }) + '\n\n';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(event(delta, null));
    res.write(event({}, requests.length === 1 ? 'tool_calls' : 'stop'));
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  t.after(async () => {
    upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const media = createMediaTools({
    apiUrl: base, token: 'local-only', projectId: scope.projectId, sessionId: scope.sessionId,
    runId: scope.runId, runIds: new Set([scope.runId]), allowed: ['generate_image'],
    assetIds: new Set([assetId]), requireReferenceAsset: true,
    authorizeReferenceAsset: () => true,
    reviewPrompt: async () => ({ ...rejected.promptReview as unknown as GenerationPromptReviewResult }),
    root: dir, executor: {} as IsolatedExecutor, report: () => assert.fail('No generation submission allowed'),
  });
  assert.equal(media.length, 1);
  const tool = media[0];
  const agent = new Agent({
    identity: { attribution: null },
    initialState: {
      model: gatewayModel(base, 64000, 8192, 'phase-fixture'),
      systemPrompt: 'Local protocol fixture. A pre-generation rejection does not grant acceptance.',
      tools: [{
        ...tool,
        execute: async (id, args, signal, onUpdate) => {
          const result = await tool.execute(id, args, signal, onUpdate);
          const detail = archive.save(scope, { id, name: tool.name, arguments: args },
            result, (result.details as { failed?: boolean }).failed === true, new Date().toISOString());
          return archive.result(detail);
        },
      }],
    },
    streamFn: arkStream('local-only'),
    prepareRequest: ({ context }) => ({
      context: { ...context, messages: archive.normalize(context.messages, scope) },
    }),
  });
  await agent.prompt('Produce the selected phase asset.');
  const last = agent.state.messages.at(-1);
  assert(last?.role === 'assistant');
  assert.equal(last.stopReason, 'stop', last.errorMessage);
  assert.equal(requests.length, 2);
  assert.equal(generationRequests, 0);
  const actualToolMessage = requests[1].messages.find((message: any) => message.role === 'tool');
  assert(actualToolMessage);
  assert.match(actualToolMessage.content, /"seconds":6\.033333/u);
  assert.match(actualToolMessage.content, /"seconds":12\.033333/u);
  assert.match(actualToolMessage.content, /"inputRole":"generation-input"/u);
  assert.match(actualToolMessage.content, /"inputRole":"review-support"/u);
  assert.match(actualToolMessage.content, /"generation":"not_submitted"/u);
  assert.equal(archive.list(scope.ownerId, scope.projectId).length, 1);
  assert.equal(requests[1].max_tokens, 8192);
});
