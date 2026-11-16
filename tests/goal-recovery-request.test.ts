import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCurrentSystemMessage, getCurrentTools } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AgentGoal, AgentPlan, ChatMessage } from '../packages/shared/types.ts';
import type { GoalRecoveryContextVerification } from '../apps/agent/goal-recovery-context.ts';
import { goalFailureReplanContext } from '../apps/agent/goal-recovery-request.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { Store } from '../packages/shared/store.ts';

const hash = (value: unknown) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
function fixture() {
  const runId = 'fresh-run',
    oldRun = 'failed-run',
    contractHash = hash('authorized-contract');
  const goal: AgentGoal = {
    id: 'goal',
    projectId: 'project',
    sessionId: 'session',
    objective: '复刻原视频，角色和布局尽量一致',
    provider: 'ark',
    evidencePolicy: 'playtest',
    visualMinScore: 85,
    status: 'active',
    maxRounds: 0,
    rounds: 3000,
    noProgressRounds: 0,
    revision: 4,
    createdAt: '2026-11-05T00:00:00Z',
    updatedAt: '2026-11-05T00:00:00Z',
    contractHash,
    contractVersion: 1,
    currentRunId: runId,
    evidence: [],
    userConstraints: [{ text: '战中也必须选技能', at: '2026-11-05T00:00:00Z' }],
  };
  const plan: AgentPlan = {
    id: 'plan',
    projectId: goal.projectId,
    sessionId: goal.sessionId,
    goalId: goal.id,
    contractHash,
    objective: goal.objective,
    steps: [
      {
        id: 'check',
        text: '核查实际文件并修复当前画面',
        status: 'in_progress',
        acceptance: '真实试玩和视频对照',
      },
    ],
    revision: 5,
    updatedAt: goal.updatedAt,
  };
  const body: Omit<GoalRecoveryContextVerification, 'sha256'> = {
    protocol: 'goal-recovery-context-v1',
    scope: {
      ownerId: 'owner',
      projectId: goal.projectId,
      sessionId: goal.sessionId,
      goalId: goal.id,
      runId: oldRun,
      contractHash,
    },
    status: 'verified',
    citationsVerified: true,
    contextOrigin: 'terminated-run',
    refs: [],
    source: {
      count: 2,
      messagesSha256: hash('messages'),
      sourcesSha256: hash('sources'),
      idsSha256: hash('ids'),
    },
    excludedSummaries: {
      total: 1,
      refs: [],
      omitted: 1,
      metadataSha256: hash('unknown-summary-only-metadata'),
    },
    ordinaryPrepareBarrier: { status: 'present', refs: ['unknown-original-request'], omitted: 0 },
    normalMainPrepareStillRequired: true,
    grantsSummaryReplay: false,
    grantsAcceptance: false,
  };
  const verification = { ...body, sha256: hash(body) };
  const recovery: Parameters<typeof goalFailureReplanContext>[0]['recovery'] = {
    origin: 'host-verified-failure-recovery-v1' as const,
    readonly: true as const,
    metadataOnly: true as const,
    autoReplay: false as const,
    eventId: hash('activated'),
    incidentId: hash('incident'),
    status: 'active' as const,
    hasContextSummaryBarrier: true,
    sourceRunId: oldRun,
    sourceKind: 'run',
    failureKind: 'network',
    holdKind: undefined,
    attempts: 1,
    nextCheckAt: undefined,
    inheritedFrom: undefined,
    causalRecoveryKey: hash('actual-current-environment'),
    needsPlanRefresh: true,
    quarantines: [],
    quarantinesCount: 0,
    omittedQuarantines: 0,
    evidenceRefs: [],
    evidenceRefsCount: 0,
    omittedEvidenceRefs: 0,
    instruction: 'Fresh host metadata does not grant acceptance.',
    reason: 'Fresh verified host observations.',
  };
  const messages: AgentMessage[] = [
    {
      role: 'system',
      content: '',
      timestamp: 0,
      sections: {
        agentPolicy: 'CURRENT_HOST_POLICY',
        selectedContext: 'CURRENT_SELECTED_CONTEXT',
        hostToolAvailability: 'CURRENT_HOST_TOOLS',
        gameMotionWiring: 'CURRENT_VERIFIED_ANIMATION_MODULE_AND_PROBE',
        privateOldSummary: 'DO_NOT_ADOPT_UNKNOWN_SUMMARY',
      },
    },
    { role: 'user', content: 'OLD_UNBOUNDED_INPUT', timestamp: 0 },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'PRIVATE_OLD_THINKING' },
        { type: 'text', text: 'OLD_OUTPUT' },
      ],
      api: 'openai-completions',
      provider: 'custom',
      model: 'old-model',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 0,
    },
    {
      role: 'user',
      content: 'Restart from fresh evidence.',
      timestamp: 1,
      lightmaoRunId: runId,
      lightmaoMessageId: 'real-current-input',
    } as AgentMessage,
  ];
  const recentMain: ChatMessage[] = [
    {
      id: 'original-user',
      role: 'user',
      text: '原始用户指令',
      at: goal.createdAt,
      mode: 'ark',
      runId: oldRun,
    },
    {
      id: 'unverified-old-report',
      role: 'assistant',
      text: '我之前声称已完成',
      at: goal.createdAt,
      mode: 'ark',
      runId: oldRun,
    },
  ];
  return {
    messages,
    runId,
    goal,
    plan,
    recovery,
    verification,
    recentMain,
    normalizeCurrent: (tail: AgentMessage[]) => tail,
  };
}
test('failure context preserves the complete Goal and current policy without adopting old summary or reasoning', () => {
  const f = fixture(),
    before = JSON.stringify(f),
    result = goalFailureReplanContext(f),
    wire = JSON.stringify(result.messages),
    head = getCurrentSystemMessage(result.messages)!;
  assert.equal(JSON.stringify(f), before, 'projection cannot rewrite raw source inputs');
  assert(!wire.includes('PRIVATE_OLD_THINKING'));
  assert(!wire.includes('DO_NOT_ADOPT_UNKNOWN_SUMMARY'));
  assert(!wire.includes('OLD_UNBOUNDED_INPUT'));
  assert.equal(head.sections!.agentPolicy, 'CURRENT_HOST_POLICY');
  assert.equal(head.sections!.hostToolAvailability, 'CURRENT_HOST_TOOLS');
  assert.equal(head.sections!.gameMotionWiring, 'CURRENT_VERIFIED_ANIMATION_MODULE_AND_PROBE');
  assert(head.sections!.durableGoal!.includes(f.goal.objective));
  assert(head.sections!.durableGoal!.includes('战中也必须选技能'));
  assert(head.sections!.durableGoal!.includes('85'));
  const data = JSON.parse(head.sections!.failureRecovery!);
  assert.equal(data.currentPlan.id, 'plan');
  assert.equal(data.replaysPriorRequest, false);
  assert.equal(data.adoptsUnknownSummary, false);
  assert.equal(data.grantsAcceptance, false);
  assert.equal(data.recentMain[1].id, 'unverified-old-report');
  assert.match(data.recentMain[1].trust, /claims require/);
  assert.equal(result.messages.at(-1), f.messages.at(-1));
  assert.equal(result.witness.oldRequestReplayed, false);
});
test('fresh lane keeps the current execution directive and durable read coverage alongside its full Goal', () => {
  const f = fixture();
  const directive = {
    requiredAction: 'execute-or-verify',
    needsRehydration: false,
    noProgressCheckpoints: 4,
    staleInvestigationCheckpoints: 2,
    readCoverage: [
      {
        path: 'src/render.js',
        fileSha256: hash('current file'),
        totalChars: 91000,
        ranges: [[69000, 73000] as [number, number]],
        archiveRefs: [hash('original read')],
        rangeCount: 1,
        coveredChars: 4000,
      },
    ],
    instruction:
      'Continue from the exact current source and archive instead of restarting investigation.',
  };
  const result = goalFailureReplanContext({ ...f, runtimeDirective: directive });
  const data = JSON.parse(getCurrentSystemMessage(result.messages)!.sections!.failureRecovery!);
  assert.deepEqual(data.runtimeDirective, directive);
  assert.equal(data.grantsAcceptance, false);
});
test('recovery carries current coordinator state and pending delivery guidance without adopting historical system data', () => {
  const f = fixture();
  const current = {
    automaticCollaboration: JSON.stringify({
      status: 'known_terminal',
      nextAction: 'continue_current_window',
    }),
    collaborationState: JSON.stringify({
      plan: { window: 3, revision: 4 },
      tasks: [
        {
          id: 'existing-task',
          status: 'verified',
          changes: [{ path: 'src/game.js' }],
          settlement: { settled: false },
        },
      ],
      nextWindowGuidance: { recommendation: 'verify_and_merge', revision: 4 },
    }),
    subagentDispositionWork: JSON.stringify({
      taskId: 'existing-task',
      instruction: 'Inspect the actual delivery before deciding; no acceptance granted.',
      grantsAcceptance: false,
    }),
    rollingPlanCheckpoint: 'Save the current rolling plan before execution.',
    validationProgress: 'Compare the settled failed probe with the same-source passed replay.',
    rollingProgress: JSON.stringify({
      latestRuntimeObservation: {
        status: 'interrupted',
        sourceRelation: 'same-source',
        priorRulePass: { playtestId: 'exact-passed-replay', inputActions: 22 },
      },
    }),
    generationPromptReviewInbox: JSON.stringify({
      protocol: 'generation-prompt-review-inbox-v1',
      items: [
        { decision: 'revise', requestId: 'original-prompt-review', deviations: ['wrong crown'] },
      ],
      grantsGeneration: false,
      grantsAcceptance: false,
    }),
    assetRemediation: JSON.stringify({
      workKey: hash('original asset and reference'),
      phase: 'art-production',
      grantsPermissions: false,
      progressGranted: false,
    }),
    gameAssetHandoffFocus: JSON.stringify({
      protocol: 'LIGHTMAO_GAME_ASSET_HANDOFF_FOCUS_V1',
      goalId: f.goal.id,
      contractHash: f.goal.contractHash,
      sourceVersion: f.goal.runtime?.sourceVersion,
      candidates: [{ path: 'assets/generated/handoff/fixture.png', sha256: hash('fixture') }],
      grantsPermissions: false,
      grantsAcceptance: false,
    }),
    goalExecutionFocus: JSON.stringify({
      protocol: 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1',
      sourceVersion: f.goal.runtime?.sourceVersion,
      tools: ['run_browser_playtest', 'record_progress'],
      grantsPermissions: false,
      grantsAcceptance: false,
    }),
  };
  const head = f.messages[0] as any;
  head.sections = {
    ...head.sections,
    ...current,
    privateOldSummary: 'DO_NOT_ADOPT_UNKNOWN_SUMMARY',
  };
  const projected = getCurrentSystemMessage(goalFailureReplanContext(f).messages)!;
  for (const [key, value] of Object.entries(current)) assert.equal(projected.sections![key], value);
  assert.equal(projected.sections!.privateOldSummary, undefined);
  const state = JSON.parse(projected.sections!.collaborationState!);
  assert.equal(state.tasks[0].settlement.settled, false);
  assert.equal(state.nextWindowGuidance.recommendation, 'verify_and_merge');
  // Clearing a host work unit at the next request must not resurrect it from
  // previous Main context or from a stale task report.
  head.sections.subagentDispositionWork = '';
  head.sections.assetRemediation = '';
  head.sections.gameAssetHandoffFocus = '';
  head.sections.goalExecutionFocus = '';
  head.sections.validationProgress = '';
  head.sections.rollingProgress = '';
  head.sections.collaborationState = JSON.stringify({
    plan: { window: 3, revision: 5 },
    tasks: [],
    nextWindowGuidance: null,
  });
  const next = getCurrentSystemMessage(goalFailureReplanContext(f).messages)!;
  assert.equal(next.sections!.subagentDispositionWork, '');
  assert.equal(next.sections!.assetRemediation, '');
  assert.equal(next.sections!.gameAssetHandoffFocus, '');
  assert.equal(next.sections!.goalExecutionFocus, '');
  assert.equal(next.sections!.validationProgress, '');
  assert.equal(next.sections!.rollingProgress, '');
  assert.equal(JSON.parse(next.sections!.collaborationState!).plan.revision, 5);
  assert(!JSON.stringify(next.sections).includes('DO_NOT_ADOPT_UNKNOWN_SUMMARY'));
});
test('long visible claims are bounded with original byte/hash provenance and do not grant acceptance', () => {
  const f = fixture();
  f.recentMain = [
    ...f.recentMain,
    ...Array.from({ length: 12 }, (_, i) => ({
      ...f.recentMain[1],
      id: 'claim-' + i,
      text: '未验证🦊'.repeat(3000),
    })),
  ];
  const result = goalFailureReplanContext(f),
    data = JSON.parse(getCurrentSystemMessage(result.messages)!.sections!.failureRecovery!);
  assert.equal(data.recentMain.length, 8);
  for (const row of data.recentMain) {
    assert(Buffer.byteLength(row.text) <= 1400);
    assert(row.excerptOnly);
    assert.equal(row.originalSha256, hash(f.recentMain[2].text));
    assert(!row.text.includes('\ufffd'));
  }
  assert.equal(data.grantsAcceptance, false);
});
test('current-run tool groups pass through the ordinary archive normalizer intact', () => {
  const f = fixture(),
    raw = {
      role: 'toolResult',
      toolCallId: 'current-tool',
      toolName: 'read_file',
      content: [{ type: 'text', text: 'RAW_CURRENT_RESULT' }],
      isError: false,
      timestamp: 2,
    } as AgentMessage;
  f.messages.push(raw);
  let passed: AgentMessage[] = [];
  f.normalizeCurrent = (tail) => {
    passed = tail;
    return tail.map((m) =>
      m === raw
        ? ({
            ...raw,
            content: [{ type: 'text', text: 'NORMALIZED_CURRENT_RESULT' }],
          } as AgentMessage)
        : m,
    );
  };
  const result = goalFailureReplanContext(f);
  assert.equal(passed.length, 2);
  assert.equal(passed[0], f.messages[3]);
  assert.equal(passed[1], raw);
  assert(JSON.stringify(result.messages).includes('NORMALIZED_CURRENT_RESULT'));
});

