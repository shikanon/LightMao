import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { subagentLessonPreview } from '../../packages/shared/subagent-lesson.ts';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Store } from '../../packages/shared/store.ts';
import type { Project, Mode, Run, AgentGoal, ToolDetail } from '../../packages/shared/types.ts';
import {
  collaborationCapabilities,
  collaborationCapabilitiesForTeam,
  type CollaborationPlan,
  type CollaborationRole,
  type CollaborationView,
  type SubAgentTask,
  type SharedCheckpoint,
  type SubagentSourceBinding,
  type SubagentHandoff,
  type SubagentCancellation,
  type SubagentCancellationActor,
  type SubagentDeletedFile,
  type SubagentFileChange,
} from '../../packages/shared/collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { IsolatedExecutor } from './isolation.ts';
import type { ProjectService } from './projects.ts';
import type { GroundTruthService } from './ground-truth.ts';
import { captureEngineSnapshot } from './engine-files.ts';
import { hasCheckout, workspaceGit } from './worktree-git.ts';
import { CowDirectoryProvider, GitWorktreeProvider, dispatchBaseline, expectedWorkspaceRoot, legacyWorkspace } from './subagent-workspace.ts';
import { ResourceLeases, resourcePath, overlaps } from './resource-leases.ts';
import { isModifyDeleteConflict, modifyDeleteConflictError, type FileChange } from './shared-file-changes.ts';
import {
  SubagentProgressTracker,
  completedSubagentWrite,
  type SubagentProgressSnapshot,
} from './collaboration-policy.ts';
import { SubagentMemoryService, bindSubagentMemory, semanticCapacity } from './subagent-memory.ts';
import { SubagentTaskContexts, type SubagentTaskContextRead } from './subagent-task-context.ts';
import { subagentInScope } from './subagent-team-scope.ts';
import {
  installDependencyDeliveryRecords, commitDependencyRecord, buildIntegratedDelivery,
  selectUpstreamDeliveries, assertUpstreamSnapshot, buildConsumedDependencies,
  readConsumedDependencies, buildVerifiedPrerequisite, buildRevalidatedIntegratedDelivery,
  readIntegratedDelivery, readVerifiedPrerequisite,
} from './subagent-dependency-delivery.ts';
import { SubagentSemanticRevision } from './subagent-semantic-revision.ts';
import {
  SubagentToolObservations,
  restoreSubagentToolObservations,
  type SubagentToolEvidence,
} from './subagent-tool-observations.ts';
import type {
  SubagentMemoryData,
  SubagentMemoryRestore,
} from '../../packages/shared/subagent-memory.ts';
import {
  assertRecoverableSubagent,
  assertSubagentTranscriptBoundary,
  readSubagentAttemptStop,
  subagentDeliveryStopped,
  recoveryDigest,
  subagentExecutionRuns,
  subagentRecoveryArchives,
  SUBAGENT_ATTEMPT_KIND,
  SUBAGENT_STOP_KIND,
  SUBAGENT_QUEUED_RECOVERY_KIND,
  assertNeverStartedSubagent,
  type SubagentExecutionAttempt,
  type SubagentQueuedRecovery,
} from './subagent-recovery.ts';
import { safeDiagnosticText } from '../../packages/shared/provider-error.ts';
import {
  NO_DELIVERY_KIND,
  isEmptyGameArtAttempt,
  readNoDeliveryReceipt,
  readSubagentExecutionScope,
  subagentDigest,
  type SubagentNoDeliveryReceipt,
  type SubagentSettlementProjection,
} from './subagent-no-delivery.ts';
import {
  assertFreshSubagentSourceExternalScope,
  type SubagentSourceExternalConfirmation,
} from './subagent-external-scope.ts';
import {
  classifySubagentDeliveryScope,
  foldSubagentNetChanges,
  isPathAllowedByWritePaths,
  countSubagentFileLines,
  selectDeletedSubagentChanges,
} from './subagent-delivery-scope.ts';
import { SubagentDispositionService } from './subagent-disposition.ts';
import { SubagentVerificationDispositions } from './subagent-verification-disposition.ts';
import { buildSubagentDispositionWitness } from './subagent-disposition-host.ts';
import {
  subagentDispositionInputSchema,
  type SubagentDispositionScope,
} from '../../packages/shared/subagent-disposition.ts';
import type { SubagentChangesService } from './subagent-changes.ts';
import { SubagentSourceDeliveryContexts, SOURCE_DELIVERY_CONTEXT_BYTES } from './subagent-source-delivery-context.ts';
import {
  readSubagentSourceSubmission, assertSubagentSubmittedSource, subagentSourceSubmissionKind,
  type CommitSubagentSourceSubmission, type SubagentSourceSubmissionRecord,
} from './subagent-source-submission.ts';
import {
  assertGameAssetProduction, readGameAssetProduction, gameAssetProductionKind,
  type CommitGameAssetProduction, type GameAssetProductionRecord,
} from './game-asset-production.ts';
import { hasStoppedSubagentSource } from './subagent-stopped-source.ts';
import {
  assertGameAssetHandoffFormat,
  isGameAssetHandoffManifest,
} from './game-asset-handoff-format.ts';
import { installGameDependencyWaitRecords, readGameDependencyPreparation,
  assertPreparedGameTask, type GameDependencyPointer } from './game-dependency-wait.ts';
import { installGameContractMigrationRecords, prepareGameContractMigration,
  readGameContractMigration, findGameContractMigrationForObservation } from './game-contract-migration.ts';
import { collectContractSourcePacket } from './game-contract-source-dependencies.ts';
import { GoalTaskConstraintBoundaries, readGoalTaskConstraintBoundary,
  readGoalTaskApplicability, type GoalTaskApplicability } from './goal-task-constraint-boundary.ts';
import { readSubagentSourceReview, subagentSourceLedgerScope } from './subagent-source-review.ts';
import { installSubagentRecoveryLineageRecords, commitSubagentRecoveryLineage,
  type SubagentRecoveryPreparation } from './subagent-recovery-lineage.ts';
import { readGoalAmendmentLineage } from './goal-scoped-amendment.ts';

const path = z.string().refine((value) => {
  try {
    resourcePath(value);
    return true;
  } catch {
    return false;
  }
}, '路径无效');
const role = z
  .object({
    id: z.string().regex(/^[\w-]{1,40}$/),
    name: z.string().trim().min(1).max(60),
    kind: z.enum(['implementer', 'reviewer', 'tester']),
    writePaths: z.array(path).max(16),
    capabilities: z
      .array(z.enum(collaborationCapabilities))
      .max(collaborationCapabilities.length)
      .optional(),
    responsibility: z.string().trim().min(1).max(500).optional(),
    deliveryContract: z.string().trim().min(1).max(1500).optional(),
  })
  .strict()
  .refine((v) => v.kind === 'implementer' || !v.writePaths.length, '审阅和测试角色不能写工程')
  .refine(
    (v) =>
      v.kind === 'implementer' ||
      !v.capabilities?.some((c) => ['project', 'image', 'video', 'audio'].includes(c)),
    '审阅和测试角色不能声明写入或媒体生成能力',
  );
export const collaborationPlanInput = z
  .object({
    objective: z.string().trim().min(1).max(3000),
    milestones: z.array(z.string().trim().min(1).max(300)).min(1).max(12),
    roles: z.array(role).min(1).max(6),
    revision: z.number().int().min(0).optional(),
  })
  .strict()
  .refine((v) => new Set(v.roles.map((r) => r.id)).size === v.roles.length, '角色ID需唯一')
  .refine(
    (v) =>
      !v.roles.some((r, i) =>
        v.roles
          .slice(i + 1)
          .some((other) => r.writePaths.some((p) => other.writePaths.some((q) => overlaps(p, q)))),
      ),
    '角色写入路径不能重叠；入口与整合应由主 Agent 统一负责',
  );
export const delegateInput = z
  .object({
    roleId: z.string().max(40),
    objective: z.string().trim().min(1).max(4000),
    acceptance: z.string().trim().min(1).max(1000),
    writePaths: z.array(path).max(16).default([]),
    dependsOn: z.array(z.uuid()).max(4).default([]),
    maxTurns: z.union([z.literal(3), z.literal(4)]).optional(),
    checkpointEveryTurns: z.union([z.literal(3), z.literal(4)]).optional(),
    stopConditions: z
      .object({ maxNoProgressCheckpoints: z.number().int().min(2).max(8).default(3) })
      .strict()
      .optional(),
    monitorSourceId: z.uuid().optional(),
  })
  .strict();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const stamp = () => new Date().toISOString();
const cancellationActor = z
  .object({
    origin: z.enum(['user', 'agent', 'host', 'unknown']),
    reason: z.string().trim().min(1).max(500).optional(),
    code: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,79}$/)
      .optional(),
    sourceRunId: z.string().min(1).max(128).optional(),
  })
  .strict();
const cancellationSchema = cancellationActor.extend({ at: z.iso.datetime() }).strict();
const fail = (message: string): never => {
  throw Object.assign(Error(message), { statusCode: 409 });
};
/** Recognize ENOENT whether the fs error or a serialized worker message reaches us. */
function isMissingProjectFileError(error: unknown): boolean {
  if (!error) return false;
  const candidate = error as { code?: unknown; message?: unknown };
  if (candidate.code === 'ENOENT') return true;
  return typeof candidate.message === 'string' && /ENOENT|no such file|不存在|not found/i.test(candidate.message);
}
const settled = (task: SubAgentTask) =>
  task.status === 'cancelled' ||
  task.status === 'merged' ||
  (task.status === 'verified' && !task.changes.length);
const cowWorkspace = new CowDirectoryProvider(), gitWorkspace = new GitWorktreeProvider();
type StoredTask = SubAgentTask & {
  ownerId: string;
  branchProjectId?: string;
  baselineRoot?: string;
};
type CancellationRecord = {
  id: string;
  ownerId: string;
  projectId: string;
  sessionId: string;
  parentRunId: string;
  goalBinding?: SubAgentTask['goalBinding'];
  cancellation: SubagentCancellation;
  sha256: string;
};
export interface HostSubagentSource {
  orchestrationId: string;
  baselineRoot: string;
  sourceBinding: SubagentSourceBinding;
  assetHandoffRequirement?: SubAgentTask['assetHandoffRequirement'];
  assetHandoffProtocol?: SubAgentTask['assetHandoffProtocol'];
  dependencyPreparation?: GameDependencyPointer;
}
export interface ChildContext {
  owner: string;
  token: string;
  mode: Mode;
  task: SubAgentTask;
  project: Project;
  signal: AbortSignal;
  assertLive: () => Promise<void>;
  /** Native host commit; durable source provenance is separate from a final
   * report and remains inspectable if the worker later stops. */
  commitSourceSubmission?: CommitSubagentSourceSubmission;
  commitAssetProduction?: CommitGameAssetProduction;
  restored?: SubagentMemoryRestore;
  runIds: Set<string>;
  saveTranscript: (
    messages: AgentMessage[],
    turns: number,
    kind?: 'request_boundary' | 'turn_end',
  ) => Promise<void>;
  readMemory: (offset: number, signal: AbortSignal, checkpointId?: string) => Promise<unknown>;
  updateMemory: (
    expectedRevision: number,
    state: SubagentMemoryData,
    signal: AbortSignal,
  ) => Promise<unknown>;
  needsMemoryRead: () => boolean;
  memoryContext: () => { revision: number; checkpointId?: string; workingSet?: string };
  taskContext?: (maxBytes: number) => Promise<unknown>;
  readTaskContext?: (input: SubagentTaskContextRead, signal: AbortSignal) => Promise<unknown>;
  report: (type: string, data: unknown) => void;
  /** Called only by the host with the actual, pre-summary tool result. */
  recordToolResult: (
    name: string,
    args: unknown,
    result: unknown,
    isError?: boolean,
    evidence?: SubagentToolEvidence,
  ) => void;
  checkpoint: (turns: number) => Promise<ReturnType<SubagentProgressTracker['checkpoint']>>;
  /** Host-only current source/checkpoint state; ordinary custom workers may omit it. */
  sourceDeliveryState?: () => Promise<{
    task: SubAgentTask;
    progress: SubagentProgressSnapshot;
    source: EngineSnapshot;
  }>;
}
interface Options {
  store: Store;
  dataDir: string;
  projects: ProjectService;
  executor: IsolatedExecutor;
  groundTruth: GroundTruthService;
  runChild: (
    context: ChildContext,
  ) => Promise<{ summary: string; turns: number; stopReason?: 'length'; sourceSubmission?: SubAgentTask['sourceSubmission'] }>;
  /** Host proof for an already delegated worker, never permission to create a
   * new task or to bypass Main verification/merge checks. */
  canContinueGoalParent?: (owner: string, task: SubAgentTask, parent: Run) => boolean;
  /** Authenticate the committed terminal loop-review boundary. This host-only
   * wake starts original queued controls; it creates no task or retry. */
  loopReviewKey?: (owner: string, goal: AgentGoal) => string | undefined;
  /** Separate current-Main authority to inspect a reported delivery after its
   * old parent ended. Reattachment commits only after normal verification. */
  canAdoptGoalParent?: (owner: string, task: SubAgentTask, parent: Run, verifier: Run) => boolean;
  /** Read-only authenticated reconciliation of original external submissions. */
  reconcileRecovery?: (input: {
    owner: string;
    task: SubAgentTask;
    runIds: Set<string>;
    token: string;
    mode: Mode;
    signal?: AbortSignal;
  }) => Promise<{ canResume: boolean; reason?: string }>;
  confirmDisposition?: (input: {
    owner: string;
    task: SubAgentTask;
    runId: string;
    decision: 'reject' | 'rework' | 'integrate_requested';
    token: string;
    signal?: AbortSignal;
  }) => Promise<boolean | (() => boolean)>;
  report?: (parent: string, owner: string, type: string, data: unknown) => void;
}
export const collaborationWindowLimit = 4;

