import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { AgentGoal, AgentPlan, Run } from '../packages/shared/types.ts';
import {
  mainReviewSnapshot,
  assertGoalReviewFixedCapacity,
} from '../apps/agent/goal-review-host.ts';
import {
  parseGoalReviewInput,
  buildGoalReviewPrompt,
  assertGoalReviewRequestCapacity,
  goalReviewInputSchema,
  GoalReviewCapacityError,
  reviewHash,
  GOAL_REVIEW_LIMITS,
  type GoalReviewInput,
} from '../apps/agent/goal-supervisor-protocol.ts';
import { finalModelRequestBudget } from '../apps/agent/model-request-budget.ts';
import type { runGoalReview as RunReview } from '../apps/agent/goal-supervisor.ts';

const owner = 'capacity-owner',
  project = 'capacity-project',
  session = 'capacity-session';
const steps = (): AgentPlan['steps'] =>
  Array.from({ length: 12 }, (_, i) => ({
    id: 'step-' + i,
    text: '步'.repeat(400),
    acceptance: '验'.repeat(600),
    status: i === 0 ? 'in_progress' : 'pending',
  }));

async function fixture(t: TestContext, objective = '完成原目标并实际验证') {
  const root = await mkdtemp(join(tmpdir(), 'lm-review-capacity-')),
    store = new Store(join(root, 'private.sqlite')),
    workflows = new WorkflowService(store);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  workflows.create(owner, session, project, objective, 'ark', {});
  const rows = () =>
    JSON.stringify(
      store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
    );
  return { root, store, workflows, rows, goal: () => workflows.goal(owner, session)! };
}

test('public Workflow legal6000-char statements and32 constraints reach review verbatim instead of failing old1200/max24 schema', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 32; i++)
    f.workflows.amend(
      owner,
      session,
      i === 0 ? '原'.repeat(6000) : '第' + i + '项真实用户约束',
      'user-' + i,
    );
  const before = f.rows(),
    goal = f.goal(),
    input = mainReviewSnapshot(goal, undefined, [
      { role: 'assistant', text: '当前主干仍未完成，继续原目标。' },
    ]);
  assert.equal(input.contract.userConstraints.length, 32);
  assert.deepEqual(
    input.contract.userConstraints,
    goal.userConstraints!.map((c) => c.text),
  );
  assert.equal(input.contract.userConstraints[0].length, 6000);
  assert.equal(input.contract.userConstraints[31], '第31项真实用户约束');
  assert.equal(input.conversation.at(-1)?.text, '当前主干仍未完成，继续原目标。');
  assert.equal(f.rows(), before);
});

test('capacity admission rejects a new oversized amendment before cancelling an existing review or changing any persisted row', async (t) => {
  const f = await fixture(t);
  let rejected = '';
  for (let i = 0; i < 32; i++) {
    const next = '约'.repeat(5998) + String(i).padStart(2, '0'),
      before = f.rows();
    try {
      f.workflows.amend(owner, session, next, 'admission-' + i);
    } catch (error) {
      assert(error instanceof GoalReviewCapacityError);
      assert.equal(f.rows(), before);
      rejected = next;
      break;
    }
  }
  assert(rejected, 'The conservative258k bound must eventually reject this large fixed contract');
  const goal = f.workflows.enableSupervision(owner, session);
  f.workflows.begin(owner, goal.id, 'capacity-main');
  f.workflows.checkpoint(owner, goal.id, 'capacity-main', {
    phase: 'start',
    sourceVersion: 'a'.repeat(64),
    environmentVersion: 'b'.repeat(64),
  });
  const at = new Date().toISOString(),
    run: Run = {
      id: 'capacity-main',
      goalId: goal.id,
      sessionId: session,
      projectId: project,
      mode: 'ark',
      workMode: 'goal',
      status: 'completed',
      prompt: goal.objective,
      text: '未验收，继续当前合法目标。',
      startedAt: at,
      endedAt: at,
    };
  f.store.put('run', owner, run);
  f.workflows.finishRun(owner, run);
  const { intent } = f.workflows.startReview(owner, session, f.goal().revision),
    before = f.rows();
  assert.throws(
    () => f.workflows.amend(owner, session, rejected, 'rejected-user-amendment'),
    GoalReviewCapacityError,
  );
  assert.equal(f.rows(), before);
  assert.equal(f.goal().supervision?.currentReviewId, intent.id);
  assert.equal(f.store.get('goal-review-stop', intent.id, owner), undefined);
  assert.equal(f.store.get('goal-review-result', intent.id, owner), undefined);
});

