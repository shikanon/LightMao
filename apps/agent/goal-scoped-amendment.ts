import { MAX_REQUEST_CHARS } from '../../packages/shared/task-requirements.ts';
import { createHash } from 'node:crypto';
import { expectedWorkspaceRoot } from './subagent-workspace.ts';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, AgentPlan, Project } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { WorkflowService } from './workflows.ts';
import type { ProjectService } from './projects.ts';
import type { IsolatedExecutor } from './isolation.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { SubagentTaskContexts, type SubagentTaskContext } from './subagent-task-context.ts';
import { SubagentMemoryService } from './subagent-memory.ts';
import { subagentExecutionRuns } from './subagent-recovery.ts';
import { overlaps } from './resource-leases.ts';
import { readGoalContractLineage, readHistoricalGoalContractLineage,
  type NormativeGoalContract } from './goal-contract-lineage.ts';
import { analyzeGameContractImpact, explicitGameContractDeclarations, explicitGameContractScopeImpact,
  type GameContractImpact, type GameContractSources } from './game-contract-migration.ts';
import { collectContractSourcePacket, type ContractSourcePacket } from './game-contract-source-dependencies.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hashText = (text: string) => createHash('sha256').update(text).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const identifier = z.string().min(1).max(256);
const ids = z.array(identifier).max(64).refine(values => new Set(values).size === values.length);
export const localGoalAmendmentScope = z.object({
  kind: z.literal('local'),
  expectedGoalContractHash: sha,
  expectedGameContractSha256: sha,
  expectedMainSourceSha256: sha,
  moduleIds: ids,
  eventIds: ids,
}).strict().refine(value => value.moduleIds.length + value.eventIds.length > 0,
  '必须明确选择至少一个已声明模块或事件');
export type LocalGoalAmendmentScope = z.infer<typeof localGoalAmendmentScope>;
export type GoalAmendmentScope = LocalGoalAmendmentScope | { kind: 'global' };
export const goalUserAmendmentKind = 'goal-user-amendment-v1';
export const goalTaskConstraintUpdateKind = 'goal-task-constraint-update-v1';
export const goalPlanAmendmentImpactKind = 'goal-plan-amendment-impact-v1';
const kinds = [goalUserAmendmentKind, goalTaskConstraintUpdateKind, goalPlanAmendmentImpactKind];
function must(value: unknown, reason: string): asserts value {
  if (!value) throw Object.assign(Error(reason), { code: 'GOAL_SCOPED_AMENDMENT_INVALID', statusCode: 409 });
}
const same = (a: unknown, b: unknown) => digest(a ?? null) === digest(b ?? null);
const pointer = (value: { id: string; sha256: string }) => ({ ref: value.id, sha256: value.sha256 });
function reason(value: { reasons: string[] }, text: string) {
  if (!value.reasons.includes(text)) value.reasons.push(text);
}
const recordId = (owner: string, goalId: string, messageId: string) =>
  digest([goalUserAmendmentKind, owner, goalId, messageId]);
function seal<T extends object>(kind: string, owner: string, body: T) {
  const sha256 = digest(body);
  return { id: digest([kind, owner, sha256]), sha256, ...body };
}
export function installGoalAmendmentRecords(store: Store) {
  for (const kind of kinds) store.db.exec(`
    CREATE TRIGGER IF NOT EXISTS immutable_${kind.replaceAll('-', '_')}_update
    BEFORE UPDATE ON records WHEN OLD.kind='${kind}'
    BEGIN SELECT RAISE(ABORT,'immutable user goal amendment'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_${kind.replaceAll('-', '_')}_delete
    BEFORE DELETE ON records WHEN OLD.kind='${kind}'
    BEGIN SELECT RAISE(ABORT,'immutable user goal amendment'); END;`);
}
function putImmutable(store: Store, kind: string, owner: string, value: { id: string }) {
  store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING')
    .run(kind, value.id, owner, JSON.stringify(value));
  must(same(store.get(kind, value.id, owner), value), '修订不可变记录冲突，原文未被覆盖');
}
type Classification = 'affected' | 'unaffected-candidate' | 'unknown';
type OriginalTask = SubAgentTask & { baselineRoot?: string };
interface TaskImpact {
  taskId: string;
  originalTask: OriginalTask;
  originalTaskSha256: string;
  classification: Classification;
  reasons: string[];
  originalSpecification?: SubagentTaskContext;
  originalAttempt?: unknown;
  privateProject?: Project;
  privateProjectRecord?: Project;
  originalContractText?: string;
  sources?: GameContractSources;
  impact?: GameContractImpact;
}
interface MainEvidence {
  project: Project;
  projectRecord: Project;
  contractText: string;
  source: ContractSourcePacket;
}
interface Draft {
  ownerId: string;
  sessionId: string;
  projectId: string;
  goalId: string;
  originalGoal: AgentGoal;
  originalGoalSha256: string;
  originalContract: NormativeGoalContract;
  originalLineageSha256: string;
  request: { source: 'authenticated-user'; messageId: string; text: string;
    textSha256: string; scope: GoalAmendmentScope };
  main?: MainEvidence;
  tasks: TaskImpact[];
  plan?: AgentPlan;
}
export interface GoalUserAmendment extends Draft {
  id: string;
  sha256: string;
  protocol: typeof goalUserAmendmentKind;
  currentContract: NormativeGoalContract;
  taskUpdates: Array<{ taskId: string; ref: string; sha256: string }>;
  planImpact?: { ref: string; sha256: string };
  historicalEvidence: { evidence: AgentGoal['evidence']; runtimeEvidence: unknown; completion: unknown };
  createdAt: string;
  grantsPermissions: false;
  grantsCompatibility: false;
  grantsAcceptance: false;
}
export interface GoalTaskConstraintUpdate {
  id: string;
  sha256: string;
  protocol: typeof goalTaskConstraintUpdateKind;
  ownerId: string;
  goalId: string;
  projectId: string;
  sessionId: string;
  taskId: string;
  originalTaskSha256: string;
  originalGoalBinding?: SubAgentTask['goalBinding'];
  originalSourceBinding?: SubAgentTask['sourceBinding'];
  originalSpecification?: SubAgentTask['contextPackage'];
  originalAttemptId?: string;
  amendmentId: string;
  originalGoalHash: string;
  currentGoalHash: string;
  completeCurrentContract: NormativeGoalContract;
  classification: Classification;
  reasons: string[];
  state: 'pending-safe-boundary';
  createdAt: string;
  dataOnly: true;
  grantsPermissions: false;
  grantsCompatibility: false;
  grantsAcceptance: false;
}

