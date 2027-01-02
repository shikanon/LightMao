import type { AgentGoal, AgentPlan, ChatMessage, GoalEvidence } from '../../packages/shared/types.ts';
import type { TaskConstraint } from '../../packages/shared/task-requirements.ts';
import { isGameAssetProductionTask } from '../../packages/shared/game-task-scope.ts';
import {
  hostExecutionSchema,
  assertGoalReviewRequestCapacity,
  GoalReviewCapacityError,
  parseGoalReviewInput,
  parseGoalReviewResult,
  type GoalReviewInput,
  type GoalReviewResult,
  type GoalReviewCapacityOptions,
} from './goal-supervisor-protocol.ts';
import { z } from 'zod';
import type { ExternalOperationSummary } from './external-operation-evidence.ts';

/** Supplied by authenticated host reads, never by a model or conversation text. */
export interface MainExecutionAuthority {
  sourceRunId: string;
  gameTeamActive?: boolean;
  constraints?: readonly TaskConstraint[];
  observedAt: string;
  permissionMode: 'full' | 'custom' | 'unknown';
  permissionRevision?: number;
  projectAccess: 'read' | 'write' | 'unknown';
  authorizedTools: readonly string[];
  pendingCapabilityRequests: readonly { id: string; pluginId: string }[];
  externalReceipts: 'none' | 'pending' | 'unknown';
  externalOperations?: ExternalOperationSummary;
}

// The reviewer only needs the scope decision for the source run. Keep unrelated
// commands, excerpts and file paths out of the authority snapshot.
function reviewAuthority({ constraints, ...authority }: MainExecutionAuthority) {
  return {
    ...authority,
    ...(authority.gameTeamActive && isGameAssetProductionTask({ constraints }) && { gameAssetsOnly: true }),
  };
}

export type GoalReviewBlockingAssessment = {
  status: 'not_applicable' | 'supported' | 'unsupported' | 'unverified';
  reason: string;
  canAdopt: boolean;
};

export const GOAL_REVIEW_EXISTING_AUTHORITY_DIRECTIVE =
  '宿主未核到本次问询所指的用户输入依据；原needs_user、问题与全部建议仍保留。主Agent按既有目标和权限继续已列出的具体诊断、最小纠错与实际验证；不得扩大权限、重放未知请求、清除循环保护或声称目标已完成。';

/** The snapshot and authority are host values, not model arguments. This checks
 * authority to try work, never whether a tool succeeded or a game passed QA.
 * Store ownership, native archives and CAS are rechecked by Workflow on apply. */
