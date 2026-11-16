import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import type { AgentGoal } from '../packages/shared/types.ts';
import type { PerceptionJob, ReferenceMedia } from '../packages/shared/perception.ts';
import {
  GameContractReviewService,
  type GameContractReviewInput,
  type GameContractModelRequest,
  type GameContractDecision,
  type GameContractSource,
  verifyProvisionalGameContractReview,
  snapshotGameContractReviewEvidence,
} from '../apps/agent/game-contract-review.ts';
import { videoObservationIntentSchema } from '../apps/agent/video-observation.ts';
import {
  GAME_CONTRACT_PARSER_VERSION,
  GameContractProtocolError,
  parseGameContractReviewReply,
} from '../apps/agent/game-contract-review-protocol.ts';
import { gameContractReviewGuidance } from '../apps/agent/game-contract-review-guidance.ts';

test('fresh reviewer receives source stream dimensions and duration without inventing display orientation', async () =>
  fixture(async (f) => {
    Object.assign(f.input.references[0].media, {
      width: 540, height: 1168, durationSeconds: 21.11, hasVideo: true, hasAudio: true,
    });
    const contract = JSON.parse(f.input.contract.text);
    contract.canvas = { designWidth: 1280, designHeight: 720, orientation: 'landscape' };
    f.input.contract.text = JSON.stringify(contract);
    f.input.contract.sha256 = hash(f.input.contract.text);
    let calls = 0;
    const service = new GameContractReviewService({
      store: f.store(),
      invoke: async request => {
        calls++;
        const wire = view(request), meta = wire.referenceMediaMetadata;
        assert.deepEqual(meta, [{
          sourceRef: wire.references[0].sourceRef, coordinateSpace: 'reported-source-stream',
          rotation: 'not-attested', width: 540, height: 1168,
          durationSeconds: 21.11, hasVideo: true, hasAudio: true,
        }]);
        assert.equal(wire.contract.json.canvas.designWidth, 1280);
        assert(request.messages[0].content.includes('横屏窗口内保留竖屏等比绘图区可以成立'));
        assert(request.messages[0].content.includes('不能只凭流尺寸断言显示朝向'));
        const d = approval(request);
        d.decision = 'reject';
        d.contradictions = [{
          contractPaths: ['/canvas/designWidth', '/canvas/designHeight'],
          claim: '合同声明1280×720横屏重排。',
          conflict: '此协议替身模拟审查发现与参考构图不符；不代表真实模型语义质量。',
          sourceRefs: [wire.references[0].sourceRef,
            wire.availableSources.find((s: GameContractSource) => s.kind === 'contract')],
        }];
        return reply(d);
      },
    });
    const outcome = await service.review(f.input);
    assert.equal(outcome.status, 'rejected');
    assert.equal(outcome.unreviewedReferenceMetadata, undefined);
    const saved: any = f.store().get(requestKind, outcome.reviewId!, f.input.owner);
    assert.equal(saved.inputSha256, hash(canonicalRecord(saved.snapshot)));
    assert.deepEqual(view(saved.request).referenceMediaMetadata, saved.snapshot.referenceMediaMetadata);
    assert.equal((await service.review(f.input)).reviewId, outcome.reviewId);
    assert.equal(calls, 1);
    f.input.references[0].media.width = 1168;
    assert.equal((await service.review(f.input)).failureType, 'snapshot');
    assert.equal(calls, 1, 'Changed metadata never silently resubmits the same review');
  }));

test('unknown or malformed reference metadata is not guessed, and foreign reference rows are excluded', async () =>
  fixture(async (f) => {
    assert.equal(snapshotGameContractReviewEvidence(f.input, f.store()).referenceMediaMetadata, undefined);
    Object.assign(f.input.references[0].media, {
      width: -540, height: 1168, durationSeconds: Infinity, hasVideo: undefined, hasAudio: undefined,
    });
    assert.equal(snapshotGameContractReviewEvidence(f.input, f.store()).referenceMediaMetadata, undefined);
    Object.assign(f.input.references[0].media, { width: 540, durationSeconds: 21.11 });
    f.input.references[0].ownerId = 'another-owner';
    const denied = snapshotGameContractReviewEvidence(f.input, f.store());
    assert.equal(denied.referenceMediaMetadata, undefined);
    assert(denied.missing.length);
  }));

test('adding host metadata preserves historical approved, invalid and unknown requests without paid replay', async () => {
  for (const status of ['approved', 'invalid', 'unknown'] as const) {
    await fixture(async (f) => {
      let calls = 0;
      const service = new GameContractReviewService({
        store: f.store(), recoverKnownTruncation: true,
        invoke: async request => {
          calls++;
          assert.equal(view(request).referenceMediaMetadata, undefined);
          if (status === 'unknown') throw Error('Protocol fixture lost reply');
          return status === 'invalid' ? reply({ malformed: true }) : reply(approval(request));
        },
      });
      const before = await service.review(f.input);
      assert.equal(before.status, status);
      const original = [requestKind, responseKind, resultKind].map(kind =>
        JSON.stringify(f.store().get(kind, before.reviewId!, f.input.owner)));
      Object.assign(f.input.references[0].media, {
        width: 540, height: 1168, durationSeconds: 21.11, hasVideo: true, hasAudio: true,
      });
      const after = await service.review(f.input);
      assert.equal(after.status, status);
      assert.equal(after.reviewId, before.reviewId);
      assert(after.unreviewedReferenceMetadata);
      assert.notEqual(after.unreviewedReferenceMetadata.reviewedInputSha256,
        after.unreviewedReferenceMetadata.currentInputSha256);
      assert.equal(calls, 1);
      assert.deepEqual([requestKind, responseKind, resultKind].map(kind =>
        JSON.stringify(f.store().get(kind, before.reviewId!, f.input.owner))), original);
      assert.equal(f.store().list(requestKind).length, 1);
    });
  }
});

test('fresh grounding guidance reaches native wire while a source-backed rule conflict remains rejected', async () =>
  fixture(async (f) => {
    const altered = JSON.parse(f.input.contract.text);
    altered.gameDesign.selectionCountPerStage = 2;
    f.input.contract.text = JSON.stringify(altered);
    f.input.contract.sha256 = hash(f.input.contract.text);
    let calls = 0;
    const service = new GameContractReviewService({
      store: f.store(),
      invoke: async (request) => {
        calls++;
        const system = request.messages[0].content;
        assert.equal(system, gameContractReviewGuidance(view(request).availableSources));
        assert(system.includes('同一主体、同一阶段、同一坐标空间'));
        assert(system.includes('可能接反'));
        assert(system.includes('说明具体缺失证据并在unknowns中标blocking'));
        assert(system.includes('不得为了获得approve删除真实矛盾'));
        const d = approval(request);
        d.decision = 'reject';
        d.summary = '实际原片每阶段三选，当前合同规则只有两选。';
        d.contradictions = [{
          contractPaths: ['/gameDesign/selectionCountPerStage'],
          claim: '当前合同每阶段选择数量为2。',
          conflict: '同一阶段实际原片有3个可见选择槽，不能同时为2。',
          sourceRefs: view(request).availableSources.filter((s: GameContractSource) =>
            ['contract', 'vision', 'frame'].includes(s.kind)),
        }];
        return reply(d);
      },
    });
    const result = await service.review(f.input);
    assert.equal(result.status, 'rejected');
    assert.equal(result.decision?.contradictions.length, 1);
    assert.equal(result.decision?.contradictions[0].claim, '当前合同每阶段选择数量为2。');
    const original = JSON.stringify(f.store().get(requestKind, result.reviewId!, f.input.owner));
    assert.equal((await service.review(f.input)).status, 'rejected');
    assert.equal(calls, 1);
    assert.equal(JSON.stringify(f.store().get(requestKind, result.reviewId!, f.input.owner)), original);
  }));

test('grounding guidance never promotes a critical identity unknown or rewrites a questionable reject', async () => {
  for (const mode of ['unknown', 'questionable-conflict'] as const) {
    await fixture(async (f) => {
      const service = new GameContractReviewService({
        store: f.store(),
        invoke: async (request) => {
          const d = approval(request);
          const refs = view(request).availableSources.filter((s: GameContractSource) =>
            ['contract', 'vision'].includes(s.kind));
          d.decision = 'reject';
          if (mode === 'unknown') {
            d.unknowns = [{
              question: '关键主体被遮挡，实际动作归属未获证实。',
              blocking: true,
              sourceRefs: refs,
            }];
          } else {
            d.contradictions = [{
              contractPaths: ['/modules'],
              claim: '模块接口名与声明一致。',
              conflict: '名称对应一致，但将来的实现可能接反。',
              sourceRefs: refs,
            }];
          }
          return reply(d);
        },
      });
      const result = await service.review(f.input);
      assert.equal(result.status, 'rejected',
        'guidance never overrides or text-filters the independently saved domain verdict');
      if (mode === 'unknown') assert(result.decision?.unknowns.some(u => u.blocking));
      else assert.equal(result.decision?.contradictions[0].conflict,
        '名称对应一致，但将来的实现可能接反。');
    });
  }
});

test('fresh native review wire enumerates mandatory source keys and retains the original frozen request on reread', async () =>
  fixture(async (f) => {
    let calls = 0;
    const service = new GameContractReviewService({
      store: f.store(),
      invoke: async (request) => {
        calls++;
        const wire = view(request);
        const required = wire.sourceRegistry.filter((s: GameContractSource & { key: string }) =>
          ['goal', 'constraint', 'contract', 'reference'].includes(s.kind));
        const system = request.messages.find(m => m.role === 'system')!.content;
        assert.equal(system, gameContractReviewGuidance(wire.availableSources));
        assert(system.includes('requiredTopLevelSourceRefs=' + JSON.stringify(required.map((s: any) => s.key))));
        assert(system.includes('frame、vision或video-clip不能替代顶层原片条目'));
        assert(system.includes('constraintAllowedSourceRefs=' + JSON.stringify(
          required.filter((s: GameContractSource) => s.kind === 'goal' || s.kind === 'constraint')
            .map((s: GameContractSource & { key: string }) => s.key))));
        const d = approval(request);
        d.sourceRefs = d.sourceRefs.filter(source => source.kind !== 'reference');
        return reply(d);
      },
    });
    const first = await service.review(f.input);
    assert.equal(first.status, 'invalid');
    assert.equal(first.contractRevisionRequired, false);
    const saved = f.store().get<any>(requestKind, first.reviewId!, f.input.owner);
    const original = JSON.stringify(saved);
    const repeated = await service.review(f.input);
    assert.equal(repeated.reviewId, first.reviewId);
    assert.equal(repeated.status, 'invalid');
    assert.equal(calls, 1, 'explicit guidance cannot authorize resubmitting an invalid prior review');
    assert.equal(JSON.stringify(f.store().get(requestKind, first.reviewId!, f.input.owner)), original);
  }));

