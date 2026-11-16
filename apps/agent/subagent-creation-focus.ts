import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { SourceDeliveryState } from './subagent-source-delivery-focus.ts';
import { hasObservedSourceImplementationScope } from './subagent-source-contract.ts';
import { moduleSourceExtension } from './module-link-analysis.ts';
import { resourcePath } from './resource-leases.ts';

const KIND = 'subagent-source-creation-focus-v1';
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
type FocusStore = Pick<Store, 'get' | 'db'>;
export interface SubagentCreationFocus {
  protocol: 'subagent-source-creation-focus-v1';
  ownerId: string;
  taskId: string;
  projectId: string;
  sessionId: string;
  attemptId: string;
  bindingSha256: string;
  sourceSha256: string;
  path: string;
  tools: readonly string[];
  key: string;
  text: string;
  grantsAcceptance: false;
}
const minted = new WeakMap<SubagentCreationFocus, string>();
const dispatched = new WeakSet<SubagentCreationFocus>();
const executed = new WeakSet<SubagentCreationFocus>();
const issued = (focus: SubagentCreationFocus) => minted.get(focus) === digest(focus);
const taskBinding = (task: SubAgentTask) => digest({
  id: task.id, project: task.projectId, session: task.sessionId,
  parent: task.parentRunId, activeParent: task.activeParentRunId,
  role: task.role, acceptance: task.acceptance, objective: task.objective,
  goal: task.goalBinding, source: task.sourceBinding, base: task.baseSha256,
  paths: task.writePaths, attempt: task.runtimeAttempt,
  stopConditions: task.stopConditions, maxTurns: task.maxTurns,
  checkpointEveryTurns: task.checkpointEveryTurns,
});
const claimId = (focus: SubagentCreationFocus) =>
  digest([KIND, focus.ownerId, focus.taskId, focus.sourceSha256, focus.path]);
function fullRead(state: SourceDeliveryState, path: string) {
  const file = state.source.files.find(f => f.path === path);
  const coverage = state.progress.readCoverage.find(([key]) => key === 'project-file:' + path)?.[1];
  return !!file && coverage?.sha256 === file.sha256 && coverage.totalChars > 0 &&
    coverage.ranges.length === 1 && coverage.ranges[0][0] === 0 &&
    coverage.ranges[0][1] === coverage.totalChars;
}
function eligible(state: SourceDeliveryState, tools: readonly string[]) {
  const { task, progress, source } = state;
  if (task.status !== 'running' || !task.runtimeAttempt?.id || task.sourceSubmission ||
    !hasObservedSourceImplementationScope(task, tools) || !tools.includes('write_file') ||
    progress.version !== 1 || progress.stopped || progress.waitingExternal ||
    progress.unchanged < 1 || digest(source.files) !== source.sha256 ||
    source.files.find(f => f.path === task.sourceBinding!.contractPath)?.sha256 !==
      task.sourceBinding!.contractSha256 ||
    !fullRead(state, task.sourceBinding!.contractPath) ||
    !task.writePaths.length || task.writePaths.length > 16 ||
    new Set(task.writePaths).size !== task.writePaths.length)
    return false;
  try {
    if (task.writePaths.some(p => resourcePath(p) !== p || p.endsWith('/') ||
      !(moduleSourceExtension.test(p) || /\.gd$/iu.test(p)))) return false;
  } catch { return false; }
  const existing = task.writePaths.filter(p => source.files.some(f => f.path === p));
  return existing.length > 0 && existing.length < task.writePaths.length &&
    existing.every(p => fullRead(state, p)) &&
    existing.some(p => progress.selfWritten.includes(p));
}
// sourceDeliveryState performs the original native Goal/lease/contract/access
// checks. Also compare the current persisted scope, not a captured child task.
function liveTask(store: Pick<Store, 'get'>, owner: string, state: SourceDeliveryState) {
  const actual = store.get<SubAgentTask>('subagent-task', state.task.id, owner);
  return !!actual && actual.status === 'running' && !actual.sourceSubmission &&
    taskBinding(actual) === taskBinding(state.task);
}

/** One absent exact assigned module, after actual contract/current-module reads
 * and a native unchanged checkpoint. No source content, checkpoint reset,
 * new turn, additional budget, source submission or acceptance is supplied. */
