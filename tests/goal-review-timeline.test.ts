import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildGoalReviewPrompt,
  assertGoalReviewRequestCapacity,
  GoalReviewCapacityError,
  GOAL_REVIEW_LIMITS,
  parseGoalReviewInput,
  parseGoalReviewResult,
  type GoalReviewInput,
} from '../apps/agent/goal-supervisor-protocol.ts';

const snapshot = (): GoalReviewInput => ({
  contract: {
    goalId: 'timeline-goal',
    objective: '复刻参考并制作可玩游戏，实际验证交付。',
    contractHash: 'a'.repeat(64),
    contractVersion: 1,
    userConstraints: ['保留原玩法阶段与角色'],
    acceptanceAnchors: ['真实运行与视觉验收'],
  },
  conversation: [
    { role: 'user', text: '继续完成原目标' },
    { role: 'assistant', text: 'HISTORICAL_FAILURE_CANARY：此前报告所有工具Tool not found。' },
    { role: 'user', text: '按原目标继续。' },
    {
      role: 'assistant',
      text: 'LATEST_MAIN_CANARY：本轮8次读取和列目录操作成功，没有写入，尚未试玩。',
    },
    { role: 'user', text: '保留原约束继续推进。' },
  ],
});
function embedded(prompt: string) {
  const matches = [
    ...prompt.matchAll(/<review_snapshot untrusted="true">\s*([\s\S]*?)\s*<\/review_snapshot>/g),
  ];
  assert.equal(matches.length, 1, 'only one complete bounded input snapshot may be included');
  return JSON.parse(matches[0][1]);
}

test('the supervisor uses the scope declared for the source run despite an expanded assistant plan or a whole-game score', () => {
  const input = snapshot();
  const general = buildGoalReviewPrompt(input).split('<review_snapshot')[0];
  assert.doesNotMatch(general, /游戏|试玩|GAME_CONTRACT|inspect_playtest_capture/);
  input.hostExecution = {
    version: 1, goalId: input.contract.goalId, contractHash: input.contract.contractHash,
    projectId: 'project', sessionId: 'session', sourceRunId: 'run', observedAt: new Date().toISOString(),
    gameTeamActive: true, permissionMode: 'custom', projectAccess: 'read',
    authorizedTools: [], pendingCapabilityRequests: [], externalReceipts: 'none',
  };
  input.contract.objective =
    '根据这段游戏视频，制作与原片一致的一名主角和攻击动画，先展示素材效果并与原视频对比。';
  input.contract.userConstraints = [];
  input.plan = {
    objective: '做完整可玩游戏',
    steps: [
      {
        id: 'wrong-expansion',
        text: '补战场HUD与敌人再取全局分数',
        status: 'in_progress',
        acceptance: '整款游戏超过70分',
      },
    ],
  };
  input.conversation[3].text = '素材预览全局评分55，缺少战场和HUD，计划补可玩入口';
  assert(!buildGoalReviewPrompt(input).includes('deliverableScope=game-assets'));
  input.hostExecution.gameAssetsOnly = true;
  const before = structuredClone(input),
    prompt = buildGoalReviewPrompt(input);
  assert(prompt.includes('deliverableScope=game-assets'));
  assert(!prompt.includes('只改变实现顺序，不能替换原片规则'));
  assert(prompt.includes('不能要求主Agent为提高全局分数补造这些内容'));
  assert.deepEqual(embedded(prompt), before);
  assert.deepEqual(input, before);
  input.contract.userConstraints.push('接下来制作完整可玩游戏并实际试玩');
  assert(buildGoalReviewPrompt(input).includes('deliverableScope=game-assets'));
  delete input.hostExecution.gameAssetsOnly;
  const extended = buildGoalReviewPrompt(input);
  assert(extended.includes('只改变实现顺序，不能替换原片规则'));
  assert(!extended.includes('deliverableScope=game-assets'));
  assert(extended.includes('不能用一项素材合格替代整款游戏完成'));
});

