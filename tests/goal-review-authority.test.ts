import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { PermissionService } from '../apps/api/permissions.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { mainReviewSnapshot, type MainExecutionAuthority } from '../apps/agent/goal-review-host.ts';
import {
  buildGoalReviewPrompt,
  parseGoalReviewInput,
  parseGoalReviewResult,
  reviewHash,
  GOAL_REVIEW_LIMITS,
} from '../apps/agent/goal-supervisor-protocol.ts';
import type { runGoalReview as RunReview } from '../apps/agent/goal-supervisor.ts';

const owner = 'authority-owner',
  session = 'authority-session',
  project = 'authority-project',
  mainRun = 'main-authority-run';
let buildRoot: string, parentSource: Uint8Array, workerSource: Uint8Array;
before(async () => {
  buildRoot = await mkdtemp(join(tmpdir(), 'lm-authority-build-'));
  const [parent, worker] = await Promise.all([
    build({
      entryPoints: [resolve('apps/agent/goal-supervisor.ts')],
      outfile: join(buildRoot, 'parent.mjs'),
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      write: false,
      logLevel: 'silent',
    }),
    build({
      entryPoints: [resolve('apps/agent/goal-supervisor-worker.ts')],
      outfile: join(buildRoot, 'worker.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node24',
      write: false,
      logLevel: 'silent',
    }),
  ]);
  parentSource = parent.outputFiles![0].contents;
  workerSource = worker.outputFiles![0].contents;
});
after(async () => {
  if (buildRoot) await rm(buildRoot, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'lm-review-authority-')),
    store = new Store(join(root, 'records.sqlite'));
  const service = new WorkflowService(store),
    permissions = new PermissionService(
      store,
      () => true,
      () => {},
    );
  service.create(
    owner,
    session,
    project,
    '继续制作并实际验证当前本地项目，不重复申请已有授权',
    'ark',
    {},
  );
  const created = service.enableSupervision(owner, session);
  service.begin(owner, created.id, mainRun);
  service.checkpoint(owner, created.id, mainRun, {
    phase: 'start',
    sourceVersion: 'a'.repeat(64),
    environmentVersion: 'b'.repeat(64),
  });
  const run: Run = {
    id: mainRun,
    goalId: created.id,
    sessionId: session,
    projectId: project,
    mode: 'ark',
    workMode: 'goal',
    status: 'completed',
    prompt: created.objective,
    text: '本轮尚未重跑，不等于权限被拒。',
    startedAt: created.createdAt,
  };
  store.put('run', owner, run);
  service.finishRun(owner, run);
  const goal = service.goal(owner, session)!;
  const authority: MainExecutionAuthority = {
    sourceRunId: mainRun,
    observedAt: new Date().toISOString(),
    permissionMode: permissions.info(owner).mode,
    permissionRevision: permissions.info(owner).revision,
    projectAccess: 'write',
    authorizedTools: permissions
      .plugins(owner)
      .flatMap((p) => (p.enabled ? p.tools : []))
      .filter((name) =>
        ['read_file', 'run_browser_playtest', 'inspect_playtest_capture'].includes(name),
      ),
    pendingCapabilityRequests: service.view(owner, session).requests,
    externalReceipts: 'none',
  };
  return {
    root,
    store,
    service,
    goal,
    authority,
    async close() {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
const messages = [
  { role: 'user' as const, text: '已授权在当前项目完成本地制作和测试。' },
  { role: 'assistant' as const, text: '先前已报告本地运行通过；本轮尚未重跑，仍需当前画面核验。' },
];
const decision = {
  action: 'change_strategy',
  summary: '审阅者不能执行不代表主Agent缺权限；在已有授权内继续核对真实返回。',
  newAttempts: [
    {
      hypothesis: '已有授权内的最小操作可澄清当前状态。',
      steps: ['主Agent核对当前回执并按原计划执行必要本地操作'],
      successSignal: '取得真实结果或实际拒绝，而非再次申请已有权限。',
    },
  ],
  completionAssessment: {
    status: 'not_ready',
    explanation: '允许执行不代表已通过验收。',
    missingEvidence: ['当前版本的真实质量核验'],
  },
};

test('a supervisor receives only the applicable game scope, without exposing unrelated declarations', async () => {
  const f = await fixture();
  try {
    const constraints = [
      { action: 'gameAssets', value: 'require', quote: 'asset-only-quote', messageId: 'scope' },
      { action: 'test', value: 'require', command: 'private-command', quote: 'private-command', messageId: 'work' },
    ] as const;
    const base = { ...f.authority, constraints };
    const general = mainReviewSnapshot(f.goal, undefined, messages, { ...base, gameTeamActive: false });
    assert.equal(general.hostExecution?.gameAssetsOnly, undefined);
    const asset = mainReviewSnapshot(f.goal, undefined, messages, { ...base, gameTeamActive: true });
    assert.equal(asset.hostExecution?.gameAssetsOnly, true);
    assert.match(buildGoalReviewPrompt(asset), /deliverableScope=game-assets/);
    assert.doesNotMatch(JSON.stringify(asset), /private-command|asset-only-quote/);
    const full = mainReviewSnapshot(f.goal, undefined, messages, {
      ...base, gameTeamActive: true, constraints: [...constraints, { ...constraints[0], value: 'forbid' }],
    });
    assert.equal(full.hostExecution?.gameAssetsOnly, undefined);
    assert.doesNotMatch(buildGoalReviewPrompt(full), /deliverableScope=game-assets/);
  } finally { await f.close(); }
});

test('host authority is separately scoped, included in input hashes, and never changes old unannotated snapshots', async () => {
  const f = await fixture();
  try {
    const legacy = mainReviewSnapshot(f.goal, undefined, messages),
      oldText = JSON.stringify(legacy),
      oldHash = reviewHash(oldText);
    assert(!('hostExecution' in legacy));
    assert.equal(JSON.stringify(parseGoalReviewInput(legacy)), oldText);
    assert.equal(
      reviewHash(JSON.stringify(mainReviewSnapshot(f.goal, undefined, messages))),
      oldHash,
    );
    const input = mainReviewSnapshot(f.goal, undefined, messages, f.authority),
      host = input.hostExecution!;
    assert.equal(host.goalId, f.goal.id);
    assert.equal(host.projectId, project);
    assert.equal(host.sessionId, session);
    assert.equal(host.sourceRunId, mainRun);
    assert.equal(host.contractHash, f.goal.contractHash);
    assert.equal(host.permissionMode, 'full');
    assert.equal(host.permissionRevision, 0);
    assert(host.authorizedTools.includes('run_browser_playtest'));
    assert.deepEqual(host.pendingCapabilityRequests, []);
    assert.notEqual(reviewHash(JSON.stringify(input)), oldHash);
    const prompt = buildGoalReviewPrompt(input),
      payload = /<review_snapshot untrusted="true">\n([\s\S]*)\n<\/review_snapshot>/.exec(
        prompt,
      )![1];
    assert.deepEqual(JSON.parse(payload), input);
    assert.match(prompt, /隔离边界只约束你这个审阅者/);
    assert.match(prompt, /未列出不等于未授权/);
    assert.match(prompt, /不能替代实际执行与最终验收/);
    assert.match(prompt, /pending\/unknown/);
    assert(Buffer.byteLength(JSON.stringify(input)) <= GOAL_REVIEW_LIMITS.inputBytes);
    assert(Buffer.byteLength(prompt) <= GOAL_REVIEW_LIMITS.promptBytes);
    assert.equal(
      parseGoalReviewResult(JSON.stringify(decision), input).completionAssessment.status,
      'not_ready',
    );
    assert.equal(
      parseGoalReviewResult(
        JSON.stringify({
          action: 'needs_user',
          summary: '实际还需要用户独有的目标选择。',
          newAttempts: [],
          question: '请确认目标中尚未决定的平台。',
          completionAssessment: {
            status: 'unknown',
            explanation: '权限足够不能代替用户作目标决定。',
            missingEvidence: ['用户的平台决定'],
          },
        }),
        input,
      ).action,
      'needs_user',
      'Full permission and no pending request must not mechanically erase genuine user questions',
    );
    assert.throws(
      () =>
        mainReviewSnapshot(f.goal, undefined, messages, {
          ...f.authority,
          sourceRunId: 'foreign-run',
        }),
      /不属于当前目标轮次/,
    );
  } finally {
    await f.close();
  }
});

test('strict authority rejects forged scopes, unknown fields, oversized lists and model-shaped observations; host projection excludes private processes', async () => {
  const f = await fixture();
  try {
    const unsafe = {
      ...f.authority,
      goalId: 'MODEL_FAKE_GOAL',
      transcript: 'PRIVATE_TRANSCRIPT_CANARY',
      tools: [{ id: 'PRIVATE_TOOL_CALL_ID' }],
      apiKey: 'PRIVATE_KEY_CANARY',
      childResult: 'PRIVATE_CHILD_CANARY',
    };
    const input = mainReviewSnapshot(
      f.goal,
      undefined,
      [...messages, { role: 'user', text: 'PRIVATE_SUPERVISOR_CANARY', origin: 'goal-supervisor' }],
      unsafe,
    );
    const raw = JSON.stringify(input);
    for (const canary of [
      'MODEL_FAKE_GOAL',
      'PRIVATE_TRANSCRIPT_CANARY',
      'PRIVATE_TOOL_CALL_ID',
      'PRIVATE_KEY_CANARY',
      'PRIVATE_CHILD_CANARY',
      'PRIVATE_SUPERVISOR_CANARY',
    ])
      assert(!raw.includes(canary));
    assert(
      raw.includes('read_file'),
      'Typed authorized names are metadata, not raw tool payload leakage',
    );
    for (const host of [
      { ...input.hostExecution!, goalId: 'foreign-goal' },
      { ...input.hostExecution!, contractHash: 'c'.repeat(64) },
      { ...input.hostExecution!, toolResults: [] },
      { ...input.hostExecution!, permissions: 'guess-full' },
      { ...input.hostExecution!, permissionMode: 'guess-full' },
      { ...input.hostExecution!, externalReceipts: 'assume-none' },
      { ...input.hostExecution!, authorizedTools: Array(65).fill('read_file') },
      {
        ...input.hostExecution!,
        pendingCapabilityRequests: Array(33).fill({ id: 'pending', pluginId: 'playtest' }),
      },
      {
        ...input.hostExecution!,
        pendingCapabilityRequests: [
          { id: 'request', pluginId: 'playtest', result: 'PRIVATE_RESULT' },
        ],
      },
    ])
      assert.throws(() => parseGoalReviewInput({ ...input, hostExecution: host }));
    assert.throws(() =>
      parseGoalReviewInput({ ...input, conversation: [{ role: 'tool', text: 'PRIVATE_TOOL' }] }),
    );
  } finally {
    await f.close();
  }
});

test('unknown host facts stay unknown; true pending permission and exclusive user questions retain needs_user and Workflow blocking', async () => {
  const f = await fixture();
  try {
    const pending = f.service.request(
      owner,
      session,
      project,
      'private-credential',
      '用户独有凭据尚未提供。',
    );
    const requests = f.service.view(owner, session).requests;
    assert.deepEqual(f.service.view('foreign-owner', session).requests, []);
    const input = mainReviewSnapshot(
      f.service.goal(owner, session)!,
      undefined,
      [...messages, { role: 'assistant', text: '目标内的私有站点需要用户账号，当前没有凭据。' }],
      {
        ...f.authority,
        permissionMode: 'unknown',
        projectAccess: 'unknown',
        authorizedTools: [],
        pendingCapabilityRequests: requests,
        externalReceipts: 'unknown',
      },
    );
    assert.equal(input.hostExecution!.permissionMode, 'unknown');
    assert.equal(input.hostExecution!.externalReceipts, 'unknown');
    assert.deepEqual(input.hostExecution!.pendingCapabilityRequests, [
      { id: pending.id, pluginId: pending.pluginId },
    ]);
    assert(!JSON.stringify(input.hostExecution).includes('用户独有凭据'));
    const raw = JSON.stringify({
      action: 'needs_user',
      summary: '确有当前用户独有凭据阻塞。',
      newAttempts: [],
      question: '请提供目标内私有站点的账号授权方式。',
      completionAssessment: {
        status: 'unknown',
        explanation: '真实依赖尚未解决，不进行猜测。',
        missingEvidence: ['用户凭据'],
      },
    });
    const parsed = parseGoalReviewResult(raw, input);
    assert.equal(parsed.action, 'needs_user');
    const intent = f.service.startReview(
      owner,
      session,
      f.service.goal(owner, session)!.revision,
    ).intent;
    const blocked = f.service.recordReview(
      owner,
      session,
      intent.id,
      { action: parsed.action, summary: parsed.summary + '\n' + parsed.question },
      { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    );
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.supervision!.status, 'needs_user');
    assert.equal(blocked.supervision!.totalTokens, 30);
    assert.equal(f.service.view(owner, session).requests[0].id, pending.id);
  } finally {
    await f.close();
  }
});

test(
  'the actual independent worker keeps zero tools while reading owner-scoped authority from a persistently hash-bound input',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const f = await fixture();
    let executor: IsolatedExecutor | undefined;
    try {
      await mkdir(join(f.root, 'apps/agent'), { recursive: true });
      await mkdir(join(f.root, 'dist/runtime'), { recursive: true });
      await writeFile(join(f.root, 'apps/agent/goal-supervisor.mjs'), parentSource);
      await writeFile(join(f.root, 'dist/runtime/goal-supervisor-worker.cjs'), workerSource);
      const module = (await import(
        pathToFileURL(join(f.root, 'apps/agent/goal-supervisor.mjs')).href
      )) as { runGoalReview: typeof RunReview };
      executor = new IsolatedExecutor(join(f.root, 'runtime'));
      const input = mainReviewSnapshot(f.goal, undefined, messages, f.authority),
        text = JSON.stringify(input),
        id = 'private-review',
        inputHash = reviewHash(text),
        original = JSON.stringify(decision);
      f.store.put('goal-review-input', owner, {
        id,
        goalId: f.goal.id,
        projectId: project,
        sessionId: session,
        runId: mainRun,
        text,
        sha256: inputHash,
        bytes: Buffer.byteLength(text),
      });
      const stored = f.store.get('goal-review-input', id, owner);
      let calls = 0;
      const result = await module.runGoalReview({
        executor,
        input,
        invoke: async (prompt, signal) => {
          calls++;
          assert(!signal.aborted);
          const payload = JSON.parse(
            /<review_snapshot untrusted="true">\n([\s\S]*)\n<\/review_snapshot>/.exec(prompt)![1],
          );
          assert.deepEqual(payload, input);
          assert(payload.hostExecution);
          assert(payload.hostExecution.authorizedTools.includes('run_browser_playtest'));
          assert.equal(payload.hostExecution.pendingCapabilityRequests.length, 0);
          assert.equal(reviewHash(JSON.stringify(payload)), inputHash);
          assert.deepEqual(
            f.store.get('goal-review-input', id, owner),
            stored,
            'The same input is saved before invocation',
          );
          assert.equal(f.store.get('goal-review-input', id, 'foreign-owner'), undefined);
          assert(!Object.hasOwn(payload, 'tools'));
          assert(!Object.hasOwn(payload, 'transcript'));
          assert(!Object.hasOwn(payload, 'subagents'));
          return original;
        },
      });
      assert.equal(calls, 1);
      assert.notEqual(result.audit.workerPid, process.pid);
      assert.equal(result.audit.inputHash, inputHash);
      assert.equal(result.audit.responseHash, reviewHash(original));
      assert.equal(result.audit.security.writeAllowed, false);
      assert.equal(result.audit.security.networkProbeDenied, true);
      assert.equal(result.result.action, 'change_strategy');
      assert.deepEqual(f.store.get('goal-review-input', id, owner), stored);
      assert.deepEqual(result.result, decision);
      assert.equal(
        f.service.goal(owner, session)!.status,
        'reviewing',
        'A worker suggestion cannot complete or alter the Goal',
      );
    } finally {
      await executor?.close();
      await f.close();
    }
  },
);