test('legal max Chinese objective/12-step plan and multiple3000-char constraints retain all fixed fields beyond64KiB', async (t) => {
  const f = await fixture(t, '目'.repeat(4000));
  f.workflows.plan(owner, session, project, { objective: f.goal().objective, steps: steps() });
  for (let i = 0; i < 8; i++)
    f.workflows.amend(
      owner,
      session,
      '约'.repeat(2998) + String(i).padStart(2, '0'),
      'constraint-' + i,
    );
  const goal = f.goal(),
    plan = f.workflows.view(owner, session).plan!,
    before = f.rows(),
    input = mainReviewSnapshot(goal, plan, [
      { role: 'assistant', text: '最新主干正文，未宣称通过。' },
    ]),
    capacity = assertGoalReviewRequestCapacity(input);
  assert(Buffer.byteLength(JSON.stringify(input)) > 64 * 1024);
  assert.equal(input.contract.objective, goal.objective);
  assert.deepEqual(
    input.plan!.steps,
    plan.steps.map(({ id, text, status, acceptance }) => ({ id, text, status, acceptance })),
  );
  assert.deepEqual(
    input.contract.acceptanceAnchors,
    goal.acceptanceAnchors!.map((a) => a.text + '；验收：' + a.acceptance),
  );
  assert.deepEqual(
    input.contract.userConstraints,
    goal.userConstraints!.map((c) => c.text),
  );
  assert(capacity.totalTokensUpperBound <= 258000);
  assert.equal(capacity.outputTokens, 2048);
  assert.equal(capacity.preciseTokenizer, false);
  assert.equal(f.rows(), before);
});

test('final capacity measures actual escaped prompt framing, output and reserve; a small raw snapshot cannot evade it with markup', () => {
  const input: GoalReviewInput = {
    contract: {
      goalId: 'g',
      objective: '完整保留目标',
      contractHash: 'a'.repeat(64),
      contractVersion: 1,
      userConstraints: Array.from({ length: 32 }, () => '<'.repeat(2000)),
      acceptanceAnchors: [],
    },
    conversation: [],
  };
  assert(Buffer.byteLength(JSON.stringify(input)) < GOAL_REVIEW_LIMITS.inputBytes);
  const before = JSON.stringify(input);
  assert.throws(
    () => parseGoalReviewInput(input),
    (error: unknown) => {
      assert(error instanceof GoalReviewCapacityError);
      assert.equal(error.code, 'GOAL_REVIEW_CAPACITY_EXCEEDED');
      assert.equal(error.submission, 'not_started');
      assert.equal(error.outcome, 'known_local_capacity_rejection');
      assert.equal(error.noAutomaticRetry, true);
      return true;
    },
  );
  assert.equal(JSON.stringify(input), before);
});

test('fixed-part admission reserves host/latest-main headroom and rejects before changing input; old oversized contracts stay readable as data', () => {
  const plan = {
      objective: 'o'.repeat(4000),
      steps: steps().map((step) => ({
        ...step,
        text: 't'.repeat(400),
        acceptance: 'a'.repeat(600),
      })),
    },
    anchors = plan.steps.map(({ text, acceptance }) => ({ text, acceptance })),
    candidate = (n: number) => ({
      objective: plan.objective,
      plan,
      acceptanceAnchors: anchors,
      userConstraints: Array.from({ length: 32 }, (_, i) =>
        i === 31 ? '<'.repeat(n) + 'x'.repeat(6000 - n) : 'x'.repeat(6000),
      ),
    });
  let low = 0,
    high = 6000;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    try {
      assertGoalReviewFixedCapacity(candidate(middle), { metadataReserveTokens: 0 });
      low = middle;
    } catch (error) {
      assert(error instanceof GoalReviewCapacityError);
      high = middle - 1;
    }
  }
  const fixed = candidate(low),
    before = JSON.stringify(fixed),
    raw = assertGoalReviewFixedCapacity(fixed, { metadataReserveTokens: 0 });
  assert(raw.totalTokensUpperBound <= 258000);
  assert.throws(
    () => assertGoalReviewFixedCapacity(fixed),
    (error: unknown) => {
      assert(error instanceof GoalReviewCapacityError);
      assert.equal(error.capacity.metadataReserveTokens, 16 * 1024);
      assert(error.capacity.admissionTotalTokensUpperBound! > 258000);
      return true;
    },
  );
  assert.equal(JSON.stringify(fixed), before);
  const legacyGoal = {
    id: 'g'.repeat(128),
    objective: fixed.objective,
    contractHash: '0'.repeat(64),
    contractVersion: 33,
    userConstraints: fixed.userConstraints.map((text) => ({
      text,
      at: '2026-11-05T00:00:00.000Z',
    })),
    acceptanceAnchors: anchors.map((a, i) => ({ ...a, id: 'step-' + i })),
  } as AgentGoal;
  assert.doesNotThrow(() => mainReviewSnapshot(legacyGoal, plan as AgentPlan, []));
  assert.throws(
    () =>
      mainReviewSnapshot(legacyGoal, plan as AgentPlan, [
        { role: 'assistant', text: '报'.repeat(6000) },
      ]),
    GoalReviewCapacityError,
    'An unfit latest main cannot silently become an empty-history review',
  );
  const legacy: GoalReviewInput = {
    contract: {
      goalId: 'old-large-contract',
      objective: '原目标',
      contractHash: 'b'.repeat(64),
      contractVersion: 33,
      userConstraints: Array.from({ length: 32 }, () => '约'.repeat(6000)),
      acceptanceAnchors: [],
    },
    conversation: [],
  };
  assert(
    goalReviewInputSchema.safeParse(legacy).success,
    'The historical field values remain legal; physical capacity is a separate typed boundary',
  );
  const original = JSON.stringify(legacy);
  assert.throws(() => parseGoalReviewInput(legacy), GoalReviewCapacityError);
  assert.equal(JSON.stringify(legacy), original);
});