export class CollaborationService {
  private sourceDeliveryContexts?: SubagentSourceDeliveryContexts;
  readonly leases: ResourceLeases;
  readonly memories: SubagentMemoryService;
  private readonly constraintBoundaries: GoalTaskConstraintBoundaries;
  readonly dispositions: SubagentDispositionService;
  private verificationDispositions: SubagentVerificationDispositions;
  private active = new Map<
    string,
    {
      controller: AbortController;
      promise: Promise<void>;
      owner: string;
      parent: string;
      started: boolean;
      startedAt?: string;
      loopWait?: { goalId: string; contractHash: string; checkpointId?: string; boundary?: string };
      start: () => void;
      finishQueued: () => void;
    }
  >();
  private merging = new Map<string, AbortController>();
  private preparing = new Set<{ owner: string; session: string; parent: string;
    controller: AbortController; done: Promise<unknown> }>();
  private recovering = new Set<string>();
  private recoverySourcePreparations = new WeakMap<SubagentRecoveryPreparation,
    Array<{ root: string; activity: ReturnType<IsolatedExecutor['fileSourceBoundary']> }>>();
  private stoppedParents = new Set<string>();
  private closing = false;
  constructor(private options: Options) {
    installDependencyDeliveryRecords(options.store);
    installGameDependencyWaitRecords(options.store);
    installGameContractMigrationRecords(options.store);
    installSubagentRecoveryLineageRecords(options.store);
    this.memories = new SubagentMemoryService({ store: options.store, dataDir: options.dataDir });
    this.constraintBoundaries = new GoalTaskConstraintBoundaries(options);
    this.dispositions = new SubagentDispositionService(options.store);
    this.verificationDispositions = new SubagentVerificationDispositions(options.store, this.dispositions);
    options.store.db
      .exec(`CREATE TRIGGER IF NOT EXISTS immutable_subagent_cancellation_update BEFORE UPDATE ON records WHEN OLD.kind='subagent-cancellation' BEGIN SELECT RAISE(ABORT,'immutable subagent cancellation'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_subagent_cancellation_delete BEFORE DELETE ON records WHEN OLD.kind='subagent-cancellation' BEGIN SELECT RAISE(ABORT,'immutable subagent cancellation'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_subagent_user_stop_update BEFORE UPDATE ON records WHEN OLD.kind='subagent-user-stop' BEGIN SELECT RAISE(ABORT,'immutable subagent user stop'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_subagent_user_stop_delete BEFORE DELETE ON records WHEN OLD.kind='subagent-user-stop' BEGIN SELECT RAISE(ABORT,'immutable subagent user stop'); END;`);
    options.store.db
      .exec(`CREATE TRIGGER IF NOT EXISTS immutable_subagent_no_delivery_update BEFORE UPDATE ON records WHEN OLD.kind='subagent-no-delivery' BEGIN SELECT RAISE(ABORT,'immutable subagent no delivery'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_subagent_no_delivery_delete BEFORE DELETE ON records WHEN OLD.kind='subagent-no-delivery' BEGIN SELECT RAISE(ABORT,'immutable subagent no delivery'); END;`);
    options.store.db
      .exec(`CREATE TRIGGER IF NOT EXISTS immutable_subagent_attempt_update BEFORE UPDATE ON records WHEN OLD.kind='subagent-execution-attempt' BEGIN SELECT RAISE(ABORT,'immutable subagent attempt'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_subagent_attempt_delete BEFORE DELETE ON records WHEN OLD.kind='subagent-execution-attempt' BEGIN SELECT RAISE(ABORT,'immutable subagent attempt'); END;`);
    options.store.db.exec(`CREATE TRIGGER IF NOT EXISTS immutable_asset_production_update BEFORE UPDATE ON records WHEN OLD.kind='subagent-asset-production' BEGIN SELECT RAISE(ABORT,'immutable asset production'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_asset_production_delete BEFORE DELETE ON records WHEN OLD.kind='subagent-asset-production' BEGIN SELECT RAISE(ABORT,'immutable asset production'); END;`);
    options.store.db
      .exec(`CREATE TRIGGER IF NOT EXISTS immutable_subagent_attempt_stop_update BEFORE UPDATE ON records WHEN OLD.kind='subagent-attempt-stop' BEGIN SELECT RAISE(ABORT,'immutable subagent attempt stop'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_subagent_attempt_stop_delete BEFORE DELETE ON records WHEN OLD.kind='subagent-attempt-stop' BEGIN SELECT RAISE(ABORT,'immutable subagent attempt stop'); END;`);
    options.store.db
      .exec(`CREATE TRIGGER IF NOT EXISTS immutable_subagent_queued_recovery_update BEFORE UPDATE ON records WHEN OLD.kind='subagent-queued-recovery' BEGIN SELECT RAISE(ABORT,'immutable queued recovery'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_subagent_queued_recovery_delete BEFORE DELETE ON records WHEN OLD.kind='subagent-queued-recovery' BEGIN SELECT RAISE(ABORT,'immutable queued recovery'); END;`);
    this.leases = new ResourceLeases(options.store);
    for (const task of options.store.list<StoredTask>('subagent-task'))
      if (['queued', 'running'].includes(task.status)) {
        this.stopTask(
          task.ownerId,
          task,
          { origin: 'host', code: 'SERVICE_RESTART', reason: '本地服务重启，未自动重放子任务。' },
          {
            status: 'interrupted',
            summary: '本地服务重启，未自动重放子任务；先核对副本和原始记录。',
          },
        );
        this.leases.release(task.ownerId, task.id, task.leases);
      }
    for (const point of options.store.list<SharedCheckpoint & { ownerId: string }>(
      'shared-checkpoint',
    ))
      if (point.status === 'applying')
        options.store.put('shared-checkpoint', point.ownerId, {
          ...point,
          status: 'unknown',
          updatedAt: stamp(),
        });
  }
  private save(owner: string, task: SubAgentTask) {
    const existing = this.options.store.get<StoredTask>('subagent-task', task.id, owner);
    // Async progress holds snapshots, not authority to revive an ended task.
    // Explicit user-stop metadata may still be appended at the same status.
    if (
      existing &&
      ((existing.status === 'cancelled' && task.status !== 'cancelled') ||
        (['cancelled', 'interrupted', 'stale', 'contradicted', 'merged'].includes(
          existing.status,
        ) &&
          ['queued', 'running', 'reported', 'verified', 'merged'].includes(task.status) &&
          task.status !== existing.status))
    )
      fail('任务已撤销或已结束，拒绝迟到的异步进度写入');
    return this.options.store.put<StoredTask>('subagent-task', owner, {
      ...task,
      ...(existing?.cancellation ? { cancellation: existing.cancellation } : {}),
      ...(existing?.userStop ? { userStop: existing.userStop } : {}),
      ownerId: owner,
      updatedAt: stamp(),
    });
  }
  /** Effective immutable stop provenance. An explicit later user veto wins over
   * the original cancellation without rewriting it. Invalid vetoes fail closed;
   * legacy rows without host evidence are never inferred or upgraded. */
  verifiedCancellation(
    owner: string,
    project: string,
    id: string,
  ): SubagentCancellation | undefined {
    const task = this.get(owner, project, id),
      userStop = this.options.store.get<CancellationRecord>('subagent-user-stop', id, owner);
    if (userStop || task.userStop) {
      const checked = this.checkCancellationRecord(owner, project, task, userStop, task.userStop);
      return checked?.origin === 'user' ? checked : undefined;
    }
    return this.checkCancellationRecord(
      owner,
      project,
      task,
      this.options.store.get<CancellationRecord>('subagent-cancellation', id, owner),
      task.cancellation,
    );
  }
  private checkCancellationRecord(
    owner: string,
    project: string,
    task: SubAgentTask,
    record: CancellationRecord | undefined,
    inline: SubagentCancellation | undefined,
  ): SubagentCancellation | undefined {
    if (!record || !inline) return undefined;
    const { sha256, ...unsigned } = record,
      parsed = cancellationSchema.safeParse(record.cancellation),
      visible = cancellationSchema.safeParse(inline);
    if (
      !parsed.success ||
      !visible.success ||
      !/^[a-f0-9]{64}$/.test(sha256) ||
      hash(JSON.stringify(unsigned)) !== sha256 ||
      record.id !== task.id ||
      record.ownerId !== owner ||
      record.projectId !== project ||
      record.sessionId !== task.sessionId ||
      record.parentRunId !== task.parentRunId ||
      record.goalBinding?.goalId !== task.goalBinding?.goalId ||
      record.goalBinding?.contractHash !== task.goalBinding?.contractHash ||
      JSON.stringify(parsed.data) !== JSON.stringify(visible.data)
    )
      return undefined;
    return parsed.data;
  }
  private userStop(owner: string, task: SubAgentTask, actor: SubagentCancellationActor) {
    const current = this.get(owner, task.projectId, task.id);
    if (current.userStop || this.options.store.get('subagent-user-stop', task.id, owner)) return;
    const cancellation = {
      origin: 'user' as const,
      at: stamp(),
      ...(actor.code ? { code: actor.code } : {}),
      ...(actor.reason ? { reason: safeDiagnosticText(actor.reason, 500) } : {}),
      ...(actor.sourceRunId ? { sourceRunId: actor.sourceRunId } : {}),
    };
    const unsigned: Omit<CancellationRecord, 'sha256'> = {
      id: current.id,
      ownerId: owner,
      projectId: current.projectId,
      sessionId: current.sessionId,
      parentRunId: current.parentRunId,
      ...(current.goalBinding ? { goalBinding: current.goalBinding } : {}),
      cancellation,
    };
    this.options.store.db.exec('BEGIN IMMEDIATE');
    try {
      this.options.store.put('subagent-user-stop', owner, {
        ...unsigned,
        sha256: hash(JSON.stringify(unsigned)),
      });
      this.save(owner, { ...current, userStop: cancellation });
      this.options.store.db.exec('COMMIT');
    } catch (error) {
      this.options.store.db.exec('ROLLBACK');
      throw error;
    }
  }
  private assertCancellationActor(
    owner: string,
    task: SubAgentTask,
    raw: SubagentCancellationActor,
  ) {
    const actor = cancellationActor.parse(raw);
    if (actor.origin === 'agent' && !actor.sourceRunId) fail('Agent撤销需要真实当前主运行');
    if (!actor.sourceRunId) return actor;
    const run = this.options.store.get<Run>('run', actor.sourceRunId, owner);
    if (!run || run.sessionId !== task.sessionId || run.projectId !== task.projectId)
      fail('撤销来源不属于子任务的主运行、会话与项目');
    if (actor.origin === 'agent') this.assertTaskScope(owner, task, actor.sourceRunId);
    if (actor.origin === 'agent' && run!.status !== 'running')
      fail('Agent撤销来源必须是正在运行的主Agent');
    if (task.goalBinding) {
      const goal = this.currentGoal(owner, task.sessionId);
      if (
        !goal ||
        goal.id !== task.goalBinding.goalId ||
        goal.contractHash !== task.goalBinding.contractHash ||
        goal.projectId !== task.projectId ||
        run!.goalId !== goal.id ||
        (actor.origin === 'agent'
          ? goal.status !== 'active' || goal.currentRunId !== run!.id
          : goal.currentRunId !== run!.id && goal.lastRunId !== run!.id)
      )
        fail('撤销来源不是当前同Goal、契约的主运行');
    } else if (run!.goalId) fail('撤销来源与普通子任务的Goal归属不一致');
    return actor;
  }
  private stopTask(
    owner: string,
    task: SubAgentTask,
    raw: SubagentCancellationActor,
    patch: Partial<SubAgentTask> = {},
  ) {
    const actor = this.assertCancellationActor(owner, task, raw),
      current = this.get(owner, task.projectId, task.id);
    if (current.status === 'cancelled') return current;
    if (current.runtimeAttempt) {
      const stopId = recoveryDigest({
        owner,
        taskId: task.id,
        attemptId: current.runtimeAttempt.id,
      });
      if (!this.options.store.get(SUBAGENT_STOP_KIND, stopId, owner)) {
        const unsigned = {
          id: stopId,
          ownerId: owner,
          taskId: task.id,
          attemptId: current.runtimeAttempt.id,
          cancellation: { ...actor, at: stamp() },
        };
        this.options.store.put(SUBAGENT_STOP_KIND, owner, {
          ...unsigned,
          sha256: recoveryDigest(unsigned),
        });
      }
      patch = { ...patch, interruptionRef: stopId };
    }
    // A first unknown/legacy/user action cannot be relabelled by later cleanup.
    if (current.cancellation || this.options.store.get('subagent-cancellation', task.id, owner))
      return this.save(owner, { ...current, ...patch });
    const cancellation: SubagentCancellation = {
      origin: actor.origin,
      at: stamp(),
      ...(actor.code ? { code: actor.code } : {}),
      ...(actor.reason ? { reason: safeDiagnosticText(actor.reason, 500) } : {}),
      ...(actor.sourceRunId ? { sourceRunId: actor.sourceRunId } : {}),
    };
    const unsigned: Omit<CancellationRecord, 'sha256'> = {
      id: task.id,
      ownerId: owner,
      projectId: task.projectId,
      sessionId: task.sessionId,
      parentRunId: task.parentRunId,
      ...(task.goalBinding ? { goalBinding: task.goalBinding } : {}),
      cancellation,
    };
    this.options.store.db.exec('BEGIN IMMEDIATE');
    try {
      this.options.store.put('subagent-cancellation', owner, {
        ...unsigned,
        sha256: hash(JSON.stringify(unsigned)),
      });
      const saved = this.save(owner, { ...current, ...patch, cancellation });
      this.options.store.db.exec('COMMIT');
      return saved;
    } catch (error) {
      this.options.store.db.exec('ROLLBACK');
      throw error;
    }
  }
  private rewriteHandoff(
    owner: string,
    branchProject: string,
    task: SubAgentTask,
    evidence: NonNullable<ReturnType<SubagentProgressTracker['checkpoint']>['handoff']>,
  ): SubagentHandoff {
    const writes: { ref: string; path?: string; sha256?: string }[] = [];
    const runs = subagentExecutionRuns(this.options.store, owner, task);
    for (const detail of this.options.store.list<ToolDetail>('tool-detail', owner)) {
      if (
        detail.projectId !== branchProject ||
        detail.ownerId !== owner ||
        detail.sessionId !== task.id ||
        !runs.has(detail.runId) ||
        detail.name !== 'write_file' ||
        detail.state !== 'completed' ||
        detail.isError
      )
        continue;
      const payload = this.options.store.get<{ text: string; sha256?: string }>(
        'tool-payload',
        detail.id,
        owner,
      );
      if (
        !payload ||
        hash(payload.text) !== detail.sha256 ||
        (payload.sha256 && payload.sha256 !== detail.sha256)
      ) {
        // Keep the damaged slot: an older equal-content write must not fill
        // the gap and make an incomplete latest burst appear fully verified.
        writes.push({ ref: detail.id });
        continue;
      }
      try {
        const raw = JSON.parse(payload.text);
        const write = completedSubagentWrite(detail.name, raw.arguments, raw.result, raw.isError);
        if (
          write &&
          /(?:^|\/)(?:PLAN\.md|agent-plan\.json|collaboration-plan\.json)$/i.test(write.path)
        )
          continue;
        writes.push({ ref: detail.id, path: write?.path, sha256: write?.sha256 });
      } catch {
        writes.push({ ref: detail.id });
      }
    }
    const recent = writes.slice(-evidence.writeSha256s.length);
    const verified =
      recent.length === evidence.writeSha256s.length &&
      recent.every(
        (write, index) =>
          write.path === evidence.path && write.sha256 === evidence.writeSha256s[index],
      );
    return {
      status: 'needs_parent',
      reason: evidence.reason,
      path: evidence.path,
      consecutiveWrites: evidence.consecutiveWrites,
      sourceSha256: evidence.sourceSha256,
      fileSha256: evidence.fileSha256,
      archiveRefs: verified ? recent.map((write) => write.ref) : [],
      archiveIntegrity: verified ? 'verified' : 'unavailable',
    };
  }
  get(owner: string, project: string, id: string) {
    const value = this.options.store.get<StoredTask>('subagent-task', id, owner);
    if (!value || value.projectId !== project) return fail('子任务不属于当前项目');
    return value;
  }
  dispositionEffectsSettled(owner: string, task: SubAgentTask) {
    const runs = subagentExecutionRuns(this.options.store, owner, task);
    for (const kind of ['engine-job', 'playtest', 'tool-detail']) {
      const rows = this.options.store.db
        .prepare('SELECT data FROM records WHERE kind=? AND owner=?')
        .all(kind, owner) as { data: string }[];
      for (const row of rows) {
        const value = JSON.parse(row.data);
        const related =
          runs.has(value.runId) ||
          value.projectId === task.id ||
          value.sessionId === task.id ||
          (value.projectId === task.projectId && !value.runId && kind !== 'tool-detail');
        if (!related) continue;
        const state = kind === 'tool-detail' ? value.state : value.status;
        if (!['completed', 'passed', 'failed', 'cancelled'].includes(state)) return false;
      }
    }
    return true;
  }
  /** Verified latest decision for this exact immutable Task/source attempt.
   * Open deferrals remain visible across Main runs; they grant no settlement. */
  sourceDisposition(owner: string, project: string, id: string) {
    const task = this.get(owner, project, id);
    if (!task.goalBinding || !task.branchSha256) return;
    const scope = { ownerId: owner, projectId: project, sessionId: task.sessionId,
      goalId: task.goalBinding.goalId, contractHash: task.goalBinding.contractHash };
    const current = this.dispositions.read(scope,
      { taskId: task.id, taskSha256: subagentDigest(task), privateSourceSha256: task.branchSha256 });
    // A newer explicit decision for the exact verified Task takes precedence.
    const state = current.head ? current : this.verificationDispositions.read(scope, task) || current;
    return { ...state, goalApplicability: this.goalApplicability(owner, project, id) };
  }
  /** An open source deferral can be read independently of worker ownership.
   * This says nothing about cloud artifacts or acceptance of the delivery. */
  idleSourceDeferral(owner: string, project: string, id: string) {
    const task = this.get(owner, project, id);
    if (
      task.status !== 'reported' ||
      task.userStop ||
      task.cancellation ||
      task.progressCheckpoint?.waitingExternal ||
      this.active.has(id) ||
      this.merging.has(id) ||
      this.recovering.has(id) ||
      this.leases.list(owner, project).some((lease) => lease.holder === id)
    )
      return;
    const disposition = this.sourceDisposition(owner, project, id);
    if (
      disposition?.closed === false &&
      disposition.receipt?.input.decision === 'defer' &&
      this.dispositionEffectsSettled(owner, task)
    )
      return disposition.receipt;
  }
  /** Read-only changed-path comparison for Main handoff. This never verifies,
   * marks stale, closes a deferral, applies files or grants a new window. */
  sourceDeliveryContext(
    owner: string,
    project: string,
    session: string,
    id: string,
    changes: Pick<SubagentChangesService, 'review'>,
    signal?: AbortSignal,
  ) {
    this.sourceDeliveryContexts ??= new SubagentSourceDeliveryContexts({
      store: this.options.store,
      projects: this.options.projects,
      executor: this.options.executor,
    });
    return this.sourceDeliveryContexts.read({
      owner,
      project,
      session,
      taskId: id,
      task: () => this.get(owner, project, id),
      goal: () => this.currentGoal(owner, session),
      disposition: () => this.sourceDisposition(owner, project, id),
      changes,
      signal,
    });
  }
  /** One trusted settlement projection for planning, Goal counters and contract
   * fences. A no-delivery receipt closes an attempt, never accepts its work. */
  taskSettlement(owner: string, project: string, id: string): SubagentSettlementProjection {
    const task = this.get(owner, project, id);
    if (settled(task)) return { settled: true };
    const receipt = readNoDeliveryReceipt(this.options.store, owner, project, task);
    if (
      !receipt &&
      task.goalBinding &&
      task.branchSha256 &&
      (['reported', 'verified'].includes(task.status) || hasStoppedSubagentSource(this.options.store, owner, task))
    ) {
      const disposition = this.sourceDisposition(owner, project, id)!;
      if (disposition.closed && disposition.receipt && this.dispositionEffectsSettled(owner, task))
        return {
          settled: true,
          sourceDisposition: {
            decision: disposition.receipt.input.decision as 'rework' | 'reject',
            receiptRef: disposition.receipt.id,
            sha256: disposition.receipt.sha256,
            coverage: 'source-delivery-decision-only',
            cloudArtifacts: 'not-assessed',
            runtimeAcceptance: 'not-assessed',
            grantsAcceptance: false,
          },
        };
    }
    return receipt
      ? {
          settled: true,
          noDelivery: {
            kind: 'no_delivery',
            receiptRef: receipt.id,
            sha256: receipt.sha256,
            coverage: 'source-delta-only',
            cloudArtifacts: 'not-assessed',
            ...(receipt.mediaEffects ? { mediaEffects: receipt.mediaEffects } : {}),
          },
        }
      : { settled: false };
  }
  /** Persist the Main's source-delivery decision. A declined implementation is
   * not a successful dependency, cancelled worker, merged file or Goal pass. */
  async recordDisposition(
    owner: string,
    projectId: string,
    sessionId: string,
    mainRunId: string,
    callId: string,
    raw: unknown,
    changes: Pick<SubagentChangesService, 'review'>,
    signal?: AbortSignal,
    token = '',
  ) {
    const input = subagentDispositionInputSchema.parse(raw);
    const task = this.get(owner, projectId, input.taskId),
      taskHash = subagentDigest(task);
    this.assertTaskScope(owner, task, mainRunId);
    const goal = this.currentGoal(owner, sessionId);
    if (!goal?.contractHash || !task.goalBinding || !task.branchSha256)
      return fail('处置需要当前Goal和封存私有交付。');
    const scope: SubagentDispositionScope = subagentSourceLedgerScope(owner, task);
    const mainProject = this.options.projects.get(projectId, owner);
    const sourceActivity = this.options.executor.fileSourceBoundary(mainProject.root);
    const reviewSource = goal.contractHash !== task.goalBinding.contractHash
      ? await this.options.executor.file<EngineSnapshot>(mainProject.root, false, 'fingerprint_project', {}, signal)
      : undefined;
    const currentReview = readSubagentSourceReview(this.options.store, owner, task, goal, reviewSource);
    let externalConfirmation: boolean | (() => boolean) | undefined;
    const externalStillConfirmed = () =>
      typeof externalConfirmation === 'function' ? externalConfirmation() : externalConfirmation;
    const fence = () => {
      signal?.throwIfAborted();
      const current = this.get(owner, projectId, task.id),
        main = this.options.store.get<Run>('run', mainRunId, owner),
        activeGoal = this.currentGoal(owner, sessionId),
        parent = this.options.store.get<Run>('run', task.parentRunId, owner);
      const project = this.options.store.get<Project>('project', projectId, owner);
      if (
        this.closing ||
        this.stoppedParents.has(mainRunId) ||
        this.active.has(task.id) ||
        this.merging.has(task.id) ||
        this.recovering.has(task.id) ||
        this.leases.list(owner, projectId).some((lease) => lease.holder === task.id) ||
        task.ownerId !== owner ||
        task.sessionId !== sessionId ||
        task.userStop ||
        (task.cancellation && !hasStoppedSubagentSource(this.options.store, owner, task)) ||
        task.role.kind !== 'implementer' ||
        (input.decision !== 'defer' && !this.dispositionEffectsSettled(owner, task)) ||
        (!['reported', 'verified'].includes(task.status) && !hasStoppedSubagentSource(this.options.store, owner, task)) ||
        !task.changes.length ||
        subagentDigest(current) !== taskHash ||
        !main ||
        main.status !== 'running' ||
        main.projectId !== projectId ||
        main.sessionId !== sessionId ||
        main.goalId !== goal.id ||
        !parent ||
        parent.projectId !== projectId ||
        parent.sessionId !== sessionId ||
        parent.goalId !== goal.id ||
        activeGoal?.id !== goal.id ||
        activeGoal.status !== 'active' ||
        activeGoal.currentRunId !== mainRunId ||
        activeGoal.contractHash !== goal.contractHash ||
        (input.decision !== 'defer' &&
          (project?.access !== 'write' ||
            project.status === 'archived' ||
            ['unknown', 'exhausted'].includes(activeGoal.creditState?.status || '') ||
            ['blocked', 'budget_limited', 'rebase'].includes(activeGoal.runtime?.action || '') ||
            (externalConfirmation !== undefined && !externalStillConfirmed()))) ||
        task.goalBinding?.goalId !== goal.id ||
        task.goalBinding.contractHash !== scope.contractHash ||
        subagentDigest(readSubagentSourceReview(this.options.store, owner, current, activeGoal, reviewSource) ?? null) !==
          subagentDigest(currentReview ?? null) ||
        reviewSource && (sourceActivity.inFlight !== 0 ||
          hash(JSON.stringify(this.options.executor.fileSourceBoundary(mainProject.root))) !== hash(JSON.stringify(sourceActivity)))
      )
        fail('当前Main、Goal、交付、权限或租约状态已变化，未处置、未合并、未取消。');
      if (input.decision === 'integrate_requested' && reviewSource) {
        const applicability = this.goalApplicability(owner, projectId, task.id, reviewSource);
        if (applicability.state !== 'acknowledged' || applicability.scope !== 'supplied-main-snapshot' ||
          task.sourceBinding &&
            reviewSource.files.find(f => f.path === task.sourceBinding!.contractPath)?.sha256 !==
              task.sourceBinding.contractSha256 && !this.contractCompatibility(owner, projectId, task.id, reviewSource))
          fail('当前约束或接口未确认原交付兼容，只能审阅、延后或拒绝；未请求整合。');
      }
      if (input.decision === 'integrate_requested' && hasStoppedSubagentSource(this.options.store, owner, task))
        this.assertGoalBinding(owner, task, false, mainRunId);
      return true as const;
    };
    fence();
    const before = this.dispositions.read(scope, {
      taskId: task.id,
      taskSha256: taskHash,
      privateSourceSha256: task.branchSha256,
    });
    const witness = await buildSubagentDispositionWitness({
      store: this.options.store,
      changes,
      scope,
      task,
      mainRunId,
      currentReview,
      signal,
    });
    if (input.decision !== 'defer') {
      externalConfirmation = this.options.confirmDisposition
        ? await this.options.confirmDisposition({
            owner,
            task,
            runId: mainRunId,
            decision: input.decision,
            token,
            signal,
          })
        : false;
      if (!externalStillConfirmed())
        fail('原外部任务、当前插件权限或实时回执尚未确认；只能记录defer，不能关闭交付尝试。');
    }
    // Reconcile may await network I/O. Recheck the real source and directory
    // grants afterwards; an external editor must not leave a stale Main witness
    // attached to a newly committed decision.
    const currentManifest = await changes.review(
      {
        ownerId: owner,
        projectId,
        sessionId,
        taskId: task.id,
        view: 'manifest',
        limit: 4000,
        ref: witness.manifest.ref,
      },
      signal,
    );
    if (
      currentManifest.sha256 !== witness.manifest.sha256 ||
      currentManifest.privateSourceSha256 !== witness.privateSourceSha256 ||
      currentManifest.mainSourceSha256 !== witness.currentMainSourceSha256 ||
      reviewSource && currentManifest.mainSourceSha256 !== reviewSource.sha256
    )
      fail('外部状态核对期间工程或私有交付变化，请回读后重新决定。');
    fence();
    const result = this.dispositions.record(
      scope,
      { callId, input, witness, expectedHeadSha256: before.head?.sha256 ?? null },
      () => fence(),
    );
    this.options.report?.(mainRunId, owner, 'subagent.disposition.recorded', {
      taskId: task.id,
      mainRunId,
      decision: input.decision,
      receiptRef: result.recordedReceipt.id,
      sha256: result.recordedReceipt.sha256,
      sourceAttemptClosed: result.closed,
      grantsAcceptance: false,
      taskStatusChanged: false,
    });
    return result;
  }
  /** Host-only: closing an authenticated empty historical attempt does not need
   * to restore the main project to the child's obsolete baseline. */
  async settleNoDelivery(
    owner: string,
    projectId: string,
    mainRunId: string,
    id: string,
    control: {
      externalStateConfirmed: () => Promise<boolean>;
      confirmEmptyGameArt?: (task: SubAgentTask) => Promise<Readonly<SubagentSourceExternalConfirmation> | undefined>;
      signal?: AbortSignal;
    },
  ): Promise<SubAgentTask | undefined> {
    const signal = control.signal;
    const original = this.get(owner, projectId, id),
      originalHash = subagentDigest(original);
    const emptyArt = isEmptyGameArtAttempt(original);
    const fence = () => {
      signal?.throwIfAborted();
      if (
        this.closing ||
        this.stoppedParents.has(mainRunId) ||
        this.active.has(id) ||
        this.merging.has(id) ||
        this.recovering.has(id) ||
        this.leases.list(owner, projectId).some((lease) => lease.holder === id)
      )
        return false;
      const main = this.options.store.get<Run>('run', mainRunId, owner),
        goal = this.currentGoal(owner, original.sessionId),
        parent = this.options.store.get<Run>('run', original.parentRunId, owner);
      return (
        !!main &&
        main.status === 'running' &&
        main.projectId === projectId &&
        main.sessionId === original.sessionId &&
        original.ownerId === owner &&
        !!parent &&
        parent.projectId === projectId &&
        parent.sessionId === original.sessionId &&
        parent.goalId === original.goalBinding?.goalId &&
        !!goal &&
        goal.id === original.goalBinding?.goalId &&
        main.goalId === goal.id &&
        goal.currentRunId === mainRunId &&
        goal.projectId === projectId &&
        goal.contractHash === original.goalBinding?.contractHash &&
        goal.status === 'active'
      );
    };
    if (!fence()) return;
    if (this.taskSettlement(owner, projectId, id).noDelivery) return this.publicTask(original);
    if (
      original.status !== 'reported' ||
      original.changes.length ||
      original.cancellation ||
      original.userStop ||
      !original.goalBinding ||
      !original.baseSha256 ||
      original.baseSha256 !== original.branchSha256 ||
      (emptyArt && !control.confirmEmptyGameArt) ||
      (original.sourceBinding && original.sourceBinding.sourceSha256 !== original.baseSha256) ||
      typeof control.externalStateConfirmed !== 'function'
    )
      return;
    const base = this.options.store.get<{ snapshot: EngineSnapshot }>(
      'subagent-base',
      id,
      owner,
    )?.snapshot;
    if (
      !base ||
      base.sha256 !== original.baseSha256 ||
      hash(JSON.stringify(base.files)) !== base.sha256
    )
      return;
    const classifyExecution = (execution: NonNullable<ReturnType<typeof readSubagentExecutionScope>>,
      currentContract: string) => classifySubagentDeliveryScope(original, {
      taskId: id,
      roleId: original.role.id,
      source: 'sealed-execution-method',
      executionCoverage: 'whole-attempt',
      completeToolScope: true,
      sourceContractSha256: original.sourceBinding?.contractSha256 || currentContract,
      requiredDeliverables: original.role.capabilities?.includes('game')
        ? ['source-files', 'supporting-runtime-validation']
        : ['source-files'],
      executionMethod: {
        version: 1,
        projectSearchProtocol: 'project-search-v1',
        tools: execution.tools,
      },
    });
    // Refuse an ineligible original before scanning two projects on every Main
    // request. This grants no settlement; after all asynchronous physical and
    // external reads, the complete original execution is authenticated again.
    // Art and legacy tasks without a frozen contract retain their full path.
    if (!emptyArt) {
      const execution = readSubagentExecutionScope(this.options.store, owner, original, signal);
      if (!execution) return;
      if (original.sourceBinding) {
        const scope = classifyExecution(execution, original.sourceBinding.contractSha256);
        if (!scope.eligible || !scope.proof) return;
      }
    }
    if ((!emptyArt && !(await control.externalStateConfirmed())) || !fence()) return;
    const project = await this.options.projects.requireAccess(projectId, owner, true);
    const branch = this.options.projects.get(original.branchProjectId || id, owner) as Project & {
      internalTaskId?: string;
    };
    const expectedRoot = await expectedWorkspaceRoot(this.options.dataDir, owner, original, branch.workspaceArchived);
    if (branch.internalTaskId !== id || (await realpath(branch.root)) !== expectedRoot || !fence())
      return;
    await this.options.projects.requireAccess(branch.id, owner, false, expectedRoot);
    const fresh = await this.options.executor.file<EngineSnapshot>(
      branch.root,
      false,
      'fingerprint_project',
      {},
      signal,
    );
    if (!fence() || fresh.sha256 !== base.sha256 || fresh.sha256 !== original.branchSha256) return;
    const current = await this.options.executor.file<EngineSnapshot>(
      project.root,
      false,
      'fingerprint_project',
      {},
      signal,
    );
    const currentContract = current.files.find(
      (file) => file.path === 'docs/game-contract.json',
    )?.sha256;
    if (!currentContract || !fence()) return;
    const media = emptyArt ? await control.confirmEmptyGameArt?.(original) : undefined;
    const externalReady = () =>
      !emptyArt ||
      (!!media?.readinessKey && assertFreshSubagentSourceExternalScope(media, {
        store: this.options.store,
        ownerId: owner,
        task: original,
        goal: this.currentGoal(owner, original.sessionId)!,
        mainRunId,
        decision: 'rework',
        emptyGameArtAttempt: true,
      }));
    if ((!emptyArt && !(await control.externalStateConfirmed())) || !fence()) return;
    const afterExternal = this.get(owner, projectId, id);
    if (this.taskSettlement(owner, projectId, id).noDelivery) return this.publicTask(afterExternal);
    if (subagentDigest(afterExternal) !== originalHash || !externalReady()) return;
    const execution = readSubagentExecutionScope(this.options.store, owner, original, signal);
    if (!execution) return;
    const deliveryScope = classifyExecution(execution, currentContract);
    if (!emptyArt && (!deliveryScope.eligible || !deliveryScope.proof)) return;
    const currentTask = this.get(owner, projectId, id);
    if (this.taskSettlement(owner, projectId, id).noDelivery) return this.publicTask(currentTask);
    if (subagentDigest(currentTask) !== originalHash || currentTask.status !== 'reported') return;
    const at = stamp(),
      receiptId = subagentDigest({
        version: 1,
        owner,
        projectId,
        taskId: id,
        originalHash,
        mainRunId,
      });
    const ended: StoredTask = {
      ...currentTask,
      status: 'stale',
      noDeliveryReceiptRef: receiptId,
      updatedAt: at,
    };
    const unsigned: Omit<SubagentNoDeliveryReceipt, 'sha256'> = {
      id: receiptId,
      version: 1,
      kind: 'no_delivery',
      ownerId: owner,
      projectId,
      sessionId: original.sessionId,
      taskId: id,
      parentRunId: original.parentRunId,
      sourceRunId: mainRunId,
      roleId: original.role.id,
      goalBinding: { ...original.goalBinding },
      at,
      originalTask: original as unknown as Record<string, unknown>,
      originalTaskSha256: originalHash,
      settledTaskSha256: subagentDigest(ended),
      baseSha256: base.sha256,
      branchSha256: original.branchSha256!,
      freshBranchSha256: fresh.sha256,
      currentSourceSha256: current.sha256,
      currentContractSha256: currentContract,
      externalStateConfirmed: true,
      deliveryAccepted: false,
      filesApplied: false,
      coverage: 'source-delta-only',
      cloudArtifacts: 'not-assessed',
      ...(deliveryScope.proof ? { deliveryScopeSha256: deliveryScope.proof.sha256 } : {}),
      ...(media?.readinessKey ? {
        mediaEffects: { readinessKey: media.readinessKey, causalEvidenceKey: media.causalEvidenceKey },
      } : {}),
    };
    const receipt = { ...unsigned, sha256: subagentDigest(unsigned) };
    this.options.store.db.exec('BEGIN IMMEDIATE');
    try {
      if (!fence()) {
        this.options.store.db.exec('COMMIT');
        return;
      }
      const latest = this.get(owner, projectId, id);
      if (this.taskSettlement(owner, projectId, id).noDelivery) {
        this.options.store.db.exec('COMMIT');
        return this.publicTask(latest);
      }
      if (subagentDigest(latest) !== originalHash || !externalReady()) {
        this.options.store.db.exec('COMMIT');
        return;
      }
      this.options.store.db
        .prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)')
        .run(NO_DELIVERY_KIND, receiptId, owner, JSON.stringify(receipt));
      this.options.store.put('subagent-task', owner, ended);
      if (!readNoDeliveryReceipt(this.options.store, owner, projectId, ended))
        fail('空交付结算回执校验失败，未提交');
      this.options.store.db.exec('COMMIT');
    } catch (error) {
      this.options.store.db.exec('ROLLBACK');
      throw error;
    }
    this.options.report?.(mainRunId, owner, 'subagent.no_delivery_settled', {
      taskId: id,
      receiptRef: receipt.id,
      sha256: receipt.sha256,
      status: 'stale',
      deliveryAccepted: false,
      filesApplied: false,
      coverage: 'source-delta-only',
      cloudArtifacts: 'not-assessed',
      ...(receipt.mediaEffects ? { mediaEffects: receipt.mediaEffects } : {}),
    });
    return this.publicTask(ended);
  }
  /** Bind access to the run that issued the call. A later change to the
   * session or project default cannot reclassify an existing task. */
  private caller(owner: string, session: string, runId: string, project?: string) {
    const run = this.options.store.get<Run>('run', runId, owner);
    if (run && (run.id !== runId || run.sessionId !== session || (project && run.projectId !== project)))
      return fail('协作请求不属于当前会话或项目');
    return run;
  }
  private assertTaskScope(owner: string, task: SubAgentTask, runId: string) {
    const run = this.caller(owner, task.sessionId, runId, task.projectId);
    if (!subagentInScope(this.options.store, owner, task, run)) fail('子任务不属于当前会话的协作范围');
    return run;
  }
  /** Model-only boundary; human UI reads retain explicit owner/project authorization. */
  assertModelTask(owner: string, project: string, session: string, id: string, callerRun?: string,
    readOnly = false) {
    const task = this.get(owner, project, id);
    if (task.sessionId !== session)
      fail('子任务不属于当前会话，不能读取、核验、合并或撤销其他聊天的任务');
    const caller = callerRun ? this.assertTaskScope(owner, task, callerRun) : undefined;
    if (callerRun && !readOnly && task.goalBinding) {
      if (
        !caller ||
        caller.sessionId !== session ||
        caller.projectId !== project ||
        caller.goalId !== task.goalBinding.goalId ||
        caller.status !== 'running'
      )
        fail('当前主运行不属于子任务的同一Goal、会话与项目，不能核验或合并');
    }
    return this.publicTask(task);
  }
  private currentGoal(owner: string, session: string) {
    return this.options.store
      .list<AgentGoal>('agent-goal', owner)
      .findLast((goal) => goal.sessionId === session);
  }
  private captureGoalBinding(owner: string, session: string, project: string, parent: string) {
    const run = this.options.store.get<Run>('run', parent, owner);
    if (!run?.goalId) return undefined;
    const goal = this.currentGoal(owner, session);
    if (
      run.sessionId !== session ||
      run.projectId !== project ||
      !['running', 'completed'].includes(run.status) ||
      !goal ||
      goal.id !== run.goalId ||
      goal.projectId !== project ||
      !['active', 'reviewing'].includes(goal.status) ||
      !goal.contractHash ||
      !/^[a-f0-9]{64}$/.test(goal.contractHash)
    )
      return fail('主运行与当前 Goal 或契约不一致，不能创建子任务');
    return { goalId: goal.id, contractHash: goal.contractHash };
  }
  private rejectStale(owner: string, task: SubAgentTask, message: string): never {
    const current = this.options.store.get<StoredTask>('subagent-task', task.id, owner);
    if (current && !['cancelled', 'merged'].includes(current.status))
      this.stopTask(
        owner,
        current,
        {
          origin: 'host',
          code: 'GOAL_CONTRACT_INVALIDATED',
          reason: safeDiagnosticText(message, 500),
        },
        { status: 'stale', summary: message },
      );
    this.leases.release(owner, task.id, task.leases);
    this.active.get(task.id)?.controller.abort();
    return fail(message);
  }
  private assertGoalBinding(
    owner: string,
    task: SubAgentTask,
    continuingWorker = false,
    verifyingMain?: string,
  ) {
    const parent = this.options.store.get<Run>(
      'run',
      task.activeParentRunId || task.runtimeAttempt?.parentRunId || task.parentRunId,
      owner,
    );
    if (!task.goalBinding && !parent?.goalId) return; // Ordinary, non-Goal tasks remain compatible.
    const goal = this.currentGoal(owner, task.sessionId),
      binding = task.goalBinding;
    let constraintCompatibility = false;
    if (binding && goal?.contractHash !== binding.contractHash) {
      try {
        constraintCompatibility = !!readGoalTaskConstraintBoundary(this.options.store, owner, task);
      } catch (error) {
        this.rejectStale(owner, task, '子任务当前约束凭据无法认证；' +
          safeDiagnosticText((error as Error).message, 500));
      }
    }
    let adoption = false;
    if (
      verifyingMain &&
      binding &&
      parent &&
      goal &&
      parent.goalId === binding.goalId &&
      goal.id === binding.goalId &&
      (goal.contractHash === binding.contractHash || constraintCompatibility) &&
      ['failed', 'interrupted', 'cancelled'].includes(parent.status) &&
      (['reported', 'verified'].includes(task.status) || hasStoppedSubagentSource(this.options.store, owner, task)) &&
      this.options.canAdoptGoalParent
    ) {
      const verifier = this.options.store.get<Run>('run', verifyingMain, owner);
      if (
        !verifier ||
        verifier.status !== 'running' ||
        verifier.goalId !== binding.goalId ||
        verifier.projectId !== task.projectId ||
        verifier.sessionId !== task.sessionId ||
        goal.status !== 'active' ||
        goal.currentRunId !== verifier.id ||
        !this.options.canAdoptGoalParent(owner, task, parent, verifier)
      )
        fail('需由当前活动主 Agent 重新核验旧子任务；未接管、未合并产物。');
      adoption = true;
    }
    const worker = this.active.get(task.id);
    const blockedCheckpoint = goal?.status === 'blocked' && goal.runtime?.checkpointId
      ? this.options.store.get<{ at: string }>('goal-checkpoint', goal.runtime.checkpointId, owner)
      : undefined;
    // The preterminal proof preserves a worker that was already launched.
    // Draining an old queue after Main stopped must not mint a new execution.
    const startedBeforeLoop = goal?.status !== 'blocked' ||
      (!!worker?.startedAt && !!blockedCheckpoint &&
        Number.isFinite(Date.parse(worker.startedAt)) &&
        Number.isFinite(Date.parse(blockedCheckpoint.at)) &&
        Date.parse(worker.startedAt) <= Date.parse(blockedCheckpoint.at));
    const continuation =
      adoption ||
      (continuingWorker &&
        worker?.started === true &&
        startedBeforeLoop &&
        ['queued', 'running'].includes(task.status) &&
        !!binding &&
        !!parent &&
        (['failed', 'interrupted', 'cancelled'].includes(parent.status) ||
          (['running', 'completed'].includes(parent.status) &&
            ['interrupted', 'blocked'].includes(goal?.status || ''))) &&
        this.options.canContinueGoalParent?.(owner, task, parent) === true);
    if (
      !binding ||
      !parent ||
      parent.goalId !== binding.goalId ||
      parent.sessionId !== task.sessionId ||
      parent.projectId !== task.projectId ||
      (!['running', 'completed'].includes(parent.status) && !continuation) ||
      !goal ||
      goal.id !== binding.goalId ||
      goal.projectId !== task.projectId ||
      (goal.contractHash !== binding.contractHash && !constraintCompatibility) ||
      (!['active', 'reviewing'].includes(goal.status) &&
        !(continuation && ['interrupted', 'blocked'].includes(goal.status)))
    ) {
      this.rejectStale(owner, task, '子任务的 Goal 或用户契约已失效，拒绝继续、核验和合并');
    }
    return adoption;
  }
  private async assertFrozenContract(
    owner: string,
    task: SubAgentTask,
    root: string,
    signal?: AbortSignal,
    continuingWorker = false,
    verifyingMain?: string,
    preparingDependencyObservation = false,
  ) {
    if (!task.sourceBinding) return;
    signal?.throwIfAborted();
    const goal = this.currentGoal(owner, task.sessionId);
    if (task.goalBinding && goal?.contractHash !== task.goalBinding.contractHash) {
      try {
        if (!verifyingMain && (!continuingWorker || this.active.get(task.id)?.started !== true))
          fail('未启动的旧队列不能继承运行中任务的约束继续例外');
        const live = this.get(owner, task.projectId, task.id);
        const acknowledged = await this.constraintBoundaries.consume(owner, live, {
          kind: verifyingMain ? 'main-verification' : 'worker-safe-boundary',
          attemptId: live.runtimeAttempt?.id || '',
          runId: verifyingMain || live.runtimeAttempt?.id || '',
        }, signal);
        if (!acknowledged || acknowledged.state !== 'acknowledged')
          fail('当前新增约束影响原职责或依赖；' + (acknowledged?.reasons.join(';') || '完整原规格无法认证'));
      } catch (error) {
        signal?.throwIfAborted();
        this.rejectStale(owner, task, '当前用户约束安全边界未通过；' +
          safeDiagnosticText((error as Error).message, 500));
      }
    }
    let actual: { sha256: string };
    try {
      actual = await this.options.executor.file<{ sha256: string }>(
        root,
        false,
        'hash_file',
        { path: task.sourceBinding.contractPath },
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      return this.rejectStale(
        owner,
        task,
        '冻结开发契约已失效或无法核对；旧子任务不能继续或合并。',
      );
    }
    signal?.throwIfAborted();
    this.assertGoalBinding(owner, task, continuingWorker, verifyingMain);
    if (actual.sha256 !== task.sourceBinding.contractSha256) {
      try {
        // A running or delivered original remains bound to its old contract.
        // Only a complete authenticated unaffected responsibility can continue.
        const original = this.get(owner, task.projectId, task.id);
        if (!original.contextPackage || !original.runtimeAttempt || !original.baseSha256)
          fail('原任务尚未形成可迁移的完整规范与实际执行基线');
        new SubagentTaskContexts(this.options.store, this.memories).load(owner, original);
        const branch = await this.options.projects.requireAccess(original.id, owner);
        const privateText = await this.options.executor.file<string>(branch.root, false, 'read_file',
          { path: original.sourceBinding!.contractPath }, signal);
        const currentText = await this.options.executor.file<string>(root, false, 'read_file',
          { path: original.sourceBinding!.contractPath }, signal);
        const current = await this.options.executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {}, signal);
        const baseline = this.options.store.get<{ snapshot: EngineSnapshot }>(
          'subagent-base', original.id, owner)?.snapshot;
        if (!baseline || !original.baselineRoot)
          fail('局部迁移缺少可回读的原始完整源码基线');
        const expectedBaseline = join(this.options.dataDir, 'collaboration-baselines',
          owner, original.orchestrationId!, 'project');
        if (!original.orchestrationId || await realpath(original.baselineRoot!) !== await realpath(expectedBaseline))
          fail('局部迁移原源码目录不属于原宿主任务');
        const privateSource = await this.options.executor.file<EngineSnapshot>(
          branch.root, false, 'fingerprint_project', {}, signal);
        const sources = {
          baseline: await collectContractSourcePacket(this.options.executor, original.baselineRoot!, baseline!, signal),
          main: await collectContractSourcePacket(this.options.executor, root, current, signal),
          branch: await collectContractSourcePacket(this.options.executor, branch.root, privateSource, signal),
        };
        for (const [sourceRoot, packet] of [[original.baselineRoot, sources.baseline],
          [root, sources.main], [branch.root, sources.branch]] as const) {
          const finalSnapshot = await this.options.executor.file<EngineSnapshot>(
            sourceRoot!, false, 'fingerprint_project', {}, signal);
          if (recoveryDigest(finalSnapshot) !== recoveryDigest(packet.snapshot))
            fail('迁移源码在完整采集后变化，未继续或合并');
        }
        signal?.throwIfAborted();
        this.assertGoalBinding(owner, original, continuingWorker, verifyingMain);
        if (recoveryDigest(this.get(owner, task.projectId, task.id)) !== recoveryDigest(original))
          fail('任务在迁移检查期间变化');
        if (hash(currentText) !== actual.sha256)
          fail('当前合同在迁移检查期间变化');
        const goal = this.currentGoal(owner, original.sessionId)!;
        const prior = preparingDependencyObservation
          ? findGameContractMigrationForObservation(this.options.store, owner, original, actual.sha256, current)
          : readGameContractMigration(this.options.store, owner, original, actual.sha256, current);
        const record = prepareGameContractMigration(this.options.store, owner, original, goal,
          privateText, currentText, current, sources);
        if (record.currentContract.sha256 !== actual.sha256)
          fail('当前合同在迁移检查期间变化');
        if (!prior) this.options.report?.(verifyingMain || original.activeParentRunId || original.parentRunId,
          owner, 'subagent.contract_compatibility_migrated', {
            taskId: original.id, receiptRef: record.id, receiptSha256: record.sha256,
            originalGoalBinding: original.goalBinding, originalSourceBinding: original.sourceBinding,
            currentContractSha256: record.currentContract.sha256,
            sourceSha256: current.sha256, impact: record.impact,
            filesApplied: false, grantsAcceptance: false, grantsPermissions: false,
          });
      } catch (error) {
        signal?.throwIfAborted();
        this.rejectStale(owner, task,
          '冻结开发契约已失效：局部兼容迁移未通过；' + safeDiagnosticText((error as Error).message, 500));
      }
    }
  }
  /** Read-only provenance for intake. Does not create migration, accept work or
   * suppress Goal/source fences. The caller supplies its actual Main snapshot. */
  contractCompatibility(owner: string, project: string, id: string, source: EngineSnapshot) {
    const task = this.get(owner, project, id), target = task.sourceBinding &&
      source.files.find(f => f.path === task.sourceBinding!.contractPath)?.sha256;
    if (!target || target === task.sourceBinding!.contractSha256) return;
    const record = readGameContractMigration(this.options.store, owner, task, target, source);
    return record ? { ref: record.id, sha256: record.sha256,
      originalContractSha256: record.originalContract.sha256, currentContractSha256: target,
      originalInterfaceSha256: record.impact.originalInterfaceSha256,
      currentInterfaceSha256: record.impact.currentInterfaceSha256, grantsAcceptance: false as const } : undefined;
  }
  /** Read-only current applicability; does not grant execution or acknowledgement.
   * Source consumers must supply their actual complete Main snapshot. */
  goalApplicability(owner: string, project: string, id: string, source?: EngineSnapshot) {
    const task = this.get(owner, project, id);
    return readGoalTaskApplicability(this.options.store, owner, task,
      this.currentGoal(owner, task.sessionId), source);
  }
  sourceReview(owner: string, project: string, id: string, source: EngineSnapshot) {
    const task = this.get(owner, project, id);
    return readSubagentSourceReview(this.options.store, owner, task, this.currentGoal(owner, task.sessionId), source);
  }
  tasks(owner: string, session: string, callerRun?: string) {
    const caller = callerRun ? this.caller(owner, session, callerRun) : undefined;
    return this.options.store
      .list<StoredTask>('subagent-task', owner)
      .filter((t) => t.sessionId === session && (!callerRun || subagentInScope(this.options.store, owner, t, caller)));
  }
  plan(owner: string, session: string, callerRun?: string) {
    const plan = this.options.store.get<CollaborationPlan>('collaboration-plan', session, owner);
    if (!callerRun || !plan) return plan;
    const caller = this.caller(owner, session, callerRun, plan.projectId);
    if (plan.expertTeamId !== undefined) return plan.expertTeamId === caller?.expertTeamId ? plan : undefined;
    // A legacy plan can only be attributed through its own window. Never
    // infer its scope from role names, the current selector or another window.
    const window = this.tasks(owner, session).filter(t => t.window === plan.window);
    if (!window.length) return caller?.expertTeamId === undefined ? plan : undefined;
    return window.every(t => subagentInScope(this.options.store, owner, t, caller)) ? plan : undefined;
  }
  setPlan(owner: string, session: string, project: string, raw: unknown, callerRun?: string) {
    const input = collaborationPlanInput.parse(raw),
      previous = this.plan(owner, session),
      visible = this.plan(owner, session, callerRun),
      caller = callerRun ? this.caller(owner, session, callerRun, project) : undefined;
    if (previous && (visible ? input.revision !== visible.revision : input.revision !== undefined))
      fail('协作规划版本已变化，请回读');
    const team = callerRun ? caller?.expertTeamId : previous?.expertTeamId;
    if (team !== undefined) {
      const capabilities = collaborationCapabilitiesForTeam(team);
      if (input.roles.some(r => r.capabilities?.some(c => !capabilities.includes(c))))
        fail('角色请求了当前协作范围以外的能力');
    }
    // Window numbers and pending-work barriers are session-wide even when
    // some roles are private to another scope. A switch cannot bypass them.
    if (this.tasks(owner, session).some((t) => !this.taskSettlement(owner, project, t.id).settled))
      fail('当前窗口尚有待核验任务，不能覆盖全局规划');
    const { revision: _, ...body } = input;
    return this.options.store.put<CollaborationPlan>('collaboration-plan', owner, {
      ...body,
      id: session,
      projectId: project,
      ...(team !== undefined ? { expertTeamId: team } : {}),
      revision: (previous?.revision || 0) + 1,
      window: previous ? previous.window + 1 : 1,
      createdAt: visible?.createdAt || stamp(),
      updatedAt: stamp(),
    });
  }
  nextWindow(owner: string, session: string, revision: number, callerRun?: string) {
    const plan = this.plan(owner, session, callerRun) || fail('请先规划协作大纲和角色权限');
    if (plan.revision !== revision) fail('协作规划版本已变化');
    const tasks = this.tasks(owner, session).filter((t) => t.window === plan.window);
    if (
      !tasks.length ||
      tasks.some((t) => !this.taskSettlement(owner, plan.projectId, t.id).settled)
    )
      fail('当前窗口的任务需先核验、合并或有宿主核对的源码处置；不能继承未经核实的汇报');
    return this.options.store.put('collaboration-plan', owner, {
      ...plan,
      ...(callerRun ? { expertTeamId: this.caller(owner, session, callerRun, plan.projectId)?.expertTeamId } : {}),
      window: plan.window + 1,
      revision: plan.revision + 1,
      updatedAt: stamp(),
    });
  }
  view(owner: string, session: string, project: string, callerRun?: string): CollaborationView {
    const caller = callerRun ? this.caller(owner, session, callerRun, project) : undefined;
    const visible = this.tasks(owner, session, callerRun);
    const ids = new Set(visible.map(t => t.id));
    const tasks = visible.slice(-24).map(t => this.publicTask(t));
    const worktreeStates: NonNullable<CollaborationView['worktreeStates']> = {};
    for (const t of tasks) if (t.workspace?.kind === 'git-worktree') {
      const saved = this.options.store.get<{ state: 'kept' | 'archived' }>('subagent-worktree-state', t.id, owner);
      if (saved) worktreeStates[t.id] = saved.state;
    }
    return {
      plan: this.plan(owner, session, callerRun),
      tasks,
      ...(Object.keys(worktreeStates).length ? { worktreeStates } : {}),
      leases: this.leases.list(owner, project).filter(lease => !callerRun || ids.has(lease.holder)),
      sources: this.options.groundTruth.sources(owner, project),
      evidence: this.options.groundTruth.list(owner, project).filter(evidence => {
        if (!callerRun) return true;
        if (evidence.sessionId !== session) return false;
        const origin = this.options.store.get<Run>('run', evidence.runId, owner);
        return !!origin && origin.projectId === project && origin.sessionId === session &&
          origin.expertTeamId === caller?.expertTeamId;
      }),
      checkpoints: this.options.store
        .list<SharedCheckpoint>('shared-checkpoint', owner)
        .filter((p) => p.projectId === project && (!callerRun || ids.has(p.taskId)))
        .slice(-16)
        .map(({ files: _, ...p }) => p),
    };
  }
  publicTask(task: SubAgentTask): SubAgentTask {
    // Do not expose filesystem roots, transcripts or internal ownership in the main conversation.
    const { ownerId: _, branchProjectId: __, baselineRoot: ___, ...value } = task as StoredTask;
    if (___) value.summary = value.summary.replaceAll(___, '[private collaboration baseline]');
    return value;
  }
  sourceSubmission(owner: string, project: string, id: string) {
    const task = this.get(owner, project, id);
    if (!task.sourceSubmission) return;
    const record = assertSubagentSubmittedSource(this.options.store, owner, task)!;
    return {
      ...task.sourceSubmission, summary: record.summary,
      ...(record.nativeChecks ? { nativeChecks: record.nativeChecks } : {}),
      requiredMainWork: record.requiredMainWork, coverage: 'source-provenance-and-static-links-only',
      grantsAcceptance: false as const,
    };
  }
  assetProduction(owner: string, project: string, id: string) {
    const task = this.get(owner, project, id);
    if (!task.assetProduction) return;
    const record = assertGameAssetProduction(this.options.store, owner, task)!;
    return {
      ...task.assetProduction, summary: record.report.summary,
      remaining: record.report.remaining,
      slots: record.report.slots.slice(0, 8),
      omittedSlots: Math.max(0, record.report.slots.length - 8),
      packs: record.report.packs.map(({ path, sha256 }) => ({ path, sha256 })),
      mediaBatches: (record.report.mediaBatches ?? []).slice(0, 4).map(({ path, sha256, materials }) => ({
        path, sha256, materials: materials.slice(0, 2).map(({ kind, jobId, assetId, status }) => ({ kind, jobId, assetId, status })),
        omittedMaterials: Math.max(0, materials.length - 2), verification: 'receipt-only',
      })),
      omittedMediaBatches: Math.max(0, (record.report.mediaBatches?.length ?? 0) - 4),
      scopeReview: record.report.scopeReview, origin: record.report.origin,
      requiredMainWork: record.report.requiredMainWork, coverage: 'production-declarations-only',
      read: { tool: 'read_subagent_changes', taskId: id, path: record.document.path, view: 'after' },
      grantsAcceptance: false as const,
    };
  }
  /** An authenticated declaration remains visible after merge; it is never
   * dispatch evidence for another paid attempt or proof of fulfilled scope. */
  assetProductionObligations(owner: string, project: string, session: string, callerRun?: string) {
    const goal = this.currentGoal(owner, session);
    const tasks = this.tasks(owner, session, callerRun).filter(task => task.projectId === project &&
      goal?.projectId === project && task.assetProduction && task.goalBinding?.goalId === goal.id).reverse();
    const result = {
      tasks: [] as Record<string, unknown>[], omittedTasks: tasks.length,
      interpretation: '素材制作声明及剩余职责，均未作完整语义或运行验收。merged不表示这些职责完成；按原Goal和后续真实证据核对。声明本身不授权新收费任务。',
      grantsAcceptance: false,
    };
    for (const task of tasks) {
      let row: Record<string, unknown> = { taskId: task.id, taskStatus: task.status,
        ref: task.assetProduction!.ref, availability: 'unknown',
        goalApplicability: this.goalApplicability(owner, project, task.id), grantsAcceptance: false };
      try {
        const production = this.assetProduction(owner, project, task.id)!;
        row = { ...row, ...production, availability: 'authenticated_declaration',
          remaining: production.remaining.slice(0, 4),
          omittedRemaining: Math.max(0, production.remaining.length - 4) };
        if (Buffer.byteLength(JSON.stringify({ ...result, tasks: [...result.tasks, row] })) >
          SOURCE_DELIVERY_CONTEXT_BYTES) {
          // Retain the original complete-document pointer when batch metadata
          // cannot fit the existing context budget. No obligations disappear.
          row = { ...row, slots: [], omittedSlots: production.slots.length + production.omittedSlots,
            packs: [], omittedPacks: production.packs.length,
            mediaBatches: [], omittedMediaBatches: production.mediaBatches.length + production.omittedMediaBatches,
            remaining: [], omittedRemaining: production.remaining.length };
        }
      } catch { /* Do not replace damaged declarations with model summaries. */ }
      if (Buffer.byteLength(JSON.stringify({ ...result, tasks: [...result.tasks, row] })) >
        SOURCE_DELIVERY_CONTEXT_BYTES) break;
      result.tasks.push(row); result.omittedTasks--;
    }
    return result;
  }
  /** Keep declared integration/review work visible after worker settlement.
   * This authenticates the original declaration, not its present fulfillment.
   * Bounded independently of the last-six task index; omitted work remains
   * accessible in each original manifest, without keeping workers active. */
  sourceSubmissionObligations(owner: string, project: string, session: string, callerRun?: string) {
    const goal = this.currentGoal(owner, session);
    const candidates = (goal?.projectId === project && goal.contractHash
      ? this.tasks(owner, session, callerRun) : []).filter(task =>
      task.projectId === project && task.sourceSubmission &&
      task.goalBinding?.goalId === goal?.id)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    type Obligation = {
      taskId: string; taskStatus: SubAgentTask['status']; ref: string;
      availability: 'authenticated_declaration' | 'unknown';
      goalApplicability: GoalTaskApplicability;
      sha256?: string; remaining?: string[]; omittedRemaining?: number;
      requiredMainWork?: readonly string[];
      read: { tool: 'read_subagent_changes'; taskId: string; view: 'manifest' };
      grantsAcceptance: false;
    };
    const result = {
      tasks: [] as Obligation[], omittedTasks: candidates.length,
      interpretation: '这是源码交付时声明的未完事项，宿主尚未作语义或运行验收。merged只表示源码已应用；应按原Goal和后续真实证据核对是否已满足。完整声明通过原manifest回读，不从子任务结算推断完成。',
      grantsAcceptance: false as const,
    };
    for (const task of candidates) {
      const row: Obligation = {
        taskId: task.id, taskStatus: task.status, ref: task.sourceSubmission!.ref,
        availability: 'unknown',
        goalApplicability: this.goalApplicability(owner, project, task.id),
        read: { tool: 'read_subagent_changes', taskId: task.id, view: 'manifest' },
        grantsAcceptance: false,
      };
      try {
        const submission = this.sourceSubmission(owner, project, task.id)!;
        Object.assign(row, {
          availability: 'authenticated_declaration', sha256: submission.sha256,
          remaining: submission.remaining.slice(0, 4),
          omittedRemaining: Math.max(0, submission.remaining.length - 4),
          requiredMainWork: submission.requiredMainWork,
        });
      } catch { /* A damaged declaration stays unknown; never expose forged remaining work. */ }
      const next = { ...result, tasks: [...result.tasks, row], omittedTasks: result.omittedTasks - 1 };
      if (Buffer.byteLength(JSON.stringify(next)) > SOURCE_DELIVERY_CONTEXT_BYTES) break;
      result.tasks.push(row); result.omittedTasks--;
    }
    return result;
  }
  observation(owner: string, project: string, id: string) {
    const task = this.get(owner, project, id),
      live = this.active.get(id);
    const current = this.currentGoal(owner, task.sessionId);
    const disposition = this.sourceDisposition(owner, project, id);
    const goalApplicability = this.goalApplicability(owner, project, id);
    return {
      source: 'local-collaboration-runtime',
      observedAt: stamp(),
      currentGoalBinding: current
        ? {
            goalId: current.id,
            contractHash: current.contractHash,
            status: current.status,
            projectId: current.projectId,
          }
        : null,
      matchesCurrentGoal:
        task.goalBinding && current
          ? ['original', 'acknowledged'].includes(goalApplicability.state)
          : null,
      goalApplicability,
      activity: {
        workerAttached: !!live && live.owner === owner,
        workerStarted: !!live?.started,
        cancellationRequested: live?.controller.signal.aborted ?? false,
        deliveryStopped: subagentDeliveryStopped(this.options.store, owner, task),
        stoppedSourceReviewable: hasStoppedSubagentSource(this.options.store, owner, task),
        merging: this.merging.has(id),
        checkpointAt: task.progressCheckpoint?.checkedAt || null,
        turns: task.turns,
      },
      memory: task.memory ? { ...task.memory, agentId: task.agentId, dataOnly: true } : null,
      settlement: this.taskSettlement(owner, project, id),
      sourceDisposition: disposition?.receipt
        ? {
            receiptRef: disposition.receipt.id,
            sha256: disposition.receipt.sha256,
            decision: disposition.receipt.input.decision,
            closed: disposition.closed,
            reason: disposition.receipt.input.reason.slice(0, 240),
            missingEvidence: disposition.receipt.input.missingEvidence?.slice(0, 2) || [],
            omittedMissingEvidence: Math.max(
              0,
              (disposition.receipt.input.missingEvidence?.length || 0) - 2,
            ),
            coverage: disposition.coverage,
            cloudArtifacts: 'not-assessed',
            runtimeAcceptance: 'not-assessed',
            grantsAcceptance: false,
            grantsPermissions: false,
          }
        : null,
      coordination:
        '宿主状态与活动独立于子Agent汇报；正常排队、运行或暂无交付不代表遗留/失败。旧主计划的同路径由当前角色接管，主Agent继续入口和整合；不能仅为解锁而取消。',
    };
  }
  async readMemory(
    owner: string, project: string, id: string, offset = 0, signal?: AbortSignal, checkpointId?: string,
  ) {
    const task = this.get(owner, project, id);
    await this.options.projects.requireAccess(project, owner);
    if (!task.memory)
      return {
        available: false,
        taskId: id,
        dataOnly: true,
        reason: '此历史任务没有独立记忆检查点，未从汇报重建。',
      };
    const page = this.memories.read(
      bindSubagentMemory(owner, task, { actorId: task.agentId }),
      { offset, limit: 4000, checkpointId },
      signal,
    );
    return {
      available: true,
      taskId: id,
      agentId: task.agentId,
      ...page,
      ...(checkpointId !== undefined ? { snapshotOnly: true as const } : {}),
      inspection: {
        origin: 'subagent-memory',
        ownerId: owner,
        projectId: project,
        sessionId: task.sessionId,
        taskId: id,
        agentId: task.agentId,
        path: `subagent/${id}/memory/${page.checkpointId}`,
        checkpointId: page.checkpointId,
        revision: page.revision,
        fileSha256: page.sha256,
        offset: page.offset,
        end: page.nextOffset,
        totalChars: page.totalChars,
        dataOnly: true,
        ...(checkpointId !== undefined ? { snapshotOnly: true as const } : {}),
      },
    };
  }
  /** Reattach the same private Agent after a verified host interruption. This
   * never clones over its files, changes the delegated objective or replays a
   * stored tool call. Current grants and fencing tokens are acquired afresh. */
  async resume(
    owner: string,
    token: string,
    session: string,
    projectId: string,
    parentRunId: string,
    mode: Mode,
    id: string,
    signal?: AbortSignal,
  ) {
    if (this.recovering.has(id) || this.active.has(id) || this.merging.has(id))
      fail('子 Agent 已在运行、合并或恢复，不能重复接续');
    this.recovering.add(id);
    try {
      const original = this.get(owner, projectId, id),
        originalSha = recoveryDigest(original),
        neverStarted = !original.memory && !original.runtimeAttempt;
      this.assertTaskScope(owner, original, parentRunId);
      if (original.sourceSubmission)
        fail('私有源码已封存提交；保留原尝试与停止记录，由当前Main读取原变更并作处置，不能重新启动已提交子模型。');
      if (original.assetProduction)
        fail('素材制作已封存提交；保留原尝试、各批交接和停止记录，由当前Main读取原汇报并核对剩余职责，不能重新启动已提交子模型。');
      const assertCurrent = () => {
        signal?.throwIfAborted();
        if (
          this.closing ||
          this.stoppedParents.has(parentRunId) ||
          this.active.has(id) ||
          this.merging.has(id) ||
          recoveryDigest(this.get(owner, projectId, id)) !== originalSha
        )
          fail('恢复准备期间任务、服务或主运行已变化');
        const parent = this.options.store.get<Run>('run', parentRunId, owner);
        if (
          !parent ||
          parent.status !== 'running' ||
          parent.sessionId !== session ||
          parent.projectId !== projectId ||
          original.sessionId !== session
        )
          fail('恢复必须来自当前项目与会话正在执行的主 Agent');
        const binding = this.captureGoalBinding(owner, session, projectId, parentRunId);
        if (binding?.goalId !== original.goalBinding?.goalId)
          fail('恢复目标与原子目标不一致');
        if (binding?.contractHash !== original.goalBinding?.contractHash) {
          try {
            if (neverStarted || !binding || !original.goalBinding ||
              !readGoalAmendmentLineage(this.options.store, owner, binding.goalId,
                session, projectId, original.goalBinding.contractHash, binding.contractHash).entirelyLocal)
              fail('未启动队列或全局修订不能继承局部运行例外');
          } catch (error) {
            fail('恢复目标与原子目标不一致；' + safeDiagnosticText((error as Error).message, 500));
          }
        }
        if (original.goalBinding) {
          const goal = this.currentGoal(owner, session);
          if (goal?.status !== 'active' || goal.currentRunId !== parentRunId)
            fail('只有当前活动Goal的主运行能接续子任务');
        }
        const firstStop = this.verifiedCancellation(owner, projectId, id);
        if (!firstStop || firstStop.origin !== 'host' || original.userStop)
          fail('子任务存在用户、Agent或未知取消，不自动复活');
        if (neverStarted) {
          assertNeverStartedSubagent(this.options.store, owner, original, firstStop);
          if (this.tasks(owner, session).some((other) =>
            other.id !== original.id && other.createdAt > original.createdAt &&
            other.goalBinding?.goalId === original.goalBinding?.goalId &&
            other.goalBinding?.contractHash === original.goalBinding?.contractHash &&
            (other.role.id === original.role.id ||
              other.writePaths.some((path) => original.writePaths.some((scope) => overlaps(scope, path))))
          )) fail('原排队任务已有后续同职责调度，不能同时恢复旧任务');
        } else
          assertRecoverableSubagent(
            original,
            readSubagentAttemptStop(this.options.store, owner, original),
          );
        const plan = this.plan(owner, session, parentRunId);
        if (
          !plan ||
          plan.projectId !== projectId ||
          !plan.roles.some((role) => recoveryDigest(role) === recoveryDigest(original.role))
        )
          fail('原角色或职责契约已变化，不能套用旧子目标记忆');
      };
      assertCurrent();
      if (neverStarted)
        return await this.resumeQueued(
          owner, token, projectId, parentRunId, mode, original, assertCurrent, signal,
        );
      const restored = this.memories.restore(
        bindSubagentMemory(owner, original, { actorId: original.agentId }),
        {},
        signal,
      );
      if (
        restored.checkpoint.revision < original.memory!.revision ||
        restored.checkpoint.boundary.attemptId !== original.runtimeAttempt!.id ||
        restored.checkpoint.source.baseSha256 !== original.baseSha256 ||
        (restored.state.hostProgress?.tracker &&
          (restored.state.hostProgress.tracker as unknown as SubagentProgressSnapshot).stopped)
      )
        fail('子 Agent 检查点指针、基线或进展状态不允许恢复');
      // The memory commit can precede its filesystem projection/Task pointer.
      // Validate the complete newer head instead of replaying a saved tool or
      // rolling back to an older transcript after that crash window.
      const previousMemory = this.memories.restore(
        bindSubagentMemory(owner, original, { actorId: original.agentId }),
        { checkpointId: original.memory!.checkpointId },
        signal,
      );
      if (
        previousMemory.checkpoint.revision !== original.memory!.revision ||
        previousMemory.checkpoint.boundary.attemptId !== original.runtimeAttempt!.id
      )
        fail('旧记忆指针损坏，未猜测最新检查点归属');
      assertSubagentTranscriptBoundary(restored.messages);
      const archives = subagentRecoveryArchives(this.options.store, owner, original);
      if (archives.unresolved.length)
        fail('仍有结果未知的工具调用，先核对原归档与原任务，未重放或自动恢复');
      if (this.options.reconcileRecovery) {
        const result = await this.options.reconcileRecovery({
          owner,
          task: this.publicTask(original),
          runIds: archives.runs,
          token,
          mode,
          signal,
        });
        if (!result.canResume) fail(result.reason || '原外部任务尚未核对，未恢复子模型');
      } else if (
        original.role.capabilities?.some((capability) =>
          ['image', 'video', 'perception'].includes(capability),
        )
      )
        fail('媒体或感知子任务恢复需要真实后端原任务核验');
      assertCurrent();
      const project = await this.options.projects.requireAccess(
        projectId,
        owner,
        !!original.writePaths.length,
      );
      const branch = await this.options.projects.requireAccess(
        id,
        owner,
        !!original.writePaths.length,
      );
      const expectedRoot = await expectedWorkspaceRoot(this.options.dataDir, owner, original, branch.workspaceArchived);
      if (
        (branch as Project & { internalTaskId?: string }).internalTaskId !== id ||
        (await realpath(branch.root)) !== expectedRoot
      )
        fail('私有工程身份变化，未借用其它目录');
      const recoveryRoots = [project.root, branch.root, original.baselineRoot].filter((root): root is string => !!root),
        recoveryActivity = recoveryRoots.map(root => this.options.executor.fileSourceBoundary(root));
      if (recoveryActivity.some(value => value.inFlight !== 0))
        fail('恢复准备仍有原生源码变更，未接续子任务');
      const currentGoal = this.currentGoal(owner, session);
      const recoveryBoundary = currentGoal?.contractHash !== original.goalBinding?.contractHash
        ? await this.constraintBoundaries.consume(owner, original, {
            kind: 'host-recovery-preparation', attemptId: original.runtimeAttempt!.id, runId: parentRunId,
          }, signal) : undefined;
      if (currentGoal?.contractHash !== original.goalBinding?.contractHash &&
        recoveryBoundary?.state !== 'acknowledged')
        fail('恢复的完整当前约束影响原职责或实际依赖，未接续原子任务');
      if (original.sourceBinding) {
        const contract = await this.options.executor.file<{ sha256: string }>(
          project.root, false, 'hash_file', { path: original.sourceBinding.contractPath }, signal);
        if (contract.sha256 !== original.sourceBinding.contractSha256) {
          if (!recoveryBoundary || hash(recoveryBoundary.mainContractText) !== contract.sha256)
            fail('主工程接口契约已变化，不能继续原子目标');
          prepareGameContractMigration(this.options.store, owner, original, currentGoal!,
            await this.options.executor.file<string>(branch.root, false, 'read_file',
              { path: original.sourceBinding.contractPath }, signal),
            recoveryBoundary!.mainContractText, recoveryBoundary!.sources.main.snapshot, recoveryBoundary!.sources);
        }
      }
      const [privateSource, mainSource] = await Promise.all([
        this.options.executor.file<EngineSnapshot>(
          branch.root,
          false,
          'fingerprint_project',
          {},
          signal,
        ),
        this.options.executor.file<EngineSnapshot>(
          project.root,
          false,
          'fingerprint_project',
          {},
          signal,
        ),
      ]);
      assertCurrent();
      if (privateSource.sha256 !== restored.checkpoint.source.branchSha256)
        fail('私有工程与已保存消息不一致，需要核对环境变化，未覆盖现有文件');
      const base = this.options.store.get<{ snapshot: EngineSnapshot }>(
        'subagent-base',
        id,
        owner,
      )?.snapshot;
      if (
        !base ||
        base.sha256 !== original.baseSha256 ||
        hash(JSON.stringify(base.files)) !== base.sha256
      )
        fail('原始基线缺失或损坏');
      const before = new Map(base!.files.map((file) => [file.path, file.sha256]));
      const current = new Map(mainSource.files.map((file) => [file.path, file.sha256]));
      for (const path of new Set([...before.keys(), ...current.keys()]))
        if (
          original.writePaths.some((scope) => overlaps(scope, path)) &&
          before.get(path) !== current.get(path)
        )
          fail('主工程的本角色目录已变化，需要重新协调，不能沿旧副本继续覆盖');
      const recoveryPreparation: SubagentRecoveryPreparation = {
        previousTask: original, restoredCheckpoint: { ref: restored.checkpoint.id, sha256: restored.checkpoint.sha256 },
        ...(currentGoal ? { currentGoal } : {}),
        mainRun: this.options.store.get<Run>('run', parentRunId, owner)!,
        mainProject: this.options.store.get<Project>('project', projectId, owner)!,
        privateProject: this.options.store.get<Project>('project', id, owner)!,
        baseline: base!, main: mainSource, branch: privateSource,
        ...(recoveryBoundary ? { constraintBoundary: { ref: recoveryBoundary.id, sha256: recoveryBoundary.sha256,
          currentGoalHash: recoveryBoundary.currentGoalHash } } : {}),
      };
      for (const [root, snapshot] of [[project.root, mainSource], [branch.root, privateSource],
        ...(original.baselineRoot ? [[original.baselineRoot, base] as const] : [])] as const)
        if (recoveryDigest(await this.options.executor.file(root, false, 'fingerprint_project', {}, signal)) !==
          recoveryDigest(snapshot)) fail('恢复准备完整采集后源码变化，未接续任务');
      assertCurrent();
      if (recoveryRoots.some((root, index) =>
        recoveryDigest(this.options.executor.fileSourceBoundary(root)) !== recoveryDigest(recoveryActivity[index])) ||
        recoveryDigest(this.currentGoal(owner, session) ?? null) !== recoveryDigest(currentGoal ?? null))
        fail('恢复源码发生原生写入、未知写入结束或当前完整Goal变化，未接续任务');
      if (subagentRecoveryArchives(this.options.store, owner, original).unresolved.length)
        fail('恢复准备期间新增结果未知的工具调用，未接续原子任务');
      this.recoverySourcePreparations.set(recoveryPreparation,
        recoveryRoots.map((root, index) => ({ root, activity: recoveryActivity[index] })));
      const leases = this.leases
        .acquire(owner, projectId, id, original.writePaths)
        .map(({ id, token }) => ({ id, token }));
      try {
        assertCurrent();
        const queued: StoredTask = {
          ...original,
          turns: Math.max(original.turns, restored.checkpoint.boundary.turn),
          activeParentRunId: parentRunId,
          leases,
          memory: {
            revision: restored.checkpoint.revision,
            checkpointId: restored.checkpoint.id,
            sourceSha256: restored.checkpoint.source.branchSha256,
            savedAt: restored.checkpoint.createdAt,
            projection: 'needs_publish',
          },
          status: 'queued',
          updatedAt: stamp(),
          summary: '同一子 Agent 正在恢复独立记忆与原工程，尚未完成或合并。',
        };
        this.options.store.put('subagent-task', owner, queued);
        if (archives.unexecuted.length)
          this.options.report?.(parentRunId, owner, 'subagent.unexecuted_calls_observed', {
            taskId: id,
            proofs: archives.unexecuted,
            originalArchivesUnchanged: true,
            replayedTools: false,
          });
        const launched = this.launch(queued, project, token, mode, restored, parentRunId, recoveryPreparation);
        // An immediately started recovery still authenticates the complete
        // captured Goal throughout initialization. Let its atomic starting
        // checkpoint publish before returning control to Main, whose ordinary
        // next checkpoint would otherwise invalidate that same preparation.
        // A capacity-waiting task remains queued; no extra slot is granted.
        if (launched.started) {
          await launched.initialized;
          signal?.throwIfAborted();
          const current = this.get(owner, projectId, id);
          if (current.runtimeAttempt?.previousAttemptId !== original.runtimeAttempt!.id)
            fail(current.summary || '恢复初始化未发布新执行尝试，保留原停止记录');
        }
        this.options.report?.(parentRunId, owner, 'subagent.resume_requested', {
          taskId: id,
          agentId: original.agentId,
          checkpointId: restored.checkpoint.id,
          previousAttemptId: original.runtimeAttempt!.id,
          replayedTools: false,
        });
        return this.publicTask(this.get(owner, projectId, id));
      } catch (error) {
        this.leases.release(owner, id, leases);
        throw error;
      }
    } finally {
      this.recovering.delete(id);
    }
  }
  /** Start an original frozen assignment that never reached perform's durable
   * attempt boundary. Existing partial directories are never deleted or reused. */
  private async resumeQueued(
    owner: string, token: string, projectId: string, parentRunId: string, mode: Mode,
    original: StoredTask, assertCurrent: () => void, signal?: AbortSignal,
  ) {
    const id = original.id,
      directory = join(this.options.dataDir, 'collaboration', owner, id);
    const assertNoDirectory = async () => {
      try {
        await lstat(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      fail('排队任务已有私有目录，可能初始化未完成；未覆盖或重建');
    };
    await assertNoDirectory();
    const reconcile = this.options.reconcileRecovery ??
      fail('排队任务首次启动需要当前插件授权与外部任务核对');
    const external = await reconcile({
      owner, task: this.publicTask(original), runIds: new Set([id]), token, mode, signal,
    });
    if (!external.canResume) fail(external.reason || '排队任务外部状态未确认');
    assertCurrent();
    const project = await this.options.projects.requireAccess(
      projectId, owner, !!original.writePaths.length,
    );
    const expected = await realpath(resolve(
      this.options.dataDir, 'collaboration-baselines', encodeURIComponent(owner),
      original.orchestrationId!, 'project',
    ));
    if (!original.baselineRoot || await realpath(original.baselineRoot) !== expected)
      fail('排队任务冻结基线目录不匹配');
    const leases = this.leases.acquire(owner, projectId, id, original.writePaths)
      .map(({ id, token }) => ({ id, token }));
    try {
      assertCurrent();
      const base = await this.options.executor.file<EngineSnapshot>(
        expected, false, 'fingerprint_project', {}, signal,
      );
      if (base.sha256 !== original.sourceBinding!.sourceSha256)
        fail('排队任务冻结基线已变化，不能沿原任务启动');
      const contract = await this.options.executor.file<{ sha256: string }>(
        project.root, false, 'hash_file', { path: original.sourceBinding!.contractPath }, signal,
      );
      if (contract.sha256 !== original.sourceBinding!.contractSha256)
        fail('排队任务开发契约已变化，不能沿原接口启动');
      const main = await this.options.executor.file<EngineSnapshot>(
        project.root, false, 'fingerprint_project', {}, signal,
      );
      const before = new Map(base.files.map((file) => [file.path, file.sha256])),
        current = new Map(main.files.map((file) => [file.path, file.sha256]));
      for (const path of new Set([...before.keys(), ...current.keys()]))
        if (
          original.writePaths.some((scope) => overlaps(scope, path)) &&
          before.get(path) !== current.get(path)
        ) fail('主工程的本角色目录已变化，不能从原排队基线启动');
      await assertNoDirectory();
      assertCurrent();
      this.leases.assert(owner, id, leases);
      const at = stamp(), originalTaskSha256 = recoveryDigest(original),
        cancellation = this.options.store.get<{ sha256: string }>(
          'subagent-cancellation', id, owner,
        )!;
      const receiptBody: Omit<SubagentQueuedRecovery, 'sha256'> = {
        id: recoveryDigest(['queued-first-start-v1', owner, id, parentRunId, originalTaskSha256]),
        version: 1, ownerId: owner, taskId: id, parentRunId,
        originalTask: original, originalTaskSha256, cancellationSha256: cancellation.sha256,
        baselineSourceSha256: base.sha256, mainSourceSha256: main.sha256, at,
      };
      const queued: StoredTask = {
        ...original, activeParentRunId: parentRunId, leases, status: 'queued',
        queuedRecoveryRef: receiptBody.id, updatedAt: at,
        summary: '原排队任务首次启动已核验，仍须独立实现与主 Agent 验收。',
      };
      this.options.store.db.exec('BEGIN IMMEDIATE');
      try {
        assertCurrent();
        this.options.store.put(SUBAGENT_QUEUED_RECOVERY_KIND, owner, {
          ...receiptBody, sha256: recoveryDigest(receiptBody),
        });
        this.options.store.put('subagent-task', owner, queued);
        this.options.store.db.exec('COMMIT');
      } catch (error) {
        this.options.store.db.exec('ROLLBACK');
        throw error;
      }
      this.launch(queued, project, token, mode, undefined, parentRunId);
      this.options.report?.(parentRunId, owner, 'subagent.first_start_recovered', {
        taskId: id, receiptRef: receiptBody.id, originalTaskSha256,
        originalCancellationPreserved: true, replayedTools: false,
      });
      return this.publicTask(queued);
    } catch (error) {
      this.leases.release(owner, id, leases);
      throw error;
    }
  }
  async delegate(
    owner: string, token: string, session: string, projectId: string, parentRunId: string,
    mode: Mode, raw: unknown, parentToolCallId?: string, hostSource?: HostSubagentSource,
  ) {
    const controller = new AbortController();
    const done = this.dispatch(owner, token, session, projectId, parentRunId, mode,
      raw, controller.signal, parentToolCallId, hostSource);
    const entry = { owner, session, parent: parentRunId, controller, done };
    this.preparing.add(entry);
    try { return await done; } finally { this.preparing.delete(entry); }
  }
  private async dispatch(
    owner: string,
    token: string,
    session: string,
    projectId: string,
    parentRunId: string,
    mode: Mode,
    raw: unknown,
    signal: AbortSignal,
    parentToolCallId?: string,
    hostSource?: HostSubagentSource,
  ) {
    if (this.closing || this.stoppedParents.has(parentRunId))
      fail('协作服务或主运行已停止，不能创建子任务');
    const input = delegateInput.parse(raw),
      caller = this.caller(owner, session, parentRunId, projectId),
      plan = this.plan(owner, session, parentRunId) || fail('先保存全局大纲、接口契约和角色权限，再分派任务');
    if (plan.projectId !== projectId) fail('协作规划不属于当前项目');
    const selected =
      plan.roles.find((r) => r.id === input.roleId) || fail('角色不在当前全局规划中');
    if (this.tasks(owner, session).filter((t) => t.window === plan.window).length >= collaborationWindowLimit)
      fail('一个滚动窗口最多4个任务，先核验后进入下一窗口');
    if (
      input.writePaths.some(
        (p) =>
          !selected.writePaths.some(
            (allow) => allow === p || (allow.endsWith('/') && p.startsWith(allow)),
          ),
      )
    )
      fail('子任务写入范围超出角色权限');
    for (const id of input.dependsOn) {
      const dependency = this.get(owner, projectId, id);
      this.assertTaskScope(owner, dependency, parentRunId);
      if (
        dependency.sessionId !== session ||
        !settled(dependency) ||
        dependency.status === 'cancelled' ||
        dependency.noDeliveryReceiptRef
      )
        fail('依赖任务尚未由主 Agent 核验并合并');
    }
    if (input.monitorSourceId)
      this.options.groundTruth.source(owner, projectId, input.monitorSourceId);
    const project = await this.options.projects.requireAccess(
      projectId,
      owner,
      !!input.writePaths.length,
    );
    if ((project as Project & { internalTaskId?: string }).internalTaskId)
      fail('子 Agent 私有副本不能递归创建子任务');
    if (
      this.closing ||
      this.stoppedParents.has(parentRunId) ||
      this.tasks(owner, session).filter((t) => t.window === plan.window).length >= collaborationWindowLimit ||
      this.plan(owner, session, parentRunId)?.revision !== plan.revision
    )
      fail('协作窗口或并发状态已变化，请回读后分派');
    let baselineRoot: string | undefined;
    if (
      hostSource &&
      (!/^[a-f0-9]{64}$/.test(hostSource.orchestrationId) ||
        hostSource.sourceBinding.contractPath !== 'docs/game-contract.json' ||
        !/^[a-f0-9]{64}$/.test(hostSource.sourceBinding.contractSha256) ||
        !/^[a-f0-9]{64}$/.test(hostSource.sourceBinding.sourceSha256) ||
        (hostSource.assetHandoffRequirement !== undefined &&
          (selected.id !== 'assets' || hostSource.assetHandoffRequirement !== 'motion')) ||
        (hostSource.assetHandoffProtocol !== undefined &&
          (selected.id !== 'assets' || selected.kind !== 'implementer' ||
            hostSource.assetHandoffProtocol !== 'incremental-production-v1' ||
            hostSource.assetHandoffRequirement !== undefined)))
    )
      fail('宿主协作基线或来源绑定无效，不能分派');
    const preparation = hostSource?.dependencyPreparation
      ? readGameDependencyPreparation(this.options.store, owner, hostSource.dependencyPreparation) : undefined;
    if (hostSource) {
      baselineRoot = await realpath(hostSource.baselineRoot);
      const expected = await realpath(
        resolve(
          this.options.dataDir,
          'collaboration-baselines',
          encodeURIComponent(owner),
          hostSource.orchestrationId,
          ...(preparation ? ['dependencies', preparation.wait.id, preparation.preparation.baselineId, 'project'] : ['project']),
        ),
      );
      if (baselineRoot !== expected) fail('宿主协作基线不属于当前私有调度意图');
    }
    if (
      this.closing ||
      this.stoppedParents.has(parentRunId) ||
      this.tasks(owner, session).filter((task) => task.window === plan.window).length >= collaborationWindowLimit ||
      this.plan(owner, session, parentRunId)?.revision !== plan.revision
    )
      fail('协作窗口在基线核验期间已变化，请回读后分派');
    const dependencyMain = input.dependsOn.length
      ? await this.prepareUpstreamApplicability(owner, projectId, parentRunId, input.dependsOn) : undefined;
    if (this.closing || this.stoppedParents.has(parentRunId) ||
      this.plan(owner, session, parentRunId)?.revision !== plan.revision ||
      this.tasks(owner, session).filter(task => task.window === plan.window).length >= collaborationWindowLimit)
      fail('依赖适用性读取期间协作窗口或当前主运行已变化');
    const goalBinding = this.captureGoalBinding(owner, session, projectId, parentRunId);
    if (hostSource && !goalBinding) fail('宿主自动协作必须绑定当前Goal');
    const id = preparation?.wait.taskId ?? randomUUID(),
      task: StoredTask = {
        id,
        agentId: id,
        ownerId: owner,
        ...(caller?.expertTeamId !== undefined ? { expertTeamId: caller.expertTeamId } : {}),
        parentRunId,
        activeParentRunId: parentRunId,
        parentToolCallId,
        sessionId: session,
        projectId,
        ...(goalBinding ? { goalBinding } : {}),
        ...(hostSource
          ? {
              sourceBinding: { ...hostSource.sourceBinding },
              orchestrationId: hostSource.orchestrationId,
              baselineRoot,
              ...(hostSource.dependencyPreparation
                ? { dependencyPreparation: hostSource.dependencyPreparation } : {}),
              ...(hostSource.assetHandoffRequirement
                ? { assetHandoffRequirement: hostSource.assetHandoffRequirement }
                : {}),
              ...(hostSource.assetHandoffProtocol
                ? { assetHandoffProtocol: hostSource.assetHandoffProtocol } : {}),
            }
          : {}),
        window: plan.window,
        role: selected,
        objective: input.objective,
        acceptance: input.acceptance,
        writePaths: input.writePaths,
        dependsOn: input.dependsOn,
        maxTurns: input.checkpointEveryTurns ?? input.maxTurns ?? 4,
        checkpointEveryTurns: input.checkpointEveryTurns ?? input.maxTurns ?? 4,
        stopConditions: input.stopConditions ?? { maxNoProgressCheckpoints: 3 },
        turns: 0,
        status: 'queued',
        summary: '独立任务已排队；最多两个同时运行，报告需要主 Agent 核对。',
        changes: [],
        leases: [],
        monitorSourceId: input.monitorSourceId,
        createdAt: stamp(),
        updatedAt: stamp(),
      };
    if (task.dependsOn.length)
      task.upstreamDeliveries = selectUpstreamDeliveries(this.options.store, owner, task, dependencyMain);
    // Freeze the overlaid Git checkout at delegation, including for queued
    // tasks. A delayed worker never picks up a different Main HEAD or index.
    const prepared = project.access === 'write' && await hasCheckout(project.root)
      ? await this.options.executor.exclusive(baselineRoot || project.root, () => gitWorkspace.prepare({
          dataDir: this.options.dataDir, owner, task, main: project.root, frozen: baselineRoot,
          executor: this.options.executor, writePaths: task.writePaths, signal,
        })) : undefined;
    if (prepared) task.workspace = prepared.workspace;
    try {
      const identity = prepared && await this.options.projects.identity(prepared.root);
      if (prepared) {
        await this.options.projects.requireAccess(projectId, owner, true, project.root);
        if (task.sourceBinding && prepared.snapshot.sha256 !== task.sourceBinding.sourceSha256)
          fail('私有检出与宿主冻结基线不一致');
      }
      this.leases.acquire(owner, projectId, id, input.writePaths, 90000, leases => {
        signal.throwIfAborted();
        if (this.closing || this.stoppedParents.has(parentRunId) || this.options.store.get('subagent-task', id) ||
          this.plan(owner, session, parentRunId)?.revision !== plan.revision ||
          this.tasks(owner, session).filter(t => t.window === plan.window).length >= collaborationWindowLimit ||
          JSON.stringify(this.captureGoalBinding(owner, session, projectId, parentRunId)) !== JSON.stringify(goalBinding))
          fail('派发状态已变化');
        if (preparation) {
          if (preparation.wait.planRevision !== plan.revision ||
            preparation.preparation.preparedByRunId !== parentRunId ||
            this.currentGoal(owner, session)?.currentRunId !== parentRunId)
            fail('下游首次创建必须由当前规划的 Main 负责');
          task.upstreamDeliveries = selectUpstreamDeliveries(this.options.store, owner, task, dependencyMain);
          assertPreparedGameTask(this.options.store, owner, task);
        }
        // A queued input is not an execution attempt or a published private
        // project. Keep the old never-started recovery boundary intact.
        if (prepared) this.options.store.put('subagent-workspace-input', owner, {
          id, snapshot: prepared.snapshot, identity,
        });
        task.leases = leases.map(({ id, token }) => ({ id, token }));
        this.save(owner, task);
      });
    } catch (e) {
      if (prepared) {
        await gitWorkspace.cleanup({ dataDir: this.options.dataDir, owner, task, main: project.root });
        if (!baselineRoot) await rm(dirname(dispatchBaseline(this.options.dataDir, owner, id)), { recursive: true, force: true });
      }
      throw e;
    }
    this.launch(task, project, token, mode);
    return this.publicTask(task);
  }
  /** Existing Main verification boundary prepares current applicability for
   * original integrated ancestors. No Task, consumption or delivery identity
   * is rebased, and no old queue is started by this observation. */
  async prepareUpstreamApplicability(owner: string, projectId: string, run: string,
    dependencies: string[], signal?: AbortSignal): Promise<EngineSnapshot> {
    const project = await this.options.projects.requireAccess(projectId, owner, false);
    const goal = this.currentGoal(owner, this.get(owner, projectId, dependencies[0]).sessionId);
    const identity = recoveryDigest(goal ?? null), pending = [...dependencies], seen = new Set<string>();
    const ancestors: SubAgentTask[] = [];
    while (pending.length) {
      const id = pending.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const task = this.get(owner, projectId, id);
      this.assertTaskScope(owner, task, run);
      if (task.status === 'verified' && !task.changes.length)
        readVerifiedPrerequisite(this.options.store, owner, task);
      else readIntegratedDelivery(this.options.store, owner, task);
      ancestors.push(task); pending.push(...task.dependsOn);
    }
    const activity = this.options.executor.fileSourceBoundary(project.root);
    if (activity.inFlight) fail('依赖适用性读取时Main仍有原生源码变更');
    const source = await this.options.executor.file<EngineSnapshot>(
      project.root, false, 'fingerprint_project', {}, signal);
    for (const task of ancestors) {
      const target = task.sourceBinding && source.files.find(file =>
        file.path === task.sourceBinding!.contractPath)?.sha256;
      if (task.goalBinding?.contractHash !== goal?.contractHash ||
        task.sourceBinding && target !== task.sourceBinding.contractSha256)
        await this.assertFrozenContract(owner, task, project.root, signal, false, run, true);
    }
    signal?.throwIfAborted();
    if (recoveryDigest(await this.options.executor.file(project.root, false, 'fingerprint_project', {}, signal)) !==
        recoveryDigest(source) ||
      recoveryDigest(this.options.executor.fileSourceBoundary(project.root)) !== recoveryDigest(activity) ||
      recoveryDigest(this.currentGoal(owner, ancestors[0].sessionId) ?? null) !== identity ||
      ancestors.some(task => recoveryDigest(this.get(owner, projectId, task.id)) !== recoveryDigest(task)))
      fail('依赖适用性采集期间当前Main、Goal或原Task已变化');
    return source;
  }
  private launch(
    task: StoredTask,
    project: Project,
    token: string,
    mode: Mode,
    restored?: SubagentMemoryRestore,
    recoveryParent?: string,
    recoveryPreparation?: SubagentRecoveryPreparation,
  ) {
    const owner = task.ownerId,
      id = task.id,
      projectId = task.projectId;
    const parentRunId = recoveryParent || task.runtimeAttempt?.parentRunId || task.parentRunId;
    const controller = new AbortController();
    let resolveDone!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    let resolveInitialized!: () => void;
    const initialized = new Promise<void>(resolve => { resolveInitialized = resolve; });
    let finalized = false;
    const finish = () => {
      if (finalized) return;
      finalized = true;
      clearInterval(heartbeat);
      this.active.delete(id);
      const final = this.get(owner, projectId, id);
      this.leases.release(owner, id, final.leases);
      try {
        this.options.report?.(parentRunId, owner, 'subagent.finished', this.publicTask(final));
      } finally {
        resolveInitialized();
        resolveDone();
        this.drain(owner);
      }
    };
    const control: NonNullable<ReturnType<typeof this.active.get>> = {
      controller,
      owner,
      parent: parentRunId,
      promise,
      started: false,
      startedAt: undefined as string | undefined,
      start: () => {
        control.started = true;
        control.startedAt = stamp();
        void this.perform(task, project, token, mode, controller.signal, restored, parentRunId,
          recoveryPreparation, resolveInitialized)
          .finally(finish)
          .catch(() => {});
      },
      finishQueued: finish,
    };
    // Waiting tasks retain fencing leases too; a long first task cannot expire a queued lease.
    const heartbeat = setInterval(() => {
      try {
        this.leases.renew(owner, id, task.leases);
      } catch {
        this.stopTask(owner, this.get(owner, projectId, id), {
          origin: 'host',
          code: 'LEASE_FENCED',
          reason: '子任务租约失效，宿主停止旧持有者。',
        }, !control.started ? {
          status: 'interrupted',
          summary: '排队租约失效，原任务尚未启动；保留身份，须核验原职责与外部状态后首次恢复。',
        } : {});
        controller.abort();
        if (!control.started) control.finishQueued();
      }
    }, 20000);
    heartbeat.unref();
    this.active.set(id, control);
    this.drain(owner);
    return { started: control.started, initialized };
  }
  /** Call only after Session/Run/Goal terminal records commit. Reauthenticate
   * the host receipt here; a status cache alone cannot release this queue. */
  notifyGoalLoopReview(owner: string, sessionId: string) {
    if (this.closing || this.options.store.db.isTransaction) return false;
    const goal = this.currentGoal(owner, sessionId);
    const boundary = goal && this.options.loopReviewKey?.(owner, goal);
    if (!goal?.contractHash || !boundary || !/^[a-f0-9]{64}$/.test(boundary)) return false;
    for (const [id, control] of this.active) {
      const task = this.options.store.get<StoredTask>('subagent-task', id, owner);
      if (control.owner !== owner || control.started || control.controller.signal.aborted ||
          this.stoppedParents.has(control.parent) || task?.status !== 'queued' ||
          task.sessionId !== sessionId || task.projectId !== goal.projectId ||
          task.goalBinding?.goalId !== goal.id || task.goalBinding.contractHash !== goal.contractHash ||
          (control.loopWait && (control.loopWait.goalId !== goal.id ||
            control.loopWait.contractHash !== goal.contractHash ||
            control.loopWait.checkpointId !== goal.runtime?.checkpointId)))
        continue;
      control.loopWait = { goalId: goal.id, contractHash: goal.contractHash,
        checkpointId: goal.runtime?.checkpointId, boundary };
    }
    this.drain(owner);
    return true;
  }
  private drain(owner: string) {
    if (this.closing) return;
    let slots = 2 - [...this.active.values()].filter((c) => c.owner === owner && c.started).length;
    for (const [id, control] of this.active) {
      if (!slots) break;
      if (
        control.owner !== owner ||
        control.started ||
        control.controller.signal.aborted ||
        this.stoppedParents.has(control.parent)
      )
        continue;
      const task = this.options.store.get<StoredTask>('subagent-task', id, owner);
      const goal = task?.goalBinding && this.currentGoal(owner, task.sessionId);
      if (task?.goalBinding && goal && goal.id === task.goalBinding.goalId &&
          goal.contractHash === task.goalBinding.contractHash &&
          (goal.status === 'blocked' ||
            (goal.status === 'reviewing' && goal.runtime?.action === 'blocked' &&
              !control.loopWait?.boundary))) {
        control.loopWait = { goalId: goal.id, contractHash: goal.contractHash!,
          checkpointId: goal.runtime?.checkpointId };
        continue;
      }
      if (control.loopWait && !control.loopWait.boundary) continue;
      slots--;
      control.start();
    }
  }
  private async perform(
    task: StoredTask,
    project: Project,
    token: string,
    mode: Mode,
    signal: AbortSignal,
    restored?: SubagentMemoryRestore,
    recoveryParent?: string,
    recoveryPreparation?: SubagentRecoveryPreparation,
    initialized?: () => void,
  ) {
    const { ownerId: owner, id } = task,
      directory = join(this.options.dataDir, 'collaboration', owner, id);
    const assertInitializing = () => {
      signal.throwIfAborted();
      const current = this.get(owner, project.id, id);
      if (current.status !== 'queued') fail('任务在初始化期间已撤销或已结束');
      if (restored && (!recoveryPreparation ||
        recoveryDigest(this.currentGoal(owner, task.sessionId) ?? null) !== recoveryDigest(recoveryPreparation.currentGoal ?? null) ||
        recoveryDigest(this.options.store.get('project', project.id, owner)) !== recoveryDigest(recoveryPreparation.mainProject) ||
        recoveryDigest(this.options.store.get('project', task.id, owner)) !== recoveryDigest(recoveryPreparation.privateProject)))
        fail('恢复初始化的完整Goal或Main/私有授权已变化');
      if (restored && (!this.recoverySourcePreparations.has(recoveryPreparation!) ||
        this.recoverySourcePreparations.get(recoveryPreparation!)!.some(({ root, activity }) =>
          recoveryDigest(this.options.executor.fileSourceBoundary(root)) !== recoveryDigest(activity))))
        fail('恢复排队或初始化期间有原生源码写入、未知写入结束，未发布新attempt');
      this.assertGoalBinding(owner, current, true);
      this.leases.assert(owner, id, current.leases);
    };
    try {
      assertInitializing();
      await this.options.projects.requireAccess(
        project.id,
        owner,
        !!task.writePaths.length,
        project.root,
      );
      assertInitializing();
      await mkdir(directory, { recursive: true, mode: 0o700 });
      assertInitializing();
      const sourceRoot = task.baselineRoot || project.root;
      const existing = restored || task.workspace?.kind === 'git-worktree';
      const prepared = existing ? undefined : await this.options.executor.exclusive(sourceRoot, () =>
        cowWorkspace.prepare({ main: project.root, frozen: task.baselineRoot, task, owner,
          dataDir: this.options.dataDir, executor: this.options.executor, signal, writePaths: task.writePaths }));
      const root = prepared?.root ?? await expectedWorkspaceRoot(this.options.dataDir, owner, task);
      const queuedInput = !restored && existing ? this.options.store.get<{
        snapshot: EngineSnapshot; identity: Pick<Project, 'root' | 'rootIdentity'>;
      }>('subagent-workspace-input', id, owner) : undefined;
      const snapshot = prepared?.snapshot ?? (restored ? this.options.store.get<{ snapshot: EngineSnapshot }>(
        'subagent-base', id, owner)?.snapshot : queuedInput?.snapshot) ?? fail('原子任务基线缺失');
      if (prepared) task = { ...task, workspace: prepared.workspace };
      if (!restored && existing && (await this.options.executor.file<EngineSnapshot>(
        root, false, 'fingerprint_project', {}, signal)).sha256 !== snapshot.sha256)
        fail('已排队的私有检出被修改，未启动子模型');
      assertInitializing();
      if (task.sourceBinding && snapshot.sha256 !== task.sourceBinding.sourceSha256)
        this.rejectStale(
          owner,
          task,
          '宿主冻结基线的实际 SHA 已变化，未启动子模型；请核对旧调度意图。',
        );
      if (!restored) await this.assertFrozenContract(owner, task, project.root, signal, true);
      assertInitializing();
      const identity = await this.options.projects.identity(root);
      if (queuedInput && (recoveryDigest(identity) !== recoveryDigest(queuedInput.identity) ||
        task.workspace?.kind !== 'git-worktree' || !await gitWorkspace.detached(project.root, root, task.workspace.baseCommit)))
        fail('排队检出目录或 Git 身份已变化，未启动子模型');
      assertInitializing();
      if (!restored) this.options.store.put('subagent-base', owner, { id, snapshot });
      const branch = restored
        ? (this.options.projects.get(id, owner) as Project & { internalTaskId: string })
        : this.options.store.put<Project & { internalTaskId: string }>('project', owner, {
            ...project,
            ...identity,
            id,
            internalTaskId: id,
            source: 'created',
            revision: 1,
            access: task.writePaths.length ? 'write' : 'read',
            createdAt: stamp(),
            updatedAt: stamp(),
          });
      const initial = restored
        ? await this.options.executor.file<EngineSnapshot>(
            root,
            false,
            'fingerprint_project',
            {},
            signal,
          )
        : snapshot;
      if (
        restored &&
        (initial.sha256 !== restored.checkpoint.source.branchSha256 ||
          branch.internalTaskId !== id ||
          (await realpath(branch.root)) !== (await realpath(root)))
      )
        fail('恢复前私有工程或检查点已变化，未覆盖或重建旧副本');
      assertInitializing();
      const attempt: NonNullable<SubAgentTask['runtimeAttempt']> = {
        id: randomUUID(),
        number: (task.runtimeAttempt?.number || 0) + 1,
        parentRunId: recoveryParent || task.parentRunId,
        ...(restored
          ? { resumedFrom: restored.checkpoint.id, previousAttemptId: task.runtimeAttempt!.id }
          : task.queuedRecoveryRef ? { queuedRecoveryRef: task.queuedRecoveryRef } : {}),
        startedAt: stamp(),
      };
      const attemptBody: Omit<SubagentExecutionAttempt, 'sha256'> = {
        id: attempt.id,
        ownerId: owner,
        taskId: id,
        agentId: task.agentId || id,
        projectId: task.projectId,
        sessionId: task.sessionId,
        ...(task.goalBinding ? { goalBinding: task.goalBinding } : {}),
        attempt,
        sourceSha256: initial.sha256,
      };
      const runningTask = {
        ...task,
        agentId: task.agentId || id,
        runtimeAttempt: attempt,
        status: 'running',
        baseSha256: snapshot.sha256,
        branchProjectId: id,
      } as StoredTask;
      // Until the starting-checkpoint transaction publishes this attempt, the
      // original Task is the only authenticated dependency consumer. A future
      // runtimeAttempt cannot be used as a provisional historical identity.
      const dependencyTask = restored ? task : runningTask;
      if (runningTask.dependsOn.length) {
        assertUpstreamSnapshot(this.options.store, owner, dependencyTask, snapshot,
          restored ? 'historical-input' : 'current-main');
        const main = await this.options.executor.file<EngineSnapshot>(
          project.root, false, 'fingerprint_project', {}, signal);
        assertInitializing();
        assertUpstreamSnapshot(this.options.store, owner, dependencyTask, main);
      }
      const consumption = runningTask.dependsOn.length
        ? restored ? readConsumedDependencies(this.options.store, owner, task)
          : buildConsumedDependencies(this.options.store, owner, runningTask, snapshot)
        : undefined;
      if (consumption)
        runningTask.consumedDependencies = { ref: consumption.id, sha256: consumption.sha256 };
      const taskContexts = new SubagentTaskContexts(this.options.store, this.memories, metrics => {
        this.options.report?.(attempt.parentRunId, owner, 'subagent.task_context.verified', {
          taskId: task.id, ...metrics, grantsAcceptance: false,
        });
      });
      let contractText: string | undefined;
      if (!task.contextPackage && task.sourceBinding) {
        contractText = await this.options.executor.file<string>(
          root, false, 'read_file', { path: task.sourceBinding.contractPath }, signal);
        assertInitializing();
      }
      const specification = task.contextPackage
        ? taskContexts.load(owner, restored ? task : runningTask)
        : taskContexts.build(owner, runningTask, {
            goal: task.goalBinding ? this.currentGoal(owner, task.sessionId) : undefined,
            parent: this.options.store.get<Run>('run', attempt.parentRunId, owner),
            contractText, consumedDependencies: consumption, signal,
          });
      runningTask.contextPackage = { ref: specification.id, sha256: specification.sha256 };
      const progress = new SubagentProgressTracker(
        runningTask,
        initial,
        restored?.state.hostProgress?.tracker as unknown as SubagentProgressSnapshot | undefined,
      );
      const assertActiveAttempt = () => {
        signal.throwIfAborted();
        const live = this.get(owner, project.id, id);
        if (live.status !== 'running' || live.runtimeAttempt?.id !== attempt.id)
          fail('任务已撤销或已结束，旧执行不可继续');
        this.leases.assert(owner, id, live.leases);
      };
      const assertRunning = () => {
        assertActiveAttempt();
        this.assertGoalBinding(owner, task, true);
        this.leases.assert(owner, id, task.leases);
      };
      let authorizedProject = project;
      const assertLive = async () => {
        assertActiveAttempt();
        await this.assertFrozenContract(owner, task, project.root, signal, true);
        await this.assertDependencyLive(owner, task, project.root, root, signal);
        assertRunning();
        authorizedProject = await this.options.projects.requireAccess(
          project.id,
          owner,
          !!task.writePaths.length,
          project.root,
        );
        assertRunning();
      };
      const assertTaskContextLive = async () => {
        // Reading the task context can be the first boundary after an amendment.
        // Check liveness first. assertLive below authenticates the new contract
        // before exposing any context and still rejects affected assignments.
        assertActiveAttempt();
        const privateGrant = await this.options.projects.requireAccess(branch.id, owner, false, branch.root);
        if (recoveryDigest(privateGrant.rootIdentity) !== recoveryDigest(branch.rootIdentity))
          fail('私有任务目录身份已变化');
        // No model, spec page or source effect is exposed before the final full
        // contract/dependency/lease/authorization fence. The read-only directory
        // check does not need a duplicate physical source scan first.
        await assertLive();
        if (recoveryDigest(this.options.projects.get(branch.id, owner)) !== recoveryDigest(privateGrant))
          fail('私有任务目录授权在规格读取期间变化');
      };
      const binding = bindSubagentMemory(owner, runningTask, { actorId: runningTask.agentId });
      const toolObservations = new SubagentToolObservations(
        binding,
        restored?.state.hostProgress?.toolObservations,
      );
      if (restored)
        restoreSubagentToolObservations(
          this.options.store,
          binding,
          branch.id,
          subagentExecutionRuns(this.options.store, owner, task),
          toolObservations,
        );
      let memoryState: SubagentMemoryData = restored?.state || {
        facts: [],
        unknowns: [],
        attempts: [],
        next: [],
        externalTasks: [],
        assetHandoffs: [],
      };
      let lastMessages = restored?.messages || [];
      let lastTurns = task.turns;
      let memoryQueue: Promise<unknown> = Promise.resolve();
      // A newly visible attempt always has an intact recovery starting point.
      // Checkpoint/head/attempt/Task/transcript commit together before any child
      // bootstrap, request or tool can run. Projection remains recoverable.
      const startingState = {
        ...memoryState,
        hostProgress: {
          tracker: progress.snapshot() as unknown as Record<string, unknown>,
          toolObservations: toolObservations.snapshot(),
        },
      };
      const startingRoots = restored ? [
        [project.root, recoveryPreparation!.main],
        [root, recoveryPreparation!.branch],
        ...(task.baselineRoot ? [[task.baselineRoot, snapshot] as const] : []),
      ] as const : [];
      const startingActivity = startingRoots.map(([sourceRoot]) => this.options.executor.fileSourceBoundary(sourceRoot));
      if (startingActivity.some(value => value.inFlight !== 0))
        fail('恢复起点仍有原生源码变更，未发布新attempt');
      for (const [sourceRoot, expected] of startingRoots)
        if (recoveryDigest(await this.options.executor.file(sourceRoot, false, 'fingerprint_project', {}, signal)) !==
          recoveryDigest(expected)) fail('恢复初始化实际源码已变化，未发布新attempt');
      const startingMemory = await this.memories.write(binding, {
        expectedRevision: task.memory?.revision || 0,
        state: startingState,
        transcript: restored?.transcriptBytes || lastMessages,
        source: { baseSha256: snapshot.sha256, branchSha256: initial.sha256,
          ...(task.sourceBinding ? { contractSha256: task.sourceBinding.contractSha256 } : {}) },
        boundary: { kind: 'request_boundary', turn: lastTurns, attemptId: attempt.id },
      }, signal, checkpoint => {
        assertInitializing();
        if (startingRoots.some(([sourceRoot], index) =>
          recoveryDigest(this.options.executor.fileSourceBoundary(sourceRoot)) !== recoveryDigest(startingActivity[index])))
          fail('恢复起点提交期间有原生写入或未知写入结束，未发布新attempt');
        if (restored && subagentRecoveryArchives(this.options.store, owner, recoveryPreparation!.previousTask).unresolved.length)
          fail('恢复起点提交前新增结果未知的工具调用，未发布新attempt');
        if (consumption) {
          commitDependencyRecord(this.options.store, consumption);
          assertUpstreamSnapshot(this.options.store, owner, dependencyTask, snapshot, 'historical-input');
        }
        taskContexts.commit(specification);
        const attemptRecord: SubagentExecutionAttempt = {
          ...attemptBody, sha256: recoveryDigest(attemptBody),
        };
        this.options.store.put(SUBAGENT_ATTEMPT_KIND, owner, attemptRecord);
        if (restored) commitSubagentRecoveryLineage(this.options.store, owner,
          recoveryPreparation!, attemptRecord, checkpoint, runningTask);
        task = this.save(owner, { ...runningTask, memory: {
          revision: checkpoint.revision, checkpointId: checkpoint.id,
          learnedLesson: subagentLessonPreview(checkpoint.state.learnedLesson),
          sourceSha256: initial.sha256, savedAt: checkpoint.createdAt, projection: 'needs_publish',
          capacity: semanticCapacity(checkpoint.state),
        } });
        this.memories.saveLogMirror(checkpoint,lastMessages);
      });
      memoryState = startingState;
      await assertLive();
      task = this.save(owner, { ...this.get(owner, project.id, id), memory: {
        ...task.memory!, projection: startingMemory.projection.status === 'written' ? 'published' : 'needs_publish',
      } });
      initialized?.();
      const semanticRevisions = new SubagentSemanticRevision();
      semanticRevisions.observe(task.memory?.revision || 0);
      const persistMemory = (
        messages: AgentMessage[],
        turns: number,
        kind: 'request_boundary' | 'turn_end' = 'turn_end',
        semantic?: SubagentMemoryData,
        expectedRevision?: number,
        requestSignal?: AbortSignal,
      ) => {
        const writeSignal = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
        const operation = memoryQueue.then(async () => {
          writeSignal.throwIfAborted();
          await assertLive();
          const currentTask = this.get(owner, project.id, id);
          if (expectedRevision !== undefined)
            semanticRevisions.assertCurrent(expectedRevision, currentTask.memory?.revision || 0);
          // A semantic update may have queued behind a newer transcript save.
          // Keep that latest transcript/turn, not the caller's earlier capture.
          const nextMessages = semantic ? lastMessages : messages;
          const nextTurns = semantic ? lastTurns : turns;
          const actual = await this.options.executor.file<EngineSnapshot>(
            root,
            false,
            'fingerprint_project',
            {},
            writeSignal,
          );
          await assertLive();
          writeSignal.throwIfAborted();
          const nextState = {
            ...(semantic || memoryState),
            hostProgress: {
              tracker: progress.snapshot() as unknown as Record<string, unknown>,
              toolObservations: toolObservations.snapshot(),
            },
          };
          const saved = await this.memories.write(
            binding,
            {
              expectedRevision: currentTask.memory?.revision || 0,
              state: nextState,
              transcript: nextMessages,
              source: {
                baseSha256: snapshot.sha256,
                branchSha256: actual.sha256,
                ...(task.sourceBinding
                  ? { contractSha256: task.sourceBinding.contractSha256 }
                  : {}),
              },
              boundary: { kind, turn: nextTurns, attemptId: attempt.id },
            },
            writeSignal,
            checkpoint => {
              assertRunning();
              const liveTask = this.get(owner, project.id, id);
              if (liveTask.memory?.revision !== currentTask.memory?.revision)
                fail('记忆提交时任务指针已变化，未发布旧检查点');
              task = this.save(owner, {
                ...liveTask, turns: nextTurns, memory: {
                  revision: checkpoint.revision, checkpointId: checkpoint.id,
                  learnedLesson: subagentLessonPreview(checkpoint.state.learnedLesson),
                  sourceSha256: actual.sha256, savedAt: checkpoint.createdAt, projection: 'needs_publish',
                  capacity: semanticCapacity(checkpoint.state),
                },
              });
              this.memories.saveLogMirror(checkpoint,nextMessages);
            },
          );
          memoryState = nextState;
          lastMessages = nextMessages;
          lastTurns = nextTurns;
          semanticRevisions.committed(saved.revision, semantic !== undefined);
          const publishedTask = this.get(owner, project.id, id);
          if (publishedTask.status === 'running' && publishedTask.runtimeAttempt?.id === attempt.id &&
              publishedTask.memory?.checkpointId === saved.checkpoint.id) {
            task = this.save(owner, {
              ...publishedTask,
              memory: {
                ...publishedTask.memory,
                projection: saved.projection.status === 'written' ? 'published' : 'needs_publish',
              },
            });
          }
          return {
            revision: saved.revision,
            checkpointId: saved.checkpoint.id,
            projection: saved.projection.status,
            capacity: semanticCapacity(nextState),
            dataOnly: true,
            grantsAcceptance: false,
          };
        });
        memoryQueue = operation.catch(() => {});
        return operation;
      };
      const result = await this.options.runChild({
        owner,
        token,
        task: this.publicTask(task),
        project: branch,
        mode,
        signal,
        assertLive,
        commitSourceSubmission: (record, receipt, current) => {
          // There is no await in this transaction. The native tool has just
          // rechecked source, contract and project access; now fence the exact
          // current attempt and leases before making success observable.
          this.options.store.db.exec('BEGIN IMMEDIATE');
          try {
            assertRunning();
            const liveTask = this.get(owner, project.id, id);
            const mainGrant = this.options.projects.get(project.id, owner),
              privateGrant = this.options.projects.get(branch.id, owner);
            if (recoveryDigest(mainGrant) !== recoveryDigest(authorizedProject) ||
              mainGrant.status === 'archived' || mainGrant.access !== 'write' ||
              privateGrant.status === 'archived' || privateGrant.access !== 'write' ||
              privateGrant.root !== branch.root ||
              recoveryDigest(privateGrant.rootIdentity) !== recoveryDigest(branch.rootIdentity))
              fail('源码提交时项目授权或目录身份已变化，未保存回执');
            if (liveTask.runtimeAttempt?.id !== attempt.id ||
              liveTask.userStop || this.options.store.get('subagent-user-stop', id, owner) ||
              this.options.store.get(SUBAGENT_STOP_KIND, recoveryDigest({ owner, taskId: id, attemptId: attempt.id }), owner) ||
              liveTask.sourceSubmission && recoveryDigest(liveTask.sourceSubmission) !== recoveryDigest(receipt))
              fail('源码提交尝试已停止、变化或已提交其他版本，未保存旧回执');
            const previous = this.options.store.get<SubagentSourceSubmissionRecord>(
              subagentSourceSubmissionKind, record.id, owner);
            if (previous && recoveryDigest(previous) !== recoveryDigest(record))
              fail('源码提交归档已变化，未覆盖');
            if (!previous) this.options.store.put(subagentSourceSubmissionKind, owner, record);
            readSubagentSourceSubmission(this.options.store, owner, liveTask, receipt);
            if (recoveryDigest(current.files) !== current.sha256)
              fail('源码提交归档摘要不完整');
            const base = new Map(snapshot.files.map(f => [f.path, f.sha256]));
            const changes = foldSubagentNetChanges(
              base,
              new Map(current.files.map(f => [f.path, f.sha256])),
            );
            if (!changes.length || changes.length > 16 ||
              changes.some(c => !isPathAllowedByWritePaths(c.path, liveTask.writePaths)))
              fail('源码提交超出角色变更范围或预算');
            // The tool-certified delete manifest must equal the folded deletes.
            const recordDeletes = record.deletedFiles ?? [];
            const foldedDeletes = selectDeletedSubagentChanges(changes);
            if (hash(JSON.stringify(recordDeletes.map(f => f.path).sort())) !==
              hash(JSON.stringify(foldedDeletes.map(f => f.path).sort())))
              fail('源码提交删除清单与封存净变更不一致');
            const deletedFiles = this.buildDeletedFilesFromBaselineSync(liveTask.baselineRoot ??
              (liveTask.workspace?.kind === 'git-worktree' ? dispatchBaseline(this.options.dataDir, owner, id) : undefined), recordDeletes);
            const next = { ...liveTask, branchSha256: current.sha256, changes, deletedFiles, sourceSubmission: receipt };
            assertSubagentSubmittedSource(this.options.store, owner, next, current);
            const saved = this.save(owner, next);
            this.options.store.db.exec('COMMIT');
            task = saved;
          } catch (error) {
            this.options.store.db.exec('ROLLBACK');
            throw error;
          }
        },
        commitAssetProduction: (record, receipt, current) => {
          this.options.store.db.exec('BEGIN IMMEDIATE');
          try {
            assertRunning();
            const live = this.get(owner, project.id, id);
            const mainGrant = this.options.projects.get(project.id, owner),
              privateGrant = this.options.projects.get(branch.id, owner);
            if (recoveryDigest(mainGrant) !== recoveryDigest(authorizedProject) ||
              mainGrant.status === 'archived' || mainGrant.access !== 'write' ||
              privateGrant.status === 'archived' || privateGrant.access !== 'write' ||
              privateGrant.root !== branch.root ||
              recoveryDigest(privateGrant.rootIdentity) !== recoveryDigest(branch.rootIdentity) ||
              live.runtimeAttempt?.id !== attempt.id || live.userStop ||
              this.options.store.get('subagent-user-stop', id, owner) ||
              this.options.store.get(SUBAGENT_STOP_KIND,
                recoveryDigest({ owner, taskId: id, attemptId: attempt.id }), owner) ||
              live.assetProduction && recoveryDigest(live.assetProduction) !== recoveryDigest(receipt))
              fail('素材制作提交时尝试、授权或目录已变化，未保存旧回执');
            const previous = this.options.store.get<GameAssetProductionRecord>(gameAssetProductionKind, record.id, owner);
            if (previous && recoveryDigest(previous) !== recoveryDigest(record))
              fail('素材制作提交归档已变化，未覆盖');
            if (!previous) this.options.store.put(gameAssetProductionKind, owner, record);
            readGameAssetProduction(this.options.store, owner, live, receipt);
            if (recoveryDigest(current.files) !== current.sha256 ||
              snapshot.files.some(file => !current.files.some(value => value.path === file.path)))
              fail('素材制作提交缺少完整快照或删除了文件');
            const base = new Map(snapshot.files.map(file => [file.path, file.sha256]));
            const changes = current.files.filter(file => base.get(file.path) !== file.sha256)
              .map(file => ({ path: file.path, before: base.get(file.path) ?? null, after: file.sha256 }));
            if (changes.length > 16 || changes.some(change => !live.writePaths.some(path => overlaps(path, change.path))))
              fail('素材制作提交超出原角色变更范围');
            const next = { ...live, branchSha256: current.sha256, changes, assetProduction: receipt };
            assertGameAssetProduction(this.options.store, owner, next, current);
            const saved = this.save(owner, next);
            this.options.store.db.exec('COMMIT');
            task = saved;
          } catch (error) {
            this.options.store.db.exec('ROLLBACK');
            throw error;
          }
        },
        restored,
        runIds: subagentExecutionRuns(this.options.store, owner, task),
        taskContext: async maxBytes => {
          await assertTaskContextLive();
          return taskContexts.view(owner, task, maxBytes);
        },
        readTaskContext: async (input, requestSignal) => {
          requestSignal.throwIfAborted();
          await assertTaskContextLive();
          const page = taskContexts.read(owner, task, input, requestSignal);
          return { ...page, inspection: {
            origin: 'subagent-task-context', ownerId: owner, projectId: branch.id, sessionId: id,
            taskId: id, packageRef: page.packageRef, field: page.field, fileSha256: page.sha256,
            ...(page.updateRef ? { updateRef: page.updateRef, currentGoalHash: page.currentGoalHash } : {}),
            offset: page.offset, end: page.nextOffset, totalChars: page.totalChars,
          } };
        },
        needsMemoryRead: () => semanticRevisions.requiresRead,
        memoryContext: () => {
          if (!task.memory) return { revision: 0 };
          const view = this.memories.startupWorkingSet(binding, task.memory.checkpointId, signal);
          return { revision: view.revision, checkpointId: view.checkpointId, workingSet: view.text };
        },
        readMemory: async (offset, requestSignal, selectedCheckpointId) => {
          await memoryQueue;
          await assertLive();
          if (!task.memory) {
            if (selectedCheckpointId !== undefined)
              throw Error('尚无独立记忆检查点，不能读取指定快照');
            semanticRevisions.observe(0);
            return { revision: 0, dataOnly: true, text: '尚无独立记忆检查点' };
          }
          const page = this.memories.read(
            binding, { offset, limit: 4000, checkpointId: selectedCheckpointId }, requestSignal,
          );
          // Immutable snapshot inspection must never rebind a historical
          // revision into the current semantic epoch or clear READ_REQUIRED.
          if (selectedCheckpointId === undefined) semanticRevisions.observe(page.revision);
          // Put the CAS handle before the possibly long memory page so bounded
          // tool context retains the exact revision returned by this read.
          const { revision, checkpointId, ...body } = page;
          return {
            revision, checkpointId, ...body, available: true, taskId: id, agentId: task.agentId,
            ...(selectedCheckpointId !== undefined ? { snapshotOnly: true as const } : {}),
            inspection: {
              origin: 'subagent-own-memory',
              ownerId: owner,
              projectId: branch.id,
              sessionId: id,
              taskId: id,
              agentId: task.agentId,
              path: `subagent/${id}/memory/${checkpointId}`,
              checkpointId,
              revision,
              fileSha256: page.sha256,
              offset: page.offset,
              end: page.nextOffset,
              totalChars: page.totalChars,
              dataOnly: true,
              ...(selectedCheckpointId !== undefined ? { snapshotOnly: true as const } : {}),
            },
          };
        },
        updateMemory: (revision, state, requestSignal) => {
          requestSignal.throwIfAborted();
          const { hostProgress: _, ...semantic } = state;
          return persistMemory(
            lastMessages,
            lastTurns,
            'turn_end',
            semantic,
            revision,
            requestSignal,
          );
        },
        recordToolResult: (name, args, result, isError = false, evidence) => {
          progress.recordToolResult(name, args, result, isError);
          toolObservations.record(name, args, result, isError, evidence);
        },
        sourceDeliveryState: async () => {
          await assertLive();
          const source = await this.options.executor.file<EngineSnapshot>(
            root, false, 'fingerprint_project', {}, signal,
          );
          await assertLive();
          return { task: this.publicTask(task), progress: progress.snapshot(), source };
        },
        checkpoint: async (turns) => {
          await assertLive();
          if (!progress.due(turns)) return { checkpoint: false, shouldStop: false };
          const current = await this.options.executor.file<EngineSnapshot>(
            root,
            false,
            'fingerprint_project',
            {},
            signal,
          );
          await assertLive();
          const decision = progress.checkpoint(turns, current);
          if (decision.checkpoint && decision.sourceSha256 !== undefined) {
            const handoff = decision.handoff
              ? this.rewriteHandoff(owner, branch.id, task, decision.handoff)
              : undefined;
            if (handoff) Object.assign(decision.handoff!, handoff);
            task = this.save(owner, {
              ...task,
              turns,
              ...(handoff ? { handoff } : {}),
              progressCheckpoint: {
                turns,
                sourceSha256: decision.sourceSha256,
                unchangedCheckpoints: decision.unchangedCheckpoints!,
                coverageCount: decision.coverageCount!,
                checkedAt: stamp(),
                ...(decision.waitingExternal ? { waitingExternal: decision.waitingExternal } : {}),
                ...(handoff ? { handoff } : {}),
              },
            });
            this.options.report?.(task.parentRunId, owner, 'subagent.checkpoint', {
              taskId: id,
              ...decision,
              turns,
            });
          }
          return decision;
        },
        report: (type, data) =>
          this.options.report?.(task.parentRunId, owner, type, { taskId: id, data }),
        saveTranscript: async (messages, turns, kind) => {
          await persistMemory(messages, turns, kind);
        },
      });
      await assertLive();
      const after = await this.options.executor.file<EngineSnapshot>(
          root,
          false,
          'fingerprint_project',
          {},
          signal,
        );
      await assertLive();
      if (task.assetProduction) assertGameAssetProduction(this.options.store, owner, task, after);
      if (result.sourceSubmission) {
        const submission = readSubagentSourceSubmission(this.options.store, owner, task, result.sourceSubmission);
        if (submission.sourceSha256 !== after.sha256 ||
          submission.files.some(f => !after.files.some(v =>
            v.path === f.path && v.sha256 === f.sha256 && v.bytes === f.bytes)))
          fail('提交之后私有源码已变化，不能发布旧源码提交回执');
      }
      if (
        task.handoff &&
        (task.handoff.sourceSha256 !== after.sha256 ||
          after.files.find((file) => file.path === task.handoff!.path)?.sha256 !==
            task.handoff.fileSha256)
      )
        fail('局部交接之后私有源码又变化；保留副本与原始记录，不能沿用旧交接证据。');
      const changes = (task.workspace?.kind === 'git-worktree' ? gitWorkspace : cowWorkspace).collectDiff(snapshot, after);
      if (
        changes.some((c) => !isPathAllowedByWritePaths(c.path, task.writePaths)) ||
        changes.length > 16
      )
        fail('副本变更超出角色范围或16文件合并预算');
      // Explicit delete manifest for the parent agent / trajectory. Line counts
      // are best-effort from the immutable baseline root; merge re-derives them
      // from the live main pre-image when it actually applies the delete.
      const deletedFiles = await this.buildSealedDeletedFiles(
        task.baselineRoot ?? (task.workspace?.kind === 'git-worktree' ? dispatchBaseline(this.options.dataDir, owner, id) : undefined),
        changes,
        snapshot.files,
        project.root,
      );
      if (result.stopReason === 'length') {
        // Preserve actual private work and its checkpoint, but never publish a
        // truncated model reply as an ordinary, verifiable child handoff.
        task = this.stopTask(
          owner,
          task,
          {
            origin: 'host',
            code: 'SUBAGENT_OUTPUT_TRUNCATED',
            reason: '子模型输出达到长度上限，末尾报告不完整。',
          },
          {
            status: 'interrupted',
            turns: result.turns,
            summary:
              '输出被截断，不能作为完整交付或验收。私有源码、独立记忆和原始回复已保留；主Agent须核验后续跑该子目标。' +
              result.summary.slice(0, 1000),
            branchSha256: after.sha256,
            changes,
            deletedFiles,
          },
        );
        return;
      }
      task = this.save(owner, {
        ...task,
        status: 'reported',
        turns: result.turns,
        summary: task.handoff
          ? `局部交接（needs_parent）：${task.handoff.path} 连续${task.handoff.consecutiveWrites}次全量重写，没有独立新观察/验证；已保留私有文件与${task.handoff.archiveRefs.length}条原始引用，${task.handoff.archiveIntegrity === 'verified' ? '归档哈希已核对' : '原归档不完整需核对'}。请主Agent审阅已有代码再安排下一批，不代表完成或通过验收。${result.summary}`.slice(
              0,
              1200,
            )
          : result.summary.slice(0, 1200) || '子任务已交接现有进度，需主 Agent 核对实际证据。',
        branchSha256: after.sha256,
        changes,
        deletedFiles,
        ...(result.sourceSubmission ? { sourceSubmission: result.sourceSubmission } : {}),
      });
    } catch (e) {
      const current = this.get(owner, project.id, id);
      if (!['cancelled', 'stale'].includes(current.status))
        this.stopTask(
          owner,
          current,
          {
            origin: 'host',
            code: this.closing
              ? 'SERVICE_SHUTDOWN'
              : signal.aborted
                ? 'SUBAGENT_INTERRUPTED'
                : 'SUBAGENT_EXECUTION_FAILED',
            reason: safeDiagnosticText(e instanceof Error ? e.message : '子任务执行失败', 500),
          },
          {
            status: 'interrupted',
            summary: signal.aborted
              ? '子任务已中断，未合并到主工程。'
              : (
                  (e instanceof Error ? e.message : '子任务失败') +
                  (/采集预算|采集超时/.test(e instanceof Error ? e.message : '')
                    ? '；私有副本采集被阻止，尚未运行子模型。请将大录屏保留在资料空间并按 referenceId 授权，不要静默漏掉工程素材或重复分派。'
                    : '')
                ).slice(0, 1200),
          },
        );
    }
  }
  async wait(owner: string, project: string, id: string, seconds: number, signal?: AbortSignal) {
    this.get(owner, project, id);
    const active = this.active.get(id);
    if (active && seconds)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(done, Math.min(25, seconds) * 1000);
        const abort = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          reject(Error('等待已中止'));
        };
        function done() {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          resolve();
        }
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        void active.promise.then(done, done);
      });
    return this.publicTask(this.get(owner, project, id));
  }
  async cancel(
    owner: string,
    project: string,
    id: string,
    actor: SubagentCancellationActor = { origin: 'unknown' },
  ) {
    const task = this.get(owner, project, id);
    this.assertCancellationActor(owner, task, actor);
    // A user can stop an already agent/host-stopped task from a stale UI. That
    // new intent must veto auto-continuation while the first record stays exact.
    if (
      actor.origin === 'user' &&
      task.cancellation?.origin !== 'user' &&
      (task.cancellation || task.status === 'cancelled')
    )
      this.userStop(owner, task, actor);
    if (task.status !== 'cancelled')
      this.stopTask(owner, task, actor, {
        status: 'cancelled',
        summary: '任务已撤销，租约已回收；副本保留供核对。',
      });
    this.leases.release(owner, id, task.leases); // Fence first, then wait for cooperative shutdown.
    const active = this.active.get(id);
    active?.controller.abort();
    if (active && !active.started) active.finishQueued();
    this.merging.get(id)?.abort();
    await active?.promise;
    return this.publicTask(this.get(owner, project, id));
  }
  private assertStoppedSourceVerification(owner: string, task: SubAgentTask, run: string) {
    const current = this.get(owner, task.projectId, task.id);
    const decision = this.sourceDisposition(owner, task.projectId, task.id);
    const goal = this.currentGoal(owner, task.sessionId);
    const main = this.options.store.get<Run>('run', run, owner);
    const project = this.options.store.get<Project>('project', task.projectId, owner);
    if (!hasStoppedSubagentSource(this.options.store, owner, current) ||
      recoveryDigest(current) !== recoveryDigest(task) ||
      decision?.closed || decision?.receipt?.input.decision !== 'integrate_requested' ||
      decision.receipt.witness.currentMainRunId !== run ||
      this.closing || this.stoppedParents.has(run) || this.active.has(task.id) ||
      this.merging.has(task.id) || this.recovering.has(task.id) ||
      this.leases.list(owner, task.projectId).some(l => l.holder === task.id ||
        task.changes.some(c => overlaps(l.path, c.path))) ||
      !this.dispositionEffectsSettled(owner, task) ||
      main?.status !== 'running' || main.workMode !== 'goal' ||
      main.projectId !== task.projectId || main.sessionId !== task.sessionId ||
      main.goalId !== task.goalBinding?.goalId ||
      !goal || goal.id !== task.goalBinding?.goalId || goal.contractHash !== task.goalBinding?.contractHash ||
      goal.status !== 'active' || goal.currentRunId !== run ||
      ['unknown', 'exhausted'].includes(goal.creditState?.status ?? '') ||
      ['blocked', 'budget_limited', 'rebase'].includes(goal.runtime?.action ?? '') ||
      project?.access !== 'write' || project.status === 'archived')
      fail('中断源码须由当前Main读取原正文并明确记录integrate_requested，当前Goal、授权、租约及交付须仍有效；未恢复、核验或合并。');
  }
  private async assertDependencyLive(owner: string, task: SubAgentTask, mainRoot: string,
    privateRoot?: string, signal?: AbortSignal) {
    if (!task.dependsOn.length) return;
    readConsumedDependencies(this.options.store, owner, task);
    const roots = privateRoot ? [mainRoot, privateRoot] : [mainRoot];
    const snapshots = await Promise.allSettled(roots.map(root => this.options.executor.file<EngineSnapshot>(
      root, false, 'fingerprint_project', {}, signal)));
    // Both complete physical inventories are still required. Settle all
    // read-only workers before returning a failure to the caller.
    for (const [index, root] of roots.entries()) {
      const result = snapshots[index];
      if (result.status === 'rejected') throw result.reason;
      let snapshot = result.value;
      signal?.throwIfAborted();
      assertUpstreamSnapshot(this.options.store, owner, task, snapshot, 'historical-input');
      if (root !== mainRoot) continue;
      try {
        assertUpstreamSnapshot(this.options.store, owner, task, snapshot);
      } catch (error) {
        const goal = this.currentGoal(owner, task.sessionId);
        const pending = [...task.dependsOn], seen = new Set<string>();
        let needsCurrentWitness = false;
        while (pending.length) {
          const id = pending.pop()!;
          if (seen.has(id)) continue;
          seen.add(id);
          const upstream = this.get(owner, task.projectId, id);
          if (upstream.goalBinding?.contractHash !== goal?.contractHash ||
            upstream.sourceBinding && upstream.sourceBinding.contractSha256 !== snapshot.files.find(file =>
              file.path === upstream.sourceBinding!.contractPath)?.sha256) needsCurrentWitness = true;
          pending.push(...upstream.dependsOn);
        }
        if (!needsCurrentWitness) throw error;
        await this.prepareUpstreamApplicability(owner, task.projectId,
          task.activeParentRunId || task.runtimeAttempt?.parentRunId || task.parentRunId, task.dependsOn, signal);
        snapshot = await this.options.executor.file<EngineSnapshot>(
          mainRoot, false, 'fingerprint_project', {}, signal);
        signal?.throwIfAborted();
        assertUpstreamSnapshot(this.options.store, owner, task, snapshot);
      }
    }
  }
  async verify(owner: string, projectId: string, run: string, id: string, evidenceId?: string) {
    let task = this.get(owner, projectId, id);
    this.assertTaskScope(owner, task, run);
    if (task.status === 'merged' && !task.integratedDelivery)
      return this.revalidateLegacyIntegration(owner, projectId, run, task, evidenceId);
    const stoppedSource = hasStoppedSubagentSource(this.options.store, owner, task);
    if (!['reported', 'verified'].includes(task.status) && !stoppedSource) fail('只可核验已汇报、未合并的子任务');
    if (stoppedSource) this.assertStoppedSourceVerification(owner, task, run);
    const submission = assertSubagentSubmittedSource(this.options.store, owner, task);
    const production = assertGameAssetProduction(this.options.store, owner, task);
    const originalTaskHash = recoveryDigest(task);
    const project = await this.options.projects.requireAccess(projectId, owner);
    await this.assertFrozenContract(owner, task, project.root, undefined, false, run);
    const adoption = this.assertGoalBinding(owner, task, false, run);
    await this.assertDependencyLive(owner, task, project.root,
      task.dependsOn.length ? this.options.projects.get(id, owner).root : undefined);
    if (submission || production) {
      const branch = await this.options.projects.requireAccess(id, owner);
      const submittedSource = await this.options.executor.file<EngineSnapshot>(
        branch.root, false, 'fingerprint_project', {});
      assertSubagentSubmittedSource(this.options.store, owner, task, submittedSource);
      assertGameAssetProduction(this.options.store, owner, task, submittedSource);
    }
    if (task.monitorSourceId) {
      try {
        this.options.groundTruth.requireHealthy(
          owner,
          projectId,
          run,
          task.monitorSourceId,
          evidenceId,
        );
      } catch (e) {
        this.save(owner, {
          ...task,
          status: 'contradicted',
          summary: '实时证据未通过，子任务文字结论不予采信；可取消任务或回滚已有变更。',
        });
        throw e;
      }
    }
    this.options.groundTruth.requireChangesHealthy(
      owner,
      projectId,
      run,
      task.changes.map((c) => c.path),
    );
    const current = await this.options.executor.file<EngineSnapshot>(
      project.root,
      false,
      'fingerprint_project',
      {},
    );
    this.assertGoalBinding(owner, task, false, run);
    await this.assertFrozenContract(owner, task, project.root, undefined, false, run);
    this.assertGoalBinding(owner, task, false, run);
    const base = this.options.store.get<{ id: string; snapshot: EngineSnapshot }>(
      'subagent-base',
      id,
      owner,
    )!.snapshot;
    const relevant = task.changes.length
      ? task.changes
      : base.files.map((f) => ({ path: f.path, before: f.sha256, after: f.sha256 }));
    const assetManifests = task.changes.filter(
      (change) => change.after !== null && isGameAssetHandoffManifest(change.path),
    );
    if (assetManifests.length) {
      const branch = await this.options.projects.requireAccess(id, owner);
      for (const change of assetManifests) {
        const content = await this.options.executor.file<string>(branch.root, false, 'read_file', {
          path: change.path,
        });
        if (hash(content) !== change.after) fail('子任务交接清单与封存哈希不符');
        assertGameAssetHandoffFormat(change.path, content);
      }
    }
    if (
      relevant.some(
        (c) => (current.files.find((f) => f.path === c.path)?.sha256 || null) !== c.before,
      )
    ) {
      this.save(owner, {
        ...task,
        status: 'stale',
        summary: '主工程已变化，旧副本不能覆盖当前文件；请重新分派。',
      });
      fail('主工程版本与子任务起点不符，拒绝合并');
    }
    // Recheck after the last asynchronous contract/manifest reads, then
    // authenticate pointers again inside the synchronous commit boundary.
    await this.assertDependencyLive(owner, task, project.root,
      task.dependsOn.length ? this.options.projects.get(id, owner).root : undefined);
    const prerequisiteContract = !task.changes.length && task.role.kind !== 'implementer' && task.sourceBinding
      ? await this.options.executor.file<string>(project.root, false, 'read_file',
          { path: task.sourceBinding.contractPath }) : undefined;
    if (!task.changes.length && task.role.kind !== 'implementer') {
      const reviewed = await this.options.executor.file<EngineSnapshot>(
        project.root, false, 'fingerprint_project', {});
      if (reviewed.sha256 !== current.sha256 || reviewed.sha256 !== task.baseSha256)
        fail('零文件核验的完整审阅基线已变化，未封存旧结论');
    }
    this.options.store.db.exec('BEGIN IMMEDIATE');
    try {
      const beforeVerification = task;
      const priorDisposition = this.sourceDisposition(owner, projectId, id);
      if (recoveryDigest(this.get(owner, projectId, id)) !== originalTaskHash)
        fail('子任务在核验期间已变化；未接管旧产物或覆盖新状态。');
      if (stoppedSource) this.assertStoppedSourceVerification(owner, task, run);
      assertSubagentSubmittedSource(this.options.store, owner, task);
      assertGameAssetProduction(this.options.store, owner, task);
      this.assertGoalBinding(owner, task, false, run);
      if (task.dependsOn.length) {
        readConsumedDependencies(this.options.store, owner, task);
        assertUpstreamSnapshot(this.options.store, owner, task, current);
      }
      const verified: SubAgentTask = {
        ...task,
        ...(adoption ? { activeParentRunId: run } : {}),
        status: 'verified',
        evidenceId,
        verifiedRunId: run,
        verifiedAt: stamp(),
        verifiedProjectSha256: current.sha256,
      };
      // This is the synchronous native verification transaction, after exact
      // source/Goal/Main/decision checks. Generic late async save still cannot
      // revive a stopped task. Original stop and attempt remain unchanged.
      task = stoppedSource && task.status === 'interrupted'
        ? this.options.store.put<StoredTask>('subagent-task', owner, { ...verified, ownerId: owner, updatedAt: stamp() })
        : this.save(owner, verified);
      if (task.goalBinding && task.branchSha256)
        this.verificationDispositions.record({ ownerId: owner, projectId,
          sessionId: task.sessionId, goalId: task.goalBinding.goalId,
          contractHash: task.goalBinding.contractHash }, beforeVerification, task, priorDisposition, !!adoption);
      if (!task.changes.length && task.role.kind !== 'implementer') {
        const prerequisite = buildVerifiedPrerequisite(owner, task, current, prerequisiteContract);
        commitDependencyRecord(this.options.store, prerequisite);
        task = this.save(owner, { ...task,
          verifiedPrerequisite: { ref: prerequisite.id, sha256: prerequisite.sha256 } });
      }
      this.options.store.db.exec('COMMIT');
    } catch (error) {
      this.options.store.db.exec('ROLLBACK');
      throw error;
    }
    if (adoption)
      this.options.report?.(run, owner, 'subagent.parent_adopted', {
        taskId: id,
        originalParentRunId: task.parentRunId,
        activeParentRunId: run,
        goalBinding: task.goalBinding,
        filesApplied: false,
        qualityAccepted: false,
      });
    return {
      ...this.publicTask(task),
      verification: task.monitorSourceId
        ? '当前文件版本和独立监控已核对；合并前仍重查有效期'
        : '仅当前文件版本已核对；文字中的运行、上线或质量结论不构成验收',
    };
  }
  /** Existing Main verification permission, with an explicit historical
   * lineage. Never restarts the worker, rewrites the old verifier or applies
   * the original merge a second time. */
  private async revalidateLegacyIntegration(owner: string, projectId: string, run: string, task: StoredTask,
    evidenceId?: string) {
    const taskHash = recoveryDigest(task);
    const assertCurrentMain = () => {
      if (recoveryDigest(this.get(owner, projectId, task.id)) !== taskHash)
        fail('旧任务在重新核验期间变化，原身份未迁移');
      this.assertGoalBinding(owner, task, false, run);
      const main = this.options.store.get<Run>('run', run, owner);
      const goal = task.goalBinding && this.currentGoal(owner, task.sessionId);
      if (!main || main.status !== 'running' || main.projectId !== projectId ||
          main.sessionId !== task.sessionId || main.goalId !== task.goalBinding?.goalId ||
          (goal && (goal.status !== 'active' || goal.currentRunId !== run ||
            goal.contractHash !== task.goalBinding?.contractHash)))
        fail('旧集成必须由同一目标的当前活动Main显式重新核验');
    };
    assertCurrentMain();
    const project = await this.options.projects.requireAccess(projectId, owner);
    const branch = await this.options.projects.requireAccess(task.id, owner);
    if ((branch as Project & { internalTaskId?: string }).internalTaskId !== task.id)
      fail('旧集成私有项目与原子任务身份不符');
    assertCurrentMain();
    await this.assertFrozenContract(owner, task, project.root, undefined, false, run);
    await this.assertDependencyLive(owner, task, project.root, branch.root);
    const assertHealth = () => {
      if (task.monitorSourceId)
        this.options.groundTruth.requireHealthy(owner, projectId, run, task.monitorSourceId, evidenceId);
      this.options.groundTruth.requireChangesHealthy(owner, projectId, run, task.changes.map(c => c.path));
    };
    assertHealth();
    return this.options.executor.exclusive(project.root, async () => {
      const privateSource = await this.options.executor.file<EngineSnapshot>(
        branch.root, false, 'fingerprint_project', {});
      const contractText = task.sourceBinding
        ? await this.options.executor.file<string>(project.root, false, 'read_file',
            { path: task.sourceBinding.contractPath }) : undefined;
      const current = await this.options.executor.file<EngineSnapshot>(
        project.root, false, 'fingerprint_project', {});
      assertCurrentMain();
      const point = this.options.store.get<SharedCheckpoint>('shared-checkpoint', task.checkpointId!, owner)
        || fail('旧集成原合并检查点缺失，未补造历史');
      const delivery = buildRevalidatedIntegratedDelivery(this.options.store, owner, task, point,
        current, privateSource, { runId: run, at: stamp(), sourceSha256: current.sha256 }, contractText,
        task.monitorSourceId ? evidenceId : undefined);
      if (task.dependsOn.length) assertUpstreamSnapshot(this.options.store, owner, task, current);
      this.options.store.db.exec('BEGIN IMMEDIATE');
      let updated: StoredTask;
      try {
        assertCurrentMain();
        assertHealth();
        if (recoveryDigest(this.options.store.get('shared-checkpoint', point.id, owner)) !== recoveryDigest(point))
          fail('旧集成检查点在重新核验期间变化');
        assertSubagentSubmittedSource(this.options.store, owner, task, privateSource);
        assertGameAssetProduction(this.options.store, owner, task, privateSource);
        if (task.dependsOn.length) readConsumedDependencies(this.options.store, owner, task);
        commitDependencyRecord(this.options.store, delivery);
        updated = this.save(owner, { ...task,
          integratedDelivery: { ref: delivery.id, sha256: delivery.sha256 } });
        readIntegratedDelivery(this.options.store, owner, updated);
        this.options.store.db.exec('COMMIT');
      } catch (error) {
        this.options.store.db.exec('ROLLBACK');
        throw error;
      }
      this.options.report?.(run, owner, 'subagent.integrated_delivery_revalidated', {
        taskId: task.id, originalAttemptId: task.runtimeAttempt?.id,
        originalVerifierRunId: task.verifiedRunId, checkpointId: task.checkpointId,
        receiptRef: delivery.id, receiptSha256: delivery.sha256,
        currentMainSourceSha256: current.sha256, filesApplied: false, grantsAcceptance: false,
      });
      return { ...this.publicTask(updated!),
        verification: '当前Main重新核对原源码提交、私有工程及原集成字节；原任务和合并检查点保留，未重新应用文件，玩法质量仍待验收' };
    });
  }

  /**
   * Synchronous variant for the source-submission DB transaction. The baseline
   * root is an immutable host-owned directory and paths are already folded and
   * writePaths-checked; read failures (binary/missing) degrade to null lines.
   */
  private buildDeletedFilesFromBaselineSync(
    baselineRoot: string | undefined,
    deletes: readonly { path: string; beforeSha256: string; bytes: number }[],
  ): SubagentDeletedFile[] {
    return deletes.map((deleted) => {
      let beforeLines: number | null = null;
      if (baselineRoot) {
        try {
          const absolute = resolve(baselineRoot, deleted.path);
          if (absolute === baselineRoot || !absolute.startsWith(baselineRoot + sep))
            throw new Error('baseline path escape');
          beforeLines = countSubagentFileLines(readFileSync(absolute, 'utf8'));
        } catch {
          beforeLines = null;
        }
      }
      return {
        path: deleted.path,
        expectedBaseSha256: deleted.beforeSha256,
        beforeLines,
        beforeBytes: deleted.bytes ?? null,
      };
    });
  }

  /**
   * Build the explicit delete manifest at seal time. Hashes come from the folded
   * net changes; line counts are best-effort from the immutable baseline root.
   * A missing/unreadable baseline yields `beforeLines: null` rather than failing
   * the seal (merge re-derives lines from the live pre-image when applying).
   */
  private async buildSealedDeletedFiles(
    baselineRoot: string | undefined,
    changes: readonly SubagentFileChange[],
    baseFiles: readonly { path: string; sha256: string; bytes: number }[],
    fallbackRoot?: string,
  ): Promise<SubagentDeletedFile[]> {
    return Promise.all(
      selectDeletedSubagentChanges(changes).map(async (deleted) => {
        const meta = baseFiles.find((file) => file.path === deleted.path);
        let beforeLines: number | null = null;
        // Prefer the immutable baseline copy. Direct delegates without a
        // host baseline fall back to the live Main tree for an advisory line
        // count; merge recomputes authoritative lines from the pre-image.
        const lineRoot = baselineRoot ?? fallbackRoot;
        if (lineRoot) {
          try {
            const text = await this.options.executor.file<string>(
              lineRoot,
              false,
              'read_file',
              { path: deleted.path },
            );
            beforeLines = countSubagentFileLines(text);
          } catch {
            beforeLines = null;
          }
        }
        return {
          path: deleted.path,
          expectedBaseSha256: deleted.expectedBaseSha256,
          beforeLines,
          beforeBytes: meta?.bytes ?? null,
        };
      }),
    );
  }

  async merge(owner: string, projectId: string, run: string, id: string, signal: AbortSignal) {
    let task = this.get(owner, projectId, id);
    this.assertTaskScope(owner, task, run);
    if (task.status !== 'verified' || task.verifiedRunId !== run || !task.changes.length)
      fail('先由主 Agent 本轮核验有变更的子任务，再合并');
    this.assertGoalBinding(owner, task, false, run);
    const sourceReceipt = recoveryDigest(task.sourceSubmission ?? null);
    const productionReceipt = recoveryDigest(task.assetProduction ?? null);
    assertSubagentSubmittedSource(this.options.store, owner, task);
    assertGameAssetProduction(this.options.store, owner, task);
    const assertMergeLive = (currentSignal = signal) => {
      currentSignal.throwIfAborted();
      const currentTask = this.get(owner, projectId, id);
      if (currentTask.status !== 'verified' || currentTask.verifiedRunId !== run)
        fail('任务在合并准备期间已撤销或状态已变化');
      if (recoveryDigest(currentTask.sourceSubmission ?? null) !== sourceReceipt ||
        recoveryDigest(currentTask.assetProduction ?? null) !== productionReceipt ||
        currentTask.branchSha256 !== task.branchSha256 ||
        recoveryDigest(currentTask.changes) !== recoveryDigest(task.changes))
        fail('源码交付回执或变更在合并期间已变化，未写入主工程');
      assertSubagentSubmittedSource(this.options.store, owner, currentTask);
      assertGameAssetProduction(this.options.store, owner, currentTask);
      this.assertGoalBinding(owner, currentTask, false, run);
    };
    if (this.merging.has(id)) fail('该任务已有合并正在执行');
    if (task.monitorSourceId)
      this.options.groundTruth.requireHealthy(
        owner,
        projectId,
        run,
        task.monitorSourceId,
        task.evidenceId,
      );
    this.options.groundTruth.requireChangesHealthy(
      owner,
      projectId,
      run,
      task.changes.map((c) => c.path),
    );
    const project = await this.options.projects.requireAccess(projectId, owner, true),
      branch = this.options.projects.get(id, owner);
    assertMergeLive();
    await this.assertFrozenContract(owner, task, project.root, signal, false, run);
    assertMergeLive();
    const current = await this.options.executor.file<EngineSnapshot>(
      project.root,
      false,
      'fingerprint_project',
      {},
      signal,
    );
    assertMergeLive();
    const staged = await this.options.executor.file<EngineSnapshot>(
      branch.root,
      false,
      'fingerprint_project',
      {},
      signal,
    );
    assertMergeLive();
    if (current.sha256 !== task.verifiedProjectSha256 || staged.sha256 !== task.branchSha256)
      fail('核验后的主工程或副本已变化，合并未执行');
    assertSubagentSubmittedSource(this.options.store, owner, task, staged);
    assertGameAssetProduction(this.options.store, owner, task, staged);
    await this.assertDependencyLive(owner, task, project.root, branch.root, signal);
    assertMergeLive();
    const leaseRefs = this.leases.acquire(
      owner,
      projectId,
      id,
      task.changes.map((c) => c.path),
    );
    const controller = new AbortController(),
      combined = AbortSignal.any([signal, controller.signal]);
    this.merging.set(id, controller);
    const files: SharedCheckpoint['files'] = [],
      changes: FileChange[] = [],
      mergedDeletedFiles: SubagentDeletedFile[] = [];
    let point: SharedCheckpoint | undefined;
    try {
      for (const change of task.changes) {
        if (change.after === null) {
          // ---- Delete branch: no branch content to read; verify the live main
          // pre-image against the sealed base hash before allowing unlink. ----
          let before: string | null = null;
          let alreadyMissing = false;
          if (change.before !== null) {
            try {
              before = await this.options.executor.file<string>(
                project.root,
                false,
                'read_file',
                { path: change.path },
                combined,
              );
            } catch (error) {
              if (isMissingProjectFileError(error)) {
                // Idempotent: another actor already removed it. apply_changes
                // resolves this as an already-deleted no-op.
                alreadyMissing = true;
                before = null;
              } else throw error;
            }
            assertMergeLive(combined);
            if (!alreadyMissing && hash(before as string) !== change.before)
              throw modifyDeleteConflictError(change.path);
          }
          files.push({
            path: change.path,
            before,
            beforeSha256: change.before,
            afterSha256: null,
          });
          changes.push({ path: change.path, content: null, expected: change.before });
          mergedDeletedFiles.push({
            path: change.path,
            expectedBaseSha256: change.before ?? '',
            beforeLines: before === null ? null : countSubagentFileLines(before),
            ...(alreadyMissing ? { beforeBytes: null } : {}),
          });
          continue;
        }
        const content = await this.options.executor.file<string>(
          branch.root,
          false,
          'read_file',
          { path: change.path },
          combined,
        );
        assertMergeLive(combined);
        if (hash(content) !== change.after) fail('子任务内容不匹配已核验哈希');
        assertGameAssetHandoffFormat(change.path, content);
        const before =
          change.before === null
            ? null
            : await this.options.executor.file<string>(
                project.root,
                false,
                'read_file',
                { path: change.path },
                combined,
              );
        assertMergeLive(combined);
        if ((before === null ? null : hash(before)) !== change.before)
          fail('主工程刚刚变化，合并未提交');
        files.push({
          path: change.path,
          before,
          beforeSha256: change.before,
          afterSha256: change.after,
        });
        changes.push({ path: change.path, content, expected: change.before });
      }
      assertMergeLive(combined);
      this.leases.assert(owner, id, leaseRefs);
      point = {
        id: randomUUID(),
        taskId: id,
        projectId,
        status: 'applying',
        files,
        createdAt: stamp(),
        updatedAt: stamp(),
      };
      this.options.store.put('shared-checkpoint', owner, { ...point, ownerId: owner });
      task = this.save(owner, { ...task, checkpointId: point.id });
      await this.assertFrozenContract(owner, task, project.root, combined, false, run);
      await this.assertDependencyLive(owner, task, project.root, branch.root, combined);
      assertMergeLive(combined);
      this.leases.assert(owner, id, leaseRefs);
      if (this.get(owner, projectId, id).status !== 'verified') fail('任务在提交前被撤销');
      this.assertGoalBinding(owner, task, false, run);
      if (task.monitorSourceId)
        this.options.groundTruth.requireHealthy(
          owner,
          projectId,
          run,
          task.monitorSourceId,
          task.evidenceId,
        );
      this.options.groundTruth.requireChangesHealthy(
        owner,
        projectId,
        run,
        task.changes.map((c) => c.path),
      );
      await this.options.executor.file(project.root, true, 'apply_changes', { changes }, combined, async () => {
        await this.assertFrozenContract(owner, task, project.root, combined, false, run);
        assertMergeLive(combined);
        this.leases.assert(owner, id, leaseRefs);
        await this.options.projects.requireAccess(projectId, owner, true, project.root);
        assertMergeLive(combined);
      });
      assertMergeLive(combined);
      await this.assertFrozenContract(owner, task, project.root, combined, false, run);
      assertMergeLive(combined);
      if (task.dependsOn.length)
        await this.prepareUpstreamApplicability(owner, projectId, run, task.dependsOn, combined);
      const integratedSnapshot = await this.options.executor.file<EngineSnapshot>(
        project.root, false, 'fingerprint_project', {}, combined);
      assertMergeLive(combined);
      if (task.dependsOn.length)
        assertUpstreamSnapshot(this.options.store, owner, task, integratedSnapshot);
      const contractText = task.sourceBinding
        ? await this.options.executor.file<string>(project.root, false, 'read_file',
            { path: task.sourceBinding.contractPath }, combined) : undefined;
      assertMergeLive(combined);
      const migration = task.sourceBinding && contractText &&
        hash(contractText) !== task.sourceBinding.contractSha256
        ? readGameContractMigration(this.options.store, owner, task, hash(contractText), integratedSnapshot)
        : undefined;
      const delivery = buildIntegratedDelivery(owner, task, point, integratedSnapshot, contractText, migration);
      this.options.store.db.exec('BEGIN IMMEDIATE');
      try {
        assertMergeLive(combined);
        if (task.dependsOn.length)
          assertUpstreamSnapshot(this.options.store, owner, task, integratedSnapshot);
        this.leases.assert(owner, id, leaseRefs);
        commitDependencyRecord(this.options.store, delivery);
        this.options.store.put('shared-checkpoint', owner, {
          ...point, status: 'applied', ownerId: owner, updatedAt: stamp(),
        });
        task = this.save(owner, {
          ...task,
          status: 'merged',
          integratedDelivery: { ref: delivery.id, sha256: delivery.sha256 },
          deletedFiles: mergedDeletedFiles.length ? mergedDeletedFiles : task.deletedFiles,
          summary:
            mergedDeletedFiles.length
              ? `变更已按当前文件哈希合并，含删除 ${mergedDeletedFiles.length} 个存量文件；主目标仍需在主工程实际运行和验收。`
              : '变更已按当前文件哈希合并；主目标仍需在主工程实际运行和验收。',
        });
        if (task.status !== 'merged') fail('任务在交付提交期间已变化');
        this.options.store.db.exec('COMMIT');
      } catch (error) {
        this.options.store.db.exec('ROLLBACK');
        throw error;
      }
      this.options.report?.(run, owner, 'subagent.integrated_delivery', {
        taskId: task.id, receiptRef: delivery.id, receiptSha256: delivery.sha256,
        integratedSourceSha256: delivery.integratedSourceSha256,
        files: delivery.files, deletedFiles: mergedDeletedFiles, grantsAcceptance: false,
      });
      // The merge receipt is durable. Releasing a checkout must neither
      // revoke it nor destroy bytes needed by later parent review.
      if (task.workspace?.kind === 'git-worktree') {
        try { await this.archiveWorkspace(owner, projectId, id); }
        catch (e) { this.options.report?.(run, owner, 'subagent.worktree_retained', {
          taskId: id, reason: safeDiagnosticText(e instanceof Error ? e.message : '工作区保留', 200),
        }); }
      }
      return this.publicTask(task);
    } catch (e) {
      if (point)
        this.options.store.put('shared-checkpoint', owner, {
          ...point,
          status: 'unknown',
          ownerId: owner,
          updatedAt: stamp(),
        });
      throw e;
    } finally {
      this.merging.delete(id);
      this.leases.release(owner, id, leaseRefs);
    }
  }
  async keepWorkspace(owner: string, projectId: string, id: string) {
    const project = await this.options.projects.requireAccess(projectId, owner, true);
    const task = this.get(owner, projectId, id);
    if (task.workspace?.kind !== 'git-worktree' || !['reported', 'verified', 'interrupted'].includes(task.status))
      fail('只能保留已停止工作的 Git 子任务检出');
    const baseCommit = task.workspace?.kind === 'git-worktree' ? task.workspace.baseCommit : fail('不是 Git 检出');
    const root = await expectedWorkspaceRoot(this.options.dataDir, owner, task);
    return this.options.executor.exclusive(root, async () => {
      await this.options.projects.requireAccess(id, owner, false, root);
      if (this.merging.has(id) || this.recovering.has(id) || this.get(owner, projectId, id).status !== task.status)
        fail('检出已保留或状态已变化');
      const branch = 'lightmao/' + id;
      if ((await workspaceGit(root, ['branch', '--show-current'])).trim() !== branch) {
        if (!await gitWorkspace.detached(project.root, root, baseCommit)) fail('检出已保留或状态已变化');
        // Keep the exact private index/working bytes. This avoids running a
        // checkout (and repository-supplied clean/smudge filters) on the host.
        await workspaceGit(root, ['branch', '--no-track', branch, baseCommit]);
        await workspaceGit(root, ['symbolic-ref', 'HEAD', 'refs/heads/' + branch]);
      }
      this.options.store.put('subagent-worktree-state', owner, { id, state: 'kept' });
      return { branch, root };
    });
  }
  async archiveWorkspace(owner: string, projectId: string, id: string) {
    const task = this.get(owner, projectId, id);
    if (this.active.has(id) || this.recovering.has(id) || task.workspace?.kind !== 'git-worktree' ||
        !(task.status === 'merged' || task.status === 'cancelled' || (task.status === 'verified' && !task.changes.length)))
      fail('仅在合入或撤销后释放 Git 检出');
    const main = await this.options.projects.requireAccess(projectId, owner, true);
    const previous = this.options.store.get<{ state: string }>('subagent-worktree-state', id, owner);
    if (previous?.state === 'archived' || previous?.state === 'kept') return { retained: previous.state === 'kept' };
    const root = await expectedWorkspaceRoot(this.options.dataDir, owner, task);
    return this.options.executor.exclusive(root, async () => {
      const sha = task.workspace?.kind === 'git-worktree' && task.workspace.baseCommit;
      if (!sha || !await gitWorkspace.detached(main.root, root, sha)) return { retained: true };
      const input = this.options.store.get<{ identity: Pick<Project, 'root' | 'rootIdentity'>; snapshot: EngineSnapshot }>(
        'subagent-workspace-input', id, owner);
      if (!input || recoveryDigest(input.identity) !== recoveryDigest(await this.options.projects.identity(root)))
        fail('工作区目录不是派发时创建的检出，未清理');
      const branch = this.options.store.get<Project & { internalTaskId: string }>('project', id, owner);
      if (branch && !branch.workspaceArchived) {
        await this.options.projects.requireAccess(id, owner, false, root);
        const archive = legacyWorkspace(this.options.dataDir, owner, id);
        await mkdir(dirname(archive), { recursive: true, mode: 0o700 });
        if (await lstat(archive).catch(e => { if (e.code !== 'ENOENT') throw e; })) fail('私有归档目录已存在');
        const snapshot = await captureEngineSnapshot(this.options.executor, root, archive, 20_000, new AbortController().signal, 'web');
        const identity = await this.options.projects.identity(archive);
        if ((task.status === 'merged' && snapshot.sha256 !== task.branchSha256) ||
          snapshot.sha256 !== (await this.options.executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {})).sha256) {
          await rm(archive, { recursive: true, force: true });
          fail('检出包含未封存的修改，保留原目录');
        }
        this.options.store.put('project', owner, { ...branch, ...identity, workspaceArchived: true });
      } else {
        const saved = branch ? await this.options.executor.file<EngineSnapshot>(branch.root, false, 'fingerprint_project', {})
          : input!.snapshot;
        if (saved.sha256 !== (await this.options.executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {})).sha256)
          fail('检出已变化，未清理');
      }
      await gitWorkspace.cleanup({ dataDir: this.options.dataDir, owner, task, main: main.root });
      this.options.store.put('subagent-worktree-state', owner, { id, state: 'archived' });
      return { retained: false };
    });
  }
  async rollback(
    owner: string,
    projectId: string,
    checkpointId: string,
    signal?: AbortSignal,
    modelSession?: string,
    modelRun?: string,
  ) {
    const point = this.options.store.get<SharedCheckpoint>(
      'shared-checkpoint',
      checkpointId,
      owner,
    );
    if (!point || point.projectId !== projectId) fail('回滚记录不属于该项目');
    if (modelSession) this.assertModelTask(owner, projectId, modelSession, point!.taskId, modelRun);
    if (point!.status === 'rolled_back') return { id: point!.id, status: 'rolled_back' };
    await this.cancel(owner, projectId, point!.taskId, {
      origin: 'host',
      code: 'SHARED_ROLLBACK',
      reason: '回滚系统检查点前停止关联子任务。',
    });
    const project = await this.options.projects.requireAccess(projectId, owner, true),
      holder = 'rollback:' + point!.id;
    const leases = this.leases.acquire(
      owner,
      projectId,
      holder,
      point!.files.map((f) => f.path),
    );
    try {
      this.leases.assert(owner, holder, leases);
      // A delete whose pre-image was already missing is an idempotent no-op with
      // nothing to restore; feeding {expected:null, content:null} would be rejected.
      const rollbackFiles = point!.files.filter((f) => f.before !== null || f.afterSha256 !== null);
      if (rollbackFiles.length)
        await this.options.executor.file(
          project.root,
          true,
          'apply_changes',
          {
            changes: rollbackFiles.map((f) => ({
              path: f.path,
              expected: f.afterSha256,
              content: f.before,
            })),
          },
          signal,
        );
      this.options.store.put('shared-checkpoint', owner, {
        ...point!,
        status: 'rolled_back',
        ownerId: owner,
        updatedAt: stamp(),
      });
      return {
        id: point!.id,
        status: 'rolled_back',
        restored: point!.files.map((f) => f.path),
        leasesReleased: true,
      };
    } finally {
      this.leases.release(owner, holder, leases);
    }
  }
  transcript(owner: string, project: string, id: string, offset = 0, detailRef?: string, limit = 4000) {
    const task=this.get(owner, project, id);
    if (!Number.isInteger(limit) || limit < 1 || limit > 4000)
      fail('子任务记录每页长度必须为1至4000的整数');
    let text: string;
    if (detailRef) {
      const detail = this.options.store.get<{
        projectId: string;
        sessionId: string;
        runId: string;
        sha256: string;
      }>('tool-detail', detailRef, owner);
      if (
        !detail ||
        detail.projectId !== id ||
        detail.sessionId !== id ||
        !subagentExecutionRuns(this.options.store, owner, this.get(owner, project, id)).has(
          detail.runId,
        )
      )
        fail('原始工具记录不属于该子任务');
      const payload = this.options.store.get<{ text: string; sha256?: string }>(
        'tool-payload',
        detailRef,
        owner,
      );
      if (!payload || typeof payload.text !== 'string') fail('原始工具载荷不存在');
      const actual = hash(payload!.text);
      if (
        actual !== detail!.sha256 ||
        (payload!.sha256 !== undefined && actual !== payload!.sha256)
      )
        fail('原始子任务载荷哈希不匹配，拒绝返回可能篡改的工具内容');
      text = payload!.text;
    } else {
      text = JSON.stringify(
        this.memories.readLogMirror(owner,id,()=>bindSubagentMemory(owner,task,{actorId:task.agentId})),
        null,
        2,
      );
    }
    if (!Number.isInteger(offset) || offset < 0 || offset > text.length)
      fail('子任务记录分页偏移无效，请先回读当前版本');
    const end = Math.min(text.length, offset + limit),
      sha256 = hash(text);
    return {
      text: text.slice(offset, end),
      totalChars: text.length,
      nextOffset: end < text.length ? end : null,
      sha256,
      untrustedReport: true,
      inspection: {
        origin: 'subagent-log' as const,
        path: detailRef ? `subagent/${id}/tool/${detailRef}` : `subagent/${id}/transcript`,
        fileSha256: sha256,
        offset,
        end,
        totalChars: text.length,
        ...(detailRef ? { archiveRef: detailRef } : {}),
      },
    };
  }
  hasActive(owner: string, session: string) {
    return this.tasks(owner, session).some((t) => ['queued', 'running'].includes(t.status));
  }
  async cancelParent(
    parent: string,
    actor: SubagentCancellationActor = {
      origin: 'host',
      code: 'PARENT_STOPPED',
      reason: '父运行已停止，宿主协调终止关联子任务。',
    },
  ) {
    // Fence the entire parent before freeing any slot, so cancelling one queued task
    // cannot start another sibling while this batch is being stopped.
    const controls = [...this.active.entries()].filter(([, c]) => c.parent === parent);
    for (const [id, control] of controls) {
      const task = this.options.store.get<StoredTask>('subagent-task', id, control.owner)!;
      this.assertCancellationActor(control.owner, task, actor);
    }
    this.stoppedParents.add(parent);
    const pending = [...this.preparing].filter(p => p.parent === parent);
    for (const p of pending) p.controller.abort();
    await Promise.allSettled(pending.map(p => p.done));
    await Promise.all(
      [...this.active.entries()]
        .filter(([, c]) => c.parent === parent)
        .map(([id, c]) =>
          this.cancel(
            c.owner,
            this.options.store.get<StoredTask>('subagent-task', id, c.owner)!.projectId,
            id,
            actor,
          ),
        ),
    );
  }
  /** Children can outlive one main-run handoff; a Goal pause fences the whole session. */
  async cancelSession(
    owner: string,
    session: string,
    actor: SubagentCancellationActor = {
      origin: 'host',
      code: 'SESSION_STOPPED',
      reason: '会话已停止，宿主协调终止关联子任务。',
    },
  ) {
    const tasks = [...new Set([...this.active.keys(), ...this.merging.keys()])]
      .map((id) => this.options.store.get<StoredTask>('subagent-task', id, owner))
      .filter((task): task is StoredTask => !!task && task.sessionId === session);
    for (const task of tasks) this.assertCancellationActor(owner, task, actor);
    const pending = [...this.preparing].filter(p => p.owner === owner && p.session === session);
    for (const p of pending) p.controller.abort();
    await Promise.allSettled(pending.map(p => p.done));
    for (const task of tasks) {
      this.stoppedParents.add(task.parentRunId);
      if (task.activeParentRunId) this.stoppedParents.add(task.activeParentRunId);
    }
    await Promise.all(tasks.map((task) => this.cancel(owner, task.projectId, task.id, actor)));
  }
  async close() {
    this.closing = true;
    for (const p of this.preparing) p.controller.abort();
    await Promise.allSettled([...this.preparing].map(p => p.done));
    for (const [id, c] of [...this.active.entries()]) {
      const task = this.options.store.get<StoredTask>('subagent-task', id, c.owner)!;
      if (['queued', 'running'].includes(task.status))
        this.stopTask(
          c.owner,
          task,
          {
            origin: 'host',
            code: 'SERVICE_SHUTDOWN',
            reason: '本地服务关闭，子任务不会自动重放。',
          },
          !c.started
            ? {
                status: 'interrupted',
                summary: '服务关闭，排队子任务未启动；不会自动重放。',
              }
            : {},
        );
      c.controller.abort();
      if (!c.started) {
        c.finishQueued();
      }
    }
    await Promise.allSettled([...this.active.values()].map((c) => c.promise));
    for (const c of this.merging.values()) c.abort();
  }
}