test('recovery with real unresolved archives keeps the current user after historical assistant data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-recovery-tail-'));
  const store = new Store(join(root, 'test.sqlite'));
  try {
    const f = fixture();
    const archive = new ToolContextArchive(store);
    const scope = {
      ownerId: 'owner',
      projectId: f.goal.projectId,
      sessionId: f.goal.sessionId,
      runId: f.runId,
    };
    const detail = archive.save(
      scope,
      { id: 'unknown-upload', name: 'generate_image', arguments: { prompt: 'original image' } },
      {
        content: [{ type: 'text', text: 'transport interrupted' }],
        details: { outcome: 'unknown' },
      },
      true,
      '2026-11-05T00:00:00Z',
    );
    const original = JSON.stringify(f.messages);
    f.normalizeCurrent = (tail) => archive.normalize(tail, scope, new Set([scope.runId]));
    const result = goalFailureReplanContext(f);
    assert.deepEqual(
      result.messages.map((message) => message.role),
      ['system', 'assistant', 'user'],
    );
    assert.equal(result.messages.at(-1), f.messages.at(-1));
    const index = result.messages[1];
    assert(index.role === 'assistant' && index.provider === 'lightmao-context');
    assert(JSON.stringify(index).includes(detail.id));
    assert(JSON.stringify(index).includes('结果未确认'));
    assert.equal(JSON.stringify(f.messages), original, 'the raw transcript is immutable');
    assert.deepEqual(
      archive.normalize(result.messages, scope, new Set([scope.runId])),
      result.messages,
    );
    assert.equal(archive.find(scope.ownerId, scope.projectId, detail.id).state, 'unknown');
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('fresh failure context preserves resolved SDK tool declarations and removals across current capability changes', () => {
  const f = fixture();
  const stale = {
    name: 'revoked_tool',
    description: 'old declaration',
    parameters: Type.Object({}),
  };
  const current = {
    name: 'read_game_version',
    description: 'current authorized source query',
    parameters: Type.Object({}),
  };
  const loaded = {
    name: 'write_file',
    description: 'newly loaded authorized tool',
    parameters: Type.Object({ path: Type.String() }),
  };
  f.messages.unshift({ role: 'system', content: '', timestamp: 0, toolsAdded: [stale, current] });
  f.messages.push({
    role: 'system',
    content: '',
    timestamp: 2,
    toolsRemoved: [{ name: stale.name }],
    toolsAdded: [loaded],
  });
  const expected = getCurrentTools(f.messages),
    result = goalFailureReplanContext(f);
  assert.deepEqual(getCurrentTools(result.messages), expected);
  assert.deepEqual(
    getCurrentTools(result.messages).map((t) => t.name),
    ['read_game_version', 'write_file'],
  );
  assert(!JSON.stringify(result.messages).includes('DO_NOT_ADOPT_UNKNOWN_SUMMARY'));
});
for (const [name, mutate] of [
  [
    'verification hash',
    (f: ReturnType<typeof fixture>) => {
      f.verification.sha256 = hash('tampered');
    },
  ],
  [
    'current run',
    (f: ReturnType<typeof fixture>) => {
      f.goal.currentRunId = 'foreign-run';
    },
  ],
  [
    'source run',
    (f: ReturnType<typeof fixture>) => {
      f.recovery.sourceRunId = 'foreign-old-run';
    },
  ],
  [
    'contract',
    (f: ReturnType<typeof fixture>) => {
      f.goal.contractHash = hash('changed-contract');
    },
  ],
  [
    'active state',
    (f: ReturnType<typeof fixture>) => {
      f.recovery.status = 'waiting' as 'active';
    },
  ],
  [
    'host summary barrier',
    (f: ReturnType<typeof fixture>) => {
      f.recovery.hasContextSummaryBarrier = false;
    },
  ],
  [
    'real input anchor',
    (f: ReturnType<typeof fixture>) => {
      f.messages = f.messages.slice(0, 3);
    },
  ],
  [
    'policy',
    (f: ReturnType<typeof fixture>) => {
      f.messages[0] = { role: 'system', content: 'Unscoped', timestamp: 0 };
    },
  ],
] as const)
  test('rejects recovery with a changed ' + name, () => {
    const f = fixture();
    mutate(f);
    assert.throws(() => goalFailureReplanContext(f), {
      code: 'GOAL_RECOVERY_CONTEXT_INVALID',
      submission: 'not_started',
    });
  });
test('only previously committed and verified memory is carried, with no unknown result adoption', () => {
  const f = fixture(),
    body = {
      id: 'committed-memory',
      items: [{ kind: 'constraint', text: '维持角色中心轴', sourceIds: ['original-user'] }],
    },
    memory = { ...body, sha256: hash(body) };
  const { sha256: oldSha, ...v } = f.verification;
  const memoryRef = { kind: 'conversation-memory', id: memory.id, sha256: memory.sha256 };
  const next = {
    ...v,
    memory: {
      ref: memoryRef,
      sourceCount: 1,
      sourceHash: hash('source'),
      itemsSha256: hash(body.items),
      workRef: { kind: 'conversation-work', id: 'work', sha256: hash('work') },
      citationRoots: 1,
      citationNodes: 1,
    },
  };
  const input = { ...f, verification: { ...next, sha256: hash(next) }, committedMemory: memory };
  const result = goalFailureReplanContext(input),
    data = JSON.parse(getCurrentSystemMessage(result.messages)!.sections!.failureRecovery!);
  assert.deepEqual(data.committedMemory.items, body.items);
  assert.equal(data.adoptsUnknownSummary, false);
  assert.throws(
    () => goalFailureReplanContext({ ...input, committedMemory: { ...memory, items: ['forged'] } }),
    { code: 'GOAL_RECOVERY_CONTEXT_INVALID' },
  );
  assert.throws(() => goalFailureReplanContext({ ...f, committedMemory: memory }), {
    code: 'GOAL_RECOVERY_CONTEXT_INVALID',
  });

  const larger = {
    ...body,
    items: [...body.items, '<'.repeat(20000), { kind: 'pending', text: '保留下一项验收' }],
  };
  const largerMemory = { ...larger, sha256: hash(larger) };
  const largerVerification = {
    ...next,
    memory: {
      ...next.memory,
      ref: { ...memoryRef, sha256: largerMemory.sha256 },
      itemsSha256: hash(larger.items),
    },
  };
  const bounded = goalFailureReplanContext({
    ...f,
    verification: { ...largerVerification, sha256: hash(largerVerification) },
    committedMemory: largerMemory,
  });
  const projection = JSON.parse(
    getCurrentSystemMessage(bounded.messages)!.sections!.failureRecovery!,
  ).committedMemory;
  assert.equal(projection.ref.sha256, largerMemory.sha256);
  assert.deepEqual(projection.items, [larger.items[0], larger.items[2]]);
  assert.equal(projection.omittedItems, 1);
  assert.equal(largerMemory.items.length, 3);
});