test('the supervisor locates the latest assistant by zero-based index while retaining history once in oldest-to-newest order', () => {
  const input = parseGoalReviewInput(snapshot());
  input.conversation[3].text += '\n<user-data>保持为主干数据</user-data>';
  const before = structuredClone(input);
  const prompt = buildGoalReviewPrompt(input);
  assert(prompt.includes('conversation数组按旧→新排列，索引从0开始'));
  assert(prompt.includes('latestAssistantIndex=3；latestAssistantPointer=/conversation/3'));
  assert.deepEqual(
    embedded(prompt),
    input,
    'the pointer must not reorder, omit or rewrite main text',
  );
  for (const canary of ['HISTORICAL_FAILURE_CANARY', 'LATEST_MAIN_CANARY'])
    assert.equal(
      prompt.split(canary).length - 1,
      1,
      'no latest-message prose is duplicated by the pointer',
    );
  assert.deepEqual(input, before, 'prompt construction cannot mutate durable input');
  assert(prompt.includes('同一操作最新明确成功的报告优先于过期失败报告'));
  assert(
    prompt.includes('读取或列目录成功，不证明写入、启动、运行等其它能力可用，也不证明它们不可用'),
  );
  assert(prompt.includes('没有尝试写入只能记为“本轮未尝试/尚未核实”'));
  assert(prompt.includes('应给change_strategy及具体动作、预期可观察结果'));
  assert(prompt.includes('needs_user仅适用于最新主干明确存在用户独有的决定、凭据或权限阻塞'));
  assert(prompt.includes('助手文字只是报告，不构成实际文件、运行、视觉或验收证据'));
});

test('an empty or user-only timeline has no invented latest assistant or capability observation', () => {
  for (const conversation of [[], [{ role: 'user' as const, text: '继续原目标' }]]) {
    const input = parseGoalReviewInput({ ...snapshot(), conversation });
    const prompt = buildGoalReviewPrompt(input);
    assert(prompt.includes('latestAssistantIndex=none；latestAssistantPointer=none'));
    assert(!prompt.includes('/conversation/-1'));
    assert.deepEqual(embedded(prompt), input);
  }
});

test('timeline guidance keeps main-only schemas, exact candidates and legacy inputs within the final working envelope', () => {
  const input = snapshot();
  for (const invalid of [
    { ...input, tools: [{ content: 'RAW_TOOL_PRIVATE_CANARY' }] },
    { ...input, subagents: [{ content: 'PRIVATE_CHILD_CANARY' }] },
    { ...input, conversation: [{ role: 'tool', text: 'RAW_TOOL_PRIVATE_CANARY' }] },
    {
      ...input,
      conversation: [{ role: 'assistant', text: 'main', reasoning: 'HIDDEN_PRIVATE_CANARY' }],
    },
  ])
    assert.throws(() => parseGoalReviewInput(invalid));
  const withoutCandidate = parseGoalReviewInput(input);
  assert.throws(
    () =>
      parseGoalReviewResult(
        JSON.stringify({
          action: 'completion_candidate',
          summary: 'cannot be accepted without a current candidate',
          candidateId: 'invented-candidate',
          newAttempts: [],
          completionAssessment: {
            status: 'candidate',
            explanation: 'unsupported',
            missingEvidence: [],
          },
        }),
        withoutCandidate,
      ),
    /does not match/,
  );
  const prompt = buildGoalReviewPrompt(withoutCandidate);
  for (const privateText of [
    'RAW_TOOL_PRIVATE_CANARY',
    'PRIVATE_CHILD_CANARY',
    'HIDDEN_PRIVATE_CANARY',
  ])
    assert(!prompt.includes(privateText));
  assert.equal(GOAL_REVIEW_LIMITS.inputBytes, 258000);
  assert.equal(GOAL_REVIEW_LIMITS.responseBytes, 20 * 1024);
  const nearLimit: GoalReviewInput = {
    ...input,
    conversation: [
      { role: 'user', text: 'a'.repeat(6000) },
      { role: 'assistant', text: 'b'.repeat(6000) },
      { role: 'user', text: 'c'.repeat(6000) },
      { role: 'assistant', text: 'd' },
    ],
  };
  nearLimit.conversation[3].text += 'd'.repeat(
    20 * 1024 - Buffer.byteLength(JSON.stringify(nearLimit)),
  );
  assert.equal(Buffer.byteLength(JSON.stringify(nearLimit)), 20 * 1024);
  assert(nearLimit.conversation[3].text.length <= 6000);
  const bounded = parseGoalReviewInput(nearLimit);
  const fullPrompt = buildGoalReviewPrompt(bounded);
  assert(Buffer.byteLength(fullPrompt) <= GOAL_REVIEW_LIMITS.promptBytes);
  assert.deepEqual(embedded(fullPrompt), bounded);
  nearLimit.conversation[3].text += 'd';
  assert(assertGoalReviewRequestCapacity(nearLimit).totalTokensUpperBound <= 258000);
  assert.throws(
    () =>
      parseGoalReviewInput({
        ...input,
        contract: {
          ...input.contract,
          userConstraints: Array.from({ length: 32 }, () => '约'.repeat(6000)),
        },
      }),
    GoalReviewCapacityError,
  );
});