/** A local receipt never certifies arbitrary runtime independence. Each
 * classification covers declared interfaces and enumerated static/local
 * imports in the three actual source trees; later safe-boundary checks still
 * need their current bytes and the original Task/attempt/specification. */
function taskDependencyClosure(tasks: TaskImpact[]) {
  const byId = new Map(tasks.map(value => [value.taskId, value]));
  for (const value of tasks) if (value.originalTask.dependsOn.some(id => !byId.has(id))) {
    value.classification = 'unknown';
    reason(value, 'dependency-task-not-in-authenticated-goal-scope');
  }
  // A cycle cannot be an independent candidate, even if no affected node is
  // presently visible. Iterative path walk preserves unbounded saved history.
  const done = new Set<string>();
  for (const root of tasks) {
    const active = new Set<string>();
    const pending = [{ id: root.taskId, exit: false }];
    while (pending.length) {
      const next = pending.pop()!, value = byId.get(next.id);
      if (!value) continue;
      if (next.exit) { active.delete(next.id); done.add(next.id); continue; }
      if (active.has(next.id)) {
        for (const id of active) {
          const member = byId.get(id)!;
          member.classification = 'unknown'; reason(member, 'dependency-cycle');
        }
        continue;
      }
      if (done.has(next.id)) continue;
      active.add(next.id); pending.push({ id: next.id, exit: true });
      pending.push(...value.originalTask.dependsOn.map(id => ({ id, exit: false })));
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const value of tasks) {
      if (value.classification !== 'unaffected-candidate') continue;
      const dependency = value.originalTask.dependsOn.map(id => byId.get(id))
        .find(upstream => upstream?.classification !== 'unaffected-candidate');
      if (dependency) {
        value.classification = dependency.classification === 'affected' ? 'affected' : 'unknown';
        reason(value, 'dependent-on-invalidated-task:' + dependency.taskId);
        changed = true;
      }
    }
  }
}
function consumedMainConflicts(task: OriginalTask, sources: GameContractSources, impact: GameContractImpact) {
  return impact.consumedPaths.filter(path => {
    const before = sources.baseline.snapshot.files.find(file => file.path === path)?.sha256;
    const current = sources.main.snapshot.files.find(file => file.path === path)?.sha256;
    const change = task.changes.find(value => value.path === path);
    return before !== current && !(['verified', 'merged'].includes(task.status) &&
      change && change.before === (before ?? null) && change.after === current);
  });
}
function sourceClassification(impact: GameContractImpact, conflicts: string[], previousScope: string[]) {
  const unknown = impact.reasons.some(reason => reason.startsWith('impact-scope-unknown:'));
  return {
    classification: (previousScope.length || unknown ? 'unknown'
      : impact.compatible && !conflicts.length ? 'unaffected-candidate' : 'affected') as Classification,
    reasons: [...impact.reasons, ...conflicts.map(path => 'consumed-main-source-changed:' + path), ...previousScope],
  };
}
function observedSourceClosure(tasks: TaskImpact[]) {
  const affected = new Set(tasks.flatMap(task => task.impact?.affectedModules ?? []));
  const unknown = tasks.some(task => task.sources && task.impact?.reasons.some(reason =>
    reason.startsWith('impact-scope-unknown:')));
  for (const task of tasks) if (task.classification === 'unaffected-candidate') {
    if (unknown) {
      task.classification = 'unknown'; task.reasons.push('observed-source-dependency-unknown');
    } else if (task.impact?.consumedModules.some(module => affected.has(module))) {
      task.classification = 'affected'; task.reasons.push('other-observed-source-propagates-to-consumed-module');
    }
  }
}
function planImpact(draft: Draft, currentContract: NormativeGoalContract, amendmentId: string) {
  if (!draft.plan) return;
  const affectedModules = new Set(draft.tasks.flatMap(task => task.impact?.affectedModules ?? []));
  const mainImpact = draft.main && draft.request.scope.kind === 'local'
    ? explicitGameContractScopeImpact(draft.main.contractText, draft.request.scope, draft.main.source) : undefined;
  for (const module of mainImpact?.affectedModules ?? []) affectedModules.add(module);
  const declarations = mainImpact?.modules ?? [];
  const affectedPaths = declarations.filter(module => affectedModules.has(module.id))
    .flatMap(module => module.paths);
  const steps = draft.plan.steps.map(step => {
    const paths = [...new Set([step.target?.path, ...(step.target?.contextPaths ?? []),
      ...(step.target?.assetPaths ?? []), ...((step.expectedEvidence ?? []).filter(e => e.kind === 'file')
        .map(e => e.ref))].filter((path): path is string => !!path))];
    const global = draft.request.scope.kind === 'global' || step.target?.scope === 'whole-game' ||
      ['playtest', 'validate', 'assess', 'observe'].includes(step.action ?? '');
    const known = mainImpact?.complete && !!step.action && paths.length > 0 && paths.every(path =>
      declarations.some(module => module.paths.some(file => overlaps(path, file))));
    const impacted = paths.some(path => affectedPaths.some(file => overlaps(path, file)));
    return { stepId: step.id, originalStep: step, paths,
      classification: (global || impacted ? 'affected' : known ? 'unaffected-candidate' : 'unknown') as Classification,
      reasons: [global ? 'current-contract-acceptance-requires-new-evidence'
        : impacted ? 'target-or-context-dependency-affected'
        : known ? 'explicit-file-target-candidate-only' : 'plan-target-scope-unknown'] };
  });
  const byId = new Map(steps.map(step => [step.stepId, step]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of steps) if (step.classification === 'unaffected-candidate') {
      const dependencies = step.originalStep.dependsOn ?? [];
      const bad = dependencies.find(id => !byId.has(id) || byId.get(id)!.classification !== 'unaffected-candidate');
      if (bad) {
        step.classification = byId.get(bad)?.classification === 'affected' ? 'affected' : 'unknown';
        step.reasons.push('plan-dependency-invalidated:' + bad); changed = true;
      }
    }
  }
  return seal(goalPlanAmendmentImpactKind, draft.ownerId, {
    protocol: goalPlanAmendmentImpactKind, ownerId: draft.ownerId, goalId: draft.goalId,
    projectId: draft.projectId, sessionId: draft.sessionId, amendmentId,
    originalPlan: draft.plan, originalPlanSha256: digest(draft.plan), steps,
    currentGoalHash: currentContract.sha256,
    applicability: 'historical-plan-and-evidence; candidate classification is not current completion',
    grantsPermissions: false, grantsCompatibility: false, grantsAcceptance: false,
  });
}