test('fresh guidance distinguishes user constraints from contract commentary without normalizing a false constraint', async () =>
  fixture(async (f) => {
    const service = new GameContractReviewService({
      store: f.store(),
      invoke: async (request) => {
        const system = request.messages.find(m => m.role === 'system')!.content;
        assert(system.includes('合同把未观察到的机制列为假设'));
        assert(system.includes('不得为这类合同说明补一个Goal key来伪装为用户要求'));
        const wire = view(request), d = approval(request);
        d.understanding.push({
          fact: '合同把未观察到的失败条件、奖励逻辑和触发方式列为假设。',
          classification: 'constraint',
          critical: true,
          sourceRefs: [wire.availableSources.find((s: GameContractSource) => s.kind === 'contract')!],
        });
        return reply(d);
      },
    });
    const result = await service.review(f.input);
    assert.equal(result.status, 'invalid');
    assert.equal(result.contractRevisionRequired, false);
    assert.equal(f.store().get<any>(resultKind, result.reviewId!, f.input.owner)
      .diagnostic.code, 'CONSTRAINT_UNPROVEN');
  }));

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const requestKind = 'game-contract-review-request',
  responseKind = 'game-contract-review-response',
  resultKind = 'game-contract-review-result';
function input(): GameContractReviewInput {
  const projectId = randomUUID(),
    sessionId = randomUUID(),
    refId = randomUUID(),
    jobId = randomUUID();
  const frameSha = hash('actual selected video frame bytes'),
    sourceSha = hash('actual selected video bytes');
  const media: ReferenceMedia = {
    id: refId,
    projectId,
    name: 'Selected reference clip',
    mime: 'video/mp4',
    sha256: sourceSha,
    bytes: 123456,
    createdAt: new Date().toISOString(),
    status: 'ready',
    frames: [{ id: 'sample-01', seconds: 2.5, sha256: frameSha, bytes: 12000 }],
    audios: [],
    analyses: [{ purpose: 'vision', jobId, status: 'completed' }],
  };
  const job: PerceptionJob = {
    id: jobId,
    projectId,
    sessionId,
    runId: 'reference-analysis-run',
    requestId: 'reference:' + refId + ':vision',
    model: 'fixture-vision-no-paid-provider',
    purpose: 'vision',
    status: 'completed',
    createdAt: media.createdAt,
    updatedAt: media.createdAt,
    sourceVersion: sourceSha,
    inputSha256: hash('attested perception input'),
    inputManifest: [
      { id: 'reference-sample-01', kind: 'image', sha256: frameSha, bytes: 12000, seconds: 2.5 },
    ],
    outputSha256: hash('unaltered provider JSON receipt'),
    result: {
      summary: 'The visible preparation panel allows three selections per stage.',
      observations: [
        {
          evidenceId: 'reference-sample-01',
          text: 'Three highlighted selection slots are visible for each preparation stage.',
          confidence: 0.97,
        },
      ],
      unknowns: ['Exact random skill coefficients are not visible.'],
    },
  };
  const goal: AgentGoal = {
    id: randomUUID(),
    projectId,
    sessionId,
    objective: '复刻所选参考的完整浏览器游戏，保留角色和可见阶段选择规则，技能数值可以随机',
    provider: 'ark',
    evidencePolicy: 'playtest',
    status: 'active',
    contractHash: hash('immutable canonical user goal'),
    maxRounds: 12,
    rounds: 1,
    noProgressRounds: 0,
    revision: 1,
    evidence: [],
    userConstraints: [
      { text: '战斗途中可见的选择阶段也要保留，不能只做战前选择。', at: media.createdAt },
    ],
    createdAt: media.createdAt,
    updatedAt: media.createdAt,
  };
  const text = JSON.stringify({
    observedFacts: [{ key: 'selectionCountPerStage', value: 3, source: 'reference-sample-01' }],
    gameDesign: { selectionCountPerStage: 3, stages: 4, totalSelections: 12 },
    modules: { mechanics: ['step', 'select'] },
    acceptance: { totalSelections: 12 },
  });
  return {
    owner: 'fixture-owner',
    token: 'fixture-never-store-token',
    projectId,
    sessionId,
    parentRunId: randomUUID(),
    engine: 'web',
    goal,
    contract: {
      path: 'docs/game-contract.json',
      text,
      sha256: hash(text),
      writeRunId: 'actual-current-goal-write-run',
    },
    selectedReferenceIds: [refId],
    references: [{ ownerId: 'fixture-owner', media }],
    perceptions: [{ ownerId: 'fixture-owner', job }],
  };
}
function view(request: Readonly<GameContractModelRequest>) {
  return JSON.parse(request.messages[1].content);
}
function approval(request: Readonly<GameContractModelRequest>): GameContractDecision {
  const snapshot = view(request),
    sources: GameContractSource[] = snapshot.availableSources;
  const constraints = sources.filter((source) => ['goal', 'constraint'].includes(source.kind));
  return {
    decision: 'approve',
    summary: '规范与实际参考观察一致，未把未见随机参数写成已观察事实。',
    contradictions: [],
    unknowns: [
      {
        question: 'Exact random coefficients remain a permitted design choice.',
        blocking: false,
        sourceRefs: constraints.slice(0, 1),
      },
    ],
    understanding: [
      ...constraints.map((source) => ({
        fact: 'Preserve the explicit requirement represented by ' + source.id,
        classification: 'constraint' as const,
        critical: true,
        sourceRefs: [source],
      })),
      ...snapshot.references.flatMap((ref: any) =>
        [...ref.analyses, ...(ref.videoAnalyses || [])].map((analysis: any) => ({
          fact: analysis.result.observations[0].text,
          classification: 'observed' as const,
          critical: true,
          sourceRefs: [analysis.sourceRef, ref.sourceRef],
        })),
      ),
    ],
    sourceRefs: sources,
  };
}
const reply = (decision: unknown) => ({
  httpStatus: 200,
  responseText: JSON.stringify({
    id: 'fixture-chat-completion',
    choices: [
      { finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(decision) } },
    ],
    usage: { total_tokens: 321 },
  }),
});

