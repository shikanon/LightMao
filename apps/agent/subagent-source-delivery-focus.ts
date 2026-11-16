import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { SubagentProgressSnapshot } from './collaboration-policy.ts';
import type { ModuleLinkReport } from './module-link-analysis.ts';
import { moduleSourceExtension } from './module-link-analysis.ts';
import { hasObservedSourceImplementationScope } from './subagent-source-contract.ts';
import { subagentSourceSubmissionPrerequisites } from './subagent-source-submission.ts';
import { verifiedModuleLinkReport, moduleLinksFromToolValue } from './module-link-context.ts';
import type { SubagentGodotSourceChecks } from './subagent-godot-source-check.ts';

const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const KIND = 'subagent-source-delivery-focus-v1';
const godotSourceExtension = /\.gd$/iu;
export interface SourceDeliveryState {
  task: SubAgentTask;
  progress: SubagentProgressSnapshot;
  source: EngineSnapshot;
}
export interface SourceDeliveryFocus {
  protocol: 'subagent-source-delivery-focus-v1';
  ownerId: string;
  taskId: string;
  projectId: string;
  sessionId: string;
  attemptId: string;
  bindingSha256: string;
  sourceSha256: string;
  tool: 'inspect_module_links' | 'submit_subagent_source';
  path?: string;
  key: string;
  text: string;
  grantsAcceptance: false;
}
const minted = new WeakMap<SourceDeliveryFocus, string>();
const taskBinding = (task: SubAgentTask) => digest({
  id: task.id, project: task.projectId, session: task.sessionId,
  role: task.role, acceptance: task.acceptance, objective: task.objective,
  goal: task.goalBinding, source: task.sourceBinding, base: task.baseSha256,
  paths: task.writePaths, attempt: task.runtimeAttempt?.id,
});
function claimId(focus: SourceDeliveryFocus) {
  return digest([KIND, focus.ownerId, focus.taskId, focus.sourceSha256, focus.tool, focus.path]);
}
const issued = (focus: SourceDeliveryFocus) => minted.get(focus) === digest(focus);
function fullRead(progress: SubagentProgressSnapshot, file: EngineSnapshot['files'][number]) {
  const row = progress.readCoverage.find(([key]) => key === 'project-file:' + file.path)?.[1];
  return row?.sha256 === file.sha256 && row.totalChars > 0 &&
    row.ranges.length === 1 && row.ranges[0][0] === 0 &&
    row.ranges[0][1] === row.totalChars;
}

/** This stores only actual host tool results. It never turns text in a memory,
 * model summary or a tool's requested arguments into a static source check. */
export class SourceDeliveryLinks {
  private reports = new Map<string, ModuleLinkReport>();
  record(name: string, result: unknown, isError: boolean) {
    if (isError) return;
    const raw = result as { content?: { type: string; text?: string }[];
      details?: { failed?: boolean } } | undefined;
    if (!raw || raw.details?.failed || !Array.isArray(raw.content)) return;
    try {
      const value = JSON.parse(raw.content.filter(p => p.type === 'text').map(p => p.text ?? '').join('\n'));
      const report = verifiedModuleLinkReport(moduleLinksFromToolValue(name, value));
      if (report) this.reports.set(report.entry, report);
    } catch { /* A malformed observation remains unknown. */ }
  }
  current(path: string, source: EngineSnapshot) {
    const report = this.reports.get(path);
    if (!report || report.filesOmitted ||
      report.files.some(f => !source.files.some(current =>
        f.path === current.path && f.sha256 === current.sha256 && f.bytes === current.bytes)))
      return;
    return report;
  }
}

/** Native checkpoint state and a fresh worker snapshot are required. Selection
 * neither resets a checkpoint nor makes a new turn, extends a deadline, writes
 * source or submits on the model's behalf. Unknown scope keeps ordinary tools. */
