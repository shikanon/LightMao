import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, Run, ToolDetail } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { ReferenceMedia, PerceptionJob } from '../../packages/shared/perception.ts';
import { bindSubagentMemory, SubagentMemoryService } from './subagent-memory.ts';
import { snapshotGameContractReviewEvidence } from './game-contract-review.ts';
import { overlaps } from './resource-leases.ts';
import { subagentExecutionRuns } from './subagent-recovery.ts';
import { subagentInScope } from './subagent-team-scope.ts';
import { gameStageState } from './game-stage-state.ts';
import type { AgentPlan } from '../../packages/shared/types.ts';
import type { GameImplementationWorkEvidence } from './game-implementation-work.ts';
import {
  readConsumedDependencies, type ConsumedDependencies,
} from './subagent-dependency-delivery.ts';
import { assertPreparedGameTask } from './game-dependency-wait.ts';
import { readGoalContractLineage } from './goal-contract-lineage.ts';
import { readGoalTaskConstraintBoundary, type GoalTaskConstraintBoundary } from './goal-task-constraint-boundary.ts';
import { authenticateSubagentRecoveryAssignment } from './subagent-recovery-lineage.ts';
import {
  originalGameFunctionalSliceContract, gameFunctionalSliceRequirements,
} from './game-functional-slice-contract.ts';

export const SUBAGENT_TASK_CONTEXT_KIND = 'subagent-task-context-v1';
export const subagentTaskContextToolName = 'read_subagent_task_context';
const protocol = 'lightmao-subagent-task-context-v1';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const json = (value: unknown): string => JSON.stringify(value) ?? 'null';
const digest = (value: unknown) => sha(json(value));
const bytes = (value: unknown) => Buffer.byteLength(json(value).replaceAll('<', '\\u003c'));
const reject = (message: string): never => {
  throw Object.assign(Error(message), { code: 'SUBAGENT_TASK_CONTEXT_INVALID', statusCode: 409 });
};
interface Binding {
  ownerId: string;
  projectId: string;
  sessionId: string;
  expertTeamId?: SubAgentTask['expertTeamId'];
  taskId: string;
  agentId: string;
  roleSha256: string;
  objectiveSha256: string;
  acceptanceSha256: string;
  writePathsSha256: string;
  sourceSha256: string;
  goalBinding?: SubAgentTask['goalBinding'];
  contractSha256?: string;
  consumedDependencies?: SubAgentTask['consumedDependencies'];
  dependencyPreparation?: SubAgentTask['dependencyPreparation'];
}
interface Field {
  id: string;
  encoding: 'text' | 'json';
  text: string;
  sha256: string;
  provenance: Record<string, unknown>;
}
export interface SubagentTaskContext {
  id: string;
  sha256: string;
  protocol: typeof protocol;
  binding: Binding;
  goalIdentity?: string;
  references: Array<{ id: string; sha256: string }>;
  fields: Field[];
  createdAt: string;
  dataOnly: true;
  grantsPermissions: false;
  grantsAcceptance: false;
}
export interface SubagentTaskContextRead {
  packageRef?: string;
  updateRef?: string;
  field?: string;
  offset?: number;
}
function binding(owner: string, task: SubAgentTask): Binding {
  if (!task.baseSha256) reject('完整任务规格缺少实际源码基线');
  return {
    ownerId: owner, projectId: task.projectId, sessionId: task.sessionId,
    ...(task.expertTeamId !== undefined ? { expertTeamId: task.expertTeamId } : {}),
    taskId: task.id, agentId: task.agentId || task.id,
    roleSha256: digest(task.role), objectiveSha256: sha(task.objective),
    acceptanceSha256: sha(task.acceptance), writePathsSha256: digest(task.writePaths),
    sourceSha256: task.baseSha256!,
    ...(task.goalBinding ? { goalBinding: task.goalBinding } : {}),
    ...(task.sourceBinding ? { contractSha256: task.sourceBinding.contractSha256 } : {}),
    ...(task.consumedDependencies ? { consumedDependencies: task.consumedDependencies } : {}),
    ...(task.dependencyPreparation ? { dependencyPreparation: task.dependencyPreparation } : {}),
  };
}
function goalIdentity(goal: AgentGoal) {
  return digest({ id: goal.id, projectId: goal.projectId, sessionId: goal.sessionId,
    objective: goal.objective, userConstraints: goal.userConstraints || [],
    contractHash: goal.contractHash, contractVersion: goal.contractVersion,
    acceptanceAnchors: goal.acceptanceAnchors || [] });
}
function slice(text: string, offset: number, limit: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length ||
      offset && /[\uDC00-\uDFFF]/u.test(text[offset] || '') &&
        /[\uD800-\uDBFF]/u.test(text[offset - 1] || ''))
    reject('完整任务规格分页范围无效');
  let end = Math.min(text.length, offset + limit);
  if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1] || '')) end--;
  return { text: text.slice(offset, end), offset, nextOffset: end,
    totalChars: text.length, complete: end === text.length };
}
function preview(field: Field, limit: number) {
  if (field.text.length <= limit) return { text: field.text, complete: true };
  const head = slice(field.text, 0, Math.floor(limit / 3));
  let tailStart = field.text.length - Math.floor(limit * 2 / 3);
  if (/[\uDC00-\uDFFF]/u.test(field.text[tailStart] || '')) tailStart++;
  const tail = slice(field.text, tailStart, field.text.length);
  // Explicit ranges, never a truncated JSON represented as a complete object.
  return { complete: false, segments: [head, tail].map(p => ({
    text: p.text, offset: p.offset, end: p.nextOffset,
  })), omittedRange: { offset: head.nextOffset, end: tailStart } };
}