/** Host-only user admission, not an Agent tool. Preparing a draft is read-only.
 * Only this instance can commit its exact draft after current source/DB checks.
 * It publishes pending updates; it cannot resume a worker or mint acceptance. */
export class GoalAmendmentService {
  private readonly contexts: SubagentTaskContexts;
  private readonly drafts = new WeakMap<Draft, string>();
  constructor(private readonly options: {
    store: Store; workflows: WorkflowService; projects: ProjectService;
    executor: IsolatedExecutor; dataDir: string;
  }) {
    installGoalAmendmentRecords(options.store);
    this.contexts = new SubagentTaskContexts(options.store,
      new SubagentMemoryService({ store: options.store, dataDir: options.dataDir }));
  }
  private tasks(owner: string, session: string, goal: AgentGoal) {
    return this.options.store.list<OriginalTask>('subagent-task', owner).filter(task =>
      task.sessionId === session && task.projectId === goal.projectId && task.goalBinding?.goalId === goal.id)
      .sort((a, b) => a.id.localeCompare(b.id));
  }
  private async main(owner: string, goal: AgentGoal): Promise<MainEvidence> {
    const project = await this.options.projects.requireAccess(goal.projectId, owner, false);
    const projectRecord = this.options.store.get<Project>('project', goal.projectId, owner)!;
    const snapshot = await this.options.executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {});
    const source = await collectContractSourcePacket(this.options.executor, project.root, snapshot);
    const contractText = await this.options.executor.file<string>(project.root, false, 'read_file',
      { path: 'docs/game-contract.json' });
    must(snapshot.files.find(file => file.path === 'docs/game-contract.json')?.sha256 === hashText(contractText),
      '用户修订所引用的Main合同在完整采集期间变化');
    return { project, projectRecord, contractText, source };
  }
  private async taskImpact(owner: string, task: OriginalTask, main: MainEvidence,
    scope: LocalGoalAmendmentScope): Promise<TaskImpact> {
    const result: TaskImpact = { taskId: task.id, originalTask: task, originalTaskSha256: digest(task),
      classification: 'unknown', reasons: [] };
    try {
      must(task.baseSha256 && task.sourceBinding && task.contextPackage && task.runtimeAttempt &&
        task.orchestrationId && task.baselineRoot, 'original-complete-baseline-specification-attempt-missing');
      must(task.sourceBinding.contractPath === 'docs/game-contract.json' &&
        !/[\\/\u0000-\u001f\u007f]/u.test(task.id) &&
        !/[\\/\u0000-\u001f\u007f]/u.test(task.orchestrationId) &&
        ![task.id, task.orchestrationId].some(value => value === '.' || value === '..'),
      'original-host-source-identity-not-canonical');
      must(!task.userStop && task.cancellation?.origin !== 'user' &&
        !this.options.store.get('subagent-user-stop', task.id, owner) &&
        !['cancelled', 'stale', 'contradicted'].includes(task.status), 'original-user-stop-or-invalidation');
      must(subagentExecutionRuns(this.options.store, owner, task).has(task.runtimeAttempt.id),
        'original-host-attempt-not-authenticated');
      const specification = this.contexts.loadOriginal(owner, task);
      const prior = readGoalAmendmentLineage(this.options.store, owner, task.goalBinding!.goalId,
        task.sessionId, task.projectId, task.goalBinding!.contractHash, scope.expectedGoalContractHash);
      must(prior.entirelyLocal, 'global-or-unscoped-intervening-user-amendment');
      const baseline = this.options.store.get<{ snapshot: EngineSnapshot }>('subagent-base', task.id, owner)?.snapshot;
      must(baseline && baseline.sha256 === task.baseSha256 &&
        task.sourceBinding.sourceSha256 === baseline.sha256, 'original-baseline-full-sha-mismatch');
      const expectedBaseline = join(this.options.dataDir, 'collaboration-baselines',
        owner, task.orchestrationId, 'project');
      must(await realpath(task.baselineRoot) === await realpath(expectedBaseline),
        'original-baseline-directory-not-owned-by-task');
      const branch = await this.options.projects.requireAccess(task.id, owner, false);
      const privateProjectRecord = this.options.store.get<Project>('project', task.id, owner)!;
      must((branch as Project & { internalTaskId?: string }).internalTaskId === task.id &&
        await realpath(branch.root) === await expectedWorkspaceRoot(this.options.dataDir,
          owner, task, branch.workspaceArchived), 'private-directory-not-owned-by-original-task');
      const privateSource = await this.options.executor.file<EngineSnapshot>(branch.root, false, 'fingerprint_project', {});
      const sources: GameContractSources = {
        baseline: await collectContractSourcePacket(this.options.executor, task.baselineRoot, baseline),
        main: main.source,
        branch: await collectContractSourcePacket(this.options.executor, branch.root, privateSource),
      };
      const originalContractText = specification.fields.find(field => field.id === 'contract')?.text;
      const privateContractText = await this.options.executor.file<string>(branch.root, false, 'read_file',
        { path: task.sourceBinding.contractPath });
      must(originalContractText && privateContractText === originalContractText &&
        hashText(originalContractText) === task.sourceBinding.contractSha256 &&
        baseline.files.find(file => file.path === task.sourceBinding!.contractPath)?.sha256 === hashText(originalContractText) &&
        privateSource.files.find(file => file.path === task.sourceBinding!.contractPath)?.sha256 === hashText(originalContractText),
      'original-and-private-contract-full-bytes-mismatch');
      const impact = analyzeGameContractImpact(originalContractText, main.contractText, task, sources, scope);
      const conflicts = consumedMainConflicts(task, sources, impact);
      if (['reported', 'verified', 'merged'].includes(task.status))
        must(privateSource.sha256 === task.branchSha256, 'original-submitted-private-source-changed');
      const previousScope = prior.receipts.flatMap(receipt => {
        const selected = receipt.tasks.find(value => value.taskId === task.id);
        return selected && selected.classification === 'unaffected-candidate' ? [] :
          ['previous-amendment-has-no-unaffected-task-candidate'];
      });
      Object.assign(result, sourceClassification(impact, conflicts, previousScope), {
        originalSpecification: specification, originalContractText, sources, impact,
        privateProject: branch, privateProjectRecord,
        originalAttempt: this.options.store.get('subagent-execution-attempt', task.runtimeAttempt.id, owner) });
    } catch (error) {
      result.classification = 'unknown';
      result.reasons.push('task-scope-unproven:' + (error as Error).message);
    }
    return result;
  }
  async prepare(owner: string, session: string, text: string, messageId: string,
    rawScope?: LocalGoalAmendmentScope): Promise<Draft> {
    must(identifier.safeParse(owner).success && identifier.safeParse(session).success &&
      identifier.safeParse(messageId).success, '用户修订缺少已认证作用域或稳定消息身份');
    const constraint = z.string().trim().min(1).max(MAX_REQUEST_CHARS).parse(text);
    must(!/^(?:继续|继续当前目标|continue|resume)[。.!！\s]*$/iu.test(constraint),
      '继续请求不能作为用户规范修订');
    const goal = this.options.workflows.goal(owner, session);
    must(goal?.contractHash && goal.status !== 'completed', '当前没有可修订的原Goal');
    must(this.options.store.get<Project>('project', goal.projectId, owner)?.rootIdentity,
      '用户修订缺少原宿主已认证的项目目录身份，未补造授权');
    const scope: GoalAmendmentScope = rawScope === undefined ? { kind: 'global' } : localGoalAmendmentScope.parse(rawScope);
    const project = await this.options.projects.requireAccess(goal.projectId, owner, false);
    must(project.id === goal.projectId, '用户修订的项目作用域已变化');
    const lineage = readGoalContractLineage(this.options.store, owner, {
      goalId: goal.id, projectId: goal.projectId, sessionId: session,
      originalHash: goal.contractHash, currentHash: goal.contractHash,
    });
    must(!lineage.current.userConstraints.some(value => value.sourceMessageId === messageId),
      '用户修订消息身份已经使用；应回读原修订凭据');
    const originalTasks = this.tasks(owner, session, goal);
    let main: MainEvidence | undefined, tasks: TaskImpact[];
    if (scope.kind === 'local') {
      must(scope.expectedGoalContractHash === goal.contractHash, '用户指定的完整Goal版本已变化');
      main = await this.main(owner, goal);
      must(main.source.snapshot.sha256 === scope.expectedMainSourceSha256 &&
        hashText(main.contractText) === scope.expectedGameContractSha256,
      '用户指定的Main源码或完整开发合同版本已变化');
      explicitGameContractDeclarations(main.contractText, scope);
      tasks = [];
      for (const task of originalTasks) tasks.push(await this.taskImpact(owner, task, main, scope));
      // Union observed downstream edges from every actual original/private
      // tree, then invalidate other candidates that consume this closure.
      observedSourceClosure(tasks);
    } else tasks = originalTasks.map(task => ({
      taskId: task.id, originalTask: task, originalTaskSha256: digest(task),
      classification: 'affected', reasons: ['global-user-amendment'],
    }));
    taskDependencyClosure(tasks);
    const draft: Draft = {
      ownerId: owner, sessionId: session, projectId: goal.projectId, goalId: goal.id,
      originalGoal: goal, originalGoalSha256: digest(goal), originalContract: lineage.current,
      originalLineageSha256: lineage.sha256,
      request: { source: 'authenticated-user', messageId, text: constraint,
        textSha256: hashText(constraint), scope },
      ...(main ? { main } : {}), tasks,
      ...(this.options.store.get<AgentPlan>('agent-plan', session, owner)
        ? { plan: this.options.store.get<AgentPlan>('agent-plan', session, owner) } : {}),
    };
    await this.assertCurrent(draft);
    this.drafts.set(draft, digest(draft));
    return draft;
  }
  private assertDatabase(draft: Draft) {
    const { ownerId: owner, sessionId: session } = draft;
    const goal = this.options.workflows.goal(owner, session);
    must(digest(goal) === draft.originalGoalSha256 && goal?.contractHash === draft.originalContract.sha256,
      '用户修订检查期间完整Goal已变化');
    const lineage = readGoalContractLineage(this.options.store, owner, {
      goalId: draft.goalId, projectId: draft.projectId, sessionId: session,
      originalHash: draft.originalContract.sha256, currentHash: draft.originalContract.sha256,
    });
    must(lineage.sha256 === draft.originalLineageSha256 &&
      same(this.tasks(owner, session, goal), draft.tasks.map(value => value.originalTask)) &&
      same(this.options.store.get('agent-plan', session, owner), draft.plan),
    '用户修订检查期间原规范链、任务、依赖或计划已变化');
    for (const task of draft.tasks) {
      if (task.originalSpecification)
        must(same(this.options.store.get('subagent-task-context-v1', task.originalSpecification.id, owner),
          task.originalSpecification), '用户修订检查期间原完整规格已变化');
      if (task.originalAttempt)
        must(same(this.options.store.get('subagent-execution-attempt',
          task.originalTask.runtimeAttempt!.id, owner), task.originalAttempt),
        '用户修订检查期间原执行尝试已变化');
    }
  }
  private async assertCurrent(draft: Draft) {
    this.assertDatabase(draft);
    if (draft.main) {
      const project = await this.options.projects.requireAccess(draft.projectId, draft.ownerId, false);
      must(same(project, draft.main.project) && same(this.options.store.get('project',
        draft.projectId, draft.ownerId), draft.main.projectRecord), '用户修订检查期间Main授权或目录身份已变化');
      const current = await this.options.executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {});
      must(same(current, draft.main.source.snapshot), '用户修订检查期间Main源码已变化');
    }
    for (const task of draft.tasks) if (task.sources) {
      const original = task.originalTask;
      const branch = await this.options.projects.requireAccess(original.id, draft.ownerId, false);
      must(same(branch, task.privateProject) && same(this.options.store.get('project',
        original.id, draft.ownerId), task.privateProjectRecord) &&
        (branch as Project & { internalTaskId?: string }).internalTaskId === original.id &&
        await realpath(branch.root) === await expectedWorkspaceRoot(this.options.dataDir,
          draft.ownerId, original, branch.workspaceArchived) &&
        await realpath(original.baselineRoot!) === await realpath(join(this.options.dataDir,
          'collaboration-baselines', draft.ownerId, original.orchestrationId!, 'project')),
      '用户修订提交前原基线或私有目录身份已变化');
      for (const [root, packet] of [[original.baselineRoot!, task.sources.baseline],
        [branch.root, task.sources.branch]] as const) {
        const snapshot = await this.options.executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {});
        must(same(snapshot, packet.snapshot), '用户修订检查期间原始或私有源码已变化');
      }
    }
    this.assertDatabase(draft);
  }
  async commit(draft: Draft, commit?: (goal: AgentGoal, receipt: GoalUserAmendment) => void) {
    must(this.drafts.get(draft) === digest(draft), '修订草稿不是本宿主读取的完整原版本，未提交');
    // Use the same executor serialization as ordinary native writes. All
    // authenticated roots are acquired in deterministic order; reads do not
    // recursively acquire these write locks. External changes are still
    // rejected by the original snapshots at every later execution boundary.
    const roots = [...new Set([...(draft.main ? [draft.main.project.root] : []),
      ...draft.tasks.flatMap(task => task.sources
        ? [task.originalTask.baselineRoot!, task.privateProject!.root] : [])])].sort();
    const lock = (index: number): Promise<{ goal: AgentGoal; receipt: GoalUserAmendment }> =>
      index === roots.length ? this.commitLocked(draft, commit)
        : this.options.executor.exclusive(roots[index], () => lock(index + 1));
    return lock(0);
  }
  private async commitLocked(draft: Draft,
    commit?: (goal: AgentGoal, receipt: GoalUserAmendment) => void) {
    await this.assertCurrent(draft);
    must(this.drafts.get(draft) === digest(draft), '修订草稿在提交检查期间被替换');
    const { ownerId: owner, sessionId: session, goalId } = draft;
    const id = recordId(owner, goalId, draft.request.messageId);
    let receipt!: GoalUserAmendment;
    const goal = this.options.workflows.amend(owner, session, draft.request.text, draft.request.messageId, {
      expectedGoalHash: draft.originalContract.sha256,
      expectedGoalSha256: draft.originalGoalSha256,
      commit: (updated, contract) => {
        // Recheck original tasks/source grants in the write transaction. The
        // normative append intentionally changed only the Goal at this point.
        must(same(this.tasks(owner, session, updated), draft.tasks.map(value => value.originalTask)) &&
          same(this.options.store.get('agent-plan', session, owner), draft.plan),
        '修订原子提交时原任务、依赖或计划已变化');
        if (draft.main) must(same(this.options.store.get('project', draft.projectId, owner), draft.main.projectRecord),
          '修订原子提交时Main目录授权已变化');
        for (const task of draft.tasks) {
          if (task.privateProject) must(same(this.options.store.get('project', task.taskId, owner), task.privateProjectRecord),
            '修订原子提交时私有目录授权已变化');
          if (task.originalSpecification) must(same(this.options.store.get('subagent-task-context-v1',
            task.originalSpecification.id, owner), task.originalSpecification), '修订原子提交时原规格已变化');
          if (task.originalAttempt) must(same(this.options.store.get('subagent-execution-attempt',
            task.originalTask.runtimeAttempt!.id, owner), task.originalAttempt), '修订原子提交时原尝试已变化');
        }
        const createdAt = contract.createdAt;
        const updates = draft.tasks.map(task => seal(goalTaskConstraintUpdateKind, owner, {
          protocol: goalTaskConstraintUpdateKind as typeof goalTaskConstraintUpdateKind,
          ownerId: owner, goalId, projectId: draft.projectId, sessionId: session, taskId: task.taskId,
          originalTaskSha256: task.originalTaskSha256,
          ...(task.originalTask.goalBinding ? { originalGoalBinding: task.originalTask.goalBinding } : {}),
          ...(task.originalTask.sourceBinding ? { originalSourceBinding: task.originalTask.sourceBinding } : {}),
          ...(task.originalTask.contextPackage ? { originalSpecification: task.originalTask.contextPackage } : {}),
          ...(task.originalTask.runtimeAttempt ? { originalAttemptId: task.originalTask.runtimeAttempt.id } : {}),
          amendmentId: id, originalGoalHash: draft.originalContract.sha256, currentGoalHash: contract.sha256,
          completeCurrentContract: contract, classification: task.classification, reasons: task.reasons,
          state: 'pending-safe-boundary' as const, createdAt, dataOnly: true as const,
          grantsPermissions: false as const, grantsCompatibility: false as const, grantsAcceptance: false as const,
        }));
        const plan = planImpact(draft, contract, id);
        const body = { ...draft, protocol: goalUserAmendmentKind as typeof goalUserAmendmentKind,
          currentContract: contract,
          taskUpdates: updates.map(value => ({ taskId: value.taskId, ...pointer(value) })),
          ...(plan ? { planImpact: pointer(plan) } : {}),
          historicalEvidence: { evidence: draft.originalGoal.evidence,
            runtimeEvidence: draft.originalGoal.runtime?.verifiedEvidence ?? null,
            completion: draft.originalGoal.completion ?? null },
          createdAt, grantsPermissions: false as const, grantsCompatibility: false as const,
          grantsAcceptance: false as const };
        receipt = { id, sha256: digest(body), ...body };
        putImmutable(this.options.store, goalUserAmendmentKind, owner, receipt);
        for (const update of updates) putImmutable(this.options.store, goalTaskConstraintUpdateKind, owner, update);
        if (plan) putImmutable(this.options.store, goalPlanAmendmentImpactKind, owner, plan);
        // A genuine live user message may join this same normative transaction.
        // The caller must still authenticate its controlled Main/session CAS.
        commit?.(updated, receipt);
      },
    });
    this.drafts.delete(draft);
    must(receipt, '用户约束未追加，不能发布局部凭据');
    return { goal, receipt };
  }
  async amend(owner: string, session: string, text: string, messageId: string,
    scope?: LocalGoalAmendmentScope,
    commit?: (goal: AgentGoal, receipt: GoalUserAmendment) => void) {
    return this.commit(await this.prepare(owner, session, text, messageId, scope), commit);
  }
}