export type GoalReviewBlockingAssessmentOptions = {
  input: GoalReviewInput;
  result: GoalReviewResult;
  goal: AgentGoal;
  authority: MainExecutionAuthority;
  now?: number;
  userMessages?: readonly Pick<ChatMessage, 'role' | 'text' | 'origin'>[];
};
function assessBlockingFacts(
  options: GoalReviewBlockingAssessmentOptions,
  phase: 'running' | 'settled',
): GoalReviewBlockingAssessment {
  try {
    const input = parseGoalReviewInput(options.input),
      result = parseGoalReviewResult(JSON.stringify(options.result), input),
      goal = options.goal;
    if (result.action !== 'needs_user')
      return { status: 'not_applicable', reason: 'not_needs_user', canAdopt: false };
    if (
      input.contract.goalId !== goal.id ||
      input.contract.contractHash !== goal.contractHash ||
      input.contract.contractVersion !== (goal.contractVersion || 1) ||
      input.contract.objective !== goal.objective ||
      JSON.stringify(input.contract.userConstraints) !==
        JSON.stringify((goal.userConstraints || []).map((c) => c.text))
    )
      return { status: 'unverified', reason: 'goal_or_authority_scope_changed', canAdopt: false };
    const basis = result.blockingBasis;
    let reason = 'missing_blocking_basis';
    if (basis?.kind === 'permission') {
      if (input.hostExecution?.pendingCapabilityRequests.some((r) => r.id === basis.requestId))
        return { status: 'supported', reason: 'pending_permission_request', canAdopt: false };
      reason = 'permission_request_not_pending';
    } else if (basis?.kind === 'external_receipt') {
      if (input.hostExecution?.externalReceipts === basis.status)
        return { status: 'supported', reason: 'unsettled_external_receipt', canAdopt: false };
      reason = 'external_receipt_not_observed';
    } else if (basis?.kind === 'exclusive_user_decision') {
      const conversation = /^\/conversation\/(0|[1-9]\d*)$/.exec(basis.pointer),
        constraint = /^\/contract\/userConstraints\/(0|[1-9]\d*)$/.exec(basis.pointer);
      const source = conversation ? input.conversation[Number(conversation[1])] : undefined;
      const quoted =
        source?.role === 'user'
          ? source.text
          : constraint
            ? input.contract.userConstraints[Number(constraint[1])]
            : undefined;
      const realUser =
        !conversation ||
        !options.userMessages ||
        options.userMessages.some(
          (message) =>
            message.role === 'user' && !message.origin && message.text.includes(basis.quote),
        );
      if (quoted && basis.quote.trim() && quoted.includes(basis.quote) && realUser)
        return { status: 'supported', reason: 'exact_user_statement', canAdopt: false };
      reason = 'user_statement_not_bound';
    }
    const original = input.hostExecution;
    if (
      !original ||
      input.contract.goalId !== goal.id ||
      input.contract.contractHash !== goal.contractHash ||
      input.contract.contractVersion !== (goal.contractVersion || 1) ||
      input.contract.objective !== goal.objective ||
      JSON.stringify(input.contract.userConstraints) !==
        JSON.stringify((goal.userConstraints || []).map((c) => c.text)) ||
      original.projectId !== goal.projectId ||
      original.sessionId !== goal.sessionId ||
      original.sourceRunId !== goal.lastRunId
    )
      return { status: 'unverified', reason: 'goal_or_authority_scope_changed', canAdopt: false };
    const authority = hostExecutionSchema
      .omit({ version: true, goalId: true, contractHash: true, projectId: true, sessionId: true })
      .parse(reviewAuthority(options.authority));
    const current = hostExecutionSchema.parse({
      version: 1,
      goalId: goal.id,
      contractHash: goal.contractHash,
      projectId: goal.projectId,
      sessionId: goal.sessionId,
      ...authority,
    });
    if (
      current.sourceRunId !== goal.lastRunId ||
      current.gameTeamActive !== original.gameTeamActive ||
      current.gameAssetsOnly !== original.gameAssetsOnly ||
      !Number.isFinite(Date.parse(goal.updatedAt)) ||
      Date.parse(current.observedAt) > (options.now ?? Date.now()) ||
      Date.parse(current.observedAt) < Date.parse(goal.updatedAt) ||
      Date.parse(current.observedAt) < Date.parse(original.observedAt) ||
      current.permissionRevision !== original.permissionRevision ||
      current.externalOperations?.digest !== original.externalOperations?.digest ||
      JSON.stringify([...new Set(current.authorizedTools)].sort()) !==
        JSON.stringify([...new Set(original.authorizedTools)].sort())
    )
      return { status: 'unverified', reason: 'authority_not_current', canAdopt: false };
    if (
      [original, current].some(
        (host) =>
          host.permissionMode !== 'full' ||
          host.projectAccess !== 'write' ||
          !host.authorizedTools.length ||
          host.pendingCapabilityRequests.length ||
          host.externalReceipts !== 'none',
      )
    )
      return {
        status: 'unsupported',
        reason: 'execution_authority_not_established',
        canAdopt: false,
      };
    if (
      (phase === 'running'
        ? goal.status !== 'reviewing' ||
          goal.supervision?.status !== 'running' ||
          !goal.supervision.currentReviewId
        : goal.status !== 'blocked' ||
          goal.supervision?.status !== 'needs_user' ||
          !!goal.supervision.currentReviewId) ||
      goal.currentRunId ||
      input.candidate ||
      goal.supervision?.candidate ||
      result.candidateId ||
      ['unknown', 'exhausted'].includes(goal.creditState?.status || '') ||
      ['blocked', 'budget_limited'].includes(goal.runtime?.action || '')
    )
      return {
        status: 'unsupported',
        reason: 'execution_or_completion_guard_active',
        canAdopt: false,
      };
    if (!result.newAttempts.length)
      return { status: 'unsupported', reason: 'no_concrete_existing_attempts', canAdopt: false };
    return { status: 'unsupported', reason, canAdopt: true };
  } catch {
    return { status: 'unverified', reason: 'invalid_host_or_review_binding', canAdopt: false };
  }
}