/** Host-owned immutable specification, independent of child semantic memory.
 * A new task gets references to selected old originals, never an actor transfer. */
export class SubagentTaskContexts {
  constructor(private store: Store, private memories: SubagentMemoryService,
    private observe?: (metrics: { packageRef: string; verifiedBytes: number; elapsedMs: number }) => void) {
    store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS immutable_subagent_task_context_update
      BEFORE UPDATE ON records WHEN OLD.kind='subagent-task-context-v1'
      BEGIN SELECT RAISE(ABORT,'immutable subagent task context'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_subagent_task_context_delete
      BEFORE DELETE ON records WHEN OLD.kind='subagent-task-context-v1'
      BEGIN SELECT RAISE(ABORT,'immutable subagent task context'); END;
    `);
  }
  build(owner: string, task: SubAgentTask, input: {
    goal?: AgentGoal;
    parent?: Run;
    contractText?: string;
    consumedDependencies?: ConsumedDependencies;
    signal: AbortSignal;
  }): SubagentTaskContext {
    input.signal.throwIfAborted();
    const bound = binding(owner, task), goal = input.goal;
    const scope = input.parent ?? this.store.get<Run>('run', task.parentRunId, owner) ?? task;
    if (!subagentInScope(this.store, owner, task, scope))
      reject('子任务与主运行协作范围不符');
    if (task.goalBinding && (!goal || goal.id !== task.goalBinding.goalId ||
        goal.contractHash !== task.goalBinding.contractHash ||
        goal.projectId !== task.projectId || goal.sessionId !== task.sessionId))
      reject('完整任务规格的Goal身份已变化');
    const fields: Field[] = [];
    const add = (id: string, value: unknown, provenance: Record<string, unknown>,
      encoding: Field['encoding'] = 'json') => {
      const text = encoding === 'text' ? String(value) : json(value);
      fields.push({ id, text, encoding, sha256: sha(text), provenance });
    };
    add('task', { role: task.role, objective: task.objective, acceptance: task.acceptance,
      writePaths: task.writePaths, dependsOn: task.dependsOn,
      assetHandoffRequirement: task.assetHandoffRequirement,
      deliveryAuthority: 'Main verifies and integrates. Local reports require independent verification.' },
    { kind: 'host-task', taskId: task.id });
    const prepared = task.dependencyPreparation ? assertPreparedGameTask(this.store, owner, task) : undefined;
    if (prepared) add('dependency-preparation', {
      wait: prepared.wait, preparation: prepared.preparation,
      applicability: 'original responsibility retained; actual upstream consumed in this new snapshot',
    }, { kind: 'host-dependency-preparation', ref: prepared.preparation.id,
      sha256: prepared.preparation.sha256, grantsAcceptance: false });
    if (task.dependsOn.length) {
      // Build runs before the starting transaction commits the receipt. Its
      // producer has already checked actual private and Main snapshot bytes.
      const consumed = input.consumedDependencies || readConsumedDependencies(this.store, owner, task);
      if (consumed.id !== task.consumedDependencies?.ref ||
          consumed.sha256 !== task.consumedDependencies?.sha256 ||
          consumed.baselineSha256 !== task.baseSha256)
        reject('任务规格的实际依赖快照回执不符');
      add('consumed-dependencies', consumed, {
        kind: 'host-consumed-dependencies', ref: consumed.id, sha256: consumed.sha256,
        scope: 'authenticated-upstream-delivery-in-actual-private-baseline',
        grantsAcceptance: false,
      });
    }
    // A Goal is the explicitly shared user contract. An ordinary parent
    // request may also contain Main-only facts or instructions; only its
    // scoped child assignment belongs in an ordinary task's specification.
    add('objective', goal ? goal.objective : task.objective,
      { kind: goal ? 'user-goal' : 'host-task', id: goal?.id || task.id }, 'text');
    for (const [n, constraint] of (goal?.userConstraints || []).entries())
      add(`constraint:${n}`, constraint.text,
        { kind: 'user-constraint', goalId: goal!.id, index: n, at: constraint.at,
          sourceMessageId: constraint.sourceMessageId }, 'text');
    add('goal', goal ? {
      id: goal.id, contractHash: goal.contractHash, contractVersion: goal.contractVersion,
      constraintVersion: digest(goal.userConstraints || []),
      acceptanceAnchors: goal.acceptanceAnchors || [],
      evidencePolicy: goal.evidencePolicy, visualMinScore: goal.visualMinScore,
      stage: 'Host phase evidence is read separately. Task status alone cannot verify a milestone.',
    } : { status: 'ordinary-task', acceptance: task.acceptance }, { kind: 'host-goal' });
    if (goal?.evidencePolicy === 'playtest')
      add('stage-at-assignment', gameStageState(goal,
        this.store.get<AgentPlan>('agent-plan', task.sessionId, owner)), {
        kind: 'host-phase-view', checkpointId: goal.runtime?.checkpointId,
        applicability: 'assignment-time-only; refresh requires current host evidence',
      });
    const assignment = task.orchestrationId && this.store.get<{
      evidence?: GameImplementationWorkEvidence;
      goalContractHash?: string;
      sourceSha256?: string;
    }>('game-collaboration-remaining-dispatch', task.orchestrationId, owner);
    if (assignment && assignment.evidence?.protocol === 'game-implementation-work-v1') {
      const evidence = assignment.evidence;
      const { sha256, ...body } = evidence;
      if (digest(body) !== sha256 || evidence.goalId !== goal?.id ||
          evidence.goalContractHash !== task.goalBinding?.contractHash ||
          evidence.sourceSha256 !== (prepared?.wait.originalSourceSha256 ?? task.baseSha256) ||
          evidence.contractSha256 !== task.sourceBinding?.contractSha256)
        reject('结构化实施交接的原计划、源码或合同绑定无效');
      add('implementation-assignment', {
        ...evidence, targets: evidence.targets.filter(target => target.roleId === task.role.id),
        originalReceiptSha256: sha256, scope: 'own-role-targets-only',
      }, { kind: 'host-implementation-assignment', dispatchId: task.orchestrationId,
        originalReceiptSha256: sha256 });
    }
    let contract: Record<string, unknown> | undefined;
    if (task.sourceBinding) {
      if (input.contractText === undefined ||
          sha(input.contractText) !== task.sourceBinding.contractSha256)
        reject('完整任务规格的合同字节与冻结SHA不符');
      try { contract = JSON.parse(input.contractText!); } catch { reject('冻结合同不是完整JSON'); }
      if (!contract || typeof contract !== 'object' || Array.isArray(contract))
        reject('冻结合同不是对象');
      add('contract', input.contractText!, { kind: 'frozen-contract', ...task.sourceBinding }, 'text');
      const slices = originalGameFunctionalSliceContract(this.store, owner, task, input.contractText!);
      if (slices) {
        const requirements = gameFunctionalSliceRequirements(slices, task.writePaths);
        const provenance = { kind: 'original-functional-slice-contract', ref: slices.id,
          sha256: slices.sha256, contractSha256: slices.contractSha256,
          originalSourceSha256: slices.originalSourceSha256,
          applicability: 'original declarations only; integrated runtime checks remain unknown',
          grantsPermissions: false, grantsAcceptance: false };
        add('functional-slices', requirements, provenance);
        const related = new Set(requirements.slices.map(slice => slice.id));
        for (const slice of slices.definitions.slices)
          if (related.has(slice.declaration.id))
            add('functional-slice:' + slice.declaration.id, slice, provenance);
      } else if (contract && Object.hasOwn(contract, 'functionalSlices'))
        add('functional-slices', { status: 'no-original-host-slice-dispatch',
          meaning: 'read the complete frozen contract; legacy or manual work has no synthesized slice receipt',
          wholeGameVerified: false, grantsAcceptance: false }, {
          kind: 'frozen-contract', contractSha256: task.sourceBinding.contractSha256,
        });
    }
    // Only project-supplied definitions. Missing time units/entity identities,
    // producers/consumers/trigger counts/coordinates/resources remain unknown.
    const conventionKeys = ['events', 'time', 'timeline', 'timeUnit', 'units', 'coordinates',
      'coordinateSystem', 'entities', 'resources', 'assets', 'assetSlots', 'interfaces', 'modules'];
    if (contract) add('conventions', {
      version: 'project-contract-conventions-v1', contractSha256: task.sourceBinding?.contractSha256,
      definitions: Object.fromEntries(conventionKeys.filter(key => contract?.[key] !== undefined)
        .map(key => [key, contract![key]])),
      unknownDefinitions: conventionKeys.filter(key => contract?.[key] === undefined),
      status: 'contract-declarations; observed/inferred/unknown remain as originally reported',
      requiredChecks: ['same source clock and explicit units', 'entity and event identity',
        'producer/consumer and payload types', 'trigger count and coordinate basis',
        'grid/fps/pivot and resource versions'],
    }, { kind: 'contract-conventions', contractSha256: task.sourceBinding?.contractSha256 });
    const references = [...new Set(input.parent?.referenceIds || [])].sort().map(id => {
      const ref = this.store.get<ReferenceMedia>('reference-media', id, owner);
      if (!ref || ref.id !== id || ref.projectId !== task.projectId ||
          ref.status !== 'ready' || !/^[a-f0-9]{64}$/u.test(ref.sha256))
        reject('完整任务规格的选定参考不可读或身份已变化');
      return { id, sha256: ref!.sha256 };
    });
    add('references', references, { kind: 'host-selected-references' });

    const history = this.store.list<SubAgentTask>('subagent-task', owner).filter(old =>
      old.id !== task.id && old.projectId === task.projectId && old.sessionId === task.sessionId &&
      !!task.goalBinding && old.goalBinding?.goalId === task.goalBinding.goalId &&
      old.goalBinding.contractHash === task.goalBinding.contractHash &&
      subagentInScope(this.store, owner, old, scope) &&
      (task.dependsOn.includes(old.id) || old.role.id === task.role.id &&
        old.writePaths.some(path => task.writePaths.some(current => overlaps(path, current)))));
    const historicalIndex: unknown[] = [];
    for (const old of history) {
      input.signal.throwIfAborted();
      const applicability = old.sourceBinding?.contractSha256 === task.sourceBinding?.contractSha256
        ? 'same-contract; source changes still require revalidation' : 'different-contract; reported history only';
      if (!old.memory) {
        historicalIndex.push({ taskId: old.id, status: 'memory-unavailable', applicability });
        continue;
      }
      // Authenticate full checkpoint binding/raw transcript using its original
      // actor. A corrupt selected original fails closed, never mints a summary.
      const restored = this.memories.restore(bindSubagentMemory(owner, old, { actorId: old.agentId || old.id }),
        { checkpointId: old.memory.checkpointId, maxChars: 1 }, input.signal);
      if (restored.checkpoint.source.baseSha256 !== old.baseSha256 ||
          restored.checkpoint.source.branchSha256 !== old.memory.sourceSha256 ||
          restored.checkpoint.source.contractSha256 !== old.sourceBinding?.contractSha256)
        reject('相关旧任务记忆的源码或合同身份不符');
      const { hostProgress: _, ...semantic } = restored.state;
      const source = { kind: 'reported-task-history', taskId: old.id, agentId: old.agentId || old.id,
        checkpointId: restored.checkpoint.id, revision: restored.checkpoint.revision,
        source: restored.checkpoint.source, applicability,
        trust: 'reported, not independently accepted', grantsAcceptance: false };
      add(`history:${old.id}`, semantic, source);
      add(`handoff:${old.id}`, {
        trust: source.trust,
        failedMethods: semantic.attempts.filter(a => ['reported_failure', 'no_delivery', 'unknown'].includes(a.outcome)),
        unknowns: semantic.unknowns, next: semantic.next,
        decisions: semantic.facts, notes: semantic.notes,
        originalField: `history:${old.id}`, originalCheckpointId: restored.checkpoint.id,
        applicability, grantsAcceptance: false,
      }, source);
      add(`transcript:${old.id}`, restored.transcriptText, {
        ...source, transcriptRef: restored.checkpoint.transcript.ref,
        transcriptSha256: restored.checkpoint.transcript.sha256,
      }, 'text');
      historicalIndex.push({ ...source, field: `history:${old.id}`, handoffField: `handoff:${old.id}`,
        transcriptField: `transcript:${old.id}` });
    }
    add('history', { items: historicalIndex, selection: 'same Goal and overlapping role scope or explicit dependency',
      unavailableMeaning: 'unknown; no implicit continuation from a matching role name' }, { kind: 'host-history-index' });

    // Read ONLY already observed native GET receipts. The read path never
    // schedules backend jobs, calls a model or enables perception capabilities.
    const observations: unknown[] = [];
    if (goal && contract && input.contractText !== undefined && references.length) {
      const receipts = this.observedPerceptions(owner, task, scope);
      // The existing source/window/manifest validator is authoritative; no new
      // model interpretation or fabricated time/entity mapping is introduced.
      for (const reference of references) {
        const view = snapshotGameContractReviewEvidence({
          owner, token: '', projectId: task.projectId, sessionId: task.sessionId,
          parentRunId: input.parent?.id || task.parentRunId, engine: 'web',
          // This is only the existing media receipt validator. Complete Goal,
          // constraints and acceptance are independently retained above, and
          // must not consume the validator's unrelated review-input limit.
          goal: { ...goal, objective: 'Read-only source receipt validation; complete specification stored separately.',
            userConstraints: [], acceptanceAnchors: [] },
          contract: { path: 'docs/game-contract.json', text: input.contractText,
            sha256: task.sourceBinding!.contractSha256, writeRunId: task.parentRunId },
          selectedReferenceIds: [reference.id],
          references: [{ ownerId: owner, media: this.store.get<ReferenceMedia>('reference-media', reference.id, owner)! }],
          perceptions: receipts.map(receipt => ({ ownerId: owner, job: receipt.job })),
        }, this.store);
        for (const ref of view.references) {
          const groups = [ref.analyses, ref.audioAnalyses || [], ref.videoAnalyses || []];
          for (const analysis of groups.flat()) {
            const receipt = receipts.find(r => r.job.id === analysis.sourceRef.id)!;
            const provenance = { kind: 'original-reference-observation', reference,
              sourceRef: analysis.sourceRef, originalToolRef: receipt.detail.id,
              originalToolSha256: receipt.detail.sha256, jobId: receipt.job.id,
              originalProjectId: receipt.detail.projectId, originalSessionId: receipt.detail.sessionId,
              originalRunId: receipt.detail.runId,
              backendOutputSha256: receipt.job.outputSha256,
              trust: 'observed model receipt; semantics remain reported, unknowns preserved',
              grantsAcceptance: false, grantsGeneration: false };
            const id = `observation:${reference.id}:${analysis.sourceRef.id}`;
            add(id, analysis, provenance);
            observations.push({ field: id, ...provenance });
          }
        }
      }
    }
    add('observations', { items: observations, status: observations.length ? 'existing-receipts' : 'unknown',
      missingMeaning: 'no authenticated original observation available; do not invent events or synchronization' },
    { kind: 'host-observation-index' });
    const body = { protocol: protocol as typeof protocol, binding: bound, ...(goal ? { goalIdentity: goalIdentity(goal) } : {}),
      references, fields, createdAt: new Date().toISOString(),
      dataOnly: true as const, grantsPermissions: false as const, grantsAcceptance: false as const };
    return { ...body, id: digest(body), sha256: digest(body) };
  }
  private observedPerceptions(owner: string, task: SubAgentTask, scope: Run | SubAgentTask) {
    const rows: Array<{ detail: ToolDetail; job: PerceptionJob }> = [];
    const runs = new Set(this.store.list<Run>('run', owner).filter(run =>
      run.projectId === task.projectId && run.sessionId === task.sessionId &&
      run.expertTeamId === scope.expertTeamId && run.goalId === task.goalBinding?.goalId).map(run => run.id));
    const scopes = [{ projectId: task.projectId, sessionId: task.sessionId, runs }];
    for (const old of this.store.list<SubAgentTask>('subagent-task', owner)) {
      if (old.projectId !== task.projectId || old.sessionId !== task.sessionId ||
          !task.goalBinding || old.goalBinding?.goalId !== task.goalBinding.goalId ||
          old.goalBinding.contractHash !== task.goalBinding.contractHash ||
          !subagentInScope(this.store, owner, old, scope)) continue;
      scopes.push({ projectId: old.id, sessionId: old.id,
        runs: subagentExecutionRuns(this.store, owner, old) });
    }
    for (const detail of this.store.list<ToolDetail>('tool-detail', owner)) {
      const scope = scopes.find(scope => scope.projectId === detail.projectId &&
        scope.sessionId === detail.sessionId && scope.runs.has(detail.runId));
      if (detail.name !== 'get_perception_result' || detail.state !== 'completed' || detail.isError ||
          detail.ownerId !== owner || !scope) continue;
      const raw = this.store.get<{ text: string }>('tool-payload', detail.id, owner)?.text;
      if (!raw || sha(raw!) !== detail.sha256) reject('原片观察工具归档损坏');
      let payload: any;
      try { payload = JSON.parse(raw!); } catch { reject('原片观察工具归档无法解析'); }
      if (payload.isError || payload.result?.details?.failed) continue;
      const text = payload.result?.content?.filter((p: any) => p.type === 'text')
        .map((p: any) => p.text).join('\n');
      let job: PerceptionJob;
      try { job = JSON.parse(text); } catch { continue; }
      if (job!.id !== payload.arguments?.jobId || job!.projectId !== task.projectId ||
          job!.sessionId !== scope.sessionId || !scope.runs.has(job!.runId || '') ||
          job!.status !== 'completed' || !['vision', 'audio'].includes(job!.purpose) ||
          !/^[a-f0-9]{64}$/u.test(job!.outputSha256 || '')) continue;
      const previous = rows.find(r => r.job.id === job!.id);
      if (previous && digest(previous.job) !== digest(job!)) reject('同一原片观察存在不同已完成回执');
      if (!previous) rows.push({ detail, job: job! });
    }
    return rows;
  }
  /** Called inside the same host transaction that publishes the new attempt. */
  commit(value: SubagentTaskContext) {
    this.store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING')
      .run(SUBAGENT_TASK_CONTEXT_KIND, value.id, value.binding.ownerId, json(value));
    const saved = this.store.get<SubagentTaskContext>(SUBAGENT_TASK_CONTEXT_KIND, value.id, value.binding.ownerId);
    if (json(saved) !== json(value)) reject('完整任务规格不可变记录冲突');
  }
  load(owner: string, task: SubAgentTask, ref = task.contextPackage?.ref): SubagentTaskContext {
    return this.authenticate(owner, task, ref, false);
  }
  /** Authenticate an immutable assignment against its actual original normative
   * version. Read-only historical evidence; it does not authorize a running
   * worker, a new attempt, compatibility, or present-day acceptance. */
  loadOriginal(owner: string, task: SubAgentTask): SubagentTaskContext {
    return this.authenticate(owner, task, task.contextPackage?.ref, true);
  }
  private authenticate(owner: string, task: SubAgentTask, ref: string | undefined,
    historical: boolean): SubagentTaskContext {
    return SubagentTaskContexts.authenticateRecord(this.store, owner, task, ref, historical, this.observe);
  }
  /** Pure reader; does not construct a service or install records/triggers. */
  static authenticateRecord(store: Pick<Store, 'get' | 'list' | 'db'>, owner: string,
    task: SubAgentTask, ref: string | undefined, historical: boolean,
    observe?: (metrics: { packageRef: string; verifiedBytes: number; elapsedMs: number }) => void): SubagentTaskContext {
    const started = performance.now();
    if ((task.runtimeAttempt?.number ?? 0) > 1 ||
      (store.get<SubAgentTask>('subagent-task', task.id, owner)?.runtimeAttempt?.number ?? 0) > 1)
      task = authenticateSubagentRecoveryAssignment(store, owner, task);
    if (!ref || ref !== task.contextPackage?.ref) reject('规格引用不属于当前子任务');
    const value = store.get<SubagentTaskContext>(SUBAGENT_TASK_CONTEXT_KIND, ref!, owner);
    if (!value || value.id !== ref || value.sha256 !== task.contextPackage?.sha256 ||
        value.protocol !== protocol || !Array.isArray(value.fields))
      reject('完整任务规格缺失或不可读');
    const { id: _, sha256, ...body } = value!;
    if (digest(body) !== sha256 || sha256 !== ref || digest(value!.binding) !== digest(binding(owner, task)) ||
        value!.dataOnly !== true || value!.grantsPermissions !== false || value!.grantsAcceptance !== false ||
        new Set(value!.fields.map(f => f.id)).size !== value!.fields.length ||
        value!.fields.some(f => typeof f.text !== 'string' || sha(f.text) !== f.sha256))
      reject('完整任务规格的字节、版本或任务作用域不符');
    const baseline = store.get<{ snapshot: { sha256: string; files: unknown[] } }>(
      'subagent-base', task.id, owner)?.snapshot;
    if (!baseline || baseline.sha256 !== value!.binding.sourceSha256 ||
        digest(baseline.files) !== baseline.sha256 ||
        task.sourceBinding && task.sourceBinding.sourceSha256 !== baseline.sha256)
      reject('任务冻结源码索引或原始基线SHA已变化');
    if (task.dependsOn.length) {
      const consumed = readConsumedDependencies(store, owner, task);
      const field = value!.fields.find(f => f.id === 'consumed-dependencies');
      if (!field || field.text !== json(consumed))
        reject('任务规格的依赖消费字段与实际原回执不符');
    }
    if (value!.goalIdentity) {
      const current = store.get<AgentGoal>('agent-goal', task.goalBinding!.goalId, owner);
      if (!current) reject('用户目标的原始规范缺失');
      if (!historical && current!.contractHash !== task.goalBinding!.contractHash) {
        if (!readGoalTaskConstraintBoundary(store, owner, task))
          reject('用户目标或完整约束版本已变化，缺少已认证安全边界；不能静默使用旧规格');
        historical = true;
      }
      if (historical) {
        const lineage = readGoalContractLineage(store, owner, {
          goalId: task.goalBinding!.goalId, sessionId: task.sessionId, projectId: task.projectId,
          originalHash: task.goalBinding!.contractHash, currentHash: current!.contractHash!,
        });
        const original = lineage.original;
        const identity = digest({ id: original.goalId, projectId: original.projectId,
          sessionId: original.sessionId, objective: original.objective,
          userConstraints: original.userConstraints, contractHash: original.sha256,
          contractVersion: original.version, acceptanceAnchors: lineage.outline?.anchors ?? [] });
        const normative = JSON.parse(value!.fields.find(f => f.id === 'goal')?.text ?? 'null');
        const constraints = value!.fields.filter(f => f.id.startsWith('constraint:'));
        if (identity !== value!.goalIdentity || !normative ||
            normative.id !== original.goalId || normative.contractHash !== original.sha256 ||
            normative.contractVersion !== original.version ||
            normative.constraintVersion !== digest(original.userConstraints) ||
            normative.evidencePolicy !== original.evidencePolicy ||
            (normative.visualMinScore ?? 70) !== original.visualMinScore ||
            digest(normative.acceptanceAnchors) !== digest(lineage.outline?.anchors ?? []) ||
            value!.fields.find(f => f.id === 'objective')?.text !== original.objective ||
            constraints.length !== original.userConstraints.length ||
            original.userConstraints.some((constraint, index) => {
              const field = value!.fields.find(f => f.id === `constraint:${index}`);
              return !field || field.text !== constraint.text ||
                field.provenance.kind !== 'user-constraint' ||
                field.provenance.goalId !== original.goalId || field.provenance.index !== index ||
                field.provenance.at !== constraint.at ||
                field.provenance.sourceMessageId !== constraint.sourceMessageId;
            }))
          reject('原任务的完整Goal、每项原约束或不可变验收大纲不符');
      } else if (goalIdentity(current!) !== value!.goalIdentity)
        reject('用户目标或完整约束版本已变化，不能静默使用旧规格');
    }
    for (const reference of value!.references) {
      const current = store.get<ReferenceMedia>('reference-media', reference.id, owner);
      if (!current || current.projectId !== task.projectId || current.status !== 'ready' ||
          current.sha256 !== reference.sha256) reject('原片引用身份或SHA已变化');
    }
    for (const field of value!.fields) {
      const p = field.provenance;
      if (p.kind !== 'original-reference-observation') continue;
      const detail = store.get<ToolDetail>('tool-detail', String(p.originalToolRef), owner);
      const raw = store.get<{ text: string }>('tool-payload', String(p.originalToolRef), owner);
      if (!detail || detail.projectId !== p.originalProjectId || detail.sessionId !== p.originalSessionId ||
          detail.runId !== p.originalRunId ||
          detail.sha256 !== p.originalToolSha256 || !raw ||
          sha(raw.text) !== p.originalToolSha256)
        reject('完整规格引用的原片观察归档已损坏或越域');
    }
    observe?.({ packageRef: ref!, verifiedBytes: Buffer.byteLength(json(value)),
      elapsedMs: performance.now() - started });
    return value!;
  }
  read(owner: string, task: SubAgentTask, input: SubagentTaskContextRead, signal: AbortSignal) {
    signal.throwIfAborted();
    const value = this.load(owner, task, input.packageRef), field = input.field || 'directory';
    const { fields, update } = this.currentFields(owner, task, value, input.updateRef);
    if (input.updateRef && !update) reject('指定的更新目录不属于当前已认证约束版本');
    const entry = fields.find(f => f.id === field);
    const text = field === 'directory' ? json(fields.map(({ text, ...f }) =>
      ({ ...f, totalChars: text.length }))) : entry?.text;
    if (text === undefined) reject('规格字段不存在，不能读取任意任务或归档');
    const page = slice(text!, input.offset || 0, 3600);
    return { protocol, packageRef: value.id, field, taskId: task.id, agentId: task.agentId || task.id,
      ...(update ? { updateRef: update.id, currentGoalHash: update.currentGoalHash } : {}),
      sha256: sha(text!), encoding: entry?.encoding || 'json', ...page,
      provenance: entry?.provenance || { kind: 'host-field-directory' },
      dataOnly: true, grantsPermissions: false, grantsAcceptance: false };
  }
  /** Allocate against the actual request's remaining UTF-8 allowance. These are
   * byte bounds, not claimed tokenizer measurements; final wire guard remains. */
  view(owner: string, task: SubAgentTask, maxBytes: number) {
    const value = this.load(owner, task);
    const { fields, update } = this.currentFields(owner, task, value);
    const navigation = { protocol, packageRef: value.id,
      read: { tool: subagentTaskContextToolName, args: { packageRef: value.id, field: 'directory', offset: 0 } },
      taskId: task.id, sourceSha256: value.binding.sourceSha256,
      contractSha256: value.binding.contractSha256, goalIdentity: value.goalIdentity,
      ...(update ? { currentUpdate: { ref: update.id, sha256: update.sha256,
        currentGoalHash: update.currentGoalHash, currentContractVersion: update.currentContract.version,
        directoryField: 'current-update-directory',
        originalGoalHash: update.originalGoalHash, originalSpecificationUnchanged: true,
        read: { tool: subagentTaskContextToolName, args: { packageRef: value.id,
          updateRef: update.id, field: 'current-update-directory', offset: 0 } } } } : {}),
      dataOnly: true, grantsPermissions: false, grantsAcceptance: false };
    const prioritized = [...fields].sort((a, b) => {
      const rank = (f: Field) => f.id.startsWith('current-constraint:') ? -2 : f.id === 'current-goal' ? -1 :
        f.id.startsWith('constraint:') ? 0 : f.id === 'objective' ? 1 :
        f.id === 'task' ? 2 : f.id === 'goal' ? 3 :
        f.id === 'conventions' || f.id === 'consumed-dependencies' ||
          f.id === 'functional-slices' || f.id.startsWith('functional-slice:') ? 4 :
        f.id.startsWith('handoff:') ? 5 : f.id === 'history' ? 6 :
        f.id === 'observations' ? 7 : 8;
      return rank(a) - rank(b);
    });
    const shown: unknown[] = [], omitted: string[] = [];
    const render = () => ({ ...navigation, displayedFields: shown, omittedFields: omitted,
      completeSpecification: false,
      omissionMeaning: 'all complete fields remain in the immutable package; directory is paginated; fragments are explicit ranges' });
    const budget = Math.max(0, Math.floor(maxBytes) - 128);
    if (bytes(render()) > budget) reject('当前请求没有空间保留完整规格回读导航，未发送模型请求');
    for (const field of prioritized) {
      // Small complete fields are preferred; large prose keeps its terminal
      // constraints visible. Full JSON is always read separately via its ref.
      const item = { field: field.id, sha256: field.sha256, totalChars: field.text.length,
        encoding: field.encoding, provenance: field.provenance, ...preview(field, 900) };
      shown.push(item);
      if (bytes(render()) > budget - 512) {
        shown.pop(); omitted.push(field.id);
        if (bytes(render()) > budget) {
          return { ...navigation, displayedFields: shown,
            omittedFields: 'remaining fields; read directory', completeSpecification: false };
        }
      }
    }
    return render();
  }
  private currentFields(owner: string, task: SubAgentTask, value: SubagentTaskContext, updateRef?: string):
    { fields: Field[]; update?: GoalTaskConstraintBoundary } {
    const update = readGoalTaskConstraintBoundary(this.store, owner, task, undefined, updateRef);
    if (!update) return { fields: value.fields };
    const field = (id: string, text: string, encoding: Field['encoding'],
      provenance: Record<string, unknown>): Field => ({ id, text, encoding, sha256: sha(text), provenance });
    const provenance = { kind: 'host-current-constraint-boundary', ref: update.id, sha256: update.sha256,
      originalGoalHash: update.originalGoalHash, currentGoalHash: update.currentGoalHash,
      originalPackageRef: value.id, grantsPermissions: false, grantsAcceptance: false };
    const added = [
      field('current-goal', json({ goalId: update.goalId, contractHash: update.currentGoalHash,
        contractVersion: update.currentContract.version, originalGoalHash: update.originalGoalHash,
        objective: update.currentContract.objective, evidencePolicy: update.currentContract.evidencePolicy,
        visualMinScore: update.currentContract.visualMinScore,
        constraintCount: update.currentContract.userConstraints.length,
        interpretation: 'All complete original requirements and current appended constraints remain mandatory; this boundary grants no acceptance.',
      }), 'json', provenance),
      ...update.currentContract.userConstraints.map((constraint, index) =>
        field(`current-constraint:${index}`, constraint.text, 'text', {
          ...provenance, index, at: constraint.at, sourceMessageId: constraint.sourceMessageId,
        })),
    ];
    added.push(field('current-update-directory', json(added.map(({ text, ...entry }) =>
      ({ ...entry, totalChars: text.length }))), 'json', provenance));
    return { fields: [...added, ...value.fields], update };
  }
}
