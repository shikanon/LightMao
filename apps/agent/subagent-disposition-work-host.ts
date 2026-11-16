import type { Store } from '../../packages/shared/store.ts';
import { createHash } from 'node:crypto';
import type { Run, AgentGoal } from '../../packages/shared/types.ts';
import type { SubagentDispositionRead } from '../../packages/shared/subagent-disposition.ts';
import type { CollaborationService } from './collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { SubagentIntakeResult, SubagentIntakePageProof } from './subagent-intake.ts';
import type {
  SubagentDispositionWorkCandidate,
  SubagentDispositionWorkScope,
} from './subagent-disposition-work.ts';
import { readSubagentExecutionScope, subagentDigest } from './subagent-no-delivery.ts';
import {
  hasFrozenSourceImplementationContract,
  hasObservedSourceImplementationScope,
} from './subagent-source-contract.ts';
import {
  isOpenSubagentDefer,
  readSubagentDeferReassessment,
} from './subagent-disposition-reassessment.ts';
import { readSubagentReadinessReassessment } from './subagent-disposition-readiness.ts';
import type { SubagentSourceExternalConfirmation } from './subagent-external-scope.ts';
import { hasStoppedSubagentSource } from './subagent-stopped-source.ts';
import { readSubagentSourceReview, sourceReviewProjection, subagentSourceLedgerScope } from './subagent-source-review.ts';
type Readiness = ReadonlyMap<string, Readonly<SubagentSourceExternalConfirmation>>;

/** Cheap prefilter only. A durable decision means there is no new decision to
 * force; avoid rehashing the project and scanning old child Trace every turn. */
export function hasUnreviewedDispositionIntake(o: {
  service: Pick<CollaborationService, 'get' | 'sourceDisposition'>;
  scope: Pick<
    SubagentDispositionWorkScope,
    'ownerId' | 'projectId' | 'sessionId' | 'goalId' | 'contractHash'
  >;
  intake?: SubagentIntakeResult;
  /** Opt-in: legacy callers retain the original no-head-only prefilter. */
  store?: Pick<Store, 'get' | 'list' | 'db'>;
  externalReadiness?: Readiness;
}) {
  return (
    o.intake?.proof.receipts.some((receipt) => {
      const task = o.service.get(o.scope.ownerId, o.scope.projectId, receipt.taskId);
      if (
        task.sessionId !== o.scope.sessionId ||
        task.goalBinding?.goalId !== o.scope.goalId ||
        task.goalBinding.contractHash !== o.scope.contractHash &&
          !(o.store && receipt.currentReview?.currentGoalHash === o.scope.contractHash) ||
        subagentDigest(task) !== receipt.taskSha256 ||
        (!['reported', 'verified'].includes(task.status) && !(o.store && hasStoppedSubagentSource(o.store, o.scope.ownerId, task))) ||
        task.userStop ||
        (task.cancellation && !(o.store && hasStoppedSubagentSource(o.store, o.scope.ownerId, task))) ||
        !hasFrozenSourceImplementationContract(task) ||
        !task.role.capabilities?.includes('project') ||
        task.role.capabilities.some((c) => c !== 'project' && c !== 'game')
      )
        return false;
      const decision = o.service.sourceDisposition(o.scope.ownerId, o.scope.projectId, task.id);
      if (decision?.head === null && decision.receipt === null && decision.closed === false)
        return true;
      return !!(
        o.store &&
        decision &&
        (readSubagentDeferReassessment({
          store: o.store,
          scope: subagentSourceLedgerScope(o.scope.ownerId, task),
          task,
          state: decision,
          receipt,
          currentIntakeSha256: o.intake!.proof.sha256,
        }) ||
          (o.externalReadiness?.has(task.id) &&
            readSubagentReadinessReassessment({
              store: o.store,
              scope: { ...subagentSourceLedgerScope(o.scope.ownerId, task), runId: o.externalReadiness.get(task.id)!.mainRunId },
              task,
              state: decision,
              receipt,
              currentIntakeSha256: o.intake!.proof.sha256,
              confirmation: o.externalReadiness.get(task.id)!,
            })))
      );
    }) ?? false
  );
}