export function assessGoalReviewBlockingBasis(
  options: GoalReviewBlockingAssessmentOptions,
): GoalReviewBlockingAssessment {
  return assessBlockingFacts(options, 'running');
}

/** Facts for the separate readonly, fully sealed historical audit. This does
 * not authorize recordReview retroactivity, mutate status or execute a resume. */
export function assessSettledGoalReviewBlockingBasis(
  options: GoalReviewBlockingAssessmentOptions,
): GoalReviewBlockingAssessment {
  return assessBlockingFacts(options, 'settled');
}

export const hasToolCallMarkup = (text: string) =>
  /<\/?[|｜]*DSML(?:[|｜]+\s*|\s+)(?:calls?|invoke|parameter)\b|<\/?(?:tool_call|function_calls)\b/iu.test(
    text,
  );
/** One main-agent handoff, never a tool request disguised as assistant prose. */
export function mainProgressText(raw: string) {
  try {
    const { summary } = z
      .object({ summary: z.string().trim().min(1).max(3000) })
      .strip()
      .parse(JSON.parse(raw));
    if (hasToolCallMarkup(summary)) throw Error('tool markup');
    return summary;
  } catch {
    throw Error(
      '主 Agent 进展交接格式无效：需要完整summary JSON，不能包含工具调用标记；目标未完成且未自动重复请求。',
    );
  }
}

/** Deliberate allow-list, never serialize Session.transcript, Run events or child records. */
export function assertGoalReviewFixedCapacity(
  fixed: {
    objective: string;
    userConstraints?: readonly string[];
    acceptanceAnchors?: readonly { text: string; acceptance: string }[];
    plan?: Pick<AgentPlan, 'objective' | 'steps'>;
  },
  options: GoalReviewCapacityOptions & { metadataReserveTokens?: number } = {},
) {
  // Admission has no persisted contract hash yet. Use bounded identity overhead
  // only for sizing; this placeholder snapshot is never returned or submitted.
  const measured = assertGoalReviewRequestCapacity(
    {
      contract: {
        goalId: 'g'.repeat(128),
        objective: fixed.objective,
        contractHash: '0'.repeat(64),
        contractVersion: 33,
        userConstraints: [...(fixed.userConstraints || [])],
        acceptanceAnchors: (fixed.acceptanceAnchors || []).map(
          (a) => a.text + '；验收：' + a.acceptance,
        ),
        acceptanceAnchorProvenance: 'initial-model-plan',
      },
      ...(fixed.plan
        ? {
            plan: {
              objective: fixed.plan.objective,
              steps: fixed.plan.steps.map(({ id, text, status, acceptance }) => ({
                id,
                text,
                status,
                acceptance,
              })),
            },
          }
        : {}),
      conversation: [],
    },
    options,
  );
  const metadataReserveTokens = options.metadataReserveTokens ?? 16 * 1024;
  if (!Number.isSafeInteger(metadataReserveTokens) || metadataReserveTokens < 0)
    throw new GoalReviewCapacityError(measured);
  const admissionTotalTokensUpperBound = measured.totalTokensUpperBound + metadataReserveTokens;
  const capacity = { ...measured, metadataReserveTokens, admissionTotalTokensUpperBound };
  if (admissionTotalTokensUpperBound > measured.contextWindowTokens)
    throw new GoalReviewCapacityError(capacity);
  return capacity;
}

