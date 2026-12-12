import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, Run, RunEvent } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { ProjectService } from './projects.ts';
import type { IsolatedExecutor } from './isolation.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const kind = 'goal-coordination-claim';
type Phase = 'review' | 'main';
type ExternalTask = { id: string; status: string };
export interface GoalDependencyStatus {
  valid: boolean;
  fresh: boolean;
  pending: ExternalTask[];
  uncertain: boolean;
  /** Authenticated terminal receipts can wake Main while other jobs still run. */
  settled?: ExternalTask[];
}
export interface GoalCoordinationTicket {
  goalId: string;
  sessionId: string;
  projectId: string;
  contractHash: string;
  phase: Phase;
  limited: boolean;
  canProceed: boolean;
  materialKey?: string;
  sourceSha256?: string;
  recoveryKey?: string;
  handoffKey?: string;
  assessmentKey?: string;
  assetRemediationKey?: string;
  hostRuntimeVersion?: string;
  strategyReviewId?: string;
  loopReviewKey?: string;
  repairReviewKey?: string;
  executionReviewKey?: string;
  reason:
    | 'independent-work'
    | 'new-evidence'
    | 'review-strategy'
    | 'stopped-loop-review'
    | 'runtime-repair-review'
    | 'execution-transition-review'
    | 'execution-transition-main'
    | 'waiting-for-evidence'
    | 'state-changed';
}

