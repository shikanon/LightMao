import { shellMutationNames } from '../../packages/shared/shell-tools.ts';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal } from '../../packages/shared/types.ts';
import { isPerceptionPreparation, type PerceptionToolScope } from './perception-effect-boundary.ts';

export const GOAL_FAILURE_RECOVERY_KIND = 'goal-failure-recovery';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const id = z
  .string()
  .min(1)
  .max(240)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const time = z.iso.datetime({ offset: true });
const failureKind = z.enum([
  'network',
  'host_restart',
  'environment_drift',
  'model_protocol',
  'local_context',
  'unknown_operation',
  'run_failure',
  'permission_denied',
  'credit_exhausted',
  'integrity_violation',
  'confirmed_loop',
]);
const quarantineSchema = z
  .object({
    id,
    kind: z.enum(['generation', 'perception', 'tool', 'review', 'playtest', 'child', 'external']),
    toolNames: z.array(id).min(1).max(64),
    paths: z.array(id).max(64).optional(),
    requestId: id.optional(),
    intentKey: id.optional(),
    receiptRef: id.optional(),
    status: z.enum(['pending', 'unknown']),
  })
  .strict();
const inputSchema = z
  .object({
    kind: failureKind,
    evidenceRefs: z.array(id).max(64).optional(),
    quarantines: z.array(quarantineSchema).max(256).optional(),
  })
  .strict();
export type GoalFailureInput = z.infer<typeof inputSchema>;
export type GoalOperationQuarantine = z.infer<typeof quarantineSchema>;
const snapshotSchema = z
  .object({
    version: z.literal(1),
    goalId: id,
    projectId: id,
    sessionId: id,
    contractHash: sha,
    sourceRunId: id,
    observedAt: time,
    sourceVersion: sha,
    environmentVersion: sha,
    connectivity: z.enum(['available', 'unavailable', 'unknown']),
    permissions: z.enum(['authorized', 'denied', 'pending', 'unknown']),
    canonicalVerified: z.boolean(),
    citationsVerified: z.boolean(),
    creditStatus: z.enum(['available', 'unknown', 'exhausted']).optional(),
    quarantines: z.array(quarantineSchema).max(256),
    resolvedOperations: z
      .array(
        z
          .object({
            id,
            status: z.enum(['completed', 'failed', 'not_started']),
            receiptRef: id,
            receiptSha256: sha,
            requestId: id.optional(),
          })
          .strict(),
      )
      .max(256)
      .optional(),
    observationRefs: z.array(id).max(64).optional(),
  })
  .strict();
export type GoalRecoveryHostSnapshot = z.infer<typeof snapshotSchema>;
const attestations = new WeakMap<object, string>();
/** Host-only factory, after authenticated GET/actual fingerprint verification.
 * This is not a model tool and does not infer permissions or available credit. */
export function attestGoalRecoveryHostSnapshot(raw: GoalRecoveryHostSnapshot) {
  const value = snapshotSchema.parse(raw);
  if (new Set(value.quarantines.map((q) => q.id)).size !== value.quarantines.length)
    throw Error('重复的恢复隔离操作');
  attestations.set(value, hash(value));
  return value;
}
export function assertGoalRecoveryHostSnapshot(value: GoalRecoveryHostSnapshot) {
  if (!attestations.has(value) || attestations.get(value) !== hash(value))
    throw Object.assign(Error('恢复只能使用新鲜宿主核对，不采信模型文字或序列化副本'), {
      statusCode: 409,
    });
  return snapshotSchema.parse(value);
}
export const failureRecoveryBackoffMs = (attempts: number) =>
  Math.min(300000, 1000 * 2 ** Math.min(20, Math.max(0, attempts - 1)));