function authenticateTaskImpact(store: Pick<Store, 'get' | 'list'>, owner: string,
  receipt: GoalUserAmendment, task: TaskImpact) {
  const original = task.originalTask, specification = task.originalSpecification;
  const current = store.get<SubAgentTask>('subagent-task', task.taskId, owner);
  must(current && current.id === original.id && current.projectId === receipt.projectId &&
    current.sessionId === receipt.sessionId && same(current.goalBinding, original.goalBinding) &&
    same(current.sourceBinding, original.sourceBinding) && same(current.contextPackage, original.contextPackage) &&
    current.objective === original.objective && current.acceptance === original.acceptance &&
    same(current.role, original.role) && same(current.writePaths, original.writePaths) &&
    same(current.dependsOn, original.dependsOn) && same(current.consumedDependencies, original.consumedDependencies) &&
    same(current.upstreamDeliveries, original.upstreamDeliveries) &&
    same(current.dependencyPreparation, original.dependencyPreparation),
  '局部影响不能替换原Task、完整规格、职责、源码或已消费依赖的绑定');
  must(specification && original.contextPackage && original.runtimeAttempt && original.sourceBinding &&
    task.originalContractText && task.sources && task.originalAttempt && original.goalBinding &&
    same(store.get('subagent-task-context-v1', specification.id, owner), specification) &&
    specification.id === original.contextPackage.ref && specification.sha256 === original.contextPackage.sha256,
  '局部影响缺少原任务、原规格或实际三份源码证据');
  const { id, sha256, ...body } = specification;
  must(id === sha256 && digest(body) === sha256 && specification.dataOnly === true &&
    specification.grantsPermissions === false && specification.grantsAcceptance === false &&
    specification.binding.ownerId === owner && specification.binding.taskId === task.taskId &&
    specification.binding.projectId === receipt.projectId && specification.binding.sessionId === receipt.sessionId &&
    specification.binding.sourceSha256 === original.baseSha256 &&
    same(specification.binding.goalBinding, original.goalBinding) &&
    specification.binding.agentId === (original.agentId ?? original.id) &&
    specification.binding.roleSha256 === digest(original.role) &&
    specification.binding.objectiveSha256 === hashText(original.objective) &&
    specification.binding.acceptanceSha256 === hashText(original.acceptance) &&
    specification.binding.writePathsSha256 === digest(original.writePaths) &&
    specification.binding.contractSha256 === original.sourceBinding.contractSha256 &&
    same(specification.binding.consumedDependencies, original.consumedDependencies) &&
    same(specification.binding.dependencyPreparation, original.dependencyPreparation) &&
    specification.fields.every(field => hashText(field.text) === field.sha256) &&
    specification.fields.find(field => field.id === 'contract')?.text === task.originalContractText &&
    hashText(task.originalContractText) === original.sourceBinding.contractSha256 &&
    same(store.get('subagent-execution-attempt', original.runtimeAttempt.id, owner), task.originalAttempt) &&
    subagentExecutionRuns(store, owner, original).has(original.runtimeAttempt.id),
  '局部影响的原身份、职责、完整规格、合同或执行尝试无法认证');
  const baseline = store.get<{ snapshot: EngineSnapshot }>('subagent-base', original.id, owner)?.snapshot;
  must(baseline && same(baseline, task.sources.baseline.snapshot) &&
    baseline.sha256 === original.baseSha256 && baseline.sha256 === original.sourceBinding.sourceSha256 &&
    baseline.files.find(file => file.path === original.sourceBinding!.contractPath)?.sha256 ===
      original.sourceBinding.contractSha256 &&
    task.sources.branch.snapshot.files.find(file => file.path === original.sourceBinding!.contractPath)?.sha256 ===
      original.sourceBinding.contractSha256, '局部影响的实际原基线或私有合同身份不符');
  const lineage = readGoalContractLineage(store, owner, {
    goalId: receipt.goalId, sessionId: receipt.sessionId, projectId: receipt.projectId,
    originalHash: original.goalBinding.contractHash, currentHash:
      store.get<AgentGoal>('agent-goal', receipt.goalId, owner)!.contractHash!,
  });
  must(lineage.original.version <= receipt.originalContract.version &&
    original.goalBinding.goalId === receipt.goalId &&
    specification.goalIdentity === digest({
      id: receipt.goalId, projectId: receipt.projectId, sessionId: receipt.sessionId,
      objective: lineage.original.objective, userConstraints: lineage.original.userConstraints,
      contractHash: lineage.original.sha256, contractVersion: lineage.original.version,
      acceptanceAnchors: lineage.outline?.anchors ?? [],
    }), '局部影响的原完整Goal不在当前已认证的原规范链中');
  for (const reference of specification.references) {
    const current = store.get<{ projectId: string; sha256: string; status: string }>('reference-media', reference.id, owner);
    must(current && current.projectId === receipt.projectId && current.sha256 === reference.sha256 &&
      current.status === 'ready', '局部影响的原片参考身份已变化');
  }
  for (const field of specification.fields) {
    const source = field.provenance;
    if (source.kind !== 'original-reference-observation') continue;
    const detail = store.get<{ projectId: string; sessionId: string; runId: string; sha256: string }>(
      'tool-detail', String(source.originalToolRef), owner);
    const payload = store.get<{ text: string }>('tool-payload', String(source.originalToolRef), owner);
    must(detail && payload && detail.projectId === source.originalProjectId &&
      detail.sessionId === source.originalSessionId && detail.runId === source.originalRunId &&
      detail.sha256 === source.originalToolSha256 && hashText(payload.text) === detail.sha256,
    '局部影响引用的原片完整观察归档无法认证');
  }
}