export function mainReviewSnapshot(
  goal: AgentGoal,
  plan: AgentPlan | undefined,
  messages: Pick<ChatMessage, 'role' | 'text' | 'origin'>[],
  authority?: MainExecutionAuthority,
  capacity: GoalReviewCapacityOptions = {},
  checked?: {
    id: string; sourceRunId: string; contractHash: string; sessionId: string;
    goalId: string; evidence: readonly GoalEvidence[];
  },
): GoalReviewInput {
  if (authority && (!goal.lastRunId || authority.sourceRunId !== goal.lastRunId))
    throw Error('主Agent授权元数据不属于当前目标轮次，未发送监护请求。');
  // The worker gets only the number of distinct artifacts checked at submission.
  // Neither the private receipts nor the audit report count as proof of correctness.
  const current = goal.supervision?.candidate;
  const fileChecks = checked && current && !authority?.gameTeamActive &&
    checked.id === current.id && checked.sourceRunId === current.sourceRunId &&
    checked.sourceRunId === goal.lastRunId && checked.contractHash === goal.contractHash &&
    checked.goalId === goal.id && checked.sessionId === goal.sessionId
    ? new Set(checked.evidence.filter(e => e.kind === 'file' && !e.goalReport &&
        e.runId === checked.sourceRunId && e.fileVersion && e.verifiedAt &&
        Number.isFinite(Date.parse(e.verifiedAt)) && /^[a-f0-9]{64}$/.test(e.sha256 ?? ''))
        .map(e => e.ref)).size
    : 0;
  const base: GoalReviewInput = {
    contract: {
      goalId: goal.id,
      objective: goal.objective,
      contractHash: goal.contractHash!,
      contractVersion: goal.contractVersion || 1,
      userConstraints: (goal.userConstraints || []).map((c) => c.text),
      acceptanceAnchors: (goal.acceptanceAnchors || []).map(
        (a) => a.text + '；验收：' + a.acceptance,
      ),
      acceptanceAnchorProvenance: goal.acceptanceAnchorProvenance || 'unknown',
    },
    ...(authority
      ? {
          hostExecution: {
            version: 1 as const,
            goalId: goal.id,
            contractHash: goal.contractHash!,
            projectId: goal.projectId,
            sessionId: goal.sessionId,
            sourceRunId: authority.sourceRunId,
            ...(authority.gameTeamActive === undefined ? {} : { gameTeamActive: authority.gameTeamActive }),
            ...(authority.gameTeamActive && isGameAssetProductionTask(authority) && { gameAssetsOnly: true }),
            observedAt: authority.observedAt,
            permissionMode: authority.permissionMode,
            ...(authority.permissionRevision === undefined
              ? {}
              : { permissionRevision: authority.permissionRevision }),
            projectAccess: authority.projectAccess,
            authorizedTools: [...authority.authorizedTools],
            pendingCapabilityRequests: authority.pendingCapabilityRequests.map(
              ({ id, pluginId }) => ({ id, pluginId }),
            ),
            externalReceipts: authority.externalReceipts,
            ...(authority.externalOperations && { externalOperations: authority.externalOperations }),
          },
        }
      : {}),
    ...(plan
      ? {
          plan: {
            objective: plan.objective,
            steps: plan.steps.map(({ id, text, status, acceptance }) => ({
              id,
              text,
              status,
              acceptance,
            })),
          },
        }
      : {}),
    ...(goal.supervision?.candidate
      ? {
          candidate: {
            id: goal.supervision.candidate.id,
            sourceRunId: goal.supervision.candidate.sourceRunId,
            createdAt: goal.supervision.candidate.createdAt,
            ...(fileChecks > 0 && { fileChecks }),
          },
        }
      : {}),
    conversation: [],
  };
  // Contract/constraints are never silently shortened. Only the recent main text
  // window is bounded; older full messages remain in the owning conversation.
  parseGoalReviewInput(base, capacity);
  let lastCapacityError: GoalReviewCapacityError | undefined;
  for (const m of messages.slice().reverse()) {
    if (m.origin) continue;
    if (!['user', 'assistant'].includes(m.role) || !m.text.trim()) continue;
    const text =
      m.text.length <= 6000
        ? m.text
        : m.text.slice(0, 2800) + '\n[主干长消息有界节选，完整原文保留]\n' + m.text.slice(-2800);
    const next = {
      ...base,
      conversation: [{ role: m.role as 'user' | 'assistant', text }, ...base.conversation],
    };
    try {
      parseGoalReviewInput(next, capacity);
      base.conversation = next.conversation;
    } catch (error) {
      if (error instanceof GoalReviewCapacityError) lastCapacityError = error;
      break;
    }
    if (base.conversation.length >= 16) break;
  }
  // A fixed contract that barely fits must not silently turn an actual main
  // review into an empty-history approval. Admission itself may still use[].
  if (!base.conversation.length && lastCapacityError) throw lastCapacityError;
  return parseGoalReviewInput(base, capacity);
}