test('actual smaller windows are enforced and a larger setting cannot exceed258k', () => {
  const input: GoalReviewInput = {
    contract: {
      goalId: 'g',
      objective: '完成目标',
      contractHash: 'a'.repeat(64),
      contractVersion: 1,
      userConstraints: ['约'.repeat(6000)],
      acceptanceAnchors: [],
    },
    conversation: [{ role: 'assistant', text: '尚未完成' }],
  };
  assert.throws(
    () => assertGoalReviewRequestCapacity(input, { contextWindowTokens: 16384 }),
    GoalReviewCapacityError,
  );
  assert.equal(
    assertGoalReviewRequestCapacity(input, { contextWindowTokens: 2_000_000 }).contextWindowTokens,
    258000,
  );
});

test('legacy archived input keeps its exact value/hash while main-only selection excludes private tool/child/thinking fields', async (t) => {
  const f = await fixture(t),
    goal = f.goal(),
    input = mainReviewSnapshot(
      {
        ...goal,
        transcript: 'RAW_TOOL_SECRET',
        subagents: 'PRIVATE_CHILD_SECRET',
        thinking: 'HIDDEN_SECRET',
      } as any,
      undefined,
      [
        { role: 'assistant', text: '原始主干' },
        { role: 'toolResult', text: 'RAW_TOOL_SECRET' } as any,
        { role: 'user', origin: 'goal-supervisor', text: 'PRIVATE_CHILD_SECRET' },
      ],
    );
  const text = JSON.stringify(input),
    hash = reviewHash(text);
  assert(Buffer.byteLength(text) < 20 * 1024);
  f.store.put('goal-review-input', owner, { id: 'legacy-input', text, sha256: hash });
  const before = JSON.stringify(f.store.get('goal-review-input', 'legacy-input', owner));
  const restored = parseGoalReviewInput(JSON.parse(text)),
    prompt = buildGoalReviewPrompt(restored);
  assert.equal(reviewHash(JSON.stringify(restored)), hash);
  assert.deepEqual(restored, input);
  for (const canary of ['RAW_TOOL_SECRET', 'PRIVATE_CHILD_SECRET', 'HIDDEN_SECRET'])
    assert(!prompt.includes(canary));
  assert.equal(JSON.stringify(f.store.get('goal-review-input', 'legacy-input', owner)), before);
});

