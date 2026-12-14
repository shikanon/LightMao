import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, AgentPlan, ChatMessage, Run } from '../../packages/shared/types.ts';
import type {
  GoalReviewIntent,
  GoalReviewResult as ExecutionReviewResult,
} from '../../packages/shared/goal-supervision.ts';
import { goalDigest } from './long-horizon.ts';
import {
  GOAL_REVIEW_LIMITS,
  parseGoalReviewInput,
  parseGoalReviewResult,
  reviewHash,
  type GoalReviewResult as NativeReviewResult,
} from './goal-supervisor-protocol.ts';
import { assessGoalReviewBlockingBasis, type MainExecutionAuthority } from './goal-review-host.ts';
import { adoptGoalReviewNeedsUser, type GoalNeedsUserAdoption } from './goal-review-adoption.ts';
import type { ReviewInputArchive, ReviewResponseArchive } from './review-protocol-recovery.ts';

export type GoalReviewAdoptionDraft = GoalNeedsUserAdoption & {
  version: 1;
  id: string;
  reviewId: string;
  goalId: string;
  projectId: string;
  sessionId: string;
  contractHash: string;
  sourceRunId: string;
  sourceVersion: string;
  environmentVersion: string;
  intentHash: string;
  inputArchiveSha256: string;
  responseArchiveSha256: string;
  submissionHash: string;
  assessedRevision: number;
  authority: MainExecutionAuthority;
  nativeResult: NativeReviewResult;
  nativeResultChanged: false;
  grantsNewPermission: false;
  grantsAcceptance: false;
};
export type GoalReviewAdoptionRecord = GoalReviewAdoptionDraft & {
  at: string;
  applied: boolean;
  appliedRevision?: number;
  sha256: string;
};
function fail(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 409 });
}
const same = (a: unknown, b: unknown) => goalDigest(a) === goalDigest(b);
const sealed = (value: { sha256: string }) => {
  const { sha256, ...body } = value;
  if (sha256 !== goalDigest(body)) fail('评审意图校验失败，未采用宿主继续策略');
};

export function nativeGoalReviewProjection(native: NativeReviewResult): ExecutionReviewResult {
  return {
    action: native.action,
    // Historical needs_user projections are part of an immutable adoption record.
    ...(native.action !== 'needs_user' ? { completionAssessment: native.completionAssessment } : {}),
    summary: native.summary + (native.question ? '\n' + native.question : ''),
    alternatives: native.newAttempts.map(
      (a) => a.hypothesis + '；尝试：' + a.steps.join(' → ') + '；判断：' + a.successSignal,
    ),
    ...(native.candidateId ? { candidateId: native.candidateId } : {}),
    ...(native.blockingBasis ? { blockingBasis: native.blockingBasis } : {}),
  };
}

/** Called only inside Workflow's write transaction. Every record is reread
 * through SQL owner scope; no model-supplied permission or evidence is used.
 * A native needs_user remains intact. This derives an execution policy only. */