const stateSchema = z
  .object({
    incidentId: sha,
    sourceRunId: id,
    failure: inputSchema,
    status: z.enum(['waiting', 'claimed', 'active', 'settled', 'held', 'cancelled']),
    attempts: z.number().int().nonnegative(),
    nextCheckAt: time.optional(),
    claimId: sha.optional(),
    claimUntil: time.optional(),
    quarantines: z.array(quarantineSchema).max(256),
    sourceVersion: sha.optional(),
    environmentVersion: sha.optional(),
    requiredPlanAfterRevision: z.number().int().nonnegative().optional(),
    causalRecoveryKey: sha.optional(),
    snapshotHash: sha.optional(),
    progressAnchor: id.optional(),
    holdKind: z.enum(['integrity_violation', 'confirmed_loop']).optional(),
    inheritedFrom: z.object({ eventId: sha, sha256: sha, contractHash: sha }).strict().optional(),
    reason: z.string().max(500),
  })
  .strict();
export type GoalFailureRecoveryState = z.infer<typeof stateSchema>;
const eventSchema = z
  .object({
    id: sha,
    version: z.literal(1),
    ownerId: id,
    goalId: id,
    projectId: id,
    sessionId: id,
    contractHash: sha,
    sequence: z.number().int().positive(),
    previousHash: sha.optional(),
    at: time,
    event: z.enum(['incident', 'claimed', 'deferred', 'activated', 'settled', 'cancelled']),
    state: stateSchema,
    observation: snapshotSchema.optional(),
    checkFailure: inputSchema.optional(),
    sha256: sha,
  })
  .strict();