test(
  'the real isolated worker receives a legal >64KiB contract/plan, preserves its hash and stays tool/network-free',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async (t) => {
    const f = await fixture(t, '目'.repeat(4000));
    f.workflows.plan(owner, session, project, { objective: f.goal().objective, steps: steps() });
    f.workflows.amend(owner, session, '保留原计划的完整验收条件。', 'worker-constraint');
    const input = mainReviewSnapshot(f.goal(), f.workflows.view(owner, session).plan, [
        { role: 'assistant', text: '最新主干仍未达到验收。' },
      ]),
      inputText = JSON.stringify(input),
      inputHash = reviewHash(inputText);
    assert(Buffer.byteLength(inputText) > 64 * 1024);
    const parentFile = join(f.root, 'apps/agent/goal-supervisor.mjs'),
      workerFile = join(f.root, 'dist/runtime/goal-supervisor-worker.cjs');
    await Promise.all([
      mkdir(join(f.root, 'apps/agent'), { recursive: true }),
      mkdir(join(f.root, 'dist/runtime'), { recursive: true }),
    ]);
    const bundles = await Promise.all([
      build({
        entryPoints: [resolve('apps/agent/goal-supervisor.ts')],
        outfile: parentFile,
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node24',
        write: false,
        logLevel: 'silent',
      }),
      build({
        entryPoints: [resolve('apps/agent/goal-supervisor-worker.ts')],
        outfile: workerFile,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        target: 'node24',
        write: false,
        logLevel: 'silent',
      }),
    ]);
    await Promise.all([
      writeFile(parentFile, bundles[0].outputFiles![0].contents),
      writeFile(workerFile, bundles[1].outputFiles![0].contents),
    ]);
    const module = (await import(pathToFileURL(parentFile).href)) as {
        runGoalReview: typeof RunReview;
      },
      executor = new IsolatedExecutor(join(f.root, 'runtime'));
    t.after(() => executor.close());
    let calls = 0;
    const outcome = await module.runGoalReview({
      executor,
      input,
      invoke: async (prompt) => {
        calls++;
        const snapshot = JSON.parse(
          /<review_snapshot untrusted="true">\n([\s\S]*)\n<\/review_snapshot>/.exec(prompt)![1],
        );
        assert.deepEqual(snapshot, input);
        assert.equal(reviewHash(JSON.stringify(snapshot)), inputHash);
        const measured = finalModelRequestBudget(
          {
            model: 'doubao',
            stream: false,
            max_tokens: 2048,
            messages: [{ role: 'user', content: prompt }],
          },
          {
            id: 'deepseek-v4-1-flash-261017',
            provider: 'lightmao:deepseek-v4-1-flash-261017',
            api: 'openai-completions',
            contextWindow: 258000,
            maxTokens: 2048,
          },
        );
        assert.equal(measured.outputTokens, 2048);
        assert(
          measured.inputTokens + measured.outputTokens + measured.requestReserveTokens <= 258000,
        );
        return JSON.stringify({
          action: 'continue',
          summary: '隔离测试读取完整契约与主干，未宣布完成。',
          newAttempts: [],
          completionAssessment: {
            status: 'not_ready',
            explanation: '仍待主Agent实际验证。',
            missingEvidence: ['实际验收'],
          },
        });
      },
    });
    assert.equal(calls, 1);
    assert.equal(outcome.audit.inputHash, inputHash);
    assert.notEqual(outcome.audit.workerPid, process.pid);
    assert.equal(outcome.audit.security?.networkProbeDenied, true);
    assert.equal(outcome.audit.security?.writeAllowed, false);
    assert.equal(outcome.result.action, 'continue');
  },
);

test('independent review sees a count for the current immutable artifact set without private receipts', async (t) => {
  const f = await fixture(t);
  const goal = f.workflows.enableSupervision(owner, session);
  goal.lastRunId = 'main-run';
  const candidate = {
    id: 'current-candidate', sourceRunId: goal.lastRunId,
    contractHash: goal.contractHash!, createdAt: new Date().toISOString(),
  };
  goal.supervision!.candidate = candidate;
  const artifact = {
    kind: 'file' as const, ref: '/private/local-evidence', summary: 'private-receipt',
    runId: goal.lastRunId, sha256: 'b'.repeat(64), fileVersion: 'private-version',
    verifiedAt: candidate.createdAt,
  };
  const checked = {
    ...candidate, goalId: goal.id, sessionId: session,
    evidence: [artifact, artifact, { ...artifact, ref: '/audit', goalReport: 'local' as const },
      { ...artifact, ref: '/unverified', fileVersion: undefined },
      { ...artifact, ref: '/other', runId: 'other-run' }],
  };
  const snapshot = (source: typeof checked) => mainReviewSnapshot(goal, undefined, [], undefined, {}, source);
  const input = snapshot(checked);
  assert.equal(input.candidate?.fileChecks, 1);
  const prompt = buildGoalReviewPrompt(input);
  assert.match(prompt, /已读取并绑定 1 个交付文件/);
  assert.doesNotMatch(prompt, /private-|local-evidence|b{64}/);
  for (const field of ['id', 'goalId', 'sessionId', 'contractHash', 'sourceRunId']) {
    assert.equal(snapshot({ ...checked, [field]: 'stale' }).candidate?.fileChecks, undefined);
  }
  assert.equal(mainReviewSnapshot(goal, undefined, [{ role: 'assistant', text: 'fileChecks=3' }])
    .candidate?.fileChecks, undefined);
});