async function fixture(
  fn: (f: {
    input: GameContractReviewInput;
    store: () => Store;
    path: string;
    restart: () => Store;
  }) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-contract-review-')),
    path = join(dir, 'private.sqlite');
  let store = new Store(path);
  try {
    await fn({
      input: input(),
      store: () => store,
      path,
      restart: () => {
        store.close();
        return (store = new Store(path));
      },
    });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('independent no-tool domain review binds canonical constraints, actual JSON and matched selected vision evidence once across concurrency and restart', async () =>
  fixture(async (f) => {
    let calls = 0;
    const events: string[] = [];
    const invoke = async (request: Readonly<GameContractModelRequest>) => {
      calls++;
      assert.deepEqual(request.tools, []);
      assert.equal(request.tool_choice, 'none');
      assert.equal(request.stream, false);
      assert.equal(request.max_tokens, 8192);
      assert.equal(request.reasoning_effort, 'none');
      assert.deepEqual(request.response_format, { type: 'json_object' });
      assert.equal(
        f.store().list(requestKind, f.input.owner).length,
        1,
        'intent is durable before any model invocation',
      );
      const snapshot = view(request);
      assert.equal(snapshot.goal.objective, f.input.goal.objective);
      assert.equal(snapshot.goal.userConstraints[0].text, f.input.goal.userConstraints![0].text);
      assert.equal(snapshot.contract.json.gameDesign.totalSelections, 12);
      assert.equal(
        snapshot.references[0].analyses[0].result.observations[0].text,
        f.input.perceptions[0].job.result!.observations[0].text,
      );
      assert.equal(
        snapshot.references[0].analyses[0].backendOutputSha256,
        f.input.perceptions[0].job.outputSha256,
      );
      return reply(approval(request));
    };
    const options = {
      store: f.store(),
      invoke,
      report: (name: any) => {
        events.push(name);
        if (name === 'game_contract.review_response') {
          assert.equal(f.store().list(responseKind, f.input.owner).length, 1);
          assert.equal(
            f.store().list(resultKind, f.input.owner).length,
            0,
            'raw reply exists before any parsed result',
          );
        }
      },
    };
    const first = new GameContractReviewService(options),
      other = new GameContractReviewService(options);
    const [a, b] = await Promise.all([first.review(f.input), other.review(f.input)]);
    assert.deepEqual(a, b);
    assert.equal(a.status, 'approved', a.reason);
    assert.equal(calls, 1);
    assert.deepEqual(events, [
      'game_contract.review_request',
      'game_contract.review_response',
      'game_contract.review_result',
    ]);
    assert(!JSON.stringify(f.store().list(requestKind)).includes(f.input.token));
    assert(
      !JSON.stringify(f.store().list(requestKind)).includes('reference-analysis-run'),
      'unrelated tool/subagent execution is not a domain input',
    );
    const restarted = new GameContractReviewService({ store: f.restart(), invoke });
    const again = await restarted.review({
      ...f.input,
      contract: { ...f.input.contract, writeRunId: 'new-write-witness-for-identical-bytes' },
    });
    assert.deepEqual(again, a);
    assert.equal(calls, 1);
  }));

for (const verdict of ['approved', 'rejected'] as const)
  test(`a real first model plan added after review preserves the original ${verdict} verdict and immutable receipts without a paid replay`, async () =>
    fixture(async (f) => {
      let now = Date.now();
      const workflows = new WorkflowService(f.store(), () => now);
      f.input.goal = workflows.create(
        f.input.owner,
        f.input.sessionId,
        f.input.projectId,
        f.input.goal.objective,
        'ark',
        { evidencePolicy: 'playtest' },
      );
      let calls = 0;
      const invoke = async (request: Readonly<GameContractModelRequest>) => {
        calls++;
        return reply(verdict === 'approved' ? approval(request) : rejection(request));
      };
      const service = new GameContractReviewService({ store: f.store(), invoke });
      const first = await service.review(f.input);
      assert.equal(first.status, verdict);
      const originals = [requestKind, responseKind, resultKind].map((kind) => f.store().list(kind));
      now = Date.now() + 1000;
      workflows.plan(f.input.owner, f.input.sessionId, f.input.projectId, {
        objective: f.input.goal.objective,
        steps: [
          {
            id: 'observe',
            text: '核对参考与接口后制作',
            acceptance: '实际交付后另行试玩验收',
            status: 'pending',
          },
        ],
      });
      f.input.goal = workflows.begin(f.input.owner, f.input.goal.id, 'next-main-fixture');
      assert.equal(f.input.goal.acceptanceAnchors!.length, 1);
      const reused = await service.review(f.input);
      assert.deepEqual(reused.decision, first.decision);
      assert.equal(reused.status, verdict);
      assert.equal(reused.reviewId, first.reviewId);
      assert.equal(reused.unreviewedAdvisoryPlan?.outlineSha256, f.input.goal.outlineHash);
      assert.notEqual(
        reused.unreviewedAdvisoryPlan?.reviewedInputSha256,
        reused.unreviewedAdvisoryPlan?.currentInputSha256,
      );
      assert.equal(calls, 1);
      assert.deepEqual(
        [requestKind, responseKind, resultKind].map((kind) => f.store().list(kind)),
        originals,
      );
      assert.deepEqual(
        await new GameContractReviewService({ store: f.restart(), invoke }).review(f.input),
        reused,
      );
      Object.assign(f.input.references[0].media, { width: 540, height: 1168 });
      const metadataUpgrade = await new GameContractReviewService({ store: f.store(), invoke }).review(f.input);
      assert.equal(metadataUpgrade.status, verdict);
      assert.deepEqual(metadataUpgrade.decision, first.decision);
      assert(metadataUpgrade.unreviewedReferenceMetadata);
      assert.equal(metadataUpgrade.unreviewedAdvisoryPlan?.outlineSha256, f.input.goal.outlineHash);
      assert.deepEqual(
        [requestKind, responseKind, resultKind].map(kind => f.store().list(kind)), originals,
      );
      assert.equal(calls, 1);
    }));

function lateOutline(f: { input: GameContractReviewInput; store: () => Store }, change: string) {
  const body = {
    id: f.input.goal.id,
    goalId: change === 'foreign-goal' ? 'other-goal' : f.input.goal.id,
    objective: f.input.goal.objective,
    anchors: [{ id: 'verify', text: '核对实际交付', acceptance: '真实运行和来源一致' }],
    provenance: change === 'approved-plan' ? 'approved-plan' : 'initial-model-plan',
    at: new Date(change === 'older-outline' ? 0 : Date.now() + 1000).toISOString(),
  };
  const outline = { ...body, sha256: hash(JSON.stringify(body)) };
  f.store().put(
    'goal-outline',
    change === 'foreign-owner' ? 'other-owner' : f.input.owner,
    outline,
  );
  f.input.goal = {
    ...f.input.goal,
    outlineHash: outline.sha256,
    acceptanceAnchors: outline.anchors,
  };
  if (change === 'missing-outline-hash') f.input.goal.outlineHash = undefined;
  if (change === 'tampered-outline')
    f.store().put('goal-outline', f.input.owner, { ...outline, objective: 'changed' });
  if (change === 'different-anchors')
    f.input.goal.acceptanceAnchors = [{ ...outline.anchors[0], acceptance: 'different' }];
  if (change === 'different-objective') f.input.goal.objective += ' changed';
  if (change === 'different-constraints') f.input.goal.userConstraints = [];
}

for (const change of [
  'approved-plan',
  'foreign-goal',
  'foreign-owner',
  'older-outline',
  'missing-outline-hash',
  'tampered-outline',
  'different-anchors',
  'different-objective',
  'different-constraints',
])
  test(`late-plan reconciliation refuses ${change} and does not repeat the original model call`, async () =>
    fixture(async (f) => {
      let calls = 0;
      const service = new GameContractReviewService({
        store: f.store(),
        invoke: async (request) => {
          calls++;
          return reply(approval(request));
        },
      });
      await service.review(f.input);
      lateOutline(f, change);
      const result = await service.review(f.input);
      assert.equal(result.status, 'invalid');
      assert.equal(result.failureType, 'snapshot');
      assert.equal(result.unreviewedAdvisoryPlan, undefined);
      assert.equal(calls, 1);
    }));

test('a late advisory plan cannot revive an unknown paid attempt or replay it', async () =>
  fixture(async (f) => {
    let calls = 0;
    const service = new GameContractReviewService({
      store: f.store(),
      invoke: async () => {
        calls++;
        throw Error('fixture transport outcome unknown');
      },
    });
    assert.equal((await service.review(f.input)).status, 'unknown');
    lateOutline(f, 'initial-model-plan');
    const result = await service.review(f.input);
    assert.equal(result.status, 'invalid');
    assert.equal(result.failureType, 'snapshot');
    assert.equal(result.unreviewedAdvisoryPlan, undefined);
    assert.equal(calls, 1);
    assert.equal(f.store().list(requestKind).length, 1);
  }));

test('contradictory contract is rejected without rewriting user data; only a new actual file SHA receives a new independent review', async () =>
  fixture(async (f) => {
    const bad = JSON.parse(f.input.contract.text);
    bad.gameDesign.selectionCountPerStage = 1;
    bad.gameDesign.totalSelections = 4;
    bad.acceptance.totalSelections = 4;
    f.input.contract.text = JSON.stringify(bad);
    f.input.contract.sha256 = hash(f.input.contract.text);
    const original = structuredClone(f.input);
    let calls = 0;
    const service = new GameContractReviewService({
      store: f.store(),
      invoke: async (request) => {
        calls++;
        const snapshot = view(request),
          decision = approval(request);
        const count = snapshot.contract.json.observedFacts[0].value;
        if (count !== snapshot.contract.json.gameDesign.selectionCountPerStage) {
          decision.decision = 'reject';
          decision.summary = '开发规则与合同自身记录的参考观察不一致。';
          decision.contradictions = [
            {
              contractPaths: [
                '/observedFacts/0/value',
                '/gameDesign/selectionCountPerStage',
                '/acceptance/totalSelections',
              ],
              claim:
                'The design/acceptance replaces the observed per-stage selection count with a smaller total.',
              conflict: `Observed ${count} per stage, proposed ${snapshot.contract.json.gameDesign.selectionCountPerStage}; the phase requirement must be corrected by the main Agent.`,
              sourceRefs: snapshot.availableSources.filter((s: GameContractSource) =>
                ['contract', 'vision', 'goal'].includes(s.kind),
              ),
            },
          ];
        }
        return reply(decision);
      },
    });
    const rejected = await service.review(f.input);
    assert.equal(rejected.status, 'rejected');
    assert(
      rejected.decision!.contradictions[0].contractPaths.includes('/acceptance/totalSelections'),
    );
    assert.deepEqual(f.input, original, 'a reviewer cannot amend the Goal or contract itself');
    assert.equal((await service.review(f.input)).reviewId, rejected.reviewId);
    assert.equal(calls, 1);
    bad.gameDesign.selectionCountPerStage = 3;
    bad.gameDesign.totalSelections = 12;
    bad.acceptance.totalSelections = 12;
    f.input.contract.text = JSON.stringify(bad);
    f.input.contract.sha256 = hash(f.input.contract.text);
    const repaired = await service.review(f.input);
    assert.equal(repaired.status, 'approved', repaired.reason);
    assert.equal(calls, 2);
    assert.notEqual(repaired.reviewId, rejected.reviewId);
    assert.equal(f.store().list(requestKind).length, 2);
  }));

for (const [label, mutate] of [
  [
    'foreign owner reference',
    (i: GameContractReviewInput) => {
      i.references[0].ownerId = 'other-owner';
    },
  ],
  [
    'foreign owner perception',
    (i: GameContractReviewInput) => {
      i.perceptions[0].ownerId = 'other-owner';
    },
  ],
  [
    'foreign project',
    (i: GameContractReviewInput) => {
      i.perceptions[0].job.projectId = randomUUID();
    },
  ],
  [
    'wrong source version',
    (i: GameContractReviewInput) => {
      i.perceptions[0].job.sourceVersion = hash('different source');
    },
  ],
  [
    'unselected analysis',
    (i: GameContractReviewInput) => {
      i.references[0].media.analyses = [
        { purpose: 'vision', status: 'completed', jobId: randomUUID() },
      ];
    },
  ],
  [
    'incomplete vision',
    (i: GameContractReviewInput) => {
      i.perceptions[0].job.status = 'unknown';
    },
  ],
  [
    'audio is not vision',
    (i: GameContractReviewInput) => {
      i.perceptions[0].job.purpose = 'audio';
    },
  ],
  [
    'wrong actual frame hash',
    (i: GameContractReviewInput) => {
      i.perceptions[0].job.inputManifest[0].sha256 = hash('other frame');
    },
  ],
  [
    'missing frame evidence',
    (i: GameContractReviewInput) => {
      i.perceptions[0].job.result!.observations[0].evidenceId = 'invented-evidence';
    },
  ],
] as const)
  test(
    'unverified critical reference cannot authorize dispatch or consume a review: ' + label,
    async () =>
      fixture(async (f) => {
        mutate(f.input);
        let calls = 0;
        const service = new GameContractReviewService({
          store: f.store(),
          invoke: async (request) => {
            calls++;
            return reply(approval(request));
          },
        });
        const outcome = await service.review(f.input);
        assert.equal(outcome.status, 'unknown');
        assert.equal(outcome.failureType, 'evidence');
        assert.equal(outcome.contractRevisionRequired, false);
        assert.match(outcome.reason, /缺少/u);
        assert.equal(calls, 0);
        assert.equal(f.store().list(requestKind).length, 0);
      }),
  );

for (const [label, mutate] of [
  [
    'approve with contradiction',
    (d: GameContractDecision) => {
      d.contradictions = [
        {
          contractPaths: ['/gameDesign'],
          claim: 'conflicting design',
          conflict: 'conflicting observed fact',
          sourceRefs: d.sourceRefs,
        },
      ];
    },
  ],
  [
    'approve with critical unknown',
    (d: GameContractDecision) => {
      d.unknowns[0].blocking = true;
    },
  ],
  [
    'critical inference',
    (d: GameContractDecision) => {
      d.understanding.push({
        fact: 'Unobserved core mechanic',
        classification: 'inference',
        critical: true,
        sourceRefs: d.sourceRefs,
      });
    },
  ],
  [
    'no actual vision understanding',
    (d: GameContractDecision) => {
      d.understanding = d.understanding.filter((u) => u.classification !== 'observed');
    },
  ],
  [
    'observation based only on contract prose',
    (d: GameContractDecision) => {
      d.understanding.find((u) => u.classification === 'observed')!.sourceRefs =
        d.sourceRefs.filter((s) => s.kind === 'contract');
    },
  ],
  [
    'critical constraint based only on contract prose',
    (d: GameContractDecision) => {
      d.understanding.push({
        fact: 'A critical implementation detail has no source in the user request.',
        classification: 'constraint',
        critical: true,
        sourceRefs: d.sourceRefs.filter((source) => source.kind === 'contract'),
      });
    },
  ],
  [
    'noncritical constraint based on observed pixels',
    (d: GameContractDecision) => {
      d.understanding.push({
        fact: 'An observation was mislabeled as a user requirement.',
        classification: 'constraint',
        critical: false,
        sourceRefs: d.sourceRefs.filter((source) => source.kind === 'frame'),
      });
    },
  ],
  [
    'fabricated source hash',
    (d: GameContractDecision) => {
      d.sourceRefs[0].sha256 = 'f'.repeat(64);
    },
  ],
  [
    'unknown fields',
    (d: GameContractDecision) => {
      (d as any).execute = 'delegate children immediately';
    },
  ],
  [
    'tool markup',
    (d: GameContractDecision) => {
      d.summary = '<｜DSML｜invoke name="delegate">';
    },
  ],
] as const)
  test(
    'strict domain protocol rejects invalid approval and preserves original reply without a paid retry: ' +
      label,
    async () =>
      fixture(async (f) => {
        let calls = 0,
          original = '';
        const invoke = async (request: Readonly<GameContractModelRequest>) => {
          calls++;
          const d = approval(request);
          mutate(d);
          const r = reply(d);
          original = r.responseText;
          return r;
        };
        const first = await new GameContractReviewService({ store: f.store(), invoke }).review(
          f.input,
        );
        assert.equal(first.status, 'invalid', first.reason);
        const raw = f
          .store()
          .list<{ responseText: string; responseSha256: string }>(responseKind)[0];
        assert.equal(raw.responseText, original);
        assert.equal(raw.responseSha256, hash(original));
        assert.equal(
          (await new GameContractReviewService({ store: f.restart(), invoke }).review(f.input))
            .status,
          'invalid',
        );
        assert.equal(calls, 1);
      }),
  );

test('unknown invocation and malformed raw HTTP JSON remain durable and never replay after restart', async () =>
  fixture(async (f) => {
    let calls = 0;
    const invoke = async () => {
      calls++;
      throw Error('lost return after potential provider submission');
    };
    const unknown = await new GameContractReviewService({ store: f.store(), invoke }).review(
      f.input,
    );
    assert.equal(unknown.status, 'unknown');
    assert.equal(
      (await new GameContractReviewService({ store: f.restart(), invoke }).review(f.input)).status,
      'unknown',
    );
    assert.equal(calls, 1);
    assert.equal(f.store().list(responseKind).length, 0);
    f.input.contract.text += '\n';
    f.input.contract.sha256 = hash(f.input.contract.text);
    const broken = '{unparsed-original-response-CANARY';
    const malformed = new GameContractReviewService({
      store: f.store(),
      invoke: async () => {
        calls++;
        return { httpStatus: 200, responseText: broken };
      },
    });
    assert.equal((await malformed.review(f.input)).status, 'invalid');
    assert.equal(f.store().list<{ responseText: string }>(responseKind)[0].responseText, broken);
    assert.equal((await malformed.review(f.input)).status, 'invalid');
    assert.equal(calls, 2);
  }));

test('durable claims with no result cannot be replayed and all request/reply/result records reject update and delete', async () =>
  fixture(async (f) => {
    let calls = 0;
    const service = new GameContractReviewService({
      store: f.store(),
      invoke: async (request) => {
        calls++;
        return reply(approval(request));
      },
    });
    const result = await service.review(f.input);
    assert.equal(result.status, 'approved');
    for (const kind of [requestKind, responseKind, resultKind]) {
      assert.throws(
        () => f.store().db.prepare('UPDATE records SET data=data WHERE kind=?').run(kind),
        /immutable/,
      );
      assert.throws(
        () => f.store().db.prepare('DELETE FROM records WHERE kind=?').run(kind),
        /immutable/,
      );
    }
    // Model-independent crash fixture: retain the original immutable request but no reply/result.
    f.store().db.exec('DROP TRIGGER immutable_game_contract_review_delete');
    f.store().remove(responseKind, result.reviewId!, f.input.owner);
    f.store().remove(resultKind, result.reviewId!, f.input.owner);
    const restarted = new GameContractReviewService({
      store: f.restart(),
      invoke: async () => {
        calls++;
        throw Error('must never retry');
      },
    });
    assert.equal((await restarted.review(f.input)).status, 'unknown');
    assert.equal(calls, 1);
  }));

test('authenticated default HTTP gateway waits only on known-not-started receipts and keeps the same no-tool request', async () =>
  fixture(async (f) => {
    const requests: GameContractModelRequest[] = [];
    const server = createServer(async (req, res) => {
      assert.equal(req.url, '/api/v1/chat/completions');
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.authorization, 'Bearer ' + f.input.token);
      assert.equal(req.headers['x-lightmao-trace-id'], f.input.parentRunId);
      assert.equal(req.headers['x-lightmao-session-id'], f.input.sessionId);
      assert.equal(req.headers['x-lightmao-agent-role'], 'review');
      let body = '';
      for await (const part of req) body += part;
      const request = JSON.parse(body) as GameContractModelRequest;
      requests.push(request);
      res.setHeader('content-type', 'application/json');
      if (requests.length <= 2)
        res.writeHead(429).end(
          JSON.stringify({
            code: 'MODEL_CAPACITY_WAIT',
            submission: 'not_started',
            retryAfterMs: 1,
          }),
        );
      else res.end(reply(approval(request)).responseText);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const backend = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const service = new GameContractReviewService({ store: f.store(), backend });
      const result = await service.review(f.input);
      assert.equal(result.status, 'approved', result.reason);
      assert.equal(requests.length, 3);
      assert.equal(new Set(requests.map((r) => JSON.stringify(r))).size, 1);
      assert.equal((await service.review(f.input)).status, 'approved');
      assert.equal(requests.length, 3);
      assert.equal(f.store().list(responseKind).length, 1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  }));

test('a noncritical contract-only note stays out of user understanding and cannot replace required coverage', async () =>
  fixture(async (f) => {
    let calls = 0;
    const fact = 'Play the selected audio cues and offer a restart button on the result screen.';
    const service = new GameContractReviewService({
      store: f.store(),
      invoke: async (request) => {
        calls++;
        const decision = approval(request);
        decision.understanding.push({
          fact,
          classification: 'constraint',
          critical: false,
          sourceRefs: decision.sourceRefs.filter((source) => source.kind === 'contract'),
        });
        if (calls > 1)
          decision.understanding = decision.understanding.filter(
            (item) => !item.sourceRefs.some((source) => source.kind === 'goal'),
          );
        return reply(decision);
      },
    });
    const accepted = await service.review(f.input);
    assert.equal(accepted.status, 'approved');
    assert.equal(
      accepted.decision?.understanding.some((item) => item.fact === fact),
      false,
    );
    assert.ok(
      accepted.normalizationNotes?.some(
        (note) =>
          note.code === 'CONTRACT_ONLY_UNDERSTANDING_OMITTED' && note.before?.includes(fact),
      ),
    );
    assert.ok(
      f.store().list<{ responseText: string }>(responseKind)[0].responseText.includes(fact),
    );
    assert.equal((await service.review(f.input)).status, 'approved');
    assert.equal(calls, 1);

    const nextText = f.input.contract.text + '\n';
    const incomplete = await service.review({
      ...f.input,
      contract: { ...f.input.contract, text: nextText, sha256: hash(nextText) },
    });
    assert.equal(incomplete.status, 'invalid');
    assert.equal(calls, 2);
  }));

test('an upstream HTTP429 is persisted as an invalid outcome without gateway resubmission', async () =>
  fixture(async (f) => {
    let calls = 0;
    const original = JSON.stringify({ error: 'upstream rate limit', upstreamStatus: 429 });
    const service = new GameContractReviewService({
      store: f.store(),
      backend: 'http://127.0.0.1:1',
      fetch: (async () => {
        calls++;
        return new Response(original, { status: 429 });
      }) as typeof fetch,
    });
    const result = await service.review(f.input);
    assert.equal(result.status, 'invalid');
    assert.equal(calls, 1);
    assert.equal(f.store().list<{ responseText: string }>(responseKind)[0].responseText, original);
    assert.equal((await service.review(f.input)).status, 'invalid');
    assert.equal(calls, 1);
  }));

test('new vision evidence requires its own review while metadata-only witness changes reuse the original result', async () =>
  fixture(async (f) => {
    let calls = 0;
    const service = new GameContractReviewService({
      store: f.store(),
      invoke: async (request) => {
        calls++;
        return reply(approval(request));
      },
    });
    const first = await service.review(f.input);
    assert.equal(first.status, 'approved');
    const changed = structuredClone(f.input);
    changed.perceptions[0].job.result!.observations.push({
      evidenceId: 'reference-sample-01',
      text: 'A second observable UI phase is now described from the same actual sample.',
      confidence: 0.95,
    });
    changed.perceptions[0].job.outputSha256 = hash('new raw visual evidence');
    const second = await service.review(changed);
    assert.equal(second.status, 'approved');
    assert.notEqual(first.evidenceSha256, second.evidenceSha256);
    assert.notEqual(first.reviewId, second.reviewId);
    assert.equal(calls, 2);
    changed.contract.writeRunId = 'another-attested-write-with-identical-file-bytes';
    assert.equal((await service.review(changed)).reviewId, second.reviewId);
    assert.equal(calls, 2);
  }));

test('a changed user constraint cannot borrow an unchanged Goal hash to approve or trigger another paid request', async () =>
  fixture(async (f) => {
    let calls = 0;
    const service = new GameContractReviewService({
      store: f.store(),
      invoke: async (request) => {
        calls++;
        return reply(approval(request));
      },
    });
    assert.equal((await service.review(f.input)).status, 'approved');
    f.input.goal.userConstraints![0].text =
      'Different normative constraint with an illegally unchanged contract hash.';
    const changed = await service.review(f.input);
    assert.equal(changed.status, 'invalid');
    assert.equal(calls, 1);
  }));

test('a received original response can finish local parsing after a crash without another model request', async () =>
  fixture(async (f) => {
    let calls = 0;
    const invoke = async (request: Readonly<GameContractModelRequest>) => {
      calls++;
      return reply(approval(request));
    };
    const first = await new GameContractReviewService({ store: f.store(), invoke }).review(f.input);
    f.store().db.exec('DROP TRIGGER immutable_game_contract_review_delete');
    f.store().remove(resultKind, first.reviewId!, f.input.owner);
    const rehydrated = await new GameContractReviewService({ store: f.restart(), invoke }).review(
      f.input,
    );
    assert.deepEqual(rehydrated, first);
    assert.equal(calls, 1);
  }));

test('tampered original response fails its immutable record hash and cannot reuse a cached approval', async () =>
  fixture(async (f) => {
    let calls = 0;
    const invoke = async (request: Readonly<GameContractModelRequest>) => {
      calls++;
      return reply(approval(request));
    };
    const first = await new GameContractReviewService({ store: f.store(), invoke }).review(f.input);
    const row = f
      .store()
      .get<Record<string, unknown> & { id: string }>(responseKind, first.reviewId!, f.input.owner)!;
    f.store().db.exec('DROP TRIGGER immutable_game_contract_review_update');
    f.store().put(responseKind, f.input.owner, {
      ...row,
      responseText: reply({ decision: 'approve' }).responseText,
    });
    await assert.rejects(
      new GameContractReviewService({ store: f.restart(), invoke }).review(f.input),
      /hash/u,
    );
    assert.equal(calls, 1);
  }));

test('wire envelope null tool fields mean no tool call; actual calls are rejected even with stop finish_reason', async () =>
  fixture(async (f) => {
    let calls = 0;
    const service = new GameContractReviewService({
      store: f.store(),
      invoke: async (request) => {
        calls++;
        const body = JSON.parse(reply(approval(request)).responseText);
        body.choices[0].message.tool_calls =
          calls === 1
            ? null
            : [
                {
                  id: 'forbidden',
                  type: 'function',
                  function: { name: 'delegate_subagent', arguments: '{}' },
                },
              ];
        body.choices[0].message.function_call = null;
        return { httpStatus: 200, responseText: JSON.stringify(body) };
      },
    });
    assert.equal((await service.review(f.input)).status, 'approved');
    f.input.contract.text += '\n';
    f.input.contract.sha256 = hash(f.input.contract.text);
    assert.equal((await service.review(f.input)).status, 'invalid');
    assert.equal(calls, 2);
  }));

function mapSourceRefs(decision: any, map: (source: GameContractSource) => unknown) {
  if (decision.sourceRefs) decision.sourceRefs = decision.sourceRefs.map(map);
  for (const name of ['contradictions', 'unknowns', 'understanding'])
    for (const row of decision[name]) row.sourceRefs = row.sourceRefs.map(map);
  return decision;
}
function rejection(request: Readonly<GameContractModelRequest>): any {
  const decision: any = approval(request);
  decision.decision = 'reject';
  decision.summary = 'Observed per-stage selection requirement conflicts with the proposed design.';
  decision.contradictions = [
    {
      contractPaths: ['/gameDesign/selectionCountPerStage'],
      claim: 'The design changes an observed selection rule.',
      conflict:
        'Keep the visible stage requirement rather than replacing it with a different count.',
      sourceRefs: decision.sourceRefs.filter((s: GameContractSource) =>
        ['contract', 'vision', 'goal'].includes(s.kind),
      ),
    },
  ];
  return decision;
}

test('exact compact kind/id and unique registry keys restore only trusted SHA values without weakening approval coverage', async () =>
  fixture(async (f) => {
    const service = new GameContractReviewService({
      store: f.store(),
      invoke: async (request) => {
        const registry = view(request).sourceRegistry;
        assert(registry.every((row: any) => row.key && /^[a-f0-9]{64}$/.test(row.sha256)));
        const d = mapSourceRefs(approval(request), (source) =>
          source.kind === 'goal'
            ? registry.find((r: any) => r.kind === source.kind && r.id === source.id).key
            : { kind: source.kind, id: source.id },
        );
        return reply(d);
      },
    });
    const result = await service.review(f.input);
    assert.equal(result.status, 'approved', result.reason);
    assert.equal(result.parserVersion, GAME_CONTRACT_PARSER_VERSION);
    assert(result.normalizationNotes!.some((note) => note.code === 'SOURCE_REGISTRY_RESOLVED'));
    assert(result.normalizationNotes!.some((note) => note.code === 'SOURCE_SHA_RESTORED'));
    assert(result.decision!.sourceRefs.every((source) => /^[a-f0-9]{64}$/.test(source.sha256)));
    assert.equal(result.contractRevisionRequired, false);
  }));

test('a complete reject can mechanically union missing top-level refs and normalize view prefixes while retaining valid diagnostic paths', async () =>
  fixture(async (f) => {
    const original = f.input.contract.text;
    const service = new GameContractReviewService({
      store: f.store(),
      invoke: async (request) => {
        const decision = mapSourceRefs(rejection(request), ({ kind, id }) => ({ kind, id }));
        delete decision.sourceRefs;
        decision.contradictions[0].contractPaths = [
          '/json/gameDesign/...',
          '/json/gameDesign/selectionCountPerStage',
          '/contract/json/acceptance/totalSelections',
        ];
        return reply(decision);
      },
    });
    const result = await service.review(f.input);
    assert.equal(result.status, 'rejected', result.reason);
    assert.equal(result.contractRevisionRequired, true);
    assert.deepEqual(result.decision!.contradictions[0].contractPaths, [
      '/gameDesign/selectionCountPerStage',
      '/acceptance/totalSelections',
    ]);
    for (const code of [
      'TOP_LEVEL_SOURCES_DERIVED',
      'SOURCE_SHA_RESTORED',
      'CONTRACT_POINTER_PREFIX_REMOVED',
      'CONTRACT_POINTER_OMITTED',
    ])
      assert(
        result.normalizationNotes!.some((note) => note.code === code),
        code,
      );
    assert(result.normalizationNotes!.some((note) => note.before === '/json/gameDesign/...'));
    assert.equal(
      f.input.contract.text,
      original,
      'normalization changes only the diagnostic presentation',
    );
    const raw = f.store().list<{ responseText: string }>(responseKind)[0].responseText;
    assert(raw.includes('/json/gameDesign/...'));
    assert(!JSON.parse(JSON.parse(raw).choices[0].message.content).sourceRefs);
  }));

for (const problem of [
  'missing-approve-top',
  'all-invalid-paths',
  'explicit-wrong-sha',
  'registry-wrong-sha',
  'unknown-registry',
  'unknown-id',
] as const)
  test(
    'compact protocol cannot turn an unverified reply into contract instructions: ' + problem,
    async () =>
      fixture(async (f) => {
        let calls = 0;
        const service = new GameContractReviewService({
          store: f.store(),
          invoke: async (request) => {
            calls++;
            const d: any =
              problem === 'missing-approve-top' ? approval(request) : rejection(request);
            if (problem === 'missing-approve-top') delete d.sourceRefs;
            if (problem === 'all-invalid-paths')
              d.contradictions[0].contractPaths = ['/json/gameDesign/...', '/json/missingField'];
            if (problem === 'explicit-wrong-sha')
              d.contradictions[0].sourceRefs[0] = {
                ...d.contradictions[0].sourceRefs[0],
                sha256: '0'.repeat(64),
              };
            if (problem === 'registry-wrong-sha')
              d.contradictions[0].sourceRefs[0] = { key: 's1', sha256: '0'.repeat(64) };
            if (problem === 'unknown-registry') d.contradictions[0].sourceRefs[0] = 's9999';
            if (problem === 'unknown-id')
              d.contradictions[0].sourceRefs[0] = {
                kind: 'vision',
                id: 'unselected-or-invented-job',
              };
            return reply(d);
          },
        });
        const result = await service.review(f.input);
        assert.equal(result.status, 'invalid');
        assert.equal(result.contractRevisionRequired, false);
        assert.equal(result.decision, undefined);
        assert.match(result.reason, /校核过程失败/u);
        assert.match(result.reason, /不能据此改写开发合同/u);
        assert(
          !result.reason.includes('sourceRefs'),
          'raw parser field names must not masquerade as game contract defects',
        );
        assert.equal((await service.review(f.input)).status, 'invalid');
        assert.equal(calls, 1);
      }),
  );

test('an omitted SHA on a genuinely ambiguous kind/id is rejected rather than guessed from another source', async () =>
  fixture(async (f) => {
    let request!: Readonly<GameContractModelRequest>;
    await new GameContractReviewService({
      store: f.store(),
      invoke: async (r) => {
        request = r;
        return reply(approval(r));
      },
    }).review(f.input);
    const snapshot = view(request);
    snapshot.availableSources.push({ ...snapshot.availableSources[0], sha256: '0'.repeat(64) });
    const d: any = rejection(request);
    d.sourceRefs[0] = {
      kind: snapshot.availableSources[0].kind,
      id: snapshot.availableSources[0].id,
    };
    assert.throws(
      () => parseGameContractReviewReply(reply(d), snapshot),
      (error) =>
        error instanceof GameContractProtocolError && error.code === 'SOURCE_UNKNOWN_OR_AMBIGUOUS',
    );
  }));

for (const content of ['complete-json', 'truncated-json'] as const)
  test(
    'finish_reason length remains a process failure even with useful text or parseable JSON: ' +
      content,
    async () =>
      fixture(async (f) => {
        let calls = 0;
        const service = new GameContractReviewService({
          store: f.store(),
          invoke: async (request) => {
            calls++;
            const wire = JSON.parse(reply(rejection(request)).responseText);
            wire.choices[0].finish_reason = 'length';
            if (content === 'truncated-json')
              wire.choices[0].message.content = wire.choices[0].message.content.slice(0, -12);
            return { httpStatus: 200, responseText: JSON.stringify(wire) };
          },
        });
        const result = await service.review(f.input);
        assert.equal(result.status, 'invalid');
        assert.equal(result.decision, undefined);
        assert.equal(result.contractRevisionRequired, false);
        assert.match(result.reason, /校核过程失败/u);
        const row = f.store().list<{ diagnostic: { code: string } }>(resultKind)[0];
        assert.equal(row.diagnostic.code, 'TRUNCATED_OUTPUT');
        assert.equal((await service.review(f.input)).status, 'invalid');
        assert.equal(calls, 1);
      }),
  );

const canonicalRecord = (value: any): string =>
  Array.isArray(value)
    ? '[' + value.map(canonicalRecord).join(',') + ']'
    : value && typeof value === 'object'
      ? '{' +
        Object.keys(value)
          .filter((key) => value[key] !== undefined)
          .sort()
          .map((key) => JSON.stringify(key) + ':' + canonicalRecord(value[key]))
          .join(',') +
        '}'
      : JSON.stringify(value);
function record(body: any) {
  const { sha256: _, ...fields } = body;
  return { ...fields, sha256: hash(canonicalRecord(fields)) };
}

test('legacy immutable invalid output is reparsed locally into an immutable derived rejection, with no original mutation or new invocation', async () =>
  fixture(async (f) => {
    await new GameContractReviewService({
      store: f.store(),
      invoke: async (request) => reply(approval(request)),
    }).review(f.input);
    const request: any = f.store().list(requestKind)[0];
    request.request.max_tokens = 4096;
    request.request.messages[1].content = canonicalRecord(request.snapshot);
    const oldRequest = record(request);
    const rawDecision: any = rejection(oldRequest.request);
    delete rawDecision.sourceRefs;
    rawDecision.contradictions[0].contractPaths = [
      '/json/gameDesign/...',
      '/json/gameDesign/selectionCountPerStage',
    ];
    const raw = reply(rawDecision);
    const oldResponse = record({
      id: oldRequest.id,
      requestSha256: oldRequest.sha256,
      ...raw,
      responseSha256: hash(raw.responseText),
      receivedAt: new Date().toISOString(),
    });
    const oldResult = record({
      id: oldRequest.id,
      requestSha256: oldRequest.sha256,
      outcome: {
        status: 'invalid',
        goalId: f.input.goal.id,
        goalContractHash: f.input.goal.contractHash,
        contractSha256: f.input.contract.sha256,
        reviewId: oldRequest.id,
        evidenceSha256: oldRequest.evidenceSha256,
        requestSha256: oldRequest.sha256,
        responseSha256: oldResponse.responseSha256,
        reason: 'Legacy parser rejected missing sourceRefs.',
      },
      createdAt: new Date().toISOString(),
    });
    const path = f.path + '-legacy';
    let legacy = new Store(path),
      calls = 0;
    try {
      legacy.put(requestKind, f.input.owner, oldRequest);
      legacy.put(responseKind, f.input.owner, oldResponse);
      legacy.put(resultKind, f.input.owner, oldResult);
      const original = JSON.stringify([oldRequest, oldResponse, oldResult]);
      const invoke = async () => {
        calls++;
        throw Error('must never resubmit a paid legacy request');
      };
      const service = new GameContractReviewService({ store: legacy, invoke });
      const derived = await service.review(f.input);
      assert.equal(derived.status, 'rejected', derived.reason);
      assert(derived.derivationId);
      assert.equal(derived.parserVersion, GAME_CONTRACT_PARSER_VERSION);
      assert.equal(derived.contractRevisionRequired, true);
      assert.equal(calls, 0);
      assert.equal(legacy.list('game-contract-review-parsed').length, 1);
      assert.equal(
        JSON.stringify([
          legacy.get(requestKind, oldRequest.id, f.input.owner),
          legacy.get(responseKind, oldRequest.id, f.input.owner),
          legacy.get(resultKind, oldRequest.id, f.input.owner),
        ]),
        original,
      );
      assert.equal(
        legacy.get<any>(resultKind, oldRequest.id, f.input.owner).outcome.status,
        'invalid',
        'historical invalid verdict remains unchanged',
      );
      const row = legacy.list<any>('game-contract-review-parsed')[0];
      assert.equal(row.originalResultSha256, oldResult.sha256);
      assert.equal(row.requestSha256, oldRequest.sha256);
      assert.equal(row.responseSha256, oldResponse.responseSha256);
      for (const statement of [
        "UPDATE records SET data=data WHERE kind='game-contract-review-parsed'",
        "DELETE FROM records WHERE kind='game-contract-review-parsed'",
      ])
        assert.throws(() => legacy.db.exec(statement), /immutable/u);
      assert.deepEqual(service.reparseStored(f.input.owner, oldRequest.id), derived);
      await assert.rejects(
        Promise.resolve().then(() => service.reparseStored('different-owner', oldRequest.id)),
        /owner/u,
      );
      legacy.close();
      legacy = new Store(path);
      assert.deepEqual(
        await new GameContractReviewService({ store: legacy, invoke }).review(f.input),
        derived,
      );
      assert.equal(legacy.list('game-contract-review-parsed').length, 1);
      assert.equal(calls, 0);
    } finally {
      legacy.close();
    }
  }));

test('unknown with no original response cannot be locally invented or trigger another request after parser upgrade', async () =>
  fixture(async (f) => {
    let calls = 0;
    const service = new GameContractReviewService({
      store: f.store(),
      invoke: async () => {
        calls++;
        throw Error('lost original response');
      },
    });
    const unknown = await service.review(f.input);
    const replay = service.reparseStored(f.input.owner, unknown.reviewId!);
    assert.equal(replay.status, 'unknown');
    assert.equal(replay.decision, undefined);
    assert.equal(replay.contractRevisionRequired, false);
    assert.equal(calls, 1);
    assert.equal(f.store().list('game-contract-review-parsed').length, 0);
  }));

for (const critical of [false, true])
  test(
    'reject keeps genuine contradictions without promoting an unsupported metadata understanding: critical=' +
      critical,
    async () =>
      fixture(async (f) => {
        const metadata = 'Container metadata is a nonvisual statement, not an observed game rule.';
        const service = new GameContractReviewService({
          store: f.store(),
          invoke: async (request) => {
            const d: any = rejection(request);
            d.understanding.push({
              fact: metadata,
              classification: 'observed',
              critical,
              sourceRefs: d.sourceRefs.filter((source: GameContractSource) =>
                ['reference', 'contract'].includes(source.kind),
              ),
            });
            return reply(d);
          },
        });
        const result = await service.review(f.input);
        if (critical) {
          assert.equal(result.status, 'invalid');
          assert.equal(result.contractRevisionRequired, false);
          assert.equal(result.decision, undefined);
        } else {
          assert.equal(result.status, 'rejected');
          assert.equal(result.decision!.contradictions.length, 1);
          assert(!result.decision!.understanding.some((row) => row.fact === metadata));
          assert(
            result.normalizationNotes!.some(
              (note) => note.code === 'UNDERSTANDING_OMITTED' && note.before!.includes(metadata),
            ),
          );
          assert(
            f
              .store()
              .list<{ responseText: string }>(responseKind)[0]
              .responseText.includes(metadata),
          );
        }
      }),
  );

async function legacyTruncation(
  f: { input: GameContractReviewInput; store: () => Store; path: string },
  options: {
    maxTokens?: 4096 | 8192;
    hasResponse?: boolean;
    httpStatus?: number;
    finish?: string;
    brokenEnvelope?: boolean;
  } = {},
) {
  await new GameContractReviewService({
    store: f.store(),
    invoke: async (request) => reply(approval(request)),
  }).review(f.input);
  const root: any = f.store().list(requestKind)[0];
  root.request.max_tokens = options.maxTokens || 4096;
  root.request.messages[1].content = canonicalRecord(root.snapshot);
  const originalRequest = record(root);
  const wire = JSON.parse(reply(rejection(root.request)).responseText);
  wire.choices[0].finish_reason = options.finish || 'length';
  if (wire.choices[0].finish_reason === 'length')
    wire.choices[0].message.content = wire.choices[0].message.content.slice(0, -25);
  const responseText = options.brokenEnvelope ? '{incomplete-outer-envelope' : JSON.stringify(wire);
  const originalResponse = record({
    id: root.id,
    requestSha256: originalRequest.sha256,
    httpStatus: options.httpStatus || 200,
    responseText,
    responseSha256: hash(responseText),
    receivedAt: new Date().toISOString(),
  });
  const hasResponse = options.hasResponse !== false;
  const originalResult = record({
    id: root.id,
    requestSha256: originalRequest.sha256,
    outcome: {
      status: hasResponse ? 'invalid' : 'unknown',
      goalId: f.input.goal.id,
      goalContractHash: f.input.goal.contractHash,
      contractSha256: f.input.contract.sha256,
      reviewId: root.id,
      evidenceSha256: root.evidenceSha256,
      requestSha256: originalRequest.sha256,
      ...(hasResponse ? { responseSha256: originalResponse.responseSha256 } : {}),
      reason: 'Original legacy attempt did not yield a complete decision.',
    },
    createdAt: new Date().toISOString(),
  });
  const path = f.path + '-known-truncation';
  let store = new Store(path);
  store.put(requestKind, f.input.owner, originalRequest);
  if (hasResponse) store.put(responseKind, f.input.owner, originalResponse);
  store.put(resultKind, f.input.owner, originalResult);
  return {
    get store() {
      return store;
    },
    originalRequest,
    originalResponse,
    originalResult,
    restart() {
      store.close();
      store = new Store(path);
      return store;
    },
    close() {
      store.close();
    },
  };
}

test('explicit known 4096 truncation recovery creates exactly one independent 8192 request and preserves the complete original chain', async () =>
  fixture(async (f) => {
    const legacy = await legacyTruncation(f);
    try {
      let calls = 0;
      const events: { name: string; data: any }[] = [];
      const invoke = async (request: Readonly<GameContractModelRequest>) => {
        calls++;
        assert.equal(request.max_tokens, 8192);
        assert.deepEqual(request.tools, []);
        assert.equal(
          legacy.store.list(requestKind).length,
          2,
          'new recovery claim is durable before invocation',
        );
        const current = view(request);
        assert.deepEqual(current.contract.json, JSON.parse(f.input.contract.text));
        assert.deepEqual(current.references, legacy.originalRequest.snapshot.references);
        assert(
          !JSON.stringify(request).includes(legacy.originalResponse.responseText),
          'the independent repair never finishes the truncated JSON',
        );
        return reply(approval(request));
      };
      const settings = {
        store: legacy.store,
        recoverKnownTruncation: true,
        invoke,
        report: (name: any, data: any) => events.push({ name, data }),
      };
      const [a, b] = await Promise.all([
        new GameContractReviewService(settings).review(f.input),
        new GameContractReviewService(settings).review(f.input),
      ]);
      assert.equal(a.status, 'approved', a.reason);
      assert.deepEqual(a, b);
      assert.equal(calls, 1);
      const expectedId = hash(
        canonicalRecord({
          parentReviewId: legacy.originalRequest.id,
          parentResponseSha256: legacy.originalResponse.responseSha256,
          maxTokens: 8192,
          parserVersion: GAME_CONTRACT_PARSER_VERSION,
        }),
      );
      assert.equal(a.reviewId, expectedId);
      assert.notEqual(a.reviewId, legacy.originalRequest.id);
      assert.equal(a.parentReviewId, legacy.originalRequest.id);
      assert.equal(a.recoveryReason, 'known_truncated_output');
      assert.equal(a.contractSha256, f.input.contract.sha256);
      assert.equal(a.goalContractHash, f.input.goal.contractHash);
      for (const kind of [requestKind, responseKind, resultKind]) {
        const row: any = legacy.store.get(kind, a.reviewId!, f.input.owner);
        assert.equal(row.parentReviewId, legacy.originalRequest.id);
        assert.equal(row.parentRequestSha256, legacy.originalRequest.sha256);
        assert.equal(row.parentResponseSha256, legacy.originalResponse.responseSha256);
        assert.equal(row.parentResultSha256, legacy.originalResult.sha256);
        assert.equal(row.recoveryReason, 'known_truncated_output');
        assert.throws(
          () =>
            legacy.store.db
              .prepare('UPDATE records SET data=data WHERE kind=? AND id=?')
              .run(kind, a.reviewId!),
          /immutable/u,
        );
      }
      assert.deepEqual(
        legacy.store.get(requestKind, legacy.originalRequest.id, f.input.owner),
        legacy.originalRequest,
      );
      assert.deepEqual(
        legacy.store.get(responseKind, legacy.originalRequest.id, f.input.owner),
        legacy.originalResponse,
      );
      assert.deepEqual(
        legacy.store.get(resultKind, legacy.originalRequest.id, f.input.owner),
        legacy.originalResult,
      );
      const recoveryEvents = events.filter(
        (event) => event.name === 'game_contract.review_recovery',
      );
      assert.equal(recoveryEvents.length, 1);
      assert.equal(recoveryEvents[0].data.reviewId, expectedId);
      assert.equal(recoveryEvents[0].data.requestBudget.maxOutputTokens, 8192);
      assert.equal(recoveryEvents[0].data.requestBudget.maxAdditionalModelRequests, 1);
      assert.equal(
        events.filter((event) => event.name === 'game_contract.review_request').length,
        1,
      );
      assert.deepEqual(
        await new GameContractReviewService({ ...settings, store: legacy.restart() }).review(
          f.input,
        ),
        a,
      );
      assert.equal(calls, 1);
      assert.equal(legacy.store.list(requestKind).length, 2);
    } finally {
      legacy.close();
    }
  }));

test('a known-truncation repair with a lost response remains unknown across fresh instances and restart without resubmission', async () =>
  fixture(async (f) => {
    const legacy = await legacyTruncation(f);
    try {
      let calls = 0;
      const invoke = async () => {
        calls++;
        throw Error('lost response after the independent repair may have submitted');
      };
      const first = await new GameContractReviewService({
        store: legacy.store,
        recoverKnownTruncation: true,
        invoke,
      }).review(f.input);
      assert.equal(first.status, 'unknown');
      assert.equal(first.parentReviewId, legacy.originalRequest.id);
      assert.notEqual(first.reviewId, legacy.originalRequest.id);
      const restarted = new GameContractReviewService({
        store: legacy.restart(),
        recoverKnownTruncation: true,
        invoke,
      });
      assert.equal((await restarted.review(f.input)).reviewId, first.reviewId);
      assert.equal((await restarted.review(f.input)).status, 'unknown');
      assert.equal(calls, 1);
      assert.equal(legacy.store.list(requestKind).length, 2);
      assert.equal(legacy.store.list(responseKind).length, 1);
    } finally {
      legacy.close();
    }
  }));

for (const scenario of [
  'flag-off',
  'already-8192',
  'original-unknown',
  'wrong-http',
  'broken-envelope',
  'stop-reply',
  'wrong-source',
  'tampered-request',
  'mismatched-result-link',
] as const)
  test(
    'known-truncation recovery makes zero new requests outside its exact proof boundary: ' +
      scenario,
    async () =>
      fixture(async (f) => {
        const legacy = await legacyTruncation(f, {
          ...(scenario === 'already-8192' ? { maxTokens: 8192 } : {}),
          ...(scenario === 'original-unknown' ? { hasResponse: false } : {}),
          ...(scenario === 'wrong-http' ? { httpStatus: 502 } : {}),
          ...(scenario === 'broken-envelope' ? { brokenEnvelope: true } : {}),
          ...(scenario === 'stop-reply' ? { finish: 'stop' } : {}),
        });
        try {
          let calls = 0;
          if (scenario === 'wrong-source')
            f.input.perceptions[0].job.sourceVersion = hash('wrong actual source');
          if (scenario === 'tampered-request')
            legacy.store.put(requestKind, f.input.owner, {
              ...legacy.originalRequest,
              writeRunId: 'forged-write-without-updating-hash',
            });
          if (scenario === 'mismatched-result-link')
            legacy.store.put(
              resultKind,
              f.input.owner,
              record({
                ...legacy.originalResult,
                outcome: { ...legacy.originalResult.outcome, responseSha256: '0'.repeat(64) },
              }),
            );
          const service = new GameContractReviewService({
            store: legacy.store,
            recoverKnownTruncation: scenario !== 'flag-off',
            invoke: async (request) => {
              calls++;
              return reply(approval(request));
            },
          });
          if (scenario === 'tampered-request' || scenario === 'mismatched-result-link')
            await assert.rejects(service.review(f.input));
          else {
            const result = await service.review(f.input);
            assert.notEqual(result.status, 'approved');
            assert.equal(result.parentReviewId, undefined);
            assert.equal((await service.review(f.input)).reviewId, result.reviewId);
          }
          assert.equal(calls, 0);
          assert.equal(legacy.store.list(requestKind).length, 1);
        } finally {
          legacy.close();
        }
      }),
  );

test('a repair that itself ends at 8192 length cannot recursively increase output or create a third request', async () =>
  fixture(async (f) => {
    const legacy = await legacyTruncation(f);
    try {
      let calls = 0;
      const invoke = async (request: Readonly<GameContractModelRequest>) => {
        calls++;
        const raw = JSON.parse(reply(rejection(request)).responseText);
        raw.choices[0].finish_reason = 'length';
        return { httpStatus: 200, responseText: JSON.stringify(raw) };
      };
      const service = new GameContractReviewService({
        store: legacy.store,
        recoverKnownTruncation: true,
        invoke,
      });
      const result = await service.review(f.input);
      assert.equal(result.status, 'invalid');
      assert.equal(result.parentReviewId, legacy.originalRequest.id);
      assert.equal(result.decision, undefined);
      assert.equal((await service.review(f.input)).reviewId, result.reviewId);
      assert.equal(
        (
          await new GameContractReviewService({
            store: legacy.restart(),
            recoverKnownTruncation: true,
            invoke,
          }).review(f.input)
        ).status,
        'invalid',
      );
      assert.equal(calls, 1);
      assert.equal(legacy.store.list(requestKind).length, 2);
    } finally {
      legacy.close();
    }
  }));

test('the independent repair HTTP call keeps the original trace/session and links usage to its actual repair span', async () =>
  fixture(async (f) => {
    const legacy = await legacyTruncation(f);
    let calls = 0,
      observedSpan = '';
    const server = createServer(async (req, res) => {
      calls++;
      assert.equal(req.url, '/api/v1/chat/completions');
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.authorization, 'Bearer ' + f.input.token);
      assert.equal(req.headers['x-lightmao-trace-id'], f.input.parentRunId);
      assert.equal(req.headers['x-lightmao-session-id'], f.input.sessionId);
      observedSpan = String(req.headers['x-lightmao-span-id']);
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const request = JSON.parse(raw);
      assert.equal(request.max_tokens, 8192);
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(reply(approval(request)).responseText);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const backend = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const result = await new GameContractReviewService({
        store: legacy.store,
        recoverKnownTruncation: true,
        backend,
      }).review(f.input);
      assert.equal(result.status, 'approved', result.reason);
      assert.equal(observedSpan, result.reviewId);
      assert.notEqual(observedSpan, legacy.originalRequest.id);
      assert.equal(calls, 1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      legacy.close();
    }
  }));

function seedContractWindow(i: GameContractReviewInput, store: Store, n = 0) {
  const media = i.references[0].media;
  media.analyses = [];
  media.width = 540;
  media.height = 1168;
  const original = i.perceptions[0].job;
  const id = hash('decoded contract window ' + n);
  const frames = [0, 1].map((index) => ({
    seconds: n * 3 + index,
    requestedSeconds: n * 3 + index,
    sha256: hash('window ' + n + ' actual bytes ' + index),
    bytes: 12000 + index,
  }));
  const job: PerceptionJob = {
    ...structuredClone(original),
    id: randomUUID(),
    requestId: 'reference-window:' + id,
    inputManifest: frames.map((frame, index) => ({
      id: 'reference-motion-' + index,
      kind: 'image',
      seconds: frame.seconds,
      sha256: frame.sha256,
      bytes: frame.bytes,
    })),
    result: {
      summary: 'Bounded window only.',
      observations: [{
        evidenceId: 'reference-motion-0',
        text: 'Actual fact in bounded window ' + n,
        confidence: 1,
      }],
      unknowns: ['Outside these sampled frames is not observed.'],
    },
  };
  const intent = {
    id, ownerId: i.owner, projectId: i.projectId, sessionId: job.sessionId,
    runId: job.runId, referenceId: media.id, sourceVersion: media.sha256,
    requestId: job.requestId, jobId: job.id, purpose: 'vision',
    sample: {
      pipelineVersion: 'attachment-video-visible-v1',
      sourceSha256: media.sha256, decoderSha256: hash('decoder'),
      durationSeconds: 12, width: media.width, height: media.height,
      samplesOnly: true, audioAnalyzed: false,
      window: { startSeconds: n * 3, durationSeconds: 1, frameCount: 2,
        crop: { x: 0, y: 100, width: 540, height: 300 } },
      frames,
    },
  };
  store.put('reference-window-observation-intent', i.owner, intent);
  i.perceptions = [...i.perceptions, { ownerId: i.owner, job }];
  return { intent, job };
}

test('contract review uses completed source-bound windows without an overview, preserving unique frame addresses and bounded crop coverage', async () =>
  fixture(async (f) => {
    seedContractWindow(f.input, f.store(), 0);
    seedContractWindow(f.input, f.store(), 1);
    let calls = 0;
    const service = new GameContractReviewService({
      store: f.store(),
      invoke: async (request) => {
        calls++;
        const v = view(request);
        assert.equal(v.missing.length, 0);
        const analyses = v.references[0].analyses;
        assert.equal(analyses.length, 2);
        assert.equal(new Set(analyses.flatMap((a: any) =>
          a.frames.map((frame: any) => frame.sourceRef.id))).size, 4);
        for (const a of analyses) {
          assert.equal(a.window.samplesOnly, true);
          assert.equal(a.window.audioAnalyzed, false);
          assert.deepEqual(a.window.crop, { x: 0, y: 100, width: 540, height: 300 });
          assert.match(a.frames[0].sourceRef.id, /\/window:[a-f0-9]{64}\/reference-motion-0$/);
        }
        return reply(approval(request));
      },
    });
    const first = await service.review(f.input);
    assert.equal(first.status, 'approved', first.reason);
    assert.equal((await service.review(f.input)).reviewId, first.reviewId);
    assert.equal(calls, 1);
  }));

test('new attested window evidence after a sealed HTTP502 has its own review; the original failure is never replayed or replaced', async () =>
  fixture(async (f) => {
    f.input.references[0].media.width = 540;
    f.input.references[0].media.height = 1168;
    let calls = 0;
    const invoke = async (request: Readonly<GameContractModelRequest>) => {
      calls++;
      if (calls === 1) return { httpStatus: 502, responseText: '{"error":"known-gateway-failure"}' };
      assert.equal(view(request).references[0].analyses.length, 2);
      return reply(approval(request));
    };
    const service = new GameContractReviewService({ store: f.store(), invoke });
    const original = await service.review(f.input);
    assert.equal(original.status, 'invalid');
    const sealed = [requestKind, responseKind, resultKind].map((kind) =>
      f.store().get(kind, original.reviewId!, f.input.owner));
    assert.equal((sealed[2] as { diagnostic: { code: string } }).diagnostic.code, 'HTTP_FAILURE');
    assert.equal((await service.review(f.input)).reviewId, original.reviewId);
    assert.equal(calls, 1);
    const overview = structuredClone(f.input.references[0].media.analyses);
    seedContractWindow(f.input, f.store(), 0);
    f.input.references[0].media.analyses = overview;
    const restarted = new GameContractReviewService({ store: f.restart(), invoke });
    const next = await restarted.review(f.input);
    assert.equal(next.status, 'approved', next.reason);
    assert.notEqual(next.reviewId, original.reviewId);
    assert.notEqual(next.evidenceSha256, original.evidenceSha256);
    assert.equal(next.contractSha256, original.contractSha256);
    assert.equal(next.recoveryReason, undefined);
    assert.equal(calls, 2);
    assert.equal((await restarted.review(f.input)).reviewId, next.reviewId);
    assert.equal(calls, 2);
    assert.deepEqual([requestKind, responseKind, resultKind].map((kind) =>
      f.store().get(kind, original.reviewId!, f.input.owner)), sealed);
  }));

for (const label of [
  'foreign owner', 'foreign project', 'foreign reference', 'stale source',
  'wrong dimensions', 'wrong request', 'wrong run', 'wrong manifest bytes',
  'wrong manifest SHA', 'wrong timestamp', 'unknown job', 'unbound job',
  'unobserved frame',
]) test('contract window cannot authorize review with ' + label, async () =>
  fixture(async (f) => {
    const { intent, job } = seedContractWindow(f.input, f.store());
    if (label === 'foreign owner') intent.ownerId = 'other';
    if (label === 'foreign project') intent.projectId = randomUUID();
    if (label === 'foreign reference') intent.referenceId = randomUUID();
    if (label === 'stale source') {
      intent.sourceVersion = hash('stale'); intent.sample.sourceSha256 = intent.sourceVersion;
    }
    if (label === 'wrong dimensions') intent.sample.width++;
    if (label === 'wrong request') job.requestId = 'reference-window:' + hash('other');
    if (label === 'wrong run') job.runId = 'other-run';
    if (label === 'wrong manifest bytes') job.inputManifest[0].bytes++;
    if (label === 'wrong manifest SHA') job.inputManifest[0].sha256 = hash('other');
    if (label === 'wrong timestamp') job.inputManifest[0].seconds = 0.5;
    if (label === 'unknown job') job.status = 'unknown';
    if (label === 'unbound job') intent.jobId = randomUUID();
    if (label === 'unobserved frame') job.result!.observations[0].evidenceId = 'invented';
    f.store().put('reference-window-observation-intent', f.input.owner, intent);
    let calls = 0;
    const outcome = await new GameContractReviewService({
      store: f.store(), invoke: async (request) => {
        calls++; return reply(approval(request));
      },
    }).review(f.input);
    assert.equal(outcome.status, 'unknown');
    assert.equal(outcome.failureType, 'evidence');
    assert.equal(calls, 0);
  }));

test('a sealed window-based protocol failure retains provisional debt and rejects changed original sample provenance', async () =>
  fixture(async (f) => {
    const { intent } = seedContractWindow(f.input, f.store());
    const outcome = await new GameContractReviewService({
      store: f.store(), invoke: async () => reply({ invalid: true }),
    }).review(f.input);
    assert.equal(outcome.status, 'invalid');
    assert.equal(outcome.failureType, 'protocol');
    const proof = verifyProvisionalGameContractReview(f.store(), f.input, outcome);
    assert(proof, 'the sealed actual window chain must be readable without granting approval');
    assert.match(proof.reviewDebt, /校核/);
    assert.equal(outcome.decision, undefined);
    intent.sample.frames[0].sha256 = hash('changed decoded sample');
    f.store().put('reference-window-observation-intent', f.input.owner, intent);
    assert.equal(verifyProvisionalGameContractReview(f.store(), f.input, outcome), undefined);
  }));

function seedContractVideo(i: GameContractReviewInput, store: Store, n = 0) {
  const media = i.references[0].media;
  media.analyses = [];
  const original = i.perceptions[0].job;
  const key = {
    version: 'video-observation-v1' as const,
    ownerId: i.owner, backendSha256: hash('actual backend'),
    projectId: i.projectId, sessionId: i.sessionId, mode: 'reference' as const,
    sourceVersion: media.sha256, originalSha256: media.sha256, referenceId: media.id,
    window: { startSeconds: n * 3, durationSeconds: 2, fps: 5 },
  };
  const id = hash(JSON.stringify(key));
  const manifest = {
    id: 'reference-video' as const, kind: 'video' as const, sha256: hash('mp4 bytes ' + n),
    bytes: 46000, seconds: n * 3, durationSeconds: 2,
    video: { codec: 'h264' as const, width: 540, height: 1168, frameCount: 60,
      modelSamplingFps: 5, timelineSha256: hash('measured timeline ' + n), audioCaptured: false as const },
  };
  const job: PerceptionJob = {
    ...structuredClone(original), id: randomUUID(), sessionId: i.sessionId,
    requestId: 'video-observation:' + id, inputSha256: hash('video input ' + n),
    inputManifest: [manifest],
    result: {
      summary: 'Bounded native video motion.',
      observations: [{ evidenceId: 'reference-video', text: 'The weapon sweeps then recovers ' + n,
        confidence: 0.9, startSeconds: n * 3 + 0.2, endSeconds: n * 3 + 1.8,
        timeBasis: 'source-absolute' }],
      unknowns: ['Unobserved instants and sound remain unknown.'],
    },
  };
  const intent = videoObservationIntentSchema.parse({
    ...key, id, purpose: 'vision', requestId: job.requestId, runId: job.runId,
    inputSha256: job.inputSha256, windowManifestSha256: hash('native manifest ' + n),
    expectedManifest: [manifest], jobId: job.id,
  });
  store.put('video-observation-intent', i.owner, intent);
  i.perceptions = [...i.perceptions, { ownerId: i.owner, job }];
  return { intent, job };
}

test('contract continuous video supports video-only understanding and unique clip sources across windows', async () =>
  fixture(async (f) => {
    seedContractVideo(f.input, f.store(), 0);
    seedContractVideo(f.input, f.store(), 1);
    const snapshot = snapshotGameContractReviewEvidence(f.input, f.store());
    assert.deepEqual(snapshot.missing, []);
    assert.equal(snapshot.references[0].analyses.length, 0);
    const videos = (snapshot.references[0] as any).videoAnalyses;
    assert.equal(videos.length, 2);
    assert.equal(new Set(videos.map((v: any) => v.clip.sourceRef.id)).size, 2);
    for (const video of videos) {
      assert.equal(video.coverage, 'bounded-video-model-samples');
      assert.equal(video.audioAnalyzed, false);
      assert.equal(video.grantsAcceptance, false);
      assert.equal(video.clip.video.frameCount, 60);
      assert.equal(video.clip.video.modelSamplingFps, 5);
      assert.match(video.clip.sourceRef.id, /\/video:[a-f0-9]{64}\/reference-video$/u);
    }
    let calls = 0;
    const service = new GameContractReviewService({ store: f.store(),
      invoke: async (request) => { calls++; return reply(approval(request)); } });
    const result = await service.review(f.input);
    assert.equal(result.status, 'approved', result.reason);
    assert.equal((await service.review(f.input)).reviewId, result.reviewId);
    assert.equal(calls, 1);
  }));

test('contract continuous video cannot be ignored when an overview also exists', async () =>
  fixture(async (f) => {
    const overview = structuredClone(f.input.references[0].media.analyses);
    seedContractVideo(f.input, f.store());
    f.input.references[0].media.analyses = overview;
    const result = await new GameContractReviewService({ store: f.store(),
      invoke: async (request) => {
        const decision = approval(request);
        const videoId = view(request).references[0].videoAnalyses[0].sourceRef.id;
        decision.understanding = decision.understanding.filter((u) =>
          !u.sourceRefs.some((source) => source.id === videoId));
        return reply(decision);
      },
    }).review(f.input);
    assert.equal(result.status, 'invalid');
    assert.equal((f.store().get(resultKind, result.reviewId!, f.input.owner) as any)
      .diagnostic.code, 'APPROVAL_VIDEO_COVERAGE');
  }));

test('contract continuous video requires understanding of each supplied action window', async () =>
  fixture(async (f) => {
    seedContractVideo(f.input, f.store(), 0);
    seedContractVideo(f.input, f.store(), 1);
    const snapshot = snapshotGameContractReviewEvidence(f.input, f.store());
    const request = { model: 'doubao', stream: false, tools: [], tool_choice: 'none',
      response_format: { type: 'json_object' }, reasoning_effort: 'none', max_tokens: 4096,
      messages: [{ role: 'system', content: '' }, { role: 'user', content: JSON.stringify(snapshot) }],
    } as GameContractModelRequest;
    const decision = approval(request);
    decision.understanding.pop();
    assert.throws(() => parseGameContractReviewReply(reply(decision), snapshot),
      (error) => error instanceof GameContractProtocolError && error.code === 'APPROVAL_VIDEO_COVERAGE');
  }));

for (const label of ['foreign owner', 'foreign project', 'stale source', 'wrong run',
  'wrong manifest', 'unknown job', 'unbound job', 'out of range', 'clip relative', 'unknown evidence'])
  test('contract continuous video refuses ' + label, async () =>
    fixture(async (f) => {
      const { intent, job } = seedContractVideo(f.input, f.store());
      if (label === 'foreign owner') intent.ownerId = 'another-owner';
      if (label === 'foreign project') intent.projectId = randomUUID();
      if (label === 'stale source') job.sourceVersion = hash('stale source');
      if (label === 'wrong run') job.runId = 'another-run';
      if (label === 'wrong manifest') job.inputManifest[0].bytes++;
      if (label === 'unknown job') job.status = 'unknown';
      if (label === 'unbound job') intent.jobId = randomUUID();
      if (label === 'out of range') job.result!.observations[0].endSeconds = 300;
      if (label === 'clip relative') job.result!.observations[0].timeBasis = 'clip-relative';
      if (label === 'unknown evidence') job.result!.observations[0].evidenceId = 'unseen';
      f.store().put('video-observation-intent', f.input.owner, intent);
      let calls = 0;
      const result = await new GameContractReviewService({ store: f.store(),
        invoke: async (request) => { calls++; return reply(approval(request)); },
      }).review(f.input);
      assert.equal(result.status, 'unknown');
      assert.equal(result.failureType, 'evidence');
      assert.equal(calls, 0);
    }));

test('contract continuous video provisional receipt rechecks the exact sealed native intent', async () =>
  fixture(async (f) => {
    const { intent } = seedContractVideo(f.input, f.store());
    const result = await new GameContractReviewService({ store: f.store(),
      invoke: async () => reply({ invalid: true }),
    }).review(f.input);
    assert.equal(result.failureType, 'protocol');
    assert(verifyProvisionalGameContractReview(f.store(), f.input, result));
    intent.windowManifestSha256 = hash('changed native video manifest');
    f.store().put('video-observation-intent', f.input.owner, intent);
    assert.equal(verifyProvisionalGameContractReview(f.store(), f.input, result), undefined);
  }));

test('contract continuous video creates new evidence identity without replaying or rewriting a sealed overview failure', async () =>
  fixture(async (f) => {
    let calls = 0;
    const service = new GameContractReviewService({ store: f.store(),
      invoke: async (request) => ++calls === 1
        ? { httpStatus: 502, responseText: '{"error":"known-gateway-failure"}' }
        : reply(approval(request)),
    });
    const first = await service.review(f.input);
    const sealed = [requestKind, responseKind, resultKind].map((kind) =>
      f.store().get(kind, first.reviewId!, f.input.owner));
    assert.equal((await service.review(f.input)).reviewId, first.reviewId);
    assert.equal(calls, 1);
    const overview = structuredClone(f.input.references[0].media.analyses);
    seedContractVideo(f.input, f.store());
    f.input.references[0].media.analyses = overview;
    const next = await service.review(f.input);
    assert.equal(next.status, 'approved', next.reason);
    assert.notEqual(next.reviewId, first.reviewId);
    assert.equal(next.contractSha256, first.contractSha256);
    assert.equal(calls, 2);
    assert.deepEqual([requestKind, responseKind, resultKind].map((kind) =>
      f.store().get(kind, first.reviewId!, f.input.owner)), sealed);
  }));