/** Host scheduling evidence is separate from completion evidence and the review prompt. */
export class GoalCoordinator {
  private readonly hostRuntimeVersion?: string;
  private probes = new Map<
    string,
    { hint: string; at: number; sha256?: string; promise?: Promise<string> }
  >();
  private dependencies = new Map<
    string,
    { at: number; value?: ExternalTask[]; promise?: Promise<ExternalTask[]> }
  >();
  private controller = new AbortController();
  constructor(
    private options: {
      store: Store;
      projects: ProjectService;
      executor: IsolatedExecutor;
      clock?: () => number;
      sourceProbeMs?: number;
      dependencyProbeMs?: number;
      recoveryKey?: (owner: string, goal: AgentGoal) => string | undefined;
      /** Authenticated source settlement, independent of unchanged Task status. */
      handoffKey?: (owner: string, goal: AgentGoal) => string | undefined;
      /** A verified current-source assessment, independent of paid-job status. */
      assessmentKey?: (owner: string, goal: AgentGoal) => string | undefined;
      assetRemediationKey?: (owner: string, goal: AgentGoal) => string | undefined;
      loopReviewKey?: (owner: string, goal: AgentGoal) => string | undefined;
      repairReviewKey?: (owner: string, goal: AgentGoal, sourceVersion: string) => string | undefined;
      executionReviewKey?: (owner: string, goal: AgentGoal, sourceVersion: string) => string | undefined;
      strategyReview?: (
        owner: string,
        goal: AgentGoal,
        sourceVersion: string,
      ) => string | undefined;
      /** Startup fingerprint of actual host code, never a model/run/time nonce. */
      hostRuntimeVersion?: string;
    },
  ) {
    if (
      options.hostRuntimeVersion !== undefined &&
      !/^[a-f0-9]{64}$/.test(options.hostRuntimeVersion)
    )
      throw Error('Invalid host runtime fingerprint');
    this.hostRuntimeVersion = options.hostRuntimeVersion;
  }
  private current(owner: string, goal: AgentGoal, phase: Phase) {
    const current = this.options.store
      .list<AgentGoal>('agent-goal', owner)
      .findLast((g) => g.sessionId === goal.sessionId);
    if (
      !current ||
      current.id !== goal.id ||
      current.projectId !== goal.projectId ||
      !current.contractHash ||
      current.contractHash !== goal.contractHash ||
      current.currentRunId ||
      ['unknown', 'exhausted'].includes(current.creditState?.status || '') ||
      current.status !== (phase === 'review' ? 'reviewing' : 'active') ||
      (phase === 'review' && current.supervision?.status !== 'pending')
    )
      return;
    return current;
  }
  private claimId(owner: string, ticket: GoalCoordinationTicket) {
    return digest([owner, ticket.goalId, ticket.contractHash, ticket.phase, ticket.materialKey]);
  }
  /** Read-only authenticated status is checked even when no model ticket exists. */
  async probeExternal(
    owner: string,
    goal: AgentGoal,
    phase: Phase,
    load: (signal: AbortSignal) => Promise<readonly ExternalTask[]>,
    force = false,
  ): Promise<GoalDependencyStatus> {
    const invalid: GoalDependencyStatus = {
      valid: false,
      fresh: false,
      pending: [],
      uncertain: false,
    };
    if (!this.current(owner, goal, phase) || this.controller.signal.aborted) return invalid;
    const key = digest([owner, goal.id, goal.contractHash]);
    const at = (this.options.clock || Date.now)();
    let cached = this.dependencies.get(key);
    let fresh = false;
    let pending: ExternalTask[];
    if (cached?.promise) {
      fresh = true;
      pending = await cached.promise;
    } else if (
      !force &&
      cached?.value &&
      at - cached.at < (this.options.dependencyProbeMs ?? 5000)
    ) {
      pending = cached.value;
    } else {
      fresh = true;
      cached = { at };
      const entry = cached;
      entry.promise = load(this.controller.signal)
        .then((rows) => {
          entry.value = rows.map(({ id, status }) => ({ id, status }));
          entry.at = (this.options.clock || Date.now)();
          return entry.value;
        })
        .finally(() => {
          entry.promise = undefined;
        });
      this.dependencies.set(key, entry);
      pending = await entry.promise;
    }
    if (!this.current(owner, goal, phase) || this.controller.signal.aborted) return invalid;
    const settled = pending.filter((job) => ['completed', 'failed'].includes(job.status));
    pending = pending.filter((job) => !['completed', 'failed'].includes(job.status));
    return {
      valid: true,
      fresh,
      pending,
      uncertain: pending.some((job) => ['unknown', 'interrupted'].includes(job.status)),
      ...(settled.length ? { settled } : {}),
    };
  }
  private async source(owner: string, goal: AgentGoal, hint: string) {
    const key = digest([owner, goal.id, goal.contractHash]);
    const at = (this.options.clock || Date.now)();
    const cached = this.probes.get(key);
    // Main tool checkpoints invalidate this hint immediately. Periodic real
    // fingerprints also discover external edits without hashing large assets
    // on every scheduler tick. The execution observer will rehash before work.
    if (cached?.promise && cached.hint === hint) return cached.promise;
    if (
      cached?.sha256 &&
      cached.hint === hint &&
      at - cached.at < (this.options.sourceProbeMs ?? 10000)
    )
      return cached.sha256;
    const probe = { hint, at } as NonNullable<typeof cached>;
    probe.promise = (async () => {
      const project = await this.options.projects.requireAccess(goal.projectId, owner);
      for (let attempt = 0; ; attempt++) {
        try {
          const result = await this.options.executor.file<{ sha256: string }>(
            project.root,
            false,
            'fingerprint_project',
            {},
            this.controller.signal,
          );
          if (!/^[a-f0-9]{64}$/.test(result.sha256)) throw Error('Invalid project fingerprint');
          probe.sha256 = result.sha256;
          return result.sha256;
        } catch (error) {
          if (
            this.controller.signal.aborted ||
            attempt >= 2 ||
            !/采集.*变化|采集.*修改|文件.*变化|工程.*修改/.test(String(error))
          )
            throw error;
        }
      }
    })().finally(() => {
      probe.promise = undefined;
    });
    this.probes.set(key, probe);
    return probe.promise;
  }
  async inspect(
    owner: string,
    goal: AgentGoal,
    phase: Phase,
    options: { pendingExternal?: boolean; settledExternal?: readonly ExternalTask[] } = {},
  ): Promise<GoalCoordinationTicket> {
    const ticket: GoalCoordinationTicket = {
      goalId: goal.id,
      sessionId: goal.sessionId,
      projectId: goal.projectId,
      contractHash: goal.contractHash || '',
      phase,
      limited: false,
      canProceed: false,
      reason: 'state-changed',
    };
    const current = this.current(owner, goal, phase);
    if (!current || this.controller.signal.aborted) return ticket;
    const loopReviewKey =
      phase === 'review' ? this.options.loopReviewKey?.(owner, current) : undefined;
    const runs = new Set(
      this.options.store
        .list<Run>('run', owner)
        .filter(
          (r) =>
            r.goalId === goal.id &&
            r.sessionId === goal.sessionId &&
            r.projectId === goal.projectId,
        )
        .map((r) => r.id),
    );
    const tasks = this.options.store
      .list<SubAgentTask>('subagent-task', owner)
      .filter(
        (task) =>
          task.sessionId === goal.sessionId &&
          task.projectId === goal.projectId &&
          runs.has(task.parentRunId) &&
          (!task.goalBinding ||
            (task.goalBinding.goalId === goal.id &&
              task.goalBinding.contractHash === goal.contractHash)),
      );
    ticket.limited =
      !!loopReviewKey ||
      options.pendingExternal === true ||
      tasks.some((t) => ['queued', 'running'].includes(t.status));
    if (!ticket.limited) return { ...ticket, canProceed: true, reason: 'independent-work' };
    const handoffs = tasks
      .filter((t) => !['queued', 'running'].includes(t.status))
      .map((t) => ({
        id: t.id,
        status: t.status,
        branch: t.branchSha256,
        changes: [...t.changes].sort((a, b) => a.path.localeCompare(b.path)),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    // No child prose, turn counts, log timestamps, random tool IDs, repeated
    // polling or plan renames can mint a scheduling ticket.
    const media = new Map<string, { id: string; status: string; assetId?: string }>();
    const mediaEvents = this.options.store.db
      .prepare(
        "SELECT data FROM records WHERE kind='event' AND owner=? AND json_extract(data,'$.type')='generation.progress' ORDER BY rowid",
      )
      .all(owner) as { data: string }[];
    for (const row of mediaEvents) {
      const event = JSON.parse(row.data) as RunEvent;
      if (!runs.has(event.runId) || event.type !== 'generation.progress') continue;
      const outer = event.data;
      if (outer.taskId && !tasks.some((t) => t.id === outer.taskId)) continue;
      const value = (outer.taskId ? outer.data : outer) as Record<string, unknown> | undefined;
      if (
        value &&
        typeof value.jobId === 'string' &&
        typeof value.status === 'string' &&
        ['completed', 'failed', 'unknown', 'interrupted'].includes(value.status)
      )
        media.set(value.jobId, {
          id: value.jobId,
          status: value.status,
          ...(typeof value.assetId === 'string' ? { assetId: value.assetId } : {}),
        });
    }
    const recoveryKey = this.options.recoveryKey?.(owner, current);
    const handoffKey = this.options.handoffKey?.(owner, current);
    const assessmentKey = this.options.assessmentKey?.(owner, current);
    const assetRemediationKey = this.options.assetRemediationKey?.(owner, current);
    const evidence = {
      // A real host upgrade can repair a capability even when the game and a
      // quarantined external job have not changed. Wake once for revalidation;
      // it grants neither acceptance nor replay of an unknown paid operation.
      ...(this.hostRuntimeVersion ? { hostRuntimeVersion: this.hostRuntimeVersion } : {}),
      ...(recoveryKey ? { recoveryKey } : {}),
      ...(handoffKey ? { handoffKey } : {}),
      ...(assessmentKey ? { assessmentKey } : {}),
      ...(assetRemediationKey ? { assetRemediationKey } : {}),
      ...((options.settledExternal?.length || 0) > 0
        ? {
            external: options
              .settledExternal!.filter((task) => ['completed', 'failed'].includes(task.status))
              .map(({ id, status }) => ({ id, status }))
              .sort((a, b) => a.id.localeCompare(b.id) || a.status.localeCompare(b.status)),
          }
        : {}),
      handoffs,
      media: [...media.values()].sort((a, b) => a.id.localeCompare(b.id)),
      // These are host-validated coverage/actual execution, not model reports.
      readCoverage: (current.runtime?.readCoverage || [])
        .map(({ path, fileSha256, totalChars, ranges }) => ({
          path,
          fileSha256,
          totalChars,
          ranges,
        }))
        .sort((a, b) => `${a.path}:${a.fileSha256}`.localeCompare(`${b.path}:${b.fileSha256}`)),
      execution: [...new Set(current.runtime?.executionResults || [])].sort(),
      // A new receipt remains valid for acceptance. Only a newly verified
      // outcome can wake Main, even after the rolling receipt window rotates.
      ...(current.runtime?.verifiedExecutionResults?.length
        ? { verifiedExecutions: [...current.runtime.verifiedExecutionResults].sort() } : {}),
      verified: (current.runtime?.verifiedEvidence || [])
        .filter(item => !item.executionKey)
        .sort((a, b) => `${a.kind}:${a.ref}:${a.sha256}`.localeCompare(`${b.kind}:${b.ref}:${b.sha256}`)),
    };
    ticket.sourceSha256 = await this.source(
      owner,
      current,
      digest([current.runtime?.sourceVersion, evidence]),
    );
    const latest = this.current(owner, goal, phase);
    if (!latest || this.controller.signal.aborted) return ticket;
    // A proved Main stop earns one review. New dependencies or a host upgrade
    // must not repeat that same boundary after its dispatch was claimed.
    ticket.loopReviewKey = loopReviewKey;
    ticket.materialKey = loopReviewKey
      ? digest(['stopped-loop-review-v1', loopReviewKey])
      : digest({ source: ticket.sourceSha256, ...evidence });
    ticket.recoveryKey = evidence.recoveryKey;
    ticket.handoffKey = evidence.handoffKey;
    ticket.assessmentKey = evidence.assessmentKey;
    ticket.assetRemediationKey = evidence.assetRemediationKey;
    ticket.hostRuntimeVersion = this.hostRuntimeVersion;
    ticket.canProceed = !this.options.store.get(kind, this.claimId(owner, ticket), owner);
    ticket.reason = !ticket.canProceed
      ? 'waiting-for-evidence'
      : loopReviewKey
        ? 'stopped-loop-review'
        : 'new-evidence';
    if (ticket.canProceed) return ticket;
    if (phase === 'review') {
      if (loopReviewKey) return ticket;
      const repairReviewKey = this.options.repairReviewKey?.(owner, latest, ticket.sourceSha256);
      const executionReviewKey = repairReviewKey ? undefined :
        this.options.executionReviewKey?.(owner, latest, ticket.sourceSha256);
      if (!repairReviewKey && !executionReviewKey) return ticket;
      const repair: GoalCoordinationTicket = {
        ...ticket,
        ...(repairReviewKey ? { repairReviewKey } : { executionReviewKey }),
        materialKey: repairReviewKey
          ? digest(['runtime-repair-review-v1', repairReviewKey])
          : digest(['execution-transition-review-v1', executionReviewKey]),
        canProceed: true,
        reason: repairReviewKey ? 'runtime-repair-review' : 'execution-transition-review',
      };
      return this.options.store.get(kind, this.claimId(owner, repair), owner) ? ticket : repair;
    }
    const strategyReviewId = this.options.strategyReview?.(owner, latest, ticket.sourceSha256);
    if (!strategyReviewId) return ticket;
    // Bind to the current proposal, but deduplicate by material state so that
    // rephrasing the review cannot create another window.
    const correction: GoalCoordinationTicket = {
      ...ticket,
      materialKey: digest(['review-strategy-v1', ticket.materialKey]),
      strategyReviewId,
      canProceed: true,
      reason: 'review-strategy',
    };
    const executionReviewKey = this.options.executionReviewKey?.(owner, latest, ticket.sourceSha256);
    if (executionReviewKey && this.executionReviewClaimed(owner, ticket, executionReviewKey)) {
      const execution: GoalCoordinationTicket = {
        ...correction,
        executionReviewKey,
        materialKey: digest(['execution-transition-main-v1', executionReviewKey]),
        reason: 'execution-transition-main',
      };
      if (!this.options.store.get(kind, this.claimId(owner, execution), owner)) return execution;
      return ticket;
    }
    if (!this.options.store.get(kind, this.claimId(owner, correction), owner)) return correction;
    return ticket;
  }
  private executionReviewClaimed(owner: string, ticket: GoalCoordinationTicket, key: string) {
    return !!this.options.store.get(kind, this.claimId(owner, {
      ...ticket, phase: 'review', materialKey: digest(['execution-transition-review-v1', key]),
    }), owner);
  }
  /** Claim before starting a model call. A crash/unknown launch never replays the claim. */
  claim(owner: string, ticket: GoalCoordinationTicket) {
    if (!ticket.canProceed || this.controller.signal.aborted) return false;
    this.options.store.db.exec('BEGIN IMMEDIATE');
    try {
      const goal = this.options.store.get<AgentGoal>('agent-goal', ticket.goalId, owner);
      let accepted =
        !!goal &&
        goal.sessionId === ticket.sessionId &&
        goal.projectId === ticket.projectId &&
        !!this.current(owner, { ...goal, contractHash: ticket.contractHash }, ticket.phase);
      if (accepted && ticket.limited && ticket.hostRuntimeVersion !== this.hostRuntimeVersion)
        accepted = false;
      if (
        accepted &&
        ticket.limited &&
        ticket.recoveryKey !== this.options.recoveryKey?.(owner, goal!)
      )
        accepted = false;
      if (
        accepted &&
        ticket.limited &&
        ticket.handoffKey !== this.options.handoffKey?.(owner, goal!)
      )
        accepted = false;
      if (
        accepted &&
        ticket.limited &&
        ticket.assessmentKey !== this.options.assessmentKey?.(owner, goal!)
      )
        accepted = false;
      if (accepted && ticket.limited) {
        if (ticket.assetRemediationKey !== this.options.assetRemediationKey?.(owner, goal!))
          accepted = false;
      }
      if (accepted && ticket.strategyReviewId) {
        accepted =
          ticket.phase === 'main' &&
          !!ticket.sourceSha256 &&
          this.options.strategyReview?.(owner, goal!, ticket.sourceSha256) ===
            ticket.strategyReviewId;
      }
      if (accepted && ticket.phase === 'review')
        accepted = ticket.loopReviewKey === this.options.loopReviewKey?.(owner, goal!);
      if (accepted && (ticket.repairReviewKey || ticket.reason === 'runtime-repair-review'))
        accepted =
          ticket.phase === 'review' &&
          ticket.limited &&
          !ticket.loopReviewKey &&
          !!ticket.repairReviewKey &&
          !!ticket.sourceSha256 &&
          ticket.materialKey === digest(['runtime-repair-review-v1', ticket.repairReviewKey]) &&
          this.options.repairReviewKey?.(owner, goal!, ticket.sourceSha256) === ticket.repairReviewKey;
      if (accepted && (ticket.executionReviewKey || ticket.reason.startsWith('execution-transition-')))
        accepted =
          ticket.limited && !ticket.loopReviewKey && !ticket.repairReviewKey &&
          !!ticket.executionReviewKey && !!ticket.sourceSha256 &&
          ticket.materialKey === digest([`execution-transition-${ticket.phase}-v1`, ticket.executionReviewKey]) &&
          this.options.executionReviewKey?.(owner, goal!, ticket.sourceSha256) === ticket.executionReviewKey &&
          (ticket.phase === 'review' ||
            (!!ticket.strategyReviewId && this.executionReviewClaimed(owner, ticket, ticket.executionReviewKey)));
      if (accepted && ticket.limited) {
        const id = this.claimId(owner, ticket);
        accepted = !!ticket.materialKey && !this.options.store.get(kind, id, owner);
        if (accepted)
          this.options.store.put(kind, owner, {
            id,
            goalId: ticket.goalId,
            sessionId: ticket.sessionId,
            projectId: ticket.projectId,
            contractHash: ticket.contractHash,
            phase: ticket.phase,
            materialKey: ticket.materialKey,
            sourceSha256: ticket.sourceSha256,
            recoveryKey: ticket.recoveryKey,
            handoffKey: ticket.handoffKey,
            assessmentKey: ticket.assessmentKey,
            assetRemediationKey: ticket.assetRemediationKey,
            hostRuntimeVersion: ticket.hostRuntimeVersion,
            strategyReviewId: ticket.strategyReviewId,
            loopReviewKey: ticket.loopReviewKey,
            repairReviewKey: ticket.repairReviewKey,
            executionReviewKey: ticket.executionReviewKey,
            claimedAt: new Date((this.options.clock || Date.now)()).toISOString(),
          });
      }
      this.options.store.db.exec('COMMIT');
      return accepted;
    } catch (error) {
      this.options.store.db.exec('ROLLBACK');
      throw error;
    }
  }
  async close() {
    this.controller.abort();
    await Promise.allSettled([
      ...[...this.probes.values()].flatMap((p) => (p.promise ? [p.promise] : [])),
      ...[...this.dependencies.values()].flatMap((p) => (p.promise ? [p.promise] : [])),
    ]);
    this.probes.clear();
    this.dependencies.clear();
  }
}