export function subagentCreationFocus(
  store: Pick<Store, 'get'>, owner: string, state: SourceDeliveryState, tools: readonly string[],
): SubagentCreationFocus | undefined {
  if (!eligible(state, tools) || !liveTask(store, owner, state)) return;
  for (const path of state.task.writePaths.filter(p => !state.source.files.some(f => f.path === p))) {
    const focus: SubagentCreationFocus = {
      protocol: KIND, ownerId: owner, taskId: state.task.id, projectId: state.task.projectId,
      sessionId: state.task.sessionId, attemptId: state.task.runtimeAttempt!.id,
      bindingSha256: taskBinding(state.task), sourceSha256: state.source.sha256,
      path, tools: [...tools], key: '', text: '', grantsAcceptance: false,
    };
    focus.key = claimId(focus);
    if (store.get(KIND, focus.key, owner)) continue;
    focus.text = '宿主确认你已完整读取冻结合同和当前已实现模块，连续检查点没有新增源码或观察；下列原分派模块仍不存在。' +
      '本次用write_file({content})实现这一文件的完整内容，路径已由宿主绑定。按已读的原modules/interfaces/API与资源约定编写，未知机制保留为待验证项。' +
      '这一次创建后恢复普通工具；其余模块、源码检查、交回主Agent审阅及完整游戏验收仍按原任务继续。' +
      '\n<source_creation_focus data_only="true">' +
      JSON.stringify({ key: focus.key, taskId: focus.taskId, sourceSha256: focus.sourceSha256,
        path, assignedPaths: state.task.writePaths,
        contract: state.source.files.find(f => f.path === state.task.sourceBinding!.contractPath),
        currentModules: state.source.files.filter(f => state.task.writePaths.includes(f.path)),
        acceptanceSha256: digest(state.task.acceptance),
        originalStopConditions: state.task.stopConditions, grantsAcceptance: false }) +
      '</source_creation_focus>';
    minted.set(focus, digest(focus));
    return focus;
  }
}
function current(
  store: Pick<Store, 'get'>, owner: string, focus: SubagentCreationFocus, state: SourceDeliveryState,
) {
  return issued(focus) && focus.ownerId === owner && focus.key === claimId(focus) &&
    eligible(state, focus.tools) && liveTask(store, owner, state) &&
    taskBinding(state.task) === focus.bindingSha256 && state.source.sha256 === focus.sourceSha256 &&
    !state.source.files.some(f => f.path === focus.path);
}

/** Final native wire claim. Failed or ignored requests cannot mint another
 * request for this same missing path/source, including after normal recovery. */
export function claimSubagentCreationFocus(
  store: FocusStore, owner: string, focus: SubagentCreationFocus, state: SourceDeliveryState,
) {
  if (!current(store, owner, focus, state)) return false;
  const data = JSON.stringify({ id: focus.key, ownerId: owner, taskId: focus.taskId,
    attemptId: focus.attemptId, bindingSha256: focus.bindingSha256,
    sourceSha256: focus.sourceSha256, path: focus.path, grantsAcceptance: false });
  const claimed = store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING')
    .run(KIND, focus.key, owner, data).changes === 1;
  if (claimed) dispatched.add(focus);
  return claimed;
}

/** Recheck fresh native scope/source at the actual tool boundary. One call only;
 * the original isolated worker enforces atomic createOnly if a target appears
 * after this snapshot. All result tracking and archives remain on that tool. */
export function executeSubagentCreationFocus(
  store: FocusStore, owner: string, focus: SubagentCreationFocus,
  state: SourceDeliveryState, name: string, args: unknown,
) {
  if (!dispatched.has(focus) || executed.has(focus) || !current(store, owner, focus, state) ||
    name !== 'write_file' || !args || typeof args !== 'object' || Array.isArray(args))
    return false;
  const input = args as Record<string, unknown>;
  if (Object.keys(input).length !== 3 || input.path !== focus.path || input.createOnly !== true ||
    typeof input.content !== 'string' || !input.content.trim()) return false;
  executed.add(focus);
  return true;
}

export function subagentCreationFocusArguments(focus: SubagentCreationFocus, raw: unknown) {
  if (!issued(focus) || !dispatched.has(focus) ||
    !raw || typeof raw !== 'object' || Array.isArray(raw))
    throw Error('创建请求缺少当前宿主绑定。');
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).length !== 1 || typeof input.content !== 'string' || !input.content.trim())
    throw Error('本次创建只接收完整content，路径与createOnly由宿主绑定。');
  return { path: focus.path, content: input.content, createOnly: true };
}

/** Keep original content schema, model configuration and output budget. Only
 * path/createOnly selection is private; the model authors all source bytes. */
export function subagentCreationFocusPayload(payload: unknown, focus: SubagentCreationFocus):
  (Record<string, any> & { tools: any[] }) | undefined {
  if (!issued(focus) || !payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const wire = payload as Record<string, any>;
  if (wire.tool_choice !== undefined && wire.tool_choice !== 'auto' ||
    !Array.isArray(wire.messages) || !wire.messages.some(m => m?.role === 'system' &&
      typeof m.content === 'string' && m.content.includes(focus.text)) ||
    !Array.isArray(wire.tools)) return;
  const tools = wire.tools.filter(t => t?.type === 'function' && t.function?.name === 'write_file');
  if (tools.length !== 1 || !tools[0].function.parameters?.properties?.content) return;
  const tool = tools[0];
  return { ...wire, tools: [{ ...tool, function: { ...tool.function,
    description: '创建宿主绑定的缺失分派模块。只提供完整content，按已读冻结合同实现。',
    parameters: { type: 'object', properties: { content: tool.function.parameters.properties.content },
      required: ['content'], additionalProperties: false },
  } }], parallel_tool_calls: false,
    tool_choice: { type: 'function', function: { name: 'write_file' } } };
}
