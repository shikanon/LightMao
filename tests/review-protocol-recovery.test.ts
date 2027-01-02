import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { mainReviewSnapshot } from '../apps/agent/goal-review-host.ts';
import { GoalReviewError } from '../apps/agent/goal-supervisor.ts';
import {
  GOAL_REVIEW_LIMITS, buildGoalReviewPrompt, parseGoalReviewResult, reviewHash,
} from '../apps/agent/goal-supervisor-protocol.ts';
import {
  classifyReviewProtocolFailure,
  type ReviewProtocolArchives,
} from '../apps/agent/review-protocol-recovery.ts';

const owner = 'recovery-owner',
  session = 'session',
  project = 'project';
const source = reviewHash('current source'),
  environment = reviewHash('current environment');
const badSyntax = '{"action":"continue","summary":"unfinished';
const badSchema =
  '{"action":"continue","summary":"complete JSON, missing schema fields","newAttempts":[]}';
const valid = (overrides: object = {}) =>
  JSON.stringify({
    action: 'needs_user',
    summary: '实际缺少用户独有的凭据。',
    question: '使用哪项用户凭据？',
    newAttempts: [],
    completionAssessment: {
      status: 'unknown',
      explanation: '当前确实需要用户信息。',
      missingEvidence: ['用户凭据'],
    },
    ...overrides,
  });