export function prepareNeedsUserReviewApplication(options: {
  store: Store;
  owner: string;
  session: string;
  reviewId: string;
  goal: AgentGoal;
  legacy: ExecutionReviewResult;
  authority: MainExecutionAuthority;
  now: number;
}): { result: ExecutionReviewResult; adoption?: GoalReviewAdoptionDraft } {
  const { store, owner, session, reviewId, goal, legacy, authority, now } = options;
  if (!store.db.isTransaction) fail('宿主评审采用必须与目标结算在同一事务内');
  if (legacy.action !== 'needs_user') return { result: legacy };
  const intent = store.get<GoalReviewIntent>('goal-review-intent', reviewId, owner);
  if (!intent) fail('独立评审意图不存在或不属于当前账号');
  sealed(intent);
  const plan = store.get<AgentPlan>('agent-plan', session, owner);
  if (
    goal.id !== intent.goalId ||
    goal.projectId !== intent.projectId ||
    goal.sessionId !== session ||
    intent.sessionId !== session ||
    goal.revision !== intent.goalRevision ||
    goal.contractHash !== intent.contractHash ||
    (goal.contractVersion || 1) !== intent.contractVersion ||
    goal.lastRunId !== intent.sourceRunId ||
    goal.runtime?.sourceVersion !== intent.sourceVersion ||
    goal.runtime?.environmentVersion !== intent.environmentVersion ||
    plan?.revision !== intent.planRevision ||
    goal.status !== 'reviewing' ||
    goal.supervision?.status !== 'running' ||
    goal.supervision.currentReviewId !== reviewId
  )
    return { result: legacy }; // Existing settlement charges late usage without applying it.
  const input = store.get<ReviewInputArchive>('goal-review-input', reviewId, owner),
    response = store.get<ReviewResponseArchive>('goal-review-response', reviewId, owner),
    submission = store.get<{ id: string; runId: string; state: string }>(
      'goal-review-submission',
      reviewId,
      owner,
    ),
    run = store.get<Run>('run', intent.sourceRunId, owner);
  if (
    !input ||
    !response ||
    !submission ||
    !run ||
    input.id !== reviewId ||
    response.id !== reviewId ||
    submission.id !== reviewId ||
    input.goalId !== goal.id ||
    response.goalId !== goal.id ||
    input.projectId !== goal.projectId ||
    input.sessionId !== session ||
    input.runId !== intent.sourceRunId ||
    response.runId !== intent.sourceRunId ||
    submission.runId !== intent.sourceRunId ||
    submission.state !== 'returned' ||
    input.contractHash !== goal.contractHash ||
    input.sourceVersion !== intent.sourceVersion ||
    input.environmentVersion !== intent.environmentVersion ||
    !/^[a-f0-9]{64}$/.test(intent.sourceVersion || '') ||
    !/^[a-f0-9]{64}$/.test(intent.environmentVersion || '') ||
    run.goalId !== goal.id ||
    run.projectId !== goal.projectId ||
    run.sessionId !== session ||
    !['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status) ||
    !run.endedAt ||
    input.bytes !== Buffer.byteLength(input.text) ||
    response.bytes !== Buffer.byteLength(response.text) ||
    input.bytes > GOAL_REVIEW_LIMITS.inputBytes ||
    response.bytes > GOAL_REVIEW_LIMITS.responseBytes ||
    input.sha256 !== reviewHash(input.text) ||
    response.sha256 !== reviewHash(response.text) ||
    Date.parse(authority.observedAt) < Date.parse(intent.startedAt) ||
    Date.parse(authority.observedAt) > now
  )
    fail('宿主采用缺少匹配的完整原生评审或当前权限，原回复保持不变');
  const snapshot = parseGoalReviewInput(JSON.parse(input.text)),
    native = parseGoalReviewResult(response.text, snapshot);
  if (native.action !== 'needs_user') fail('原生监护并非needs_user，未替换其结论');
  const expected = nativeGoalReviewProjection(native);
  if (!same(legacy, expected)) fail('执行投影与原生问题及全部建议不同，未采用宿主继续策略');
  const chat = store.get<{ projectId: string; messages: ChatMessage[] }>('session', session, owner);
  if (!chat || chat.projectId !== goal.projectId) fail('主干会话不属于当前目标工程');
  const assessment = assessGoalReviewBlockingBasis({
    input: snapshot,
    result: native,
    goal,
    authority,
    now,
    userMessages: chat.messages,
  });
  const { adoption } = adoptGoalReviewNeedsUser(native, assessment);
  if (
    !adoption ||
    store
      .list<{ sessionId: string; state: string }>('capability-request', owner)
      .some((request) => request.sessionId === session && request.state === 'pending')
  )
    return { result: legacy };
  const { blockingBasis: _basis, ...execution } = legacy;
  const result: ExecutionReviewResult = {
    ...execution,
    action: adoption.executionAction,
    summary: legacy.summary + '\n[宿主采用说明] ' + adoption.directive,
  };
  if (result.summary.length > 4000) fail('宿主采用说明与原问题超出上限，未裁剪原生正文');
  return {
    result,
    adoption: {
      ...adoption,
      version: 1,
      id: reviewId,
      reviewId,
      goalId: goal.id,
      projectId: goal.projectId,
      sessionId: session,
      contractHash: goal.contractHash!,
      sourceRunId: intent.sourceRunId,
      sourceVersion: intent.sourceVersion!,
      environmentVersion: intent.environmentVersion!,
      intentHash: intent.sha256,
      inputArchiveSha256: input.sha256,
      responseArchiveSha256: response.sha256,
      submissionHash: goalDigest(submission),
      assessedRevision: goal.revision,
      authority: structuredClone(authority),
      nativeResult: structuredClone(native),
      nativeResultChanged: false,
      grantsNewPermission: false,
      grantsAcceptance: false,
    },
  };
}