/** Host adapter for one existing source handoff. No dispatch, cancellation,
 * worker revival, media submission, merge or Goal progress is performed. */
export function observeSubagentDispositionWork(o: {
  store: Store;
  service: Pick<
    CollaborationService,
    'get' | 'observation' | 'sourceDisposition' | 'dispositionEffectsSettled' | 'leases'
  >;
  scope: SubagentDispositionWorkScope;
  source: EngineSnapshot;
  intake?: SubagentIntakeResult;
  enabled: boolean;
  externalReadiness?: Readiness;
  signal?: AbortSignal;
}): { candidates: SubagentDispositionWorkCandidate[]; dispositions: SubagentDispositionRead[] } {
  const result: {
    candidates: SubagentDispositionWorkCandidate[];
    dispositions: SubagentDispositionRead[];
  } = { candidates: [], dispositions: [] };
  o.signal?.throwIfAborted();
  const intake = o.intake;
  if (!o.enabled || !intake || o.source.sha256 !== o.scope.mainSourceSha256) return result;
  const main = o.store.get<Run>('run', o.scope.runId, o.scope.ownerId),
    goal = o.store.get<AgentGoal>('agent-goal', o.scope.goalId, o.scope.ownerId);
  if (
    !main ||
    main.status !== 'running' ||
    main.projectId !== o.scope.projectId ||
    main.sessionId !== o.scope.sessionId ||
    main.goalId !== o.scope.goalId ||
    goal?.status !== 'active' ||
    goal.currentRunId !== o.scope.runId ||
    goal.projectId !== o.scope.projectId ||
    goal.sessionId !== o.scope.sessionId ||
    goal.contractHash !== o.scope.contractHash ||
    subagentDigest(o.source.files) !== o.source.sha256
  )
    return result;
  const { sha256, ...proof } = intake.proof;
  if (
    subagentDigest(proof) !== sha256 ||
    proof.version !== 'subagent-intake-v1' ||
    proof.ownerId !== o.scope.ownerId ||
    proof.projectId !== o.scope.projectId ||
    proof.sessionId !== o.scope.sessionId ||
    proof.runId !== o.scope.runId ||
    proof.goalId !== o.scope.goalId ||
    proof.contractHash !== o.scope.contractHash ||
    proof.currentMainSha256 !== o.scope.mainSourceSha256
  )
    return result;
  const leased = new Set(
    o.service.leases.list(o.scope.ownerId, o.scope.projectId).map((lease) => lease.holder),
  );
  for (const receipt of proof.receipts) {
    o.signal?.throwIfAborted();
    const { sha256: receiptSha, ...body } = receipt;
    if (subagentDigest(body) !== receiptSha) continue;
    const task = o.service.get(o.scope.ownerId, o.scope.projectId, receipt.taskId);
    const ledgerScope = subagentSourceLedgerScope(o.scope.ownerId, task);
    let review;
    try {
      review = readSubagentSourceReview(o.store, o.scope.ownerId, task, goal, o.source);
      if (review && subagentDigest(sourceReviewProjection(review)) !== subagentDigest(receipt.currentReview)) continue;
    } catch { continue; }
    const state = o.service.sourceDisposition(o.scope.ownerId, o.scope.projectId, task.id);
    if (!state || state.closed) continue;
    const reassessing = isOpenSubagentDefer(state, ledgerScope, task, receipt.taskSha256);
    if (!reassessing && (state.head !== null || state.receipt !== null)) continue;
    const observed = o.service.observation(o.scope.ownerId, o.scope.projectId, task.id);
    if (
      task.ownerId !== o.scope.ownerId ||
      task.projectId !== o.scope.projectId ||
      task.sessionId !== o.scope.sessionId ||
      task.goalBinding?.goalId !== o.scope.goalId ||
      task.goalBinding.contractHash !== o.scope.contractHash && !review ||
      task.userStop ||
      (task.cancellation && !hasStoppedSubagentSource(o.store, o.scope.ownerId, task)) ||
      (!['reported', 'verified'].includes(task.status) && !hasStoppedSubagentSource(o.store, o.scope.ownerId, task)) ||
      observed.matchesCurrentGoal !== true && !review ||
      observed.currentGoalBinding?.status !== 'active' ||
      subagentDigest(task) !== receipt.taskSha256 ||
      task.branchSha256 !== receipt.privateSha256 ||
      receipt.currentMainSha256 !== o.source.sha256 ||
      receipt.taskStatus !== task.status ||
      receipt.totalFiles !== task.changes.length ||
      !task.changes.length ||
      task.sourceBinding?.contractPath !== 'docs/game-contract.json' ||
      o.source.files.find((file) => file.path === task.sourceBinding!.contractPath)?.sha256 !==
        task.sourceBinding.contractSha256 && !review ||
      observed.activity.workerAttached ||
      observed.activity.workerStarted ||
      observed.activity.merging ||
      observed.activity.cancellationRequested ||
      leased.has(task.id) ||
      !o.service.dispositionEffectsSettled(o.scope.ownerId, task)
    )
      continue;
    const execution = readSubagentExecutionScope(o.store, o.scope.ownerId, task, o.signal);
    if (!hasObservedSourceImplementationScope(task, execution?.tools)) continue;
    let reassessment, readinessReassessment;
    if (reassessing) {
      const project = o.store.get<{ access: string; status: string }>(
        'project',
        o.scope.projectId,
        o.scope.ownerId,
      );
      if (
        main.workMode !== 'goal' ||
        project?.access !== 'write' ||
        project.status === 'archived' ||
        ['unknown', 'exhausted'].includes(goal.creditState?.status ?? '') ||
        ['blocked', 'budget_limited', 'rebase'].includes(goal.runtime?.action ?? '') ||
        receipt.files.some(
          (file) =>
            (o.source.files.find((current) => current.path === file.path)?.sha256 ?? null) !==
            file.mainSha256,
        )
      )
        continue;
      reassessment = readSubagentDeferReassessment({
        store: o.store,
        scope: ledgerScope,
        task,
        state,
        receipt,
        currentIntakeSha256: intake.proof.sha256,
      });
      const confirmation = o.externalReadiness?.get(task.id);
      if (!reassessment && confirmation)
        readinessReassessment = readSubagentReadinessReassessment({
          store: o.store,
          scope: { ...ledgerScope, runId: o.scope.runId },
          task,
          state,
          receipt,
          currentIntakeSha256: intake.proof.sha256,
          confirmation,
        });
      if (!reassessment && !readinessReassessment) continue;
    }
    let projection: {
      tasks?: { taskId: string; key: string; page?: SubagentIntakePageProof & { text: string } }[];
    };
    try {
      projection = JSON.parse(intake.text);
    } catch {
      continue;
    }
    const item = projection.tasks?.find(
        (item) => item.taskId === task.id && item.key === receipt.key,
      ),
      page = item?.page;
    const covered = receipt.pages.find(
      (p) => p.ref === page?.ref && p.contentStatus === 'text' && p.end > p.offset,
    );
    if (
      !covered ||
      typeof page?.text !== 'string' ||
      !page.text.trim() ||
      page.view !== covered.view ||
      page.contentStatus !== 'text' ||
      page.path !== covered.path ||
      page.sha256 !== covered.sha256 ||
      page.offset !== covered.offset ||
      page.end !== covered.end ||
      page.totalChars !== covered.totalChars ||
      page.textSha256 !== covered.textSha256 ||
      createHash('sha256').update(page.text).digest('hex') !== covered.textSha256 ||
      page.text.length !== covered.end - covered.offset
    )
      continue;
    result.dispositions.push(state);
    result.candidates.push({
      scope: { ...o.scope },
      ledgerScope,
      taskId: task.id,
      taskSha256: receipt.taskSha256,
      privateSourceSha256: receipt.privateSha256,
      status: task.status,
      hostEligible: true,
      sourceOnlyObserved: true,
      active: false,
      locked: false,
      intakeText: intake.text,
      intakeKey: receipt.key,
      intakePage: { view: covered.view, contentStatus: 'text', text: page.text },
      expectedLatestDispositionReceiptRef:
        (reassessment ?? readinessReassessment)?.priorReceiptRef ?? null,
      ...(reassessment ? { reassessment } : {}),
      ...(readinessReassessment ? { readinessReassessment } : {}),
    });
  }
  return result;
}