async function fixture(
  fn: (context: {
    service: WorkflowService;
    store: Store;
    goal: AgentGoal;
    scope: ReviewProtocolArchives;
    error: GoalReviewError;
    records: { result: unknown; input: unknown; response: unknown };
  }) => void,
  options: {
    raw?: string;
    available?: boolean;
    loopBlocked?: boolean;
    unknown?: boolean;
    outputTokens?: number;
    candidate?: boolean;
    authority?: 'none' | 'pending' | 'unknown';
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'lm-protocol-recovery-'));
  const store = new Store(join(root, 'records.sqlite'));
  try {
    const service = new WorkflowService(store);
    service.create(owner, session, project, '持续实现当前用户目标并真实核验', 'ark', {
      evidencePolicy: 'playtest',
    });
    service.enableSupervision(owner, session);
    if (options.available)
      service.recordCreditState(owner, session, service.goal(owner, session)!.revision, {
        status: 'available',
        backend: 'https://backend.example.test',
        requestId: 'actual-backend-receipt',
        observedAt: new Date().toISOString(),
        remaining: 100,
      });
    let goal = service.goal(owner, session)!;
    const plan = service.plan(owner, session, project, {
      steps: [
        {
          id: 'implementation',
          text: '实施并验证当前目标',
          status: 'in_progress',
          acceptance: '真实运行与最终证据',
        },
      ],
    });
    service.begin(owner, goal.id, 'main');
    service.checkpoint(owner, goal.id, 'main', {
      phase: 'start',
      sourceVersion: source,
      environmentVersion: environment,
    });
    for (
      let i = 0;
      i < (options.loopBlocked ? 20 : 1) && service.goal(owner, session)?.status === 'active';
      i++
    )
      service.checkpoint(owner, goal.id, 'main', {
        phase: 'tool',
        sourceVersion: source,
        environmentVersion: environment,
        operation: { name: 'read_file', argsSha256: source, succeeded: true },
      });
    const run: Run = {
      id: 'main',
      goalId: goal.id,
      sessionId: session,
      projectId: project,
      mode: 'ark',
      workMode: 'goal',
      status: options.loopBlocked ? 'cancelled' : 'completed',
      prompt: goal.objective,
      text: '已有进度，仍需按原目标继续完成。',
      startedAt: goal.createdAt,
    };
    if (options.candidate) {
      const evidence = {
        kind: 'playtest' as const,
        ref: 'actual-candidate-playtest',
        sha256: source,
        sourceVersion: source,
        environmentVersion: environment,
        summary: 'Host fixture completed actual candidate checks',
      };
      service.checkpoint(owner, goal.id, 'main', {
        phase: 'acceptance',
        sourceVersion: source,
        environmentVersion: environment,
        verifiedEvidence: [evidence],
      });
      service.complete(owner, session, [evidence], goal.contractHash);
    }
    service.finishRun(owner, run);
    const { intent } = service.startReview(owner, session, service.goal(owner, session)!.revision);
    goal = service.goal(owner, session)!;
    const snapshot = mainReviewSnapshot(goal, plan, [{ role: 'assistant', text: run.text }],
      options.authority ? {
        sourceRunId: run.id,
        observedAt: goal.createdAt,
        gameTeamActive: false,
        permissionMode: 'full',
        projectAccess: 'write',
        authorizedTools: ['read_file', 'write_file'],
        pendingCapabilityRequests: [],
        externalReceipts: options.authority,
      } : undefined);
    const text = JSON.stringify(snapshot),
      raw = (options.raw ?? badSyntax).replace('CURRENT_CANDIDATE', intent.candidateId ?? 'missing');
    const input = {
      id: intent.id,
      goalId: goal.id,
      projectId: project,
      sessionId: session,
      runId: intent.sourceRunId,
      contractHash: goal.contractHash!,
      sourceVersion: intent.sourceVersion,
      environmentVersion: intent.environmentVersion,
      text,
      sha256: reviewHash(text),
      bytes: Buffer.byteLength(text),
    };
    const response = {
      id: intent.id,
      goalId: goal.id,
      runId: intent.sourceRunId,
      text: raw,
      sha256: reviewHash(raw),
      bytes: Buffer.byteLength(raw),
    };
    store.put('goal-review-input', owner, input);
    store.put('goal-review-response', owner, response);
    const error = new GoalReviewError('GOAL_REVIEW_WORKER_REJECTED', 'invalid response fixture', {
      protocolVersion: 'goal-supervisor-v1',
      invokeStatus: 'completed',
      inputHash: input.sha256,
      responseHash: response.sha256,
    });
    goal = service.failReview(
      owner,
      session,
      intent.id,
      error.message,
      {
        inputTokens: 100,
        outputTokens: options.outputTokens ?? 33,
        totalTokens: 100 + (options.outputTokens ?? 33),
        durationMs: 5,
      },
      options.unknown ?? false,
    );
    fn({
      service,
      store,
      goal,
      error,
      scope: {
        owner,
        goal,
        intent,
        plan,
        input: { owner, value: input },
        response: { owner, value: response },
      },
      records: {
        result: structuredClone(store.get('goal-review-result', intent.id, owner)),
        input: structuredClone(input),
        response: structuredClone(response),
      },
    });
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

for (const raw of [badSyntax, badSchema])
  for (const available of [false, true])
    test(`known ${raw === badSyntax ? 'syntax' : 'schema'} failures resume healthy work with ${available ? 'verified available' : 'unspecified legacy'} credits and preserve all prior facts and charges`, async (t) => {
      let calls = 0;
      t.mock.method(globalThis, 'fetch', async () => {
        calls++;
        throw Error('recovery must not submit anything');
      });
      await fixture(
        ({ service, store, goal, scope, error, records }) => {
          assert.equal(goal.status, 'interrupted');
          assert.equal(goal.supervision?.status, 'unknown');
          assert.equal(
            classifyReviewProtocolFailure({ ...scope, error })?.kind,
            'known_protocol_failure',
          );
          const recovered = service.recoverReviewProtocolFailure(
            owner,
            session,
            scope.intent.id,
            goal.revision,
          );
          assert.equal(recovered.status, 'active');
          assert.equal(recovered.supervision?.status, 'idle');
          assert.equal(recovered.supervision?.candidate, undefined);
          assert.equal(recovered.revision, goal.revision + 1);
          for (const key of [
            'runtime',
            'evidence',
            'rounds',
            'noProgressRounds',
            'activeElapsedMs',
            'contractHash',
            'userConstraints',
            'creditState',
            'lastRunId',
          ] as const)
            assert.deepEqual(
              recovered[key],
              goal[key],
              `${key} cannot be reset by format recovery`,
            );
          assert.equal(recovered.supervision?.reviewsStarted, goal.supervision?.reviewsStarted);
          assert.equal(recovered.supervision?.reviewsCompleted, goal.supervision?.reviewsCompleted);
          assert.equal(recovered.supervision?.totalTokens, 133);
          assert.deepEqual(recovered.supervision?.lastReview, goal.supervision?.lastReview);
          assert.equal(
            recovered.creditState?.status,
            available ? 'available' : undefined,
            'missing quotas do not become invented available credit',
          );
          assert.equal(recovered.completion, undefined);
          assert.deepEqual(store.get('goal-review-result', scope.intent.id, owner), records.result);
          assert.deepEqual(store.get('goal-review-input', scope.intent.id, owner), records.input);
          assert.deepEqual(
            store.get('goal-review-response', scope.intent.id, owner),
            records.response,
          );
          assert.throws(
            () => store.put('goal-review-result', owner, { id: scope.intent.id }),
            /immutable/,
          );
          assert.throws(() =>
            service.recoverReviewProtocolFailure(
              owner,
              session,
              scope.intent.id,
              recovered.revision,
            ),
          );
          service.begin(owner, recovered.id, 'next-main');
          assert.equal(service.goal(owner, session)?.rounds, goal.rounds + 1);
        },
        { raw, available },
      );
      assert.equal(calls, 0);
    });

test('the pure classifier rejects unknown/timeout/foreign/stale/corrupt archives, valid decisions and candidate mismatches without changing their inputs', async () =>
  fixture(({ scope, error }) => {
    const before = structuredClone(scope);
    const errors = [
      new Error('not a known review error'),
      new GoalReviewError('GOAL_REVIEW_TIMEOUT', 'timeout', error.audit),
      new GoalReviewError('GOAL_REVIEW_ABORTED', 'abort', error.audit),
      new GoalReviewError(error.code, 'unknown', { ...error.audit, invokeStatus: 'unknown' }),
      new GoalReviewError(error.code, 'wrong hash', {
        ...error.audit,
        responseHash: 'b'.repeat(64),
      }),
    ];
    for (const candidate of errors)
      assert.equal(classifyReviewProtocolFailure({ ...scope, error: candidate }), undefined);
    const variants: ReviewProtocolArchives[] = [
      { ...scope, owner: 'foreign' },
      { ...scope, input: undefined },
      { ...scope, response: undefined },
      { ...scope, input: { ...scope.input!, owner: 'foreign' } },
      { ...scope, response: { ...scope.response!, owner: 'foreign' } },
      { ...scope, goal: { ...scope.goal, lastRunId: 'new-main' } },
      { ...scope, goal: { ...scope.goal, objective: 'changed objective' } },
      { ...scope, goal: { ...scope.goal, contractHash: 'f'.repeat(64) } },
      { ...scope, plan: { ...scope.plan!, revision: scope.plan!.revision + 1 } },
      {
        ...scope,
        input: {
          ...scope.input!,
          value: {
            ...scope.input!.value,
            text: scope.input!.value.text + ' ',
            bytes: scope.input!.value.bytes + 1,
          },
        },
      },
      {
        ...scope,
        response: {
          ...scope.response!,
          value: { ...scope.response!.value, bytes: scope.response!.value.bytes + 1 },
        },
      },
      {
        ...scope,
        response: {
          ...scope.response!,
          value: { ...scope.response!.value, runId: 'foreign-main' },
        },
      },
    ];
    for (const variant of variants)
      assert.equal(classifyReviewProtocolFailure({ ...variant, error }), undefined);
    for (const raw of [
      valid(),
      valid({ action: 'continue', question: undefined }),
      valid({
        action: 'completion_candidate',
        question: undefined,
        candidateId: 'forged-candidate',
        completionAssessment: { status: 'candidate', explanation: 'unproven', missingEvidence: [] },
      }),
      'x'.repeat(GOAL_REVIEW_LIMITS.responseBytes + 1),
    ]) {
      const response = {
        ...scope.response!.value,
        text: raw,
        sha256: reviewHash(raw),
        bytes: Buffer.byteLength(raw),
      };
      const actual = new GoalReviewError(error.code, 'cached response', {
        ...error.audit,
        responseHash: response.sha256,
      });
      assert.equal(
        classifyReviewProtocolFailure({
          ...scope,
          response: { owner, value: response },
          error: actual,
        }),
        undefined,
      );
    }
    assert.deepEqual(scope, before);
  }));

for (const mode of [
  'unknown-result',
  'loop-blocked',
  'runtime-budget',
  'output-overrun',
  'valid-needs-user',
  'candidate-mismatch',
  'completion-candidate',
  'stale-revision',
  'foreign-owner',
  'corrupt-response',
  'missing-input',
  'pending-permission',
  'unknown-credit',
  'exhausted-credit',
  'changed-source',
  'changed-plan',
] as const)
  test(`Workflow does not recover ${mode} or reinterpret its result as semantic completion`, () =>
    fixture(
      ({ service, store, goal, scope, records }) => {
        let expectedRevision = goal.revision,
          caller = owner;
        if (mode === 'stale-revision') expectedRevision--;
        if (mode === 'foreign-owner') caller = 'foreign';
        if (mode === 'corrupt-response')
          store.put('goal-review-response', owner, {
            ...scope.response!.value,
            text: 'tampered raw',
          });
        if (mode === 'missing-input') store.remove('goal-review-input', scope.intent.id, owner);
        if (mode === 'pending-permission')
          store.put('capability-request', owner, {
            id: 'pending',
            sessionId: session,
            projectId: project,
            state: 'pending',
          });
        if (mode === 'unknown-credit' || mode === 'exhausted-credit') {
          service.recordCreditState(owner, session, goal.revision, {
            status: mode === 'unknown-credit' ? 'unknown' : 'exhausted',
            backend: 'https://backend.example.test',
            requestId: 'actual-backend-limit',
            observedAt: new Date().toISOString(),
          });
          expectedRevision = service.goal(owner, session)!.revision;
        }
        if (mode === 'changed-source')
          store.put('agent-goal', owner, {
            ...goal,
            runtime: { ...goal.runtime!, sourceVersion: 'f'.repeat(64) },
          });
        if (mode === 'runtime-budget')
          store.put('agent-goal', owner, {
            ...goal,
            runtime: { ...goal.runtime!, action: 'budget_limited' },
          });
        if (mode === 'completion-candidate')
          assert.equal(
            classifyReviewProtocolFailure({
              ...scope,
              error: new GoalReviewError('GOAL_REVIEW_WORKER_REJECTED', 'known schema failure', {
                protocolVersion: 'goal-supervisor-v1',
                invokeStatus: 'completed',
                inputHash: scope.input!.value.sha256,
                responseHash: scope.response!.value.sha256,
              }),
            }),
            undefined,
          );
        if (mode === 'changed-plan')
          service.plan(owner, session, project, {
            objective: goal.objective,
            steps: [
              {
                id: 'new-plan',
                text: 'new plan after failed review',
                status: 'pending',
                acceptance: 'actual new results',
              },
            ],
          });
        const before = structuredClone(service.goal(owner, session)!);
        assert.throws(() =>
          service.recoverReviewProtocolFailure(caller, session, scope.intent.id, expectedRevision),
        );
        assert.deepEqual(
          service.goal(owner, session),
          before,
          'a refused recovery must not change the Goal',
        );
        assert.deepEqual(store.get('goal-review-result', scope.intent.id, owner), records.result);
        assert.equal(service.goal(owner, session)?.completion, undefined);
      },
      {
        unknown: mode === 'unknown-result',
        loopBlocked: mode === 'loop-blocked',
        outputTokens: mode === 'output-overrun' ? 5000 : undefined,
        candidate: mode === 'completion-candidate',
        raw:
          mode === 'valid-needs-user'
            ? valid()
            : mode === 'candidate-mismatch'
              ? valid({
                  action: 'completion_candidate',
                  question: undefined,
                  candidateId: 'forged-candidate',
                  completionAssessment: {
                    status: 'candidate',
                    explanation: 'unsupported',
                    missingEvidence: [],
                  },
                })
              : undefined,
      },
    ));

for (const authority of ['none', 'pending', 'unknown'] as const) {
  test('progress-only review cannot approve or attach a guessed candidate with external receipts ' + authority, async () => {
    const raw = valid({
      action: 'completion_candidate', question: undefined, candidateId: 'not-a-host-candidate',
      completionAssessment: { status: 'candidate', explanation: 'Looks ready', missingEvidence: [] },
    });
    await fixture(({ service, store, goal, scope, error, records }) => {
      const input = JSON.parse(scope.input!.value.text);
      const prompt = buildGoalReviewPrompt(input);
      assert.match(prompt, /complete_goal/);
      assert.doesNotMatch(prompt, /completion_candidate|candidateId/);
      assert.throws(() => parseGoalReviewResult(raw, input), /candidate does not match/);
      const result = classifyReviewProtocolFailure({ ...scope, error });
      const recover = () => service.recoverReviewProtocolFailure(owner, session, scope.intent.id, goal.revision);
      if (authority !== 'none') {
        assert.equal(result, undefined);
        assert.throws(recover);
        return;
      }
      assert.equal(result?.failure, 'unsubmitted_candidate');
      const next = recover();
      assert.equal(next.status, 'active');
      assert.match(next.reason!, /complete_goal/);
      assert.equal(next.supervision?.status, 'idle');
      assert.equal(next.supervision?.candidate, undefined);
      assert.equal(next.completion, undefined);
      assert.equal(store.list('goal-completion-candidate', owner).length, 0);
      assert.equal(next.supervision?.lastReview?.outcome, 'failed');
      assert.deepEqual(store.get('goal-review-result', scope.intent.id, owner), records.result);
      assert.deepEqual(next.runtime, goal.runtime);
      assert.equal(next.supervision?.totalTokens, goal.supervision?.totalTokens);
      assert.throws(recover);
    }, { raw, authority });
  });
}

test('a wrong ID against a submitted candidate still blocks, even with a bound host snapshot', async () => {
  const raw = valid({
    action: 'completion_candidate', question: undefined, candidateId: 'foreign-id',
    completionAssessment: { status: 'candidate', explanation: 'Looks ready', missingEvidence: [] },
  });
  await fixture(({ service, goal, scope, error }) => {
    const input = JSON.parse(scope.input!.value.text);
    assert(buildGoalReviewPrompt(input).includes('"candidateId":' + JSON.stringify(input.candidate.id)));
    assert.throws(() => parseGoalReviewResult(raw, input));
    assert.equal(classifyReviewProtocolFailure({ ...scope, error }), undefined);
    assert.equal(classifyReviewProtocolFailure({ ...scope, error }, true), undefined);
    assert.throws(() => service.recoverReviewProtocolFailure(owner, session, scope.intent.id, goal.revision));
    assert.equal(service.goal(owner, session)?.status, 'interrupted');
  }, { raw, authority: 'none', candidate: true });
});

for (const field of ['completionAssessment', 'candidateId'] as const)
  test('a bound Goal missing only ' + field + ' gets one independent review and no acceptance', async () => {
    const raw = valid({ action: 'completion_candidate', question: undefined,
      candidateId: 'CURRENT_CANDIDATE',
      completionAssessment: { status: 'candidate', explanation: 'checks observed', missingEvidence: [] },
      [field]: undefined });
    await fixture(({ service, store, scope, error, goal, records }) => {
      assert.equal(classifyReviewProtocolFailure({ ...scope, error }, true)?.failure, 'schema');
      const retry = service.recoverReviewProtocolFailure(owner, session, scope.intent.id, goal.revision, true);
      assert.equal(retry.status, 'reviewing');
      assert.equal(retry.supervision?.status, 'pending');
      assert.deepEqual(retry.supervision?.candidate, goal.supervision?.candidate);
      assert.equal(retry.completion, undefined);
      assert.equal(retry.contractHash, goal.contractHash);
      assert.deepEqual(retry.userConstraints, goal.userConstraints);
      assert.deepEqual(store.get('goal-review-response', scope.intent.id, owner), records.response);
      const second = service.startReview(owner, session, retry.revision);
      assert.equal(second.intent.candidateId, scope.intent.candidateId);
      assert.notEqual(second.intent.id, scope.intent.id);
      for (const [kind, original] of [['goal-review-input', scope.input!.value], ['goal-review-response', scope.response!.value]] as const)
        store.put(kind, owner, { ...original, id: second.intent.id });
      const failed = service.failReview(owner, session, second.intent.id, 'invalid again',
        { inputTokens: 100, outputTokens: 33, totalTokens: 133, durationMs: 5 }, false);
      assert.throws(() => service.recoverReviewProtocolFailure(owner, session, second.intent.id, failed.revision, true));
      assert.equal(service.goal(owner, session)?.completion, undefined);
    }, { raw, candidate: true, authority: 'none' });
  });

for (const raw of [
  '', '{}',
  valid({ action: 'completion_candidate', question: undefined, candidateId: 'other', completionAssessment: undefined }),
  valid({ action: 'completion_candidate', question: undefined, candidateId: 'CURRENT_CANDIDATE', completionAssessment: null }),
]) test('an empty, invalid or mismatched review cannot advance a candidate', () =>
  fixture(({ scope, error, goal, service }) => {
    assert.equal(classifyReviewProtocolFailure({ ...scope, error }, true), undefined);
    assert.throws(() => service.recoverReviewProtocolFailure(owner, session, scope.intent.id, goal.revision, true));
    assert.equal(service.goal(owner, session)?.completion, undefined);
  }, { raw, candidate: true, authority: 'none' }));