export type GoalFailureRecoveryRecord = z.infer<typeof eventSchema>;
const dates = (ms: number) => new Date(ms).toISOString();
const clone = <T>(value: T): T => structuredClone(value);
function fail(message: string): never {
  throw Object.assign(Error(message), { statusCode: 409 });
}
const orderedQuarantines = (values: GoalOperationQuarantine[]) =>
  values
    .map((q) => ({
      ...q,
      toolNames: [...q.toolNames].sort(),
      ...(q.paths ? { paths: [...q.paths].sort() } : {}),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
const stableQuarantines = (values: GoalOperationQuarantine[]) =>
  orderedQuarantines(values).map(({ receiptRef: _receipt, ...q }) => q);
export const sameGoalQuarantines = (a: GoalOperationQuarantine[], b: GoalOperationQuarantine[]) =>
  hash(stableQuarantines(a)) === hash(stableQuarantines(b));
export function goalRecoveryIsHardHeld(goal: AgentGoal, state?: GoalFailureRecoveryState) {
  return (
    ['paused', 'completed', 'blocked', 'budget_limited'].includes(goal.status) ||
    ['blocked', 'budget_limited'].includes(goal.runtime?.action || '') ||
    state?.status === 'held' ||
    !!state?.holdKind ||
    ['integrity_violation', 'confirmed_loop'].includes(state?.failure.kind || '')
  );
}
/** Pure owner-scoped reader; safe on a read-only connection. No constructor, DDL or cache writes. */
export function readGoalFailureRecoveryJournal(
  store: Pick<Store, 'get' | 'db'>,
  owner: string,
  goal: AgentGoal,
): GoalFailureRecoveryRecord | undefined {
  const rows = store.db
    .prepare(
      `SELECT data FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.goalId')=? AND json_extract(data,'$.contractHash')=? ORDER BY json_extract(data,'$.sequence')`,
    )
    .all(GOAL_FAILURE_RECOVERY_KIND, owner, goal.id, goal.contractHash!);
  let previous: GoalFailureRecoveryRecord | undefined;
  for (const row of rows) {
    const value = eventSchema.parse(JSON.parse(row.data as string)),
      { sha256, ...body } = value;
    const { id: expectedId, ...identity } = body;
    if (
      hash(body) !== sha256 ||
      expectedId !== hash(identity) ||
      value.ownerId !== owner ||
      value.projectId !== goal.projectId ||
      value.sessionId !== goal.sessionId ||
      value.sequence !== (previous?.sequence || 0) + 1 ||
      value.previousHash !== previous?.sha256
    )
      fail('恢复链归属或完整性校验失败');
    if (value.state.inheritedFrom) {
      const link = value.state.inheritedFrom,
        original = store.get<GoalFailureRecoveryRecord>(
          GOAL_FAILURE_RECOVERY_KIND,
          link.eventId,
          owner,
        );
      if (!original) fail('旧契约隔离来源缺失');
      const verified = eventSchema.parse(original),
        { sha256: originalHash, ...originalBody } = verified,
        { id: originalId, ...originalIdentity } = originalBody;
      if (
        hash(originalBody) !== originalHash ||
        originalId !== hash(originalIdentity) ||
        originalHash !== link.sha256 ||
        verified.contractHash !== link.contractHash ||
        verified.contractHash === goal.contractHash ||
        verified.goalId !== goal.id ||
        verified.ownerId !== owner ||
        verified.projectId !== goal.projectId ||
        verified.sessionId !== goal.sessionId
      )
        fail('旧契约隔离来源归属或完整性失败');
    }
    previous = value;
  }
  return previous;
}

/** Insert-only journal. Workflow owns the transaction that also updates Goal. */
export class GoalFailureRecoveryJournal {
  constructor(
    private store: Store,
    private clock = Date.now,
  ) {
    store.db
      .exec(`CREATE TRIGGER IF NOT EXISTS immutable_goal_failure_recovery_update BEFORE UPDATE ON records WHEN OLD.kind='goal-failure-recovery' BEGIN SELECT RAISE(ABORT,'immutable goal failure recovery'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_goal_failure_recovery_delete BEFORE DELETE ON records WHEN OLD.kind='goal-failure-recovery' BEGIN SELECT RAISE(ABORT,'immutable goal failure recovery'); END;`);
  }
  read(owner: string, goal: AgentGoal): GoalFailureRecoveryRecord | undefined {
    return readGoalFailureRecoveryJournal(this.store, owner, goal);
  }
  append(
    owner: string,
    goal: AgentGoal,
    event: GoalFailureRecoveryRecord['event'],
    state: GoalFailureRecoveryState,
    observation?: GoalRecoveryHostSnapshot,
    checkFailure?: GoalFailureInput,
  ) {
    const previous = this.read(owner, goal),
      clean = stateSchema.parse(state),
      binding = {
        version: 1 as const,
        ownerId: owner,
        goalId: goal.id,
        projectId: goal.projectId,
        sessionId: goal.sessionId,
        contractHash: goal.contractHash!,
        sequence: (previous?.sequence || 0) + 1,
        ...(previous ? { previousHash: previous.sha256 } : {}),
        at: dates(this.clock()),
        event,
        state: clean,
        ...(observation ? { observation: snapshotSchema.parse(observation) } : {}),
        ...(checkFailure ? { checkFailure: inputSchema.parse(checkFailure) } : {}),
      },
      body = { id: hash(binding), ...binding },
      record = { ...body, sha256: hash(body) };
    this.store.put(GOAL_FAILURE_RECOVERY_KIND, owner, record);
    return record;
  }
  enqueue(owner: string, goal: AgentGoal, sourceRunId: string, raw: GoalFailureInput) {
    const failure = inputSchema.parse(raw),
      previous = this.read(owner, goal),
      merged = new Map(previous?.state.quarantines.map((q) => [q.id, q]));
    if (previous?.state.status === 'held' || previous?.state.holdKind)
      fail('真实完整性/循环隔离不能被另一异常覆盖');
    if (new Set(failure.quarantines?.map((q) => q.id)).size !== (failure.quarantines?.length || 0))
      fail('隔离操作ID不能重复');
    for (const q of failure.quarantines || []) {
      const old = merged.get(q.id);
      if (old && !sameGoalQuarantines([{ ...q, status: old.status }], [old]))
        fail('新异常不能改写既有未知操作身份或隔离范围');
      merged.set(q.id, q);
    }
    const quarantines = orderedQuarantines([...merged.values()]);
    if (new Set(quarantines.map((q) => q.id)).size !== quarantines.length)
      fail('隔离操作ID不能重复');
    const incidentId = hash({
      goal: goal.id,
      contract: goal.contractHash,
      run: failure.kind === 'unknown_operation' ? undefined : sourceRunId,
      kind: failure.kind,
      quarantines: stableQuarantines(quarantines),
    });
    if (
      previous?.state.incidentId === incidentId &&
      ['waiting', 'claimed', 'held'].includes(previous.state.status)
    )
      return previous;
    const sourceVersion = goal.runtime?.sourceVersion ?? previous?.state.sourceVersion,
      environmentVersion = goal.runtime?.environmentVersion ?? previous?.state.environmentVersion;
    const attempts =
      previous &&
      previous.state.status !== 'settled' &&
      previous.state.status !== 'cancelled' &&
      previous.state.sourceVersion === sourceVersion &&
      previous.state.environmentVersion === environmentVersion &&
      sameGoalQuarantines(previous.state.quarantines, quarantines) &&
      previous.state.progressAnchor === goal.runtime?.lastProgressCheckpointId
        ? previous.state.attempts
        : 0;
    return this.append(owner, goal, 'incident', {
      incidentId,
      sourceRunId,
      failure,
      status: goalRecoveryIsHardHeld(goal, { failure } as GoalFailureRecoveryState)
        ? 'held'
        : 'waiting',
      attempts,
      ...(goalRecoveryIsHardHeld(goal, { failure } as GoalFailureRecoveryState)
        ? {}
        : { nextCheckAt: dates(this.clock() + failureRecoveryBackoffMs(attempts + 1)) }),
      quarantines,
      sourceVersion,
      environmentVersion,
      progressAnchor: goal.runtime?.lastProgressCheckpointId,
      ...(['integrity_violation', 'confirmed_loop'].includes(failure.kind)
        ? { holdKind: failure.kind as 'integrity_violation' | 'confirmed_loop' }
        : {}),
      ...(previous?.state.inheritedFrom ? { inheritedFrom: previous.state.inheritedFrom } : {}),
      reason: '保留原失败与未知回执；等待独立宿主核对，不重发原请求。',
    });
  }
  /** Amendment carries unknown effects across contract versions in the caller's
   * Goal/contract transaction. A new user constraint never proves an old receipt. */
  inherit(owner: string, goal: AgentGoal, old: GoalFailureRecoveryRecord) {
    const prior = this.read(owner, { ...goal, contractHash: old.contractHash });
    if (
      !prior ||
      prior.id !== old.id ||
      prior.sha256 !== old.sha256 ||
      old.contractHash === goal.contractHash
    )
      fail('不能承接未核验或异域的旧契约隔离');
    if (!prior.state.quarantines.length && !prior.state.holdKind && prior.state.status !== 'held')
      return;
    const stopped = goal.status === 'paused' || prior.state.status === 'cancelled',
      held = goalRecoveryIsHardHeld(goal, prior.state);
    return this.append(owner, goal, 'incident', {
      ...prior.state,
      incidentId: hash({ previous: prior.sha256, contract: goal.contractHash }),
      failure: {
        kind: 'environment_drift',
        evidenceRefs: [prior.id],
        quarantines: prior.state.quarantines,
      },
      status: stopped ? 'cancelled' : held ? 'held' : 'waiting',
      nextCheckAt:
        stopped || held
          ? undefined
          : dates(this.clock() + failureRecoveryBackoffMs(prior.state.attempts + 1)),
      claimId: undefined,
      claimUntil: undefined,
      snapshotHash: undefined,
      causalRecoveryKey: undefined,
      requiredPlanAfterRevision: undefined,
      inheritedFrom: { eventId: prior.id, sha256: prior.sha256, contractHash: prior.contractHash },
      reason: '用户契约已更新；承接旧未知操作及原事件，不推断原请求结束，须按新契约核对环境。',
    });
  }
  claim(owner: string, goal: AgentGoal, eventId: string) {
    const current = this.read(owner, goal) || fail('没有待核对的恢复记录'),
      now = this.clock();
    if (current.id !== eventId || goalRecoveryIsHardHeld(goal, current.state))
      fail('恢复状态已变化或受保护');
    const available =
      current.state.status === 'claimed'
        ? !!current.state.claimUntil && Date.parse(current.state.claimUntil) <= now
        : ['waiting', 'active'].includes(current.state.status) &&
          !!current.state.nextCheckAt &&
          Date.parse(current.state.nextCheckAt) <= now;
    if (!available) fail('恢复仍在退避或被其它宿主核对');
    return this.append(owner, goal, 'claimed', {
      ...current.state,
      status: 'claimed',
      attempts: current.state.attempts + 1,
      claimId: hash({ event: current.id, attempt: current.state.attempts + 1 }),
      claimUntil: dates(now + 120000),
      nextCheckAt: undefined,
      reason: '仅领取新鲜只读核对；领取本身不授权LLM或重放。',
    });
  }
  defer(
    owner: string,
    goal: AgentGoal,
    claimId: string,
    raw: Pick<GoalFailureInput, 'kind' | 'evidenceRefs'>,
  ) {
    const input = inputSchema.parse(raw),
      current = this.read(owner, goal) || fail('恢复领取不存在');
    if (
      current.state.status !== 'claimed' ||
      current.state.claimId !== claimId ||
      goalRecoveryIsHardHeld(goal, current.state)
    )
      fail('恢复领取已变化或用户已停止');
    const held = ['integrity_violation', 'confirmed_loop'].includes(input.kind);
    return this.append(
      owner,
      goal,
      'deferred',
      {
        ...current.state,
        ...(held ? { holdKind: input.kind as 'integrity_violation' | 'confirmed_loop' } : {}),
        status: held ? 'held' : 'waiting',
        claimUntil: undefined,
        nextCheckAt: held
          ? undefined
          : dates(this.clock() + failureRecoveryBackoffMs(current.state.attempts)),
        reason: held
          ? '真实完整性/循环保护拒绝自动执行。'
          : '新鲜宿主核对未完成；保留真实失败，退避GET，不发LLM或旧副作用。',
      },
      undefined,
      input,
    );
  }
  reconcile(
    owner: string,
    goal: AgentGoal,
    claimId: string,
    snapshot: GoalRecoveryHostSnapshot,
    planRevision: number,
    options: { permissionPending?: boolean } = {},
  ) {
    const host = assertGoalRecoveryHostSnapshot(snapshot),
      current = this.read(owner, goal) || fail('恢复记录不存在');
    if (
      current.state.claimId === claimId &&
      current.state.status === 'active' &&
      current.state.snapshotHash === hash(host)
    )
      return { record: current, ready: true, repeated: true };
    if (
      current.state.status !== 'claimed' ||
      current.state.claimId !== claimId ||
      goalRecoveryIsHardHeld(goal, current.state)
    )
      fail('恢复领取已过期或受保护');
    if (
      host.goalId !== goal.id ||
      host.projectId !== goal.projectId ||
      host.sessionId !== goal.sessionId ||
      host.contractHash !== goal.contractHash ||
      host.sourceRunId !== current.state.sourceRunId ||
      Date.parse(host.observedAt) < Date.parse(current.at) ||
      Date.parse(host.observedAt) > this.clock() + 5000 ||
      this.clock() - Date.parse(host.observedAt) > 120000
    )
      fail('恢复宿主快照scope或新鲜性无法核对');
    const unverified = !host.canonicalVerified || !host.citationsVerified;
    const credit = goal.creditState?.status,
      unavailable =
        unverified ||
        options.permissionPending ||
        host.connectivity !== 'available' ||
        host.permissions !== 'authorized' ||
        ['unknown', 'exhausted'].includes(credit || '') ||
        ['unknown', 'exhausted'].includes(host.creditStatus || '') ||
        (current.state.failure.kind === 'credit_exhausted' && credit !== 'available');
    if (unavailable)
      return {
        record: this.append(
          owner,
          goal,
          'deferred',
          {
            ...current.state,
            status: 'waiting',
            claimUntil: undefined,
            nextCheckAt: dates(this.clock() + failureRecoveryBackoffMs(current.state.attempts)),
            snapshotHash: hash(host),
            reason: unverified
              ? '契约/来源尚未完成核对，只能退避查询；明确损坏须单独记录integrity_violation。'
              : '网络、真实权限或积分尚未核对；只退避查询，不重复LLM或原操作。',
          },
          host,
        ),
        ready: false,
        repeated: false,
      };
    for (const old of current.state.quarantines) {
      const same = host.quarantines.find((q) => q.id === old.id);
      if (same) {
        if (
          hash(stableQuarantines([{ ...same, status: old.status }])) !==
          hash(stableQuarantines([old]))
        )
          fail('同一未知操作不能通过换范围/请求ID解除隔离');
      } else {
        const proof = host.resolvedOperations?.find((p) => p.id === old.id);
        if (!proof || (old.requestId && proof.requestId !== old.requestId))
          fail('缺少原隔离操作的受信终态回执，不能省略或猜测已完成');
      }
    }
    const changed =
      (!current.state.causalRecoveryKey &&
        ['host_restart', 'environment_drift'].includes(current.state.failure.kind)) ||
      (goal.runtime?.sourceVersion ?? current.state.sourceVersion) !== host.sourceVersion ||
      (goal.runtime?.environmentVersion ?? current.state.environmentVersion) !==
        host.environmentVersion;
    const newVersion =
      (current.state.sourceVersion !== undefined &&
        current.state.sourceVersion !== host.sourceVersion) ||
      (current.state.environmentVersion !== undefined &&
        current.state.environmentVersion !== host.environmentVersion);
    const attempts = newVersion ? 0 : current.state.attempts;
    const quarantines = orderedQuarantines(host.quarantines),
      causalRecoveryKey = hash({
        goalId: goal.id,
        contractHash: goal.contractHash,
        source: host.sourceVersion,
        environment: host.environmentVersion,
        permissions: host.permissions,
        connectivity: host.connectivity,
        quarantines: stableQuarantines(quarantines),
      });
    return {
      record: this.append(
        owner,
        goal,
        'activated',
        {
          ...current.state,
          status: 'active',
          attempts,
          claimUntil: undefined,
          quarantines,
          sourceVersion: host.sourceVersion,
          environmentVersion: host.environmentVersion,
          requiredPlanAfterRevision: changed
            ? planRevision
            : current.state.requiredPlanAfterRevision,
          causalRecoveryKey,
          snapshotHash: hash(host),
          nextCheckAt: quarantines.length
            ? dates(this.clock() + failureRecoveryBackoffMs(attempts))
            : undefined,
          reason: '新鲜宿主事实已核对；启动新的独立Main工作，未重放或改写旧失败。',
        },
        host,
      ),
      ready: true,
      repeated: false,
      rebase: changed,
    };
  }
  cancel(owner: string, goal: AgentGoal) {
    const old = this.read(owner, goal);
    if (!old || old.state.status === 'cancelled') return old;
    return this.append(owner, goal, 'cancelled', {
      ...old.state,
      status: 'cancelled',
      nextCheckAt: undefined,
      claimUntil: undefined,
      reason: '用户停止/暂停优先；不会因退避、重启或晚到结果重新激活。',
    });
  }
  settleWork(owner: string, goal: AgentGoal, sourceRunId?: string) {
    const old = this.read(owner, goal);
    if (!old || old.state.status !== 'active') return old;
    if (old.state.quarantines.length)
      return this.append(owner, goal, 'deferred', {
        ...old.state,
        sourceRunId: sourceRunId || goal.currentRunId || goal.lastRunId || old.state.sourceRunId,
        status: 'waiting',
        attempts: 0,
        progressAnchor: goal.runtime?.lastProgressCheckpointId,
        sourceVersion: goal.runtime?.sourceVersion ?? old.state.sourceVersion,
        environmentVersion: goal.runtime?.environmentVersion ?? old.state.environmentVersion,
        nextCheckAt: dates(this.clock()),
        claimId: undefined,
        claimUntil: undefined,
        snapshotHash: undefined,
        reason:
          '本轮Main已正常交接；未决支线仍保留。下一Main前须重新核验当前完整前缀并封新上下文，不能沿用首轮恢复快照。',
      });
    return this.append(owner, goal, 'settled', {
      ...old.state,
      attempts: 0,
      status: 'settled',
      nextCheckAt: undefined,
      reason: '新的Main工作已正常交接；恢复调度收尾，不代表目标或质量验收完成。',
    });
  }
}
const readonlyTools = new Set([
  'process_read',
  'process_list',
  'read_file',
  'search_project',
  'inspect_module_links',
  'list_files',
  'inspect_project',
  'asset_inventory',
  'read_tool_result',
  'get_media_job',
  'wait_media_job',
  'get_perception_result',
  'read_playtest_log',
  'read_game_version',
  'list_game_previews',
  'read_subagent_log',
  'read_subagent_memory',
  'read_subagent_changes',
  'list_references',
  'read_skill_resource', 'search_capabilities',
]);
export type GoalRecoveryOperation = {
  name: string;
  args?: Record<string, unknown>;
  requestId?: string;
  intentKey?: string;
  affectedPaths?: string[];
  /** Host-owned execute closure; never read from model arguments. It permits
   * local preparation/GET only, with every new POST gated at its real draft. */
  preparedTool?: object;
};
function path(value: string) {
  const v = posix.normalize(value.replaceAll('\\', '/'));
  return v === '..' || v.startsWith('../') || v.startsWith('/')
    ? undefined
    : v.replace(/^\.\//, '');
}
export function goalFailureOperationPolicy(
  state: GoalFailureRecoveryState | undefined,
  operation: GoalRecoveryOperation,
  caller?: PerceptionToolScope,
) {
  if (!state?.quarantines.length || readonlyTools.has(operation.name))
    return { allowed: true as const };
  for (const q of state.quarantines) {
    const args = operation.args || {},
      request = operation.requestId || args.requestId,
      intent = operation.intentKey || args.intentKey;
    const sameRequest = q.requestId && request === q.requestId,
      sameIntent = q.intentKey && intent === q.intentKey;
    // Only exact file tools have an authenticated single-path argument. An
    // arbitrary `path` key in shell/model arguments cannot describe its effects.
    const fileTarget = [
      'write_file',
      'edit_file',
      'import_generated_asset',
      'export_video_clip',
      'import_music',
      'import_reference_frame',
    ].includes(operation.name)
      ? args.path
      : operation.name === 'prepare_game_asset'
        ? args.outputDir
        : undefined;
    const requested = (
      operation.affectedPaths || (typeof fileTarget === 'string' ? [fileTarget] : [])
    ).map(path);
    const overlap = q.paths?.some((p) => {
      const isolated = path(p);
      return (
        !isolated ||
        isolated === '.' ||
        requested.some(
          (r) =>
            !r ||
            r === '.' ||
            r === isolated ||
            r.startsWith(isolated.replace(/\/$/, '') + '/') ||
            isolated.startsWith(r.replace(/\/$/, '') + '/'),
        )
      );
    });
    if (
      !q.toolNames.includes(operation.name) &&
      !sameRequest &&
      !sameIntent &&
      !overlap &&
      !(
        q.paths?.length &&
        [
          ...shellMutationNames,
          'apply_subagent_changes',
          'rollback_shared_changes',
        ].includes(operation.name) &&
        !requested.length
      )
    )
      continue;
    const independent =
      !sameRequest &&
      !sameIntent &&
      q.paths?.length &&
      requested.length &&
      !requested.includes(undefined) &&
      !overlap;
    if (independent) continue;
    if (
      q.kind === 'perception' &&
      !q.paths?.length &&
      !sameRequest &&
      !sameIntent &&
      !overlap &&
      isPerceptionPreparation(operation.preparedTool, operation.name, caller)
    )
      continue;
    return {
      allowed: false as const,
      quarantineId: q.id,
      reason: '该原请求/意图或受影响路径仍未核对，只能回读原回执；其它独立工作可继续。',
    };
  }
  return { allowed: true as const };
}
export function projectFailureRecoveryTools<T extends { name: string }>(
  state: GoalFailureRecoveryState | undefined,
  tools: T[],
  caller?: PerceptionToolScope,
) {
  return tools.filter(
    (tool) =>
      readonlyTools.has(tool.name) ||
      !(state?.quarantines || []).some(
        (q) =>
          q.toolNames.includes(tool.name) &&
          !q.paths?.length &&
          !(q.kind === 'perception' && isPerceptionPreparation(tool, tool.name, caller)),
      ),
  );
}
export function failureRecoveryProjection(
  record: GoalFailureRecoveryRecord | undefined,
  planRevision = 0,
) {
  if (!record) return undefined;
  const state = record.state;
  const value = {
    origin: 'host-verified-failure-recovery-v1',
    readonly: true,
    metadataOnly: true,
    autoReplay: false,
    eventId: record.id,
    incidentId: state.incidentId,
    status: state.status,
    sourceRunId: state.sourceRunId,
    sourceKind: state.sourceRunId === record.goalId ? 'initial-goal' : 'run',
    failureKind: state.failure.kind,
    holdKind: state.holdKind,
    hasContextSummaryBarrier: state.quarantines.some(
      (q) =>
        q.id === 'context-summary-barrier:' + record.sessionId &&
        q.toolNames.includes('__context_summary_original__'),
    ),
    attempts: state.attempts,
    nextCheckAt: state.nextCheckAt,
    causalRecoveryKey: state.causalRecoveryKey,
    inheritedFrom: state.inheritedFrom,
    needsPlanRefresh:
      state.requiredPlanAfterRevision !== undefined &&
      planRevision <= state.requiredPlanAfterRevision,
    quarantines: [] as GoalOperationQuarantine[],
    quarantinesCount: state.quarantines.length,
    omittedQuarantines: state.quarantines.length,
    evidenceRefs: [] as string[],
    evidenceRefsCount: (state.failure.evidenceRefs || []).length,
    omittedEvidenceRefs: (state.failure.evidenceRefs || []).length,
    reason: state.reason,
    instruction:
      '这是只读宿主恢复元数据，不缩小Main原有权限。waiting/claimed只允许宿主GET核对，未核对前不开新模型请求。active后保留原目标，用新的独立上下文推理；禁止重发隔离的原请求/意图或写受影响路径，无关支线按现有权限继续。环境变化先回读与重规划，旧证据不可充当前验收。恢复事实和时钟不算核心进展，重复无进展仍须独立监护换策略。',
  };
  for (const q of state.quarantines) {
    const candidate = {
      ...value,
      quarantines: [...value.quarantines, clone(q)],
      omittedQuarantines: value.omittedQuarantines - 1,
    };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > 8192) break;
    value.quarantines.push(clone(q));
    value.omittedQuarantines--;
  }
  for (const ref of (state.failure.evidenceRefs || []).slice(0, 8)) {
    const candidate = {
      ...value,
      evidenceRefs: [...value.evidenceRefs, ref],
      omittedEvidenceRefs: value.omittedEvidenceRefs - 1,
    };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > 8192) break;
    value.evidenceRefs.push(ref);
    value.omittedEvidenceRefs--;
  }
  return value;
}