/** Read every appended normative version and its genuine user receipt. Legacy
 * or ordinary unscoped amendments remain global. This is lineage/admission
 * evidence only: no acknowledgement, execution compatibility or acceptance. */
export function readGoalAmendmentLineage(store: Pick<Store, 'get' | 'list'>, owner: string,
  goalId: string, sessionId: string, projectId: string, originalHash: string, currentHash: string) {
  const lineage = readGoalContractLineage(store, owner, {
    goalId, projectId, sessionId, originalHash, currentHash,
  });
  return authenticateAmendmentLineage(store, owner, goalId, sessionId, projectId, lineage);
}
function authenticateAmendmentLineage(store: Pick<Store, 'get' | 'list'>, owner: string,
  goalId: string, sessionId: string, projectId: string, lineage: ReturnType<typeof readGoalContractLineage>) {
  const receipts: GoalUserAmendment[] = [];
  const byVersion = new Map<number, GoalUserAmendment>();
  let entirelyLocal = true;
  // Authenticate earlier available scoped receipts as well: an old task can
  // predate the caller's originalHash, and its intermediate applicability
  // cannot be guessed from the selected tail of the chain.
  for (const contract of lineage.contracts.slice(1)) {
    const constraint = contract.userConstraints.at(-1)!;
    const id = constraint.sourceMessageId && recordId(owner, goalId, constraint.sourceMessageId);
    const receipt = id && store.get<GoalUserAmendment>(goalUserAmendmentKind, id, owner);
    if (!receipt) {
      if (contract.version > lineage.original.version) entirelyLocal = false;
      continue;
    }
    const { id: _, sha256, ...body } = receipt;
    must(receipt.id === id && digest(body) === sha256 && receipt.protocol === goalUserAmendmentKind &&
      receipt.ownerId === owner && receipt.goalId === goalId && receipt.projectId === projectId &&
      receipt.sessionId === sessionId && receipt.request.source === 'authenticated-user' &&
      receipt.request.messageId === constraint.sourceMessageId &&
      receipt.request.text === constraint.text && receipt.request.textSha256 === hashText(constraint.text) &&
      same(receipt.currentContract, contract) &&
      receipt.originalContract.sha256 === contract.previousHash &&
      same(receipt.originalContract, lineage.contracts[contract.version - 2]) &&
      digest(receipt.originalGoal) === receipt.originalGoalSha256 &&
      receipt.originalGoal.contractHash === contract.previousHash &&
      receipt.originalGoal.id === goalId && receipt.originalGoal.projectId === projectId &&
      receipt.originalGoal.sessionId === sessionId && receipt.originalGoal.objective === contract.objective &&
      receipt.originalGoal.evidencePolicy === contract.evidencePolicy &&
      (receipt.originalGoal.visualMinScore ?? 70) === contract.visualMinScore &&
      same(receipt.originalGoal.userConstraints ?? [], receipt.originalContract.userConstraints) &&
      same(receipt.historicalEvidence, { evidence: receipt.originalGoal.evidence,
        runtimeEvidence: receipt.originalGoal.runtime?.verifiedEvidence ?? null,
        completion: receipt.originalGoal.completion ?? null }) &&
      receipt.grantsCompatibility === false && receipt.grantsPermissions === false && receipt.grantsAcceptance === false &&
      Array.isArray(receipt.tasks) && Array.isArray(receipt.taskUpdates),
    '用户修订凭据的原文、规范链、作用域或不可变字节不符');
    must(receipt.tasks.length === receipt.taskUpdates.length &&
      new Set(receipt.tasks.map(task => task.taskId)).size === receipt.tasks.length &&
      new Set(receipt.taskUpdates.map(update => update.taskId)).size === receipt.taskUpdates.length,
    '用户修订的原任务或待更新目录缺失、重复');
    for (const task of receipt.tasks) {
      must(task.originalTask.id === task.taskId && digest(task.originalTask) === task.originalTaskSha256,
        '修订凭据的原任务字节不符');
      const ref = receipt.taskUpdates.find(update => update.taskId === task.taskId)!;
      const update = ref && store.get<GoalTaskConstraintUpdate>(goalTaskConstraintUpdateKind, ref.ref, owner);
      must(update, '用户修订的完整待更新规范缺失');
      const { id: updateId, sha256: updateSha, ...updateBody } = update;
      must(updateId === ref.ref && updateSha === ref.sha256 &&
        updateSha === digest(updateBody) && updateId === digest([goalTaskConstraintUpdateKind, owner, updateSha]) &&
        update.protocol === goalTaskConstraintUpdateKind && update.ownerId === owner &&
        update.goalId === goalId && update.sessionId === sessionId && update.projectId === projectId &&
        update.taskId === task.taskId && update.amendmentId === receipt.id &&
        update.originalTaskSha256 === task.originalTaskSha256 &&
        same(update.originalGoalBinding, task.originalTask.goalBinding) &&
        same(update.originalSourceBinding, task.originalTask.sourceBinding) &&
        same(update.originalSpecification, task.originalTask.contextPackage) &&
        update.originalAttemptId === task.originalTask.runtimeAttempt?.id &&
        update.originalGoalHash === receipt.originalContract.sha256 && update.currentGoalHash === contract.sha256 &&
        same(update.completeCurrentContract, contract) && update.classification === task.classification &&
        same(update.reasons, task.reasons) && update.state === 'pending-safe-boundary' && update.dataOnly === true &&
        update.grantsCompatibility === false && update.grantsPermissions === false && update.grantsAcceptance === false,
      '用户修订待更新规范的完整原文、身份或原任务绑定不符');
    }
    const expectedPlan = planImpact(receipt, contract, receipt.id);
    must(expectedPlan ? receipt.planImpact && same(pointer(expectedPlan), receipt.planImpact) &&
      same(store.get(goalPlanAmendmentImpactKind, expectedPlan.id, owner), expectedPlan) : !receipt.planImpact,
    '用户修订的原计划影响和历史证据目录不符');
    if (receipt.request.scope.kind === 'local') {
      const scope = localGoalAmendmentScope.parse(receipt.request.scope);
      must(scope.expectedGoalContractHash === contract.previousHash && receipt.main &&
        receipt.main.source.snapshot.sha256 === scope.expectedMainSourceSha256 &&
        hashText(receipt.main.contractText) === scope.expectedGameContractSha256,
      '用户局部修订的完整Goal、Main或开发合同预期版本不符');
      explicitGameContractDeclarations(receipt.main.contractText, scope);
      const recomputed: TaskImpact[] = [];
      for (const task of receipt.tasks) if (task.impact) {
        authenticateTaskImpact(store, owner, receipt, task);
        must(task.sources && task.originalContractText &&
          same(task.sources.main, receipt.main.source) &&
          same(analyzeGameContractImpact(task.originalContractText, receipt.main.contractText,
            task.originalTask, task.sources, scope, task.impact.protocol), task.impact),
        '用户局部修订的三份原源码依赖影响无法重现');
        const originalVersion = lineage.contracts.find(value =>
          value.sha256 === task.originalTask.goalBinding!.contractHash)!.version;
        const intervening = lineage.contracts.filter(value =>
          value.version > originalVersion && value.version < contract.version);
        must(intervening.every(value => byVersion.get(value.version)?.request.scope.kind === 'local'),
          '全局或未指定范围的中间用户修订不能产生局部兼容候选');
        const previousScope = intervening.flatMap(value =>
          byVersion.get(value.version)!.tasks.find(original => original.taskId === task.taskId)?.classification ===
            'unaffected-candidate' ? [] : ['previous-amendment-has-no-unaffected-task-candidate']);
        recomputed.push({ ...task, ...sourceClassification(task.impact,
          consumedMainConflicts(task.originalTask, task.sources, task.impact), previousScope) });
      } else {
        must(task.classification !== 'unaffected-candidate', '缺少原完整影响证据，不能推断无关');
        recomputed.push({ ...task, reasons: [...task.reasons] });
      }
      observedSourceClosure(recomputed);
      taskDependencyClosure(recomputed);
      must(recomputed.every(task => {
        const saved = receipt.tasks.find(value => value.taskId === task.taskId)!;
        return task.classification === saved.classification && same(task.reasons, saved.reasons);
      }), '修订候选或依赖失效分类偏离原始源码与真实前驱凭据');
    } else {
      must(same(receipt.request.scope, { kind: 'global' }) && !receipt.main, '用户修订范围不完整');
      const recomputed: TaskImpact[] = receipt.tasks.map(task => ({
        taskId: task.taskId, originalTask: task.originalTask, originalTaskSha256: task.originalTaskSha256,
        classification: 'affected', reasons: ['global-user-amendment'],
      }));
      taskDependencyClosure(recomputed);
      must(same(recomputed, receipt.tasks), '未指定范围的全局修订不能产生无关执行候选');
      if (contract.version > lineage.original.version) entirelyLocal = false;
    }
    if (contract.version > lineage.original.version) receipts.push(receipt);
    byVersion.set(contract.version, receipt);
  }
  return { lineage, receipts, entirelyLocal, grantsPermissions: false as const,
    grantsCompatibility: false as const, grantsAcceptance: false as const };
}

/** An immutable prefix of the authenticated actual chain. Later amendments
 * cannot silently replace the version a historical boundary consumed. */
export function readHistoricalGoalAmendmentLineage(store: Pick<Store, 'get' | 'list'>, owner: string,
  goalId: string, sessionId: string, projectId: string, originalHash: string, historicalHash: string) {
  const goal = store.get<AgentGoal>('agent-goal', goalId, owner);
  must(goal?.contractHash, '历史修订缺少当前真实Goal与完整前驱链');
  readGoalAmendmentLineage(store, owner, goalId, sessionId, projectId, originalHash, goal.contractHash);
  const prefix = readHistoricalGoalContractLineage(store, owner, {
    goalId, projectId, sessionId, originalHash, currentHash: goal.contractHash,
  }, historicalHash);
  return authenticateAmendmentLineage(store, owner, goalId, sessionId, projectId, prefix);
}
