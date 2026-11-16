import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { SubagentTaskContext } from './subagent-task-context.ts';
import { assertGameContractFormat } from './game-contract-format.ts';
import { resourcePath, overlaps } from './resource-leases.ts';
import { subagentExecutionRuns } from './subagent-recovery.ts';
import { contractSourceInventory, inspectContractSourceDependencies,
  type ContractSourcePacket } from './game-contract-source-dependencies.ts';
import { readGoalTaskConstraintBoundary, readHistoricalGoalTaskConstraintBoundary } from './goal-task-constraint-boundary.ts';
import { readGoalAmendmentLineage, readHistoricalGoalAmendmentLineage } from './goal-scoped-amendment.ts';
import { authenticateSubagentRecoveryAssignment, sameSubagentAssignmentAcrossRecovery } from './subagent-recovery-lineage.ts';

export const gameContractMigrationKind = 'game-contract-migration-v1';
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) :
  object(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
const equal = (a: unknown, b: unknown) => digest(canonical(a ?? null)) === digest(canonical(b ?? null));
function must(v: unknown, reason: string): asserts v {
  if (!v) throw Object.assign(Error(reason), { code: 'GAME_CONTRACT_MIGRATION_INVALID', statusCode: 409 });
}
const taskIdentity = (task: SubAgentTask) => ({
  id: task.id, agentId: task.agentId, projectId: task.projectId, sessionId: task.sessionId,
  parentRunId: task.parentRunId, goalBinding: task.goalBinding, sourceBinding: task.sourceBinding,
  role: task.role, objective: task.objective, acceptance: task.acceptance, writePaths: task.writePaths,
  dependsOn: task.dependsOn, baseSha256: task.baseSha256, contextPackage: task.contextPackage,
  upstreamDeliveries: task.upstreamDeliveries, consumedDependencies: task.consumedDependencies,
  dependencyPreparation: task.dependencyPreparation,
});
const goalIdentity = (goal: AgentGoal) => ({
  id: goal.id, projectId: goal.projectId, sessionId: goal.sessionId, objective: goal.objective,
  userConstraints: goal.userConstraints || [], contractHash: goal.contractHash,
  contractVersion: goal.contractVersion, acceptanceAnchors: goal.acceptanceAnchors || [],
});
function snapshot(v: EngineSnapshot) {
  must(v && digest(v.files) === v.sha256 &&
    v.totalBytes === v.files.reduce((n, f) => n + f.bytes, 0) &&
    v.files.every((f, i) => /^[a-f0-9]{64}$/u.test(f.sha256) &&
      Number.isSafeInteger(f.bytes) && f.bytes >= 0 && (!i || v.files[i - 1].path < f.path)),
    '迁移缺少完整、有序、可认证的源码基线');
}
interface Module {
  declaration: unknown;
  paths: string[];
  owner: string;
  dependencies: string[];
}
interface ContractGraph {
  modules: Map<string, Module>;
  edges: Array<{ producer: string; consumer: string }>;
}
function graph(contract: Record<string, unknown>): ContractGraph {
  const modules = contract.modules ?? contract.interfaces;
  must(object(modules) && Object.keys(modules).length, '局部迁移需要明确的具体模块集合');
  const result: ContractGraph = { modules: new Map(), edges: [] };
  const paths = new Map<string, string>();
  for (const [key, api] of Object.entries(modules)) {
    must(object(api), '语义模块无法证明局部依赖范围');
    const files = Array.isArray(api.paths) ? api.paths :
      typeof api.path === 'string' ? [api.path] : /[/.]/u.test(key) ? [key] : [];
    const owner = typeof api.owner === 'string' ? api.owner.replace(/^role:/u, '') : '';
    must(files.length && ['main', 'assets', 'gameplay', 'framework'].includes(owner),
      '局部迁移需要每个模块的具体文件及明确owner');
    must(api.dependsOn === undefined || Array.isArray(api.dependsOn) &&
      api.dependsOn.every(d => typeof d === 'string') && new Set(api.dependsOn).size === api.dependsOn.length,
      '局部迁移依赖声明无法解析');
    for (const path of files) {
      must(typeof path === 'string' && resourcePath(path) === path && !path.endsWith('/') &&
        !paths.has(path), '局部迁移文件范围不唯一');
      paths.set(path, key);
    }
    result.modules.set(key, { declaration: api, paths: files as string[], owner,
      dependencies: (api.dependsOn ?? []) as string[] });
  }
  const edge = (producer: string, consumer: string) => {
    must(result.modules.has(producer) && result.modules.has(consumer), '依赖生产者或消费者未声明');
    if (producer !== consumer && !result.edges.some(e => e.producer === producer && e.consumer === consumer))
      result.edges.push({ producer, consumer });
  };
  for (const [key, module] of result.modules)
    for (const dependency of module.dependencies) edge(
      result.modules.has(dependency) ? dependency : paths.get(dependency) ?? '', key);
  must(contract.events === undefined || object(contract.events),
    '旧事件名称列表无法证明局部迁移依赖范围');
  if (object(contract.events)) for (const event of Object.values(contract.events)) {
    must(object(event), '事件缺少具体生产和消费路径');
    must(object(event.producer) && typeof event.producer.path === 'string' &&
      Array.isArray(event.consumers) && event.consumers.every(c => object(c) && typeof c.path === 'string'),
      '角色名或未知事件依赖无法证明局部迁移范围');
    const producer = paths.get(event.producer.path) ?? '';
    for (const consumer of event.consumers as Array<{ path: string }>)
      edge(producer, paths.get(consumer.path) ?? '');
  }
  const active = new Set<string>(), done = new Set<string>();
  const visit = (key: string) => {
    must(!active.has(key), '局部迁移依赖存在循环');
    if (done.has(key)) return;
    active.add(key);
    for (const e of result.edges.filter(e => e.consumer === key)) visit(e.producer);
    active.delete(key); done.add(key);
  };
  for (const key of result.modules.keys()) visit(key);
  return result;
}
export interface GameContractImpact {
  protocol: 'game-contract-impact-v1' | 'game-contract-impact-v2';
  changedModules: string[];
  changedEvents: string[];
  globalFields: string[];
  affectedModules: string[];
  consumedModules: string[];
  consumedPaths: string[];
  originalInterfaceSha256: string;
  currentInterfaceSha256: string;
  compatible: boolean;
  reasons: string[];
}
export interface GameContractSources {
  baseline: ContractSourcePacket;
  main: ContractSourcePacket;
  branch: ContractSourcePacket;
}
export interface ExplicitGameContractScope {
  moduleIds: string[];
  eventIds: string[];
}
/** Admission validates user-selected identities against complete declarations,
 * without inventing a task or treating a role name as a module. */
export function explicitGameContractDeclarations(text: string, scope: ExplicitGameContractScope) {
  const contract = JSON.parse(text);
  must(object(contract), '用户局部范围缺少完整开发合同');
  assertGameContractFormat(contract,
    (contract.entry ?? contract.entryPoint) === 'project.godot' ? 'godot' : 'web');
  const declarations = graph(contract);
  must(scope.moduleIds.length + scope.eventIds.length > 0 &&
    new Set(scope.moduleIds).size === scope.moduleIds.length &&
    new Set(scope.eventIds).size === scope.eventIds.length &&
    scope.moduleIds.every(key => declarations.modules.has(key)) &&
    scope.eventIds.every(key => object(contract.events) && Object.hasOwn(contract.events, key)),
  '用户局部范围包含未声明、重复或空的模块/事件');
  return [...declarations.modules].map(([id, module]) => ({ id, paths: [...module.paths] }));
}
export function explicitGameContractScopeImpact(text: string, scope: ExplicitGameContractScope,
  source: ContractSourcePacket) {
  const modules = explicitGameContractDeclarations(text, scope);
  const contract = JSON.parse(text), declarations = graph(contract);
  const report = inspectContractSourceDependencies(source);
  const keyFor = (path: string) => modules.find(module => module.paths.includes(path))?.id;
  const complete = report.complete && source.files.every(file => keyFor(file.path)) &&
    report.edges.every(edge => keyFor(edge.producerPath) && keyFor(edge.consumerPath));
  const affected = new Set(scope.moduleIds);
  for (const key of scope.eventIds) {
    const event = contract.events[key];
    for (const path of [event.producer.path, ...event.consumers.map((consumer: { path: string }) => consumer.path)])
      affected.add(keyFor(path)!);
  }
  const edges = [...declarations.edges, ...report.edges.flatMap(edge => {
    const producer = keyFor(edge.producerPath), consumer = keyFor(edge.consumerPath);
    return producer && consumer ? [{ producer, consumer }] : [];
  })];
  let changed = true;
  while (changed) {
    changed = false;
    for (const edge of edges) if (affected.has(edge.producer) && !affected.has(edge.consumer)) {
      affected.add(edge.consumer); changed = true;
    }
  }
  return { modules, affectedModules: [...affected].sort(), complete,
    coverage: report.scope, unknowns: report.unknowns,
    grantsCompatibility: false as const, grantsAcceptance: false as const };
}
/** Complete declarations are compared. Prose has no scheduling semantics;
 * ambiguous/global changes refuse rather than guessing a smaller scope. */
export function analyzeGameContractImpact(beforeText: string, afterText: string,
  task: SubAgentTask, sources?: GameContractSources,
  explicitScope?: ExplicitGameContractScope,
  protocol: GameContractImpact['protocol'] = 'game-contract-impact-v2'): GameContractImpact {
  const empty: GameContractImpact = { protocol,
    changedModules: [], changedEvents: [], globalFields: [], affectedModules: [],
    consumedModules: [], consumedPaths: [], originalInterfaceSha256: digest(null),
    currentInterfaceSha256: digest(null), compatible: false, reasons: [] };
  try {
    must(['game-contract-impact-v1', 'game-contract-impact-v2'].includes(protocol),
      '源码影响算法版本未知');
    const before = JSON.parse(beforeText), after = JSON.parse(afterText);
    must(object(before) && object(after), '开发契约不是完整JSON对象');
    const engine = (before.entry ?? before.entryPoint) === 'project.godot' ? 'godot' : 'web';
    assertGameContractFormat(before, engine); assertGameContractFormat(after, engine);
    const old = graph(before), current = graph(after);
    must(sources, '缺少原基线、当前Main和实际私有源码依赖证据');
    // All executable files need concrete owners. A role named "assets" is
    // not a declaration that JS hidden in assets/ has no dependencies.
    for (const [packet, g] of [[sources.baseline, old], [sources.main, current], [sources.branch, old]] as const) {
      const report = inspectContractSourceDependencies(packet);
      must(report.complete, '源码依赖未知:' + report.unknowns.map(v => `${v.path}:${v.reason}`).join(';'));
      const keyFor = (path: string) => [...g.modules].find(([, m]) => m.paths.includes(path))?.[0];
      must(packet.files.every(f => keyFor(f.path)), '执行文件缺少完整模块归属');
      for (const edge of report.edges) {
        const producer = keyFor(edge.producerPath), consumer = keyFor(edge.consumerPath);
        must(producer && consumer, '源码导入生产者或消费者未在具体模块中声明');
        if (producer !== consumer && !g.edges.some(e => e.producer === producer && e.consumer === consumer))
          g.edges.push({ producer, consumer });
      }
    }
    const changedModules = [...new Set([...old.modules.keys(), ...current.modules.keys()])]
      .filter(key => !equal(old.modules.get(key)?.declaration, current.modules.get(key)?.declaration)).sort();
    const globalFields = [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter(key => !['modules', 'interfaces', 'events'].includes(key) && !equal(before[key], after[key])).sort();
    // Concrete modules may coexist with common API/time/resource conventions.
    // Preserve those complete conventions separately; a changed companion or
    // a competing file-level module collection cannot acquire local scope.
    const competingInterfaces = (contract: Record<string, unknown>) =>
      object(contract.modules) && object(contract.interfaces) &&
      Object.entries(contract.interfaces).some(([key, value]) =>
        object(value) && ['path', 'paths', 'owner', 'role'].some(field => Object.hasOwn(value, field)) ||
        /[/.]/u.test(key) && Array.isArray(value));
    if (protocol === 'game-contract-impact-v1') {
      // Immutable receipts retain the exact algorithm that produced them.
      if (('modules' in before) !== ('modules' in after) ||
          before.modules && before.interfaces || after.modules && after.interfaces)
        globalFields.push('module-schema');
    } else {
      if (('modules' in before) !== ('modules' in after) ||
          competingInterfaces(before) || competingInterfaces(after)) globalFields.push('module-schema');
      if (before.modules && after.modules && !equal(before.interfaces, after.interfaces))
        globalFields.push('interfaces');
    }
    const oldEvents = object(before.events) ? before.events : {};
    const newEvents = object(after.events) ? after.events : {};
    const changedEvents = [...new Set([...Object.keys(oldEvents), ...Object.keys(newEvents)])]
      .filter(key => !equal(oldEvents[key], newEvents[key])).sort();
    if ((!object(before.events) || !object(after.events)) && !equal(before.events, after.events))
      globalFields.push('events');
    const affected = new Set(changedModules);
    if (explicitScope) {
      must(Array.isArray(explicitScope.moduleIds) && Array.isArray(explicitScope.eventIds) &&
        explicitScope.moduleIds.length + explicitScope.eventIds.length > 0 &&
        new Set(explicitScope.moduleIds).size === explicitScope.moduleIds.length &&
        new Set(explicitScope.eventIds).size === explicitScope.eventIds.length,
      '用户局部范围必须明确选择互不重复的模块或事件');
      for (const key of explicitScope.moduleIds) {
        must(typeof key === 'string' && old.modules.has(key) && current.modules.has(key),
          '用户选择的模块不在已认证的完整合同中');
        affected.add(key);
      }
      for (const key of explicitScope.eventIds) {
        must(typeof key === 'string' && Object.hasOwn(oldEvents, key) && Object.hasOwn(newEvents, key),
          '用户选择的事件不在已认证的完整合同中');
        for (const [event, g] of [[oldEvents[key], old], [newEvents[key], current]] as const) {
          must(object(event) && object(event.producer) && Array.isArray(event.consumers),
            '用户选择的事件缺少具体生产和消费路径');
          for (const path of [event.producer.path, ...event.consumers.map(c => object(c) ? c.path : null)]) {
            const module = [...g.modules].find(([, m]) => m.paths.includes(path as string))?.[0];
            must(module, '用户选择的事件包含未知模块');
            affected.add(module);
          }
        }
      }
    }
    for (const key of changedEvents) {
      for (const [event, g] of [[oldEvents[key], old], [newEvents[key], current]] as const) {
        if (event === undefined) continue;
        if (!object(event) || !object(event.producer) || !Array.isArray(event.consumers)) {
          globalFields.push('events/' + key); continue;
        }
        for (const path of [event.producer.path, ...event.consumers.map(c => object(c) ? c.path : null)]) {
          const module = [...g.modules].find(([, m]) => m.paths.includes(path as string))?.[0];
          if (module) affected.add(module); else globalFields.push('events/' + key);
        }
      }
    }
    const edges = [...old.edges, ...current.edges];
    let changed = true;
    while (changed) {
      changed = false;
      for (const e of edges) if (affected.has(e.producer) && !affected.has(e.consumer)) {
        affected.add(e.consumer); changed = true;
      }
    }
    const consumed = new Set([...old.modules, ...current.modules].filter(([, m]) => m.owner === task.role.id &&
      m.paths.some(path => task.writePaths.some(scope => overlaps(scope, path)))).map(([key]) => key));
    // Assets can be declared separately from code modules. No other role gets
    // a default dependency-free scope from an absent module assignment.
    const separateAssets = task.role.id === 'assets' && task.writePaths.length &&
      task.writePaths.every(path => path.startsWith('assets/') &&
        /\.(?:png|jpe?g|webp|gif|avif|wav|mp3|ogg|mp4|webm)$/iu.test(path));
    // The native initial-production protocol already grants a data handoff
    // directory. It is not a code module or a new permission. All executable
    // inventories and reference edges were authenticated above; unowned code,
    // imported handoff data and unknown file formats still refuse.
    const hostDataHandoff = (scope: string) => task.assetHandoffProtocol === 'incremental-production-v1' &&
      !task.assetHandoffRequirement && task.role.id === 'assets' && task.role.kind === 'implementer' &&
      task.role.writePaths.includes(scope) && scope.startsWith('handoffs/assets/') && scope.endsWith('/') &&
      resourcePath(scope) === scope &&
      [sources.baseline, sources.main, sources.branch].every(packet =>
        !packet.files.some(file => overlaps(scope, file.path)) &&
        packet.snapshot.files.filter(file => overlaps(scope, file.path)).every(file =>
          /\.(?:json|png|jpe?g|webp|gif|avif|wav|mp3|ogg|mp4|webm)$/iu.test(file.path)));
    const handoffOnly = protocol === 'game-contract-impact-v2' && task.writePaths.length &&
      task.writePaths.every(hostDataHandoff);
    must(consumed.size || separateAssets || handoffOnly, '职责未被具体模块完整覆盖');
    if (!separateAssets) must(task.writePaths.every(scope =>
      [...consumed].some(key => old.modules.get(key)?.paths.some(path => overlaps(scope, path))) ||
      hostDataHandoff(scope)),
      '职责包含合同未声明的写入范围');
    changed = true;
    while (changed) {
      changed = false;
      for (const e of edges) if (consumed.has(e.consumer) && !consumed.has(e.producer)) {
        consumed.add(e.producer); changed = true;
      }
    }
    const consumedModules = [...consumed].sort();
    const view = (g: ContractGraph) => consumedModules.map(key => [key, g.modules.get(key)?.declaration]);
    const impacted = consumedModules.filter(key => affected.has(key));
    return { ...empty, changedModules, changedEvents, globalFields: [...new Set(globalFields)].sort(),
      affectedModules: [...affected].sort(), consumedModules,
      consumedPaths: [...new Set(consumedModules.flatMap(key =>
        old.modules.get(key)?.paths ?? current.modules.get(key)!.paths))].sort(),
      originalInterfaceSha256: digest(canonical(view(old))),
      currentInterfaceSha256: digest(canonical(view(current))),
      compatible: !globalFields.length && !impacted.length && equal(view(old), view(current)),
      reasons: [...globalFields.map(key => 'global-field-changed:' + key),
        ...impacted.map(key => 'responsibility-or-consumed-interface-changed:' + key),
        ...(!globalFields.length && !impacted.length ?
          ['role-and-upstream-declarations-and-observed-imports-unchanged'] : [])] };
  } catch (error) { return { ...empty, reasons: ['impact-scope-unknown:' + (error as Error).message] }; }
}
export interface GameContractMigration {
  id: string;
  sha256: string;
  protocol: typeof gameContractMigrationKind;
  ownerId: string;
  taskId: string;
  taskIdentitySha256: string;
  originalTask: SubAgentTask;
  originalTaskSha256: string;
  originalAttempt: unknown;
  goal: ReturnType<typeof goalIdentity>;
  originalGoal: AgentGoal;
  originalGoalSha256: string;
  currentGoal?: ReturnType<typeof goalIdentity>;
  goalConstraintBoundary?: { ref: string; sha256: string; currentGoalHash: string };
  userGoalContract?: unknown;
  originalContract: { text: string; sha256: string };
  currentContract: { text: string; sha256: string };
  /** New observations of the same interface/Goal retain separate source
   * identities. Older delivery-pinned records remain unchanged. */
  observationSourceSha256?: string;
  baseline: EngineSnapshot;
  comparedMain: EngineSnapshot;
  sources: GameContractSources;
  impact: GameContractImpact;
  createdAt: string;
  filesApplied: false;
  grantsPermissions: false;
  grantsAcceptance: false;
}
function recordId(owner: string, task: SubAgentTask, currentSha256: string, currentGoalHash?: string,
  observationSourceSha256?: string) {
  return digest([gameContractMigrationKind, owner, taskIdentity(task), currentSha256,
    ...(currentGoalHash && currentGoalHash !== task.goalBinding?.contractHash ? [currentGoalHash] : []),
    ...(observationSourceSha256 ? [{ observationSourceSha256 }] : [])]);
}
function authenticateOriginal(store: Pick<Store, 'get' | 'list'>, owner: string, task: SubAgentTask,
  goal: AgentGoal, historical?: GameContractMigration) {
  if ((task.runtimeAttempt?.number ?? 0) > 1 ||
    (store.get<SubAgentTask>('subagent-task', task.id, owner)?.runtimeAttempt?.number ?? 0) > 1)
    task = authenticateSubagentRecoveryAssignment(store, owner, task);
  const compatibility = goal.contractHash !== task.goalBinding?.contractHash
    ? historical
      ? historical.goalConstraintBoundary && readHistoricalGoalTaskConstraintBoundary(
        store, owner, task, historical.goalConstraintBoundary)
      : readGoalTaskConstraintBoundary(store, owner, task)
    : undefined;
  const lineage = compatibility ? (historical ? readHistoricalGoalAmendmentLineage : readGoalAmendmentLineage)(
    store, owner, goal.id, task.sessionId, task.projectId, task.goalBinding!.contractHash, goal.contractHash!) : undefined;
  // This is an actual historical host Goal from the authenticated first user
  // receipt, not a synthesized old Goal made from the current mutable cache.
  const assignmentGoal = lineage?.receipts[0]?.originalGoal ?? goal;
  must(task.goalBinding && task.sourceBinding && task.baseSha256 && task.runtimeAttempt &&
    !task.userStop && task.cancellation?.origin !== 'user' && task.role.kind === 'implementer' &&
    !['stale', 'contradicted', 'cancelled'].includes(task.status) &&
    goal.id === task.goalBinding.goalId && (goal.contractHash === task.goalBinding.contractHash || compatibility) &&
    assignmentGoal.contractHash === task.goalBinding.contractHash &&
    goal.projectId === task.projectId && goal.sessionId === task.sessionId,
    '迁移不能改变用户Goal、职责或恢复显式停止的任务');
  must(subagentExecutionRuns(store, owner, task).has(task.runtimeAttempt.id), '迁移缺少原宿主attempt');
  const baseline = store.get<{ snapshot: EngineSnapshot }>('subagent-base', task.id, owner)?.snapshot;
  must(baseline && baseline.sha256 === task.baseSha256 &&
    baseline.sha256 === task.sourceBinding.sourceSha256, '迁移原始源码绑定不符');
  snapshot(baseline);
  const context = task.contextPackage && store.get<SubagentTaskContext>(
    'subagent-task-context-v1', task.contextPackage.ref, owner);
  must(context, '迁移缺少原完整任务规范');
  const { id: _, sha256: contextSha, ...body } = context;
  must(context.protocol === 'lightmao-subagent-task-context-v1' &&
    context.dataOnly === true && context.grantsPermissions === false && context.grantsAcceptance === false &&
    digest(body) === contextSha && contextSha === context.id &&
    contextSha === task.contextPackage!.sha256 && context.binding.ownerId === owner &&
    context.binding.taskId === task.id && context.binding.projectId === task.projectId &&
    context.binding.sessionId === task.sessionId && context.binding.sourceSha256 === task.baseSha256 &&
    context.binding.agentId === (task.agentId || task.id) &&
    context.binding.roleSha256 === digest(task.role) &&
    context.binding.objectiveSha256 === sha(task.objective) &&
    context.binding.acceptanceSha256 === sha(task.acceptance) &&
    context.binding.writePathsSha256 === digest(task.writePaths) &&
    equal(context.binding.goalBinding, task.goalBinding) &&
    context.binding.contractSha256 === task.sourceBinding.contractSha256 &&
    equal(context.binding.consumedDependencies, task.consumedDependencies) &&
    equal(context.binding.dependencyPreparation, task.dependencyPreparation) &&
    context.goalIdentity === digest(goalIdentity(assignmentGoal)) &&
    context.fields.every(f => sha(f.text) === f.sha256), '迁移原完整规范或用户约束无法认证');
  const assignmentPolicy = JSON.parse(context.fields.find(f => f.id === 'goal')?.text ?? 'null');
  must(assignmentPolicy && assignmentPolicy.evidencePolicy === goal.evidencePolicy &&
    assignmentPolicy.visualMinScore === goal.visualMinScore,
    '用户验收方式已变化，不能继续原合同迁移');
  for (const reference of context.references) {
    const current = store.get<{ projectId: string; status: string; sha256: string }>(
      'reference-media', reference.id, owner);
    must(current && current.projectId === task.projectId && current.status === 'ready' &&
      current.sha256 === reference.sha256, '迁移原片引用已变化');
  }
  for (const field of context.fields) {
    const p = field.provenance;
    if (p.kind !== 'original-reference-observation') continue;
    const detail = store.get<{ projectId: string; sessionId: string; runId: string; sha256: string }>(
      'tool-detail', String(p.originalToolRef), owner);
    const payload = store.get<{ text: string }>('tool-payload', String(p.originalToolRef), owner);
    must(detail && payload && detail.projectId === p.originalProjectId &&
      detail.sessionId === p.originalSessionId && detail.runId === p.originalRunId &&
      detail.sha256 === p.originalToolSha256 && sha(payload.text) === detail.sha256,
      '迁移引用的原片观察归档无法认证');
  }
  const originalText = context.fields.find(f => f.id === 'contract')?.text;
  must(originalText && sha(originalText) === task.sourceBinding.contractSha256 &&
    baseline.files.find(f => f.path === task.sourceBinding!.contractPath)?.sha256 === sha(originalText),
    '迁移缺少原冻结合同完整字节');
  const userGoalContract = store.get<Record<string, unknown>>(
    'goal-contract', `${assignmentGoal.id}:v${assignmentGoal.contractVersion}`, owner);
  if (userGoalContract) {
    const { sha256, ...body } = userGoalContract;
    must(digest(body) === sha256 && sha256 === assignmentGoal.contractHash &&
      userGoalContract.goalId === assignmentGoal.id && userGoalContract.projectId === task.projectId &&
      userGoalContract.sessionId === task.sessionId && userGoalContract.objective === assignmentGoal.objective &&
      equal(userGoalContract.userConstraints, assignmentGoal.userConstraints || []),
      '迁移用户Goal原始契约记录不符');
  }
  return { baseline, originalText, userGoalContract, assignmentGoal, compatibility };
}
function assertSource(task: SubAgentTask, impact: GameContractImpact,
  baseline: EngineSnapshot, current: EngineSnapshot) {
  snapshot(current);
  const before = new Map(baseline.files.map(f => [f.path, f.sha256]));
  const now = new Map(current.files.map(f => [f.path, f.sha256]));
  const paths = new Set([...before.keys(), ...now.keys(), ...impact.consumedPaths]);
  for (const path of paths) {
    if (!impact.consumedPaths.includes(path) && !task.writePaths.some(scope => overlaps(scope, path))) continue;
    const change = task.changes.find(c => c.path === path);
    must(before.get(path) === now.get(path) || ['verified', 'merged'].includes(task.status) &&
      change && change.before === (before.get(path) ?? null) && change.after === now.get(path),
      '迁移相关职责或消费源码冲突:' + path);
  }
}
function assertUnobservedMainSource(task: SubAgentTask, record: GameContractMigration, current: EngineSnapshot) {
  const observed = new Map(contractSourceInventory(record.comparedMain).map(f => [f.path, f.sha256]));
  const now = new Map(contractSourceInventory(current).map(f => [f.path, f.sha256]));
  for (const path of new Set([...observed.keys(), ...now.keys()])) {
    if (observed.get(path) === now.get(path)) continue;
    const change = task.changes.find(c => c.path === path);
    must(['verified', 'merged'].includes(task.status) && change &&
      change.before === (observed.get(path) ?? null) && change.after === now.get(path),
      '当前Main包含迁移回执尚未观察的执行源码:' + path);
  }
}
export function installGameContractMigrationRecords(store: Store) {
  store.db.exec(`CREATE TRIGGER IF NOT EXISTS immutable_game_contract_migration_update
    BEFORE UPDATE ON records WHEN OLD.kind='${gameContractMigrationKind}'
    BEGIN SELECT RAISE(ABORT,'immutable game contract migration'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_game_contract_migration_delete
    BEFORE DELETE ON records WHEN OLD.kind='${gameContractMigrationKind}'
    BEGIN SELECT RAISE(ABORT,'immutable game contract migration'); END;`);
}
export function readGameContractMigration(store: Pick<Store, 'get' | 'list'>, owner: string, task: SubAgentTask,
  currentSha256: string, current?: EngineSnapshot): GameContractMigration | undefined {
  return findCurrentMigration(store, owner, task, currentSha256, current);
}
/** Only the existing full-source collector can use absence to prepare another
 * observation. This lookup grants no current applicability to unobserved code. */
export function findGameContractMigrationForObservation(store: Pick<Store, 'get' | 'list'>,
  owner: string, task: SubAgentTask, currentSha256: string, current: EngineSnapshot) {
  return findCurrentMigration(store, owner, task, currentSha256, current, true);
}
function findCurrentMigration(store: Pick<Store, 'get' | 'list'>, owner: string, task: SubAgentTask,
  currentSha256: string, current?: EngineSnapshot, preparingObservation = false): GameContractMigration | undefined {
  const goal = store.get<AgentGoal>('agent-goal', task.goalBinding!.goalId, owner);
  must(goal, '迁移缺少当前真实用户Goal');
  const records = store.list<GameContractMigration>(gameContractMigrationKind, owner).filter(record =>
    record.taskId === task.id && record.currentContract.sha256 === currentSha256 &&
    (record.currentGoal?.contractHash ?? record.goal.contractHash) === goal.contractHash)
    .sort((a, b) => Number(b.comparedMain.sha256 === current?.sha256) -
      Number(a.comparedMain.sha256 === current?.sha256) ||
      b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  for (const record of records) {
    authenticateMigration(store, owner, task, goal, record, currentSha256);
    if (current && !observedMainSource(task, record, current)) continue;
    return authenticateMigration(store, owner, task, goal, record, currentSha256, current);
  }
  if (current && records.length && !preparingObservation)
    assertUnobservedMainSource(task, records[0], current);
}
function observedMainSource(task: SubAgentTask, record: GameContractMigration, current: EngineSnapshot) {
  const observed = new Map(contractSourceInventory(record.comparedMain).map(f => [f.path, f.sha256]));
  const now = new Map(contractSourceInventory(current).map(f => [f.path, f.sha256]));
  return [...new Set([...observed.keys(), ...now.keys()])].every(path => {
    if (observed.get(path) === now.get(path)) return true;
    const change = task.changes.find(c => c.path === path);
    return ['verified', 'merged'].includes(task.status) && change &&
      change.before === (observed.get(path) ?? null) && change.after === now.get(path);
  });
}
function authenticateMigration(store: Pick<Store, 'get' | 'list'>, owner: string, task: SubAgentTask,
  goal: AgentGoal, record: GameContractMigration, currentSha256: string, current?: EngineSnapshot,
  historical = false) {
  task = authenticateSubagentRecoveryAssignment(store, owner, task);
  const id = recordId(owner, task, currentSha256, goal.contractHash, record.observationSourceSha256);
  const { id: _, sha256: __, ...body } = record;
  const original = authenticateOriginal(store, owner, task, goal, historical ? record : undefined);
  // A migration retains the exact boundary and attempt that originally proved
  // its source comparison. Current execution independently needs the current
  // attempt's boundary from authenticateOriginal; the old pointer is never
  // retagged or copied into the recovered attempt.
  const boundary = record.goalConstraintBoundary &&
    readHistoricalGoalTaskConstraintBoundary(store, owner, task, record.goalConstraintBoundary);
  must(goal && digest(body) === record.sha256 && record.id === id &&
    record.protocol === gameContractMigrationKind && record.ownerId === owner && record.taskId === task.id &&
    record.taskIdentitySha256 === digest(taskIdentity(task)) &&
    digest(record.originalTask) === record.originalTaskSha256 &&
    equal(taskIdentity(record.originalTask), taskIdentity(task)) &&
    sameSubagentAssignmentAcrossRecovery(store, owner, record.originalTask, task) &&
    equal(record.goal, goalIdentity(original.assignmentGoal)) &&
    (original.compatibility ? boundary && boundary.sha256 === record.goalConstraintBoundary!.sha256 &&
      record.goalConstraintBoundary!.currentGoalHash === goal.contractHash &&
      boundary.currentGoalHash === goal.contractHash &&
      (historical || original.compatibility.boundary.attemptId === task.runtimeAttempt!.id) &&
      equal(record.currentGoal, goalIdentity(goal)) : !record.goalConstraintBoundary && !record.currentGoal) &&
    digest(record.originalGoal) === record.originalGoalSha256 &&
    equal(goalIdentity(record.originalGoal), record.goal) &&
    record.originalGoal.evidencePolicy === goal.evidencePolicy &&
    record.originalGoal.visualMinScore === goal.visualMinScore && record.filesApplied === false &&
    record.grantsPermissions === false && record.grantsAcceptance === false &&
    (!record.observationSourceSha256 || record.observationSourceSha256 === record.comparedMain.sha256) &&
    record.currentContract.sha256 === currentSha256 && sha(record.currentContract.text) === currentSha256,
    '迁移回执的原身份、Goal、合同或完整字节不符');
  must(original.originalText === record.originalContract.text &&
    sha(original.originalText) === record.originalContract.sha256 &&
    equal(original.baseline, record.baseline) &&
    equal(record.userGoalContract, original.userGoalContract) &&
    equal(record.originalAttempt, store.get('subagent-execution-attempt', record.originalTask.runtimeAttempt!.id, owner)),
    '迁移原基线、原合同或原attempt已变化');
  must(record.sources && equal(record.sources.baseline.snapshot, record.baseline) &&
    equal(record.sources.main.snapshot, record.comparedMain),
    '迁移缺少实际原始源码依赖证据');
  snapshot(record.sources.branch.snapshot);
  const impact = analyzeGameContractImpact(record.originalContract.text, record.currentContract.text,
    task, record.sources, undefined, record.impact.protocol);
  must(impact.compatible && equal(impact, record.impact) &&
    record.comparedMain.files.find(f => f.path === task.sourceBinding!.contractPath)?.sha256 === currentSha256,
    '迁移影响分析或目标合同快照不符');
  assertSource(record.originalTask, impact, record.baseline, record.comparedMain);
  if (current) {
    must(current.files.find(f => f.path === task.sourceBinding!.contractPath)?.sha256 === currentSha256,
      '迁移目标合同不在当前源码快照中');
    assertSource(task, impact, record.baseline, current);
    assertUnobservedMainSource(task, record, current);
  }
  return record;
}
/** Authenticates the exact immutable migration pinned by an original delivery.
 * Later constraints must not rewrite its Goal, attempt, baseline or pointers.
 * Current execution requires a separate current migration/applicability check. */
export function readHistoricalGameContractMigration(store: Pick<Store, 'get' | 'list'>,
  owner: string, task: SubAgentTask, pointer: { ref: string; sha256: string; currentContractSha256: string },
  source?: EngineSnapshot) {
  const record = store.get<GameContractMigration>(gameContractMigrationKind, pointer.ref, owner);
  must(record && record.id === pointer.ref && record.sha256 === pointer.sha256 &&
    digest((({ id: _, sha256: __, ...body }) => body)(record)) === record.sha256 &&
    record.currentContract.sha256 === pointer.currentContractSha256 && task.goalBinding,
  '历史迁移的原完整凭据或交付指针无法认证');
  const actual = store.get<AgentGoal>('agent-goal', task.goalBinding.goalId, owner);
  must(actual?.contractHash, '历史迁移缺少当前真实Goal');
  const historicalHash = record.currentGoal?.contractHash ?? record.goal.contractHash;
  const lineage = actual.contractHash !== historicalHash ? readGoalAmendmentLineage(store, owner,
    actual.id, task.sessionId, task.projectId, task.goalBinding.contractHash, actual.contractHash) : undefined;
  // The next genuine user receipt retained this actual historical Goal. Never
  // reconstruct it by replacing the hash/constraints in the mutable Goal.
  const goal = lineage ? lineage.receipts.find(value =>
    value.originalGoal.contractHash === historicalHash)?.originalGoal : actual;
  must(goal && goal.contractHash === historicalHash, '迁移当时的真实完整Goal不在认证用户修订中');
  return authenticateMigration(store, owner, task, goal, record, pointer.currentContractSha256, source, true);
}
/** Called only after actual private contract and Main snapshot checks. Original
 * Task/attempt/specification records remain unchanged. No worker restart. */
export function prepareGameContractMigration(store: Store, owner: string, task: SubAgentTask,
  goal: AgentGoal, privateContractText: string, currentContractText: string, current: EngineSnapshot,
  sources: GameContractSources) {
  const original = authenticateOriginal(store, owner, task, goal);
  must(privateContractText === original.originalText, '实际私有工程合同与原完整规范不符');
  const currentSha256 = sha(currentContractText), impact = analyzeGameContractImpact(
    original.originalText, currentContractText, task, sources);
  must(impact.compatible, '局部契约不兼容:' + impact.reasons.join(';'));
  must(current.files.find(f => f.path === task.sourceBinding!.contractPath)?.sha256 === currentSha256,
    '迁移目标合同与实际Main源码快照不符');
  assertSource(task, impact, original.baseline, current);
  must(equal(sources.baseline.snapshot, original.baseline) && equal(sources.main.snapshot, current) &&
    sources.branch.snapshot.files.find(f => f.path === task.sourceBinding!.contractPath)?.sha256 ===
      task.sourceBinding!.contractSha256, '迁移实际源码依赖快照或私有合同身份不符');
  if (['reported', 'verified', 'merged'].includes(task.status))
    must(sources.branch.snapshot.sha256 === task.branchSha256, '迁移私有交付源码在检查期间变化');
  const existing = findGameContractMigrationForObservation(store, owner, task, currentSha256, current);
  if (existing) {
    const pinned = analyzeGameContractImpact(original.originalText, currentContractText,
      task, sources, undefined, existing.impact.protocol);
    must(pinned.compatible && equal(pinned, existing.impact),
      '实际源码导入改变了原迁移影响范围，需重新协调职责');
    return existing;
  }
  const body = {
    protocol: gameContractMigrationKind as typeof gameContractMigrationKind, ownerId: owner, taskId: task.id,
    taskIdentitySha256: digest(taskIdentity(task)), originalTask: task,
    originalTaskSha256: digest(task),
    originalAttempt: store.get('subagent-execution-attempt', task.runtimeAttempt!.id, owner),
    goal: goalIdentity(original.assignmentGoal), originalGoal: original.assignmentGoal,
    originalGoalSha256: digest(original.assignmentGoal),
    ...(original.compatibility ? { currentGoal: goalIdentity(goal), goalConstraintBoundary: {
      ref: original.compatibility.id, sha256: original.compatibility.sha256,
      currentGoalHash: goal.contractHash!,
    } } : {}),
    ...(original.userGoalContract ? { userGoalContract: original.userGoalContract } : {}),
    originalContract: { text: original.originalText, sha256: sha(original.originalText) },
    currentContract: { text: currentContractText, sha256: currentSha256 }, baseline: original.baseline,
    comparedMain: current, observationSourceSha256: current.sha256, sources, impact, createdAt: new Date().toISOString(),
    filesApplied: false as const, grantsPermissions: false as const, grantsAcceptance: false as const,
  };
  const record: GameContractMigration = { id: recordId(owner, task, currentSha256, goal.contractHash, current.sha256),
    sha256: digest(body), ...body };
  store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING')
    .run(gameContractMigrationKind, record.id, owner, JSON.stringify(record));
  // A competing host may have saved the same compatibility with a different
  // observation time. Authenticate the winner rather than overwrite it.
  return readGameContractMigration(store, owner, task, currentSha256, current)!;
}