export function sourceDeliveryFocus(
  store: Pick<Store, 'get'>, owner: string, state: SourceDeliveryState,
  tools: readonly string[], links: SourceDeliveryLinks,
  godotChecks?: SubagentGodotSourceChecks,
): SourceDeliveryFocus | undefined {
  const { task, progress, source } = state;
  if (task.status !== 'running' || !task.runtimeAttempt?.id || task.sourceSubmission ||
    !hasObservedSourceImplementationScope(task, tools) ||
    !subagentSourceSubmissionPrerequisites.every(name => tools.includes(name)) ||
    progress.version !== 1 || progress.stopped || progress.waitingExternal ||
    progress.unchanged < 1 || digest(source.files) !== source.sha256 ||
    source.files.find(f => f.path === task.sourceBinding!.contractPath)?.sha256 !==
      task.sourceBinding!.contractSha256 ||
    task.writePaths.some(p => p.endsWith('/')))
    return;
  // Exact assigned files must all exist, so a first module does not prematurely
  // substitute a partial handoff for the original complete delegated scope.
  const files = task.writePaths.map(path => source.files.find(f => f.path === path));
  if (!files.length || files.length > 16 || files.some(f => !f ||
    !(moduleSourceExtension.test(f.path) || godotSourceExtension.test(f.path)) ||
    !fullRead(progress, f)) ||
    !files.some(f => progress.selfWritten.includes(f!.path)))
    return;
  // GDScript uses the existing truthful source submission debt. It must never
  // be sent to the JS parser or obtain a fabricated complete static report.
  const checked = files.map(f => moduleSourceExtension.test(f!.path)
    ? links.current(f!.path, source) : undefined);
  // Confirmed faults remain implementation work. Repeated readings do not
  // turn the fault into an acceptable complete delivery.
  if (checked.some(report => report?.status === 'faults')) return;
  const uninspected = files.find((f, index) =>
    moduleSourceExtension.test(f!.path) && !checked[index]);
  const tool = uninspected ? 'inspect_module_links' : 'submit_subagent_source';
  if (!uninspected && checked.some((report, index) =>
    moduleSourceExtension.test(files[index]!.path) &&
    (!report?.complete || report.status !== 'no_confirmed_fault'))) return;
  const nativeChecks = files.filter(f => godotSourceExtension.test(f!.path))
    .map(f => godotChecks?.current(f!.path, source)).filter(c => c !== undefined);
  if (nativeChecks.some(c => c.status === 'faults')) return;
  const nativeStaticDebt = files.filter(f => godotSourceExtension.test(f!.path) &&
    !nativeChecks.some(c => c.path === f!.path && c.status === 'passed'))
    .map(f => '尚未进行该文件类型的静态源码检查：' + f!.path);
  const focus: SourceDeliveryFocus = {
    protocol: KIND, ownerId: owner, taskId: task.id, projectId: task.projectId,
    sessionId: task.sessionId, attemptId: task.runtimeAttempt.id,
    bindingSha256: taskBinding(task), sourceSha256: source.sha256,
    tool, ...(uninspected ? { path: uninspected.path } : {}), key: '', text: '',
    grantsAcceptance: false,
  };
  focus.key = claimId(focus);
  if (store.get(KIND, focus.key, owner)) return;
  focus.text = '宿主观察到当前分派源码已全量读完，连续检查点没有新增源变更或观察。' +
    (uninspected
      ? '本次先调用inspect_module_links检查下列当前模块，得到原静态诊断后继续处理。'
      : '本次调用submit_subagent_source交回当前源码审阅。summary说明实际实现；remaining完整保留未实现、未知机制、待接线和待运行事项，不能把静态检查说成API/玩法或完整还原验收。') +
    (nativeStaticDebt.length
      ? '\n以下GDScript尚未取得当前版本的原生编译回执；remaining须明确写出需主Agent进行Godot原生检查和集成的具体待办，不能传[]或声称检查通过。宿主提交工具仍会保留以下检查债务：' +
        nativeStaticDebt.join('；')
      : '') +
    (nativeChecks.length
      ? '\n宿主已认证当前完整源码版本的Godot原生编译回执；它只覆盖编译器检查，接口/API语义、主工程集成、运行、真实输入和完整视听仍未核验。remaining保留实际未完事项，不重复声称这些文件从未编译。'
      : '') +
    '\n<source_delivery_focus data_only="true">' +
    JSON.stringify({ key: focus.key, taskId: task.id, sourceSha256: source.sha256,
      tool, ...(uninspected ? { path: uninspected.path } : {}),
      assignedFiles: files, acceptanceSha256: digest(task.acceptance),
      sourceChecks: checked.map(r => r ? { entry: r.entry, status: r.status,
        complete: r.complete, sourceSnapshotSha256: r.sourceSnapshotSha256 } : null),
      ...(nativeStaticDebt.length ? { nativeStaticDebt } : {}),
      ...(nativeChecks.length ? { nativeChecks } : {}),
      originalStopConditions: task.stopConditions, grantsAcceptance: false }) +
    '</source_delivery_focus>';
  minted.set(focus, digest(focus));
  return focus;
}

/** The source/scope recheck must be fresh at the final native wire boundary.
 * SQLite's unique insert makes each source/step a single request opportunity,
 * including across native recovery. Failed dispatches do not mint extra turns. */
export function claimSourceDeliveryFocus(
  store: Pick<Store, 'db'>, owner: string, focus: SourceDeliveryFocus,
  state: SourceDeliveryState,
) {
  if (!issued(focus) || focus.ownerId !== owner || focus.key !== claimId(focus) ||
    state.task.status !== 'running' || state.progress.stopped ||
    state.progress.waitingExternal || state.progress.unchanged < 1 ||
    taskBinding(state.task) !== focus.bindingSha256 ||
    digest(state.source.files) !== state.source.sha256 ||
    state.source.sha256 !== focus.sourceSha256)
    return false;
  const data = JSON.stringify({ id: focus.key, ownerId: owner, taskId: focus.taskId,
    sourceSha256: focus.sourceSha256, attemptId: focus.attemptId,
    tool: focus.tool, path: focus.path, dispatched: true, grantsAcceptance: false });
  return store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING')
    .run(KIND, focus.key, owner, data).changes === 1;
}

/** Narrow only the actual existing authorized declaration and retain its
 * original argument schema and output cap. Model-authored summary/remaining
 * are still validated by the ordinary source submission tool. */
export function sourceDeliveryFocusPayload(payload: unknown, focus: SourceDeliveryFocus):
  (Record<string, any> & { tools: any[]; tool_choice: { type: string; function: { name: string } } }) | undefined {
  if (!issued(focus) || !payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const wire = payload as Record<string, any>;
  if (wire.tool_choice !== undefined && wire.tool_choice !== 'auto' ||
    !Array.isArray(wire.messages) || !wire.messages.some(m => m?.role === 'system' &&
      typeof m.content === 'string' && m.content.includes(focus.text)) ||
    !Array.isArray(wire.tools)) return;
  const tools = wire.tools.filter(t => t?.type === 'function' && t.function?.name === focus.tool);
  if (tools.length !== 1) return;
  return { ...wire, tools, parallel_tool_calls: false,
    tool_choice: { type: 'function', function: { name: focus.tool } } };
}
