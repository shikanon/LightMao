import { createHash } from 'node:crypto';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { operationView, type OperationView } from './operation-view.ts';
import { notDelivered } from './tool-feedback.ts';
import { TOOL_CONTEXT_JSON as fieldName, type Store } from '../../packages/shared/store.ts';
import type { Run, ToolDetail } from '../../packages/shared/types.ts';
import {
  externalKind as kind, businessKey, validIntent, externalOperationSummary, hasExternalReadback, readbackDigest,
  type ExternalItem, type ExternalIntent as Target,
} from './external-operation-evidence.ts';
export { externalOperationSummary } from './external-operation-evidence.ts';

type Scope = Pick<ToolDetail, 'ownerId' | 'projectId' | 'sessionId' | 'runId'> & {
  goalId?: string;
  workId?: string;
  workRevision?: number;
  externalCount?: number;
  requireExternal?: boolean;
  occurrenceId?: string;
  revision?: number;
};
const field = Type.String({ minLength: 1, maxLength: 160 });
const targetFields = { account: field, object: field, action: field, state: field };
const intentSchema = Type.Object(targetFields, {
  additionalProperties: false,
  description:
    '关键外部提交填写稳定的账号、对象、业务动作及期望状态。切换工具沿用同一组值，不含凭据。',
});
type Operation = Scope & {
  commandRef?: string;
  commandKey?: string;
  recheckOf?: string;
  checkedWorkRevision?: number;
  readback?: string;
  method?: ExternalItem['method'];
  intent?: Target;
  intentKey?: string;
  actual?: Target;
  link?: string;
  checkedAt?: string;
  id: string;
  name: string;
  action?: string;
  fingerprint: string;
  // Driver/provider identity and user-visible object IDs are stored as hashes.
  source?: string;
  targets?: string[];
  expectedOutputs?: string[];
  uploadPaths?: string[];
  requestKey?: string;
  lookupOnly?: boolean;
  initialFingerprint?: string;
  state:
    | 'dispatching'
    | 'unknown'
    | 'dispatched'
    | 'failed'
    | 'not_executed'
    | 'confirmed'
    | 'not_applied'
    | 'superseded';
  ref?: string;
  evidence?: string;
  businessId?: string;
  updatedAt: string;
};
type Observation = {
  ref: string;
  name: string;
  order: number;
  external: boolean;
  call: string;
  source?: string;
  targets?: string[];
  commandPassed?: boolean;
  verifiedOutputs?: string[];
};
type Lineage = Pick<Scope, 'ownerId' | 'projectId' | 'sessionId' | 'revision'> & {
  id: string;
  previous: string;
};
const lineage = 'operation-lineage-v1';
const failureKind = 'operation-failure-v1';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const idOf = (s: Scope, call: string) => hash(s.projectId + '\0' + s.runId + '\0' + call);
const short = (id: string) => 'r_' + id.slice(0, 12);
// Compare against the eligible set for the operation. Callers require one
// match, so a colliding prefix can never select an arbitrary receipt.
const matchesReceipt = (id: string, ref: unknown) =>
  ref === id || ref === short(id) || ref === id.slice(0, 12);
const open = (op: Operation) => ['dispatching', 'dispatched', 'unknown'].includes(op.state);
const external = (name: string) =>
  name.startsWith('browser_') || name.startsWith('computer_') || name.startsWith('mcp_');
const dictionary = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const body = (args: unknown) =>
  JSON.stringify(args, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, value[k]]),
    );
  });
// MCP adapter names carry the plugin UUID prefix, independently of tool labels.
// Request values, browser text and URLs are never copied into the journal.
const fileMutation = (name: string) =>
  ['write_file', 'edit_file', 'delete_file', 'apply_patch'].includes(name);
const shellCommand = (name: string) => ['bash', 'powershell', 'process_read'].includes(name);
// These are host-local lookups. Neither an MCP tool labelled "read" nor an
// arbitrary shell command has this guarantee. Only a host-side deferral before
// dispatch can move one of these into the optional lookup queue.
const optionalLookup = new Set([
  'project_memory', 'read_session_history', 'read_progress', 'search_archive',
  'search_tool_result', 'read_tool_result', 'search_subagent_memory', 'read_subagent_memory',
]);
const deferredLocal = new Set([...optionalLookup, 'read_file', 'list_files', 'search_project',
  'write_file','edit_file','delete_file','apply_patch']);
// The directory reader resolves an omitted path and "." to the same root.
// Keep identical cursor, glob, filtering and pagination requirements.
function lookupKey(name: string, input: Record<string, unknown>, root?: string) {
  if (name === 'list_files' && (input.path === '.' || (root && input.path === root))) {
    const {path, ...rest} = input;
    return hash(body([name,rest]));
  }
  return hash(body([name,input]));
}
// Private progress and observations stay in the archive. Requirements,
// plan submissions, permissions and user memory edits still need a receipt.
function bookkeeping(name: string, input: Record<string, unknown>) {
  return name === 'record_progress' ||
    // Choosing a tool changes the current catalog, it does not execute the
    // tool. A rejected query remains in the trace but proves no delivery.
    (name === 'load_capabilities' && Object.keys(input).length > 0 &&
      Object.keys(input).every(k=>['tools','groups','query','offset'].includes(k))) ||
    (name === 'load_capabilities' && Object.keys(input).length === 1 &&
      dictionary(input.memory).action === 'observe');
}

// Only a checked row count can replace an erroneous estimate. Never
// drop a check, change a predicate or clear a failed digest/total this way.
function correctedTableRead(before:unknown,after:unknown) {
  const {check:prior,...a}=dictionary(before), {check:current,...b}=dictionary(after);
  const {expectedRows:first,...priorChecks}=dictionary(prior);
  const {expectedRows:last,...currentChecks}=dictionary(current);
  return typeof a.path === 'string' && body(a)===body(b) &&
    Number.isSafeInteger(first) && Number.isSafeInteger(last) && first!==last &&
    typeof currentChecks.expectedMatched==='number' && body(priorChecks)===body(currentChecks);
}
// A rejected *declaration* is not a failed file write or command. A subsequent
// accepted declaration may repair its encoding, but cannot excuse an omitted
// target, a user memory edit or a permission request.
function correctedDeclaration(before: unknown, receipts: unknown[]) {
  const previous = dictionary(before);
  const acceptedCalls = receipts.map(dictionary);
  const allowed = new Set(['requirements','filePolicy']);
  if (!Object.keys(previous).length || Object.keys(previous).some(k => !allowed.has(k))) return false;
  const policy = dictionary(acceptedCalls.find(c => c.filePolicy &&
    (!previous.filePolicy || body(previous.filePolicy) === body(c.filePolicy)))?.filePolicy);
  if (previous.filePolicy && (!policy.mode || body(previous.filePolicy) !== body(policy))) return false;
  if (!previous.requirements) return !!previous.filePolicy;
  if (!Array.isArray(previous.requirements) || !previous.requirements.length) return false;
  const accepted = acceptedCalls.flatMap(c => Array.isArray(c.requirements) ? c.requirements.map(dictionary) : []);
  return previous.requirements.every(raw => {
    const rule = dictionary(raw);
    if (!rule.quote || !rule.action) return false;
    if (rule.value === undefined) return accepted.some(next =>
      !!next.value && body(next) === body({...rule,value:next.value}));
    // "Do not write" can be expressed by filePolicy alone. The rejected
    // annotation must have no separate target. Only the same original,
    // unscoped policy can repair an invalid pathless declaration.
    if (rule.action === 'deliver' && !rule.path && policy.mode === 'read-only' &&
        ((rule.value === 'forbid' && rule.quote === policy.quote) ||
          (previous.filePolicy && !policy.paths && typeof rule.quote === 'string' &&
            typeof policy.quote === 'string' && rule.quote.includes(policy.quote))) &&
        Object.keys(rule).every(k=>['quote','action','value'].includes(k))) return true;
    return accepted.some(next => {
      if (rule.action !== next.action || rule.value !== next.value) return false;
      if (rule.action === 'test' && rule.command) return rule.command === next.command;
      if (rule.action === 'deliver' && typeof rule.path === 'string' &&
          (!/\.(csv|tsv)$/iu.test(rule.path) || rule.format === 'raw')) {
        const {rows,columns,consistent,...identity} = rule;
        return body(identity) === body(next);
      }
      return body(rule) === body(next);
    });
  });
}
function outputKeys(paths: unknown) {
  return Array.isArray(paths) && paths.length && paths.every(p => typeof p === 'string' && p)
    ? [...new Set(paths.map(hash))] : undefined;
}
type CommandContext = { started: number; expectedOutputs?: string[]; replaces?: string };
const provider = (name: string) =>
  shellCommand(name)
    ? 'shell'
    : name.startsWith('mcp_')
      ? name.slice(0, name.lastIndexOf('_') > 3 ? name.lastIndexOf('_') : name.length)
      : name.split('_')[0];
const uploadPaths = (input: Record<string, unknown>) => {
  const files = Array.isArray(input.paths)
    ? input.paths
    : Array.isArray(input.files)
      ? input.files
      : [input.directory ?? input.path];
  return files.filter((f): f is string => typeof f === 'string' && !!f);
};
const uploadNames = (input: Record<string, unknown>) =>
  uploadPaths(input).map((f) => f.split(/[\\/]/).at(-1)!);
function mentions(text: string, value: string) {
  // Receipt markers must be complete IDs. Neither 42 in 142 nor A.mp4 in BA.mp4 is a match.
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![\\w.-])' + escaped + '(?![\\w-]|\\.\\w)', 'u').test(text);
}
function targets(name: string, input: Record<string, unknown>, action?: string) {
  // The archive resolves short aliases before dispatch. Do not guess the
  // target of a malformed or ambiguous prefix, or treat a listing as a read.
  if (
    name === 'read_tool_result' &&
    typeof input.ref === 'string' &&
    /^[a-f0-9]{64}$/.test(input.ref)
  )
    return [hash(input.ref)];
  if (shellCommand(name) && typeof input.command === 'string')
    return [hash(body([name, input.cwd ?? '.', input.command.trim()]))];
  if (name === 'capture_visual_output' && typeof input.path === 'string') {
    // Invalid HTML-only options on a static file cannot change what is
    // captured. Keep page, viewport and every applicable check in the key.
    const { checks, ...target } = input;
    const options = { ...dictionary(checks) };
    if (!/\.html?$/i.test(input.path)) {
      for (const key of ['maxLoadMs', 'responsive', 'visibleChange', 'interaction']) delete options[key];
    }
    if (options.solidColor === false) delete options.solidColor;
    return [hash(body([name, target, options]))];
  }
  if (
    ['read_file', 'write_file', 'edit_file', 'delete_file'].includes(name) &&
    typeof input.path === 'string'
  )
    return [hash(input.path)];
  const ids =
    action === 'upload'
      ? uploadNames(input)
      : name.startsWith('mcp_')
        ? Object.entries(input).flatMap(([key, value]) =>
            /^(?:id|item|object|order|post|record|job|video|.*(?:_id|Id|ID))$/.test(key) &&
            (typeof value === 'string' || typeof value === 'number')
              ? [String(value)]
              : [],
          )
        : [];
  return ids.length ? [...new Set(ids.filter(Boolean).map(hash))] : undefined;
}
const currentAction = (name: string, input: unknown) => {
  const a = dictionary(input);
  return (name === 'browser_action' || name === 'computer_action') &&
    ['click', 'press', 'upload', 'fill', 'drag', 'download'].includes(String(a.action))
    ? String(a.action)
    : undefined;
};
const blocked =
  '操作结果尚未确认。先观察目标或查询原单，再用 resolve_operation 提交核验结果，勿重发。';
const dispositions = ['partial', 'blocked', 'awaiting_user', 'unverified'] as const;

// The archive owns the tool payload. The journal only stores identity, lifecycle
// and evidence pointers, never cookies, window contents or raw tool arguments.
export class OperationJournal {
  private readonly pending = new Map<string, Operation>();
  private readonly batches = new Map<string, Operation[]>();
  private readonly nativeIntent = new Set<string>();
  private readonly confirmed = new Map<string, Operation>();
  private readonly skipped = new Set<string>();
  private readonly deferred = new Map<string, string>();
  private readonly requests = new Map<string, string>();
  private readonly errors = new Map<string, string>();
  private readonly prior = new Map<string, Operation>();
  private readonly observations = new Map<string, Observation>();
  private readonly readStarts = new Map<string, number>();
  private readonly order = new Map<string, number>();
  private serial = 0;
  private correction?: { remaining: number; evidence: number; stalled: number };
  private diagnostic?: string;
  private disposition?: (typeof dispositions)[number];
  private failures = new Map<string, Operation>();
  // Failed attempts to retrieve an existing receipt are diagnostic. They
  // cannot change the underlying command, its exit status or a pending write.
  private readonly lookupFailures = new Map<string, Operation>();
  private readonly archiveReads = new Map<string, Observation>();
  private readonly reads: Set<string>;
  private readonly views = new Map<string, OperationView>();
  private readonly uploadLabels = new Map<string, string[]>();
  private readonly objectIds = new Map<string, string[]>();
  private readonly processes = new Map<string, string[]>();
  private readonly commands = new Map<string, CommandContext>();
  private readonly processCommands = new Map<string, CommandContext>();
  private readonly terminalReceipts = new Map<string, string>();
  private readonly terminalPages = new Map<string, string>();
  private readonly auxiliary = new Set<string>();
  private readonly resumedRunIds = new Set<string>();
  private readonly used = new Map<string, Set<string>>();
  private dispatched = false;

  constructor(
    private store: Store,
    private scope: Scope,
    readMcp: Iterable<string> = [],
    resumedRunIds: readonly string[] = [],
    private readonly root?: string,
  ) {
    this.reads = new Set(readMcp);
    for (const run of resumedRunIds) this.follow(run);
    this.follow(scope.runId);
    this.resumedRunIds.delete(scope.runId);
    this.load();
  }

  private follow(run: string) {
    while (!this.resumedRunIds.has(run)) {
      this.resumedRunIds.add(run);
      const prior = this.store.get<Lineage>(lineage, run, this.scope.ownerId);
      if (prior) {
        if (
          prior.sessionId !== this.scope.sessionId ||
          prior.projectId !== this.scope.projectId ||
          prior.revision !== this.scope.revision
        )
          break;
        run = prior.previous;
      } else {
        const source = this.store.get<Run>('run', run, this.scope.ownerId);
        if (
          !source?.resumeFromRunId ||
          source.projectId !== this.scope.projectId ||
          source.sessionId !== this.scope.sessionId
        )
          break;
        run = source.resumeFromRunId;
      }
    }
  }

  // Explicitly selected by the agent on a user-requested continuation. The
  // host supplies the original run ID; free-form text cannot select a scope.
  resume(runId: string) {
    const { ownerId, projectId, sessionId, revision } = this.scope;
    if (
      this.dispatched ||
      this.scope.goalId ||
      this.scope.occurrenceId ||
      this.resumedRunIds.size ||
      runId === this.scope.runId
    )
      throw Error('请在普通任务首次执行外部操作前绑定要继续的原任务。');
    const original = this.store.get<Run>('run', runId, ownerId);
    if (
      !original ||
      original.projectId !== projectId ||
      original.sessionId !== sessionId ||
      original.workMode !== 'act' ||
      original.goalId ||
      original.taskOccurrenceId ||
      original.status === 'running'
    )
      throw Error('未找到本会话可继续的普通任务。');
    this.store.put<Lineage>(lineage, ownerId, {
      id: this.scope.runId,
      ownerId,
      projectId,
      sessionId,
      revision,
      previous: runId,
    });
    this.follow(runId);
    this.load();
    return {
      resumed: true,
      pending: this.pending.size + this.failures.size,
      confirmed: new Set(this.confirmed.values()).size,
    };
  }

  private previousWorkVersion(op: Operation) {
    return this.scope.workRevision !== undefined && !!this.scope.workId &&
      op.workId === this.scope.workId && op.sessionId === this.scope.sessionId &&
      (op.checkedWorkRevision ?? op.workRevision ?? 0) < this.scope.workRevision;
  }
  private load() {
    const { scope, store } = this;
    const rows = store.db
      .prepare(
        'SELECT data FROM records WHERE kind IN (?,?) AND owner=? ' +
          "AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=? " +
          "AND json_extract(data,'$.state')!='superseded'",
      )
      .all(kind, failureKind, scope.ownerId, scope.projectId, scope.sessionId);
    for (const row of rows) {
      const op: Operation = JSON.parse(String(row.data));
      const ownedWork = !!scope.workId && scope.workId === op.workId && !!op.intentKey;
      if (op.revision !== scope.revision && !ownedWork) continue;
      const same =
        ownedWork || op.runId === scope.runId ||
        this.resumedRunIds.has(op.runId) ||
        (scope.goalId && op.goalId === scope.goalId) ||
        (scope.occurrenceId && scope.occurrenceId === op.occurrenceId);
      if (op.state === 'confirmed') {
        if (
          same &&
          (op.intentKey || op.businessId || op.action === 'upload' || op.name.startsWith('mcp_'))
        )
          this.rememberConfirmed(op);
      } else if (!open(op)) {
        if (!same || (op.intentKey && this.previousWorkVersion(op))) continue;
        if (!op.fingerprint && bookkeeping(op.name, op.name === 'load_capabilities'
          ? dictionary(this.archivedCall(op.id)?.arguments) : {})) continue;
        if (op.name === 'capture_visual_output' && !op.targets)
          op.targets = targets(op.name, dictionary(this.archivedCall(op.id)?.arguments));
        const d = store.get<ToolDetail>('tool-detail', op.id, scope.ownerId);
        if (d && !op.fingerprint && this.recordedCorrection(op, d)) continue;
        // Older records predate lookupOnly. Recover their host error codes
        // from the tool detail, never from command output.
        if (
          !op.fingerprint &&
          ((op.name === 'read_tool_result' && op.lookupOnly !== false) ||
            (op.lookupOnly && (optionalLookup.has(op.name) || op.name === 'list_files') && op.state === 'not_executed') ||
            (op.name === 'process_read' &&
              (op.lookupOnly ?? d?.diagnostic?.code === 'PROCESS_NOT_FOUND')))
        ) {
          this.lookupFailures.set(op.id, op);
          continue;
        }
        this.failures.set(op.id, op);
        const reason = d?.diagnostic?.reason ?? d?.feedback?.hint;
        if (reason) this.errors.set(op.id, reason.slice(0, 180));
      } else if (same) {
        this.prior.delete(op.id);
        this.pending.set(op.id, op);
      } else this.prior.set(op.id, op);
    }
  }
  private archivedCall(id: string) {
    const row = this.store.get<{ text: string }>('tool-payload', id, this.scope.ownerId);
    try { return row ? dictionary(JSON.parse(row.text)) : undefined; }
    catch { return undefined; }
  }
  // A crash can leave a successful tool receipt in the archive before its
  // journal update. Reconcile only deterministic local corrections in the
  // original run. Never replay an operation or edit the original transcript.
  private recordedCorrection(op: Operation, failed: ToolDetail, current?: unknown) {
    const deferred = op.state === 'not_executed' && deferredLocal.has(op.name) && !!op.requestKey;
    if (!deferred && op.name !== 'read_file' && op.name !== 'update_plan' && op.name !== 'capture_visual_output' &&
        op.name !== 'load_capabilities') return false;
    const later = this.store.db.prepare(`
      SELECT id FROM records WHERE kind='tool-detail' AND owner=? AND json_valid(data)=1
        AND ${fieldName.projectId}=? AND ${fieldName.runId}=? AND ${fieldName.sessionId}=?
        AND ${fieldName.name}=? AND ${fieldName.at}>? AND ${fieldName.state}='completed'
        AND ${fieldName.isError}=0 AND json_extract(data,'$.deliveryError') IS NULL
    `).all(op.ownerId, op.projectId, op.runId, op.sessionId, op.name, failed.at);
    if (op.name === 'update_plan') return later.length > 0;
    if (op.name === 'load_capabilities')
      return correctedDeclaration(this.archivedCall(op.id)?.arguments,
        [...later.map(({id})=>this.archivedCall(String(id))?.arguments),current]);
    return later.some(({ id }) => {
      const call = this.archivedCall(String(id));
      if (op.name==='read_file' && correctedTableRead(this.archivedCall(op.id)?.arguments,call?.arguments))
        return true;
      if (deferred) return !!call && lookupKey(op.name,dictionary(call.arguments),this.root) === op.requestKey;
      if (op.name==='read_file') return false;
      const meta = dictionary(dictionary(call?.result).details);
      if (dictionary(meta.basicCheck).passed !== true) return false;
      const keys = targets(op.name, dictionary(call?.arguments));
      return op.targets?.length && op.targets.every(key => keys?.includes(key));
    });
  }
  private coveredDeclaration(op: Operation, current: unknown) {
    // A single large invalid declaration may be corrected one constraint
    // per call. Use only successful host receipts later in this run.
    if (correctedDeclaration(this.archivedCall(op.id)?.arguments,[current])) return true;
    const original = this.store.get<ToolDetail>('tool-detail',op.id,op.ownerId);
    return !!original && this.recordedCorrection(op,original,current);
  }
  get needsPlanCorrection() {
    return [...this.failures.values()].some(op => op.name === 'update_plan' && op.runId === this.scope.runId);
  }
  get required() {
    return !!(this.pending.size || this.failures.size || (this.scope.requireExternal && this.disposition));
  }
  get available() {
    return this.required || !!this.prior.size || !!this.lookupFailures.size || !!this.scope.requireExternal;
  }
  externalIssue() {
    if (!this.scope.requireExternal) return;
    const summary=externalOperationSummary(this.store,this.scope);
    if (hasExternalReadback(summary)) {
      if (!this.scope.externalCount || summary.confirmed===this.scope.externalCount) return;
      return '原委托共 '+this.scope.externalCount+' 项，目前只核实了 '+summary.confirmed+
        ' 项。先查单，已受理的勿重发。核对未登记条目及目标状态，补足独立读回后再交付。';
    }
    return '外部委托未取得完整的逐项读回。先 resolve_operation list 核对原记录。已提交但漏登、或需复核旧版成果时用 record_pending 登记 intents，再经浏览器、桌面或只读 MCP 查单。不要重发。尚未执行或无法核实时，请报告具体阻塞和已有进展，不要提交完成。';
  }
  isWrite(name: string, args: unknown) {
    return !!currentAction(name, args) || (name.startsWith('mcp_') && !this.reads.has(name));
  }
  // The optional envelope is for the host only. Never forward it to a site,
  // MCP server or native driver, or shadow a provider's existing parameter.
  bind(tool: AgentTool): AgentTool {
    const view = (tool as AgentTool & { [operationView]?: OperationView })[operationView];
    if (view) this.views.set(tool.name, view);
    const desktop = tool.name === 'computer_action' || tool.name === 'browser_action';
    const managedShell = !!(this.scope.workId || this.scope.goalId) &&
      (tool.name === 'bash' || tool.name === 'powershell');
    if (!desktop && !managedShell && !this.isWrite(tool.name, {})) return tool;
    const schema = dictionary(tool.parameters);
    const properties = dictionary(schema.properties);
    if (Object.hasOwn(properties, 'lightmaoIntent') || managedShell && Object.hasOwn(properties, 'lightmaoIntents')) {
      this.nativeIntent.add(tool.name);
      return tool;
    }
    return {
      ...tool,
      parameters: Type.Unsafe({
        ...schema,
        properties: {
          ...properties,
          ...(managedShell ? {
            lightmaoIntents: Type.Array(intentSchema, { minItems: 1, maxItems: 32,
              description: '仅实际外部写命令逐项登记，账号和对象须能在只读回执中定位，state 填预期可见状态。已登记项先查单，勿重发。' }),
          } : { lightmaoIntent: intentSchema }),
          ...(desktop && {
            lightmaoLookup: Type.String({
              minLength: 1,
              maxLength: 64,
              description:
                '恢复时仅用于导航查单的点击或按键，传原待核对操作编号。禁止借此重做提交。',
            }),
          }),
        },
      }),
      execute: (id, raw, signal, update) => {
        const { lightmaoIntent: _intent, ...payload } = dictionary(raw);
        if (managedShell) delete payload.lightmaoIntents;
        if (desktop) delete payload.lightmaoLookup;
        return tool.execute(id, payload, signal, update);
      },
    };
  }
  private rememberConfirmed(op: Operation) {
    this.confirmed.set(op.fingerprint, op);
    if (op.action === 'upload' && op.targets?.length) {
      for (const prior of this.failures.values()) {
        if (
          prior.action !== 'upload' ||
          prior.state !== 'not_executed' ||
          prior.source !== op.source ||
          prior.intentKey !== op.intentKey ||
          !prior.targets?.length
        )
          continue;
        // A failed multi-selection can be retried as separate uploads. Only
        // retire it once every file has its own verified receipt.
        const completed = [...this.confirmed.values()].filter(
          (item) =>
            item.action === 'upload' &&
            item.source === prior.source &&
            item.intentKey === prior.intentKey &&
            item.updatedAt >= prior.updatedAt,
        );
        const covered = prior.uploadPaths?.length
          ? prior.uploadPaths.every((key) =>
              completed.some((done) => done.uploadPaths?.includes(key)),
            )
          : prior.targets.every((key) => completed.some((done) => done.targets?.includes(key)));
        if (covered) this.supersede(prior, op.id);
      }
    }
    if (op.intentKey) this.confirmed.set(op.intentKey, op);
  }
  private persist(op: Operation) {
    this.store.put(op.fingerprint ? kind : failureKind, this.scope.ownerId, {
      ...op,
      updatedAt: new Date().toISOString(),
    });
  }
  private matchesFailure(op: Operation, ref: unknown) {
    if (matchesReceipt(op.id, ref)) return true;
    if (shellCommand(op.name))
      for (const [page, first] of this.terminalPages)
        if (first === op.id && matchesReceipt(page, ref)) return true;
    return false;
  }
  // An invocation may be handed to another run before this in-memory journal
  // is rebuilt. Recheck durable state at the actual dispatch boundary.
  private existingIntent(target: Target) {
    const { ownerId, projectId, sessionId, workId, goalId, revision, runId } = this.scope;
    const row = this.store.db.prepare(`
      SELECT data FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.projectId')=?
        AND json_extract(data,'$.intent.account')=? AND json_extract(data,'$.intent.object')=?
        AND json_extract(data,'$.intent.action')=?
        AND (
          (json_extract(data,'$.state') IN ('dispatching','dispatched','unknown')
           AND json_extract(data,'$.revision') IS ?)
          OR (json_extract(data,'$.sessionId')=? AND json_extract(data,'$.state') IN
              ('dispatching','dispatched','unknown','confirmed') AND
             (json_extract(data,'$.workId')=? OR json_extract(data,'$.goalId')=? OR json_extract(data,'$.runId')=?))
        ) ORDER BY rowid DESC LIMIT 1
    `).get(kind, ownerId, projectId, target.account, target.object, target.action, revision ?? null,
      sessionId, workId ?? null, goalId ?? null, runId);
    return row ? JSON.parse(String(row.data)) as Operation : undefined;
  }
  private registerBatch(call: string, raw: unknown, lookupOnly = false, commandKey?: string): string | undefined {
    if (!Array.isArray(raw) || !raw.length || raw.length > 32 || !raw.every(validIntent))
      return '外部操作需逐项填写稳定的 account、object、action 和 state，最多 32 项。';
    if (new Set(raw.map(businessKey)).size !== raw.length)
      return '批次内有重复对象。每个账号、动作和对象只能登记一次。请区分不同版本。';
    const { db } = this.store;
    const own = !db.isTransaction;
    if (own) db.exec('BEGIN IMMEDIATE');
    const reserved: Operation[] = [];
    try {
      for (const intent of raw) {
        const existing = this.existingIntent(intent);
        // A previous confirmation still fences writes. A new version can only
        // attach a fresh read-only observation of the same business object.
        const recheck = lookupOnly && existing?.state === 'confirmed' &&
          this.previousWorkVersion(existing);
        if (existing && !recheck) {
          if (own) db.exec('ROLLBACK');
          if (open(existing)) {
            this.prior.delete(existing.id);
            this.pending.set(existing.id, existing);
          }
          return '整批未执行。' + short(existing.id) +
            (open(existing) ? blocked : this.previousWorkVersion(existing)
              ? ' 旧版已确认。用 resolve_operation 的 record_pending 登记后只读复核，勿重发。'
              : ' 已确认原记录，请只处理确实未提交的其余项。');
        }
        const intentKey = hash(body(intent));
        const id = hash(call + '\0' + intentKey);
        if (this.store.get(kind, id, this.scope.ownerId)) {
          if (own) db.exec('ROLLBACK');
          return '整批未执行。该调用编号已使用，请核对原回执。';
        }
        reserved.push({
          ...this.scope, id, commandRef: call, commandKey,
          ...(recheck && {
            recheckOf: existing.id, businessId: existing.businessId, commandKey: existing.commandKey,
          }),
          name: 'external_item', fingerprint: hash(body(['external_item', intentKey])),
          intent, intentKey, state: lookupOnly ? 'unknown' : 'dispatching',
          updatedAt: new Date().toISOString(),
        });
      }
      for (const op of reserved) this.persist(op);
      if (own) db.exec('COMMIT');
    } catch (error) {
      if (own && db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
    this.dispatched = true;
    for (const op of reserved) {
      this.pending.set(op.id, op);
      this.order.set(op.id, ++this.serial);
    }
    if (!lookupOnly) this.batches.set(call, reserved);
  }
  // Called only by beforeToolCall when a sibling policy update preempts start().
  // Keep the exact request identity for a safe retry, never a dispatch receipt.
  deferForPolicy(callId: string, name: string, args: unknown) {
    const input = dictionary(args);
    const shell = (name === 'bash' || name === 'powershell') &&
      !input.lightmaoIntents && !input.lightmaoIntent;
    if (!deferredLocal.has(name) && !shell) return;
    const id = idOf(this.scope, callId);
    if (shell) {
      const keys = targets(name, input);
      if (keys) this.objectIds.set(id, keys);
    }
    this.deferred.set(id, name);
    this.requests.set(id, lookupKey(name,input,this.root));
  }

  // Synchronous with handing the call to the executor. On a hard exit a
  // dispatching operation stays unresolved, even without a tool-end event.
  start(callId: string, name: string, args: unknown): string | undefined {
    // Private draft errors belong to the file workflow. They do not leave
    // an unresolved external operation, including when the call is rejected.
    if (name === 'session_files') return;
    const id = idOf(this.scope, callId);
    if (this.reads.has(name) || name === 'browser_observe' || name === 'computer_observe')
      this.readStarts.set(id, ++this.serial);
    const action = currentAction(name, args);
    const input = { ...dictionary(args) };
    const intent = !this.nativeIntent.has(name)
      ? (input.lightmaoIntent as Target | undefined)
      : undefined;
    if (intent) delete input.lightmaoIntent;
    const intentKey = intent ? hash(body(intent)) : undefined;
    const view = this.views.get(name)?.(typeof input.ref === 'string' ? input.ref : undefined);
    const source = hash(view?.source ?? provider(name));
    const ids = targets(name, input, action);
    if (bookkeeping(name, input)) this.auxiliary.add(id);
    if (name === 'bash' || name === 'powershell') {
      // A retry must not lose its item declarations and thereby evade the
      // journal. This comparison never stores raw commands or their arguments.
      if (input.lightmaoIntents === undefined && ids?.[0] && (this.scope.workId || this.scope.goalId)) {
        const previous = [...this.pending.values(), ...this.confirmed.values()]
          .find(op => op.commandKey === ids[0]);
        if (previous) {
          this.skipped.add(id);
          return '这条命令已登记过外部操作。' + short(previous.id) +
            ' 先只读核对原结果。仅对明确未提交的条目重新声明 lightmaoIntents，勿重发。';
        }
      }
      const matches = typeof input.replaces === 'string'
        ? [...this.failures.values()].filter(prior => shellCommand(prior.name) &&
            !prior.fingerprint && this.matchesFailure(prior, input.replaces)) : [];
      if (input.replaces !== undefined && matches.length !== 1) {
        this.skipped.add(id);
        return '命令未执行。replaces 必须指向一条仍待处理的失败命令，请先核对 resolve_operation 的 list。';
      }
      this.commands.set(id, {
        started: ++this.serial,
        expectedOutputs: outputKeys(input.outputs),
        replaces: matches[0]?.id,
      });
    }
    const original = { ...input };
    for (const field of ['view', 'screenshot', 'waitMs', 'lightmaoLookup']) delete original[field];
    const initialFingerprint = action ? hash(body([name, original])) : undefined;
    if (ids) this.objectIds.set(id, ids);
    if (action === 'upload') this.uploadLabels.set(id, uploadNames(input));
    const lookup =
      action &&
      !intent &&
      (action === 'click' || action === 'press') &&
      [...this.pending.values()].filter((o) => matchesReceipt(o.id, input.lightmaoLookup)).length === 1;
    if (action) {
      for (const field of [
        'view',
        'screenshot',
        'waitMs',
        'chooserWaitMs',
        'downloadWaitMs',
        'lightmaoLookup',
      ])
        delete input[field];
      // A new snapshot may assign a different reference to the same control.
      // A duplicate submission must not become a fresh request on a rerender.
      if (action === 'upload') {
        delete input.ref;
        const files = input.paths ?? (input.path ? [input.path] : undefined);
        if (files) {
          input.paths = files;
          delete input.path;
        }
      } else if (input.ref) {
        input.ref =
          view?.control || (action === 'click' || action === 'press' ? undefined : input.ref);
      }
    }
    const fingerprint = action ? hash(body([name, source, input])) : lookupKey(name,input,this.root);
    this.requests.set(id, fingerprint);
    if ((name === 'bash' || name === 'powershell') && !this.nativeIntent.has(name) && input.lightmaoIntents !== undefined &&
        (this.scope.workId || this.scope.goalId)) {
      const reason = this.registerBatch(id, input.lightmaoIntents, false, ids?.[0]);
      if (reason) {
        this.skipped.add(id);
        this.commands.delete(id);
      }
      return reason;
    }
    if (!this.isWrite(name, args)) return;
    if (this.scope.requireExternal && intent && !validIntent(intent)) {
      this.skipped.add(id);
      return '提交未执行。请按实际对象填写稳定的账号、对象、动作和目标状态。';
    }
    this.dispatched = true;
    const durable = (this.scope.workId || this.scope.goalId) && validIntent(intent)
      ? this.existingIntent(intent) : undefined;
    const completed =
      (durable?.state === 'confirmed' ? durable : undefined) ??
      this.confirmed.get(intentKey ?? fingerprint) ??
      (!intentKey && initialFingerprint ? this.confirmed.get(initialFingerprint) : undefined);
    if (completed) {
      this.skipped.add(id);
      return (
        '操作已核实完成，跳过重复执行。原回执 ' +
        short(completed.id) +
        (completed.businessId ? ' 业务编号 ' + completed.businessId : '')
      );
    }
    let previous = durable ?? [...this.pending.values(), ...this.prior.values()].find((o) =>
      intentKey && o.intentKey
        ? o.intentKey === intentKey
        : o.fingerprint === initialFingerprint ||
          (o.fingerprint === fingerprint &&
            !(
              lookup &&
              !view?.control &&
              action &&
              o.initialFingerprint &&
              o.initialFingerprint !== initialFingerprint
            )),
    );
    // An explicit business identity can follow a handoff to another tool
    // or session in the same project. Never match unrelated generic clicks.
    if (!previous && intentKey) {
      const row = this.store.db
        .prepare(
          `SELECT data FROM records WHERE kind=? AND owner=?
        AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.intentKey')=?
        AND json_extract(data,'$.revision') IS ?
        AND json_extract(data,'$.state') IN ('dispatching','dispatched','unknown') LIMIT 1`,
        )
        .get(
          kind,
          this.scope.ownerId,
          this.scope.projectId,
          intentKey,
          this.scope.revision ?? null,
        );
      if (row) previous = JSON.parse(String(row.data)) as Operation;
    }
    if (previous) {
      this.skipped.add(id);
      this.prior.delete(previous.id);
      this.pending.set(previous.id, previous);
      return short(previous.id) + ' ' + blocked;
    }
    // During an interrupted Act a new submit may be the old write through
    // another tool. Still allow querying via the site's own search form.
    if (
      [...this.pending.values()].some((op) => this.resumedRunIds.has(op.runId)) &&
      !lookup &&
      (action !== 'fill' || intent)
    ) {
      this.skipped.add(id);
      return blocked + ' 查单可填写筛选框。仅导航点击或按键传 lightmaoLookup=原操作编号。';
    }
    if (this.store.get(kind, id, this.scope.ownerId)) return '该操作编号已使用，请核对原回执。';
    const op: Operation = {
      ...this.scope,
      id,
      name,
      action,
      intent,
      intentKey,
      fingerprint,
      source,
      targets: ids,
      ...(action === 'upload' && { uploadPaths: uploadPaths(input).map(hash) }),
      initialFingerprint,
      state: 'dispatching',
      updatedAt: new Date().toISOString(),
    };
    this.persist(op);
    this.pending.set(id, op);
  }
  observe(d: ToolDetail, details: unknown, archiveUnavailable = false, args?: unknown) {
    if (
      d.name === 'resolve_operation' || d.name === 'report_draft' || d.name === 'session_files' ||
      d.runId !== this.scope.runId ||
      d.ownerId !== this.scope.ownerId ||
      d.projectId !== this.scope.projectId ||
      d.sessionId !== this.scope.sessionId ||
      this.order.has(d.id)
    )
      return;
    const meta = dictionary(details),
      order = ++this.serial;
    this.order.set(d.id, order);
    const readStart = this.readStarts.get(d.id);
    this.readStarts.delete(d.id);
    if (this.skipped.delete(d.id)) return;
    const batch = this.batches.get(d.id);
    if (batch) {
      this.batches.delete(d.id);
      for (const item of batch) {
        if (this.store.get<Operation>(kind, item.id, this.scope.ownerId)?.state !== 'dispatching') {
          this.pending.delete(item.id);
          continue;
        }
        // Even a zero exit, a log saying "verified" or an output file cannot
        // certify a remote mutation. The launcher can attest non-dispatch only.
        item.state = notDelivered(meta) ? 'not_executed' : 'unknown';
        this.persist(item);
        this.order.set(item.id, order);
        if (item.state === 'not_executed') {
          this.pending.delete(item.id);
          this.failures.set(item.id, item);
        }
      }
    }
    const op = this.pending.get(d.id);
    const request = this.requests.get(d.id);
    const command = shellCommand(d.name);
    let terminalPage = false;
    let context = this.commands.get(d.id);
    this.commands.delete(d.id);
    if (command && typeof meta.process_id === 'string') {
      if (context && !meta.reused) this.processCommands.set(meta.process_id, context);
      else context = this.processCommands.get(meta.process_id);
      const keys = this.objectIds.get(d.id) ?? this.processes.get(meta.process_id);
      if (keys) {
        this.processes.set(meta.process_id, keys);
        this.objectIds.set(d.id, keys);
      }
      // Output pages do not represent distinct executions. An old page must
      // neither reopen a repaired failure nor count as new evidence.
      if (['exited', 'failed', 'stopped', 'timed_out'].includes(String(meta.status)) &&
          !d.deliveryError && meta.outcome !== 'unknown') {
        const first = this.terminalReceipts.get(meta.process_id);
        if (!first) this.terminalReceipts.set(meta.process_id, d.id);
        else if (this.failures.has(first)) {
          this.terminalPages.set(d.id, first);
          return;
        } else if (d.name === 'process_read' && d.isError) {
          // An explicit diagnosis of this page is still allowed, but it does
          // not require a second diagnosis of an already settled command.
          terminalPage = true;
        } else return;
      }
    }
    const failed = d.isError || d.state !== 'completed' || !!d.deliveryError;
    const deferred = this.deferred.get(d.id) === d.name;
    this.deferred.delete(d.id);
    const notExecuted = deferred || notDelivered(meta);
    const unknown =
      d.state === 'unknown' ||
      (failed && op && meta.dispatched === undefined && !meta.mcp && meta.failed !== true);
    if (op) {
      op.ref = d.id;
      op.state = failed
        ? notExecuted
          ? 'not_executed'
          : unknown
            ? 'unknown'
            : 'failed'
        : !op.intent &&
            meta.localPreview === true &&
            meta.observed === true &&
            op.action !== 'upload'
          ? 'confirmed'
          : 'dispatched';
      this.persist(op);
      if (!open(op)) this.pending.delete(op.id);
    }
    // Ordinary read failures are recoverable; goal and role-specific checks
    // retain their own file, review and media acceptance contracts.
    if (!external(d.name) && this.scope.goalId) return;
    if (this.auxiliary.delete(d.id) || bookkeeping(d.name, dictionary(args))) return;
    // Only the SDK's refusal of an absent wrapper can take this path. A
    // dispatched action, a blocked permission or an unconfirmed result cannot.
    if (d.name === 'invoke_capability' && !op && !request && failed &&
        meta.code === 'TOOL_UNAVAILABLE' && meta.notExecuted === true && !meta.dispatched) return;
    if (failed) {
      if (command && meta.probe === true && meta.purpose === 'command' &&
          meta.status === 'failed' && !context?.expectedOutputs && !d.deliveryError &&
          meta.outcome !== 'unknown' && !meta.unverified_outputs) return;
      // An identical one-shot consultation already produced its reports.
      // Keep the duplicate's refusal in the archive, without losing those reports.
      if (
        request &&
        d.name === 'consult_specialists' &&
        [...this.observations.keys()].some((id) => this.requests.get(id) === request)
      )
        return;
      const reason = d.diagnostic?.reason ?? d.feedback?.hint;
      if (reason) this.errors.set(d.id, reason.slice(0, 180));
      // Keep failed reads separate from an uncertain write. A read timeout
      // cannot be turned into a successful submission by a later observation.
      if (!op || !open(op)) {
        const failure: Operation = op ?? {
          ...this.scope,
          id: d.id,
          name: d.name,
          fingerprint: '',
          requestKey: request,
          targets: this.objectIds.get(d.id),
          expectedOutputs: outputKeys(meta.unverified_outputs) ?? context?.expectedOutputs,
          source: hash(provider(d.name)),
          // Permission and argument refusals bypass start() and never dispatch.
          state:
            notExecuted || (!request && fileMutation(d.name) && !meta.dispatched)
              ? 'not_executed'
              : 'failed',
          ref: d.id,
          updatedAt: d.at,
        };
        if (!op && d.name === 'process_read')
          failure.lookupOnly =
            terminalPage || (meta.code === 'PROCESS_NOT_FOUND' && meta.status == null && meta.exit_code == null);
        if (!op && d.name === 'read_tool_result') failure.lookupOnly = !archiveUnavailable;
        // A plain orientation listing preempted before execution does not
        // require a second attempt. A specific query or page still does.
        if (!op && deferred && !archiveUnavailable && (optionalLookup.has(d.name) ||
            (d.name === 'list_files' && request === lookupKey(d.name,{},this.root)))) failure.lookupOnly = true;
        if (failure.lookupOnly) {
          this.lookupFailures.set(d.id, failure);
        } else this.failures.set(d.id, failure);
        if (!op) this.persist(failure);
      }
      return;
    }
    if (request && (optionalLookup.has(d.name) || d.name === 'list_files')) {
      for (const prior of this.lookupFailures.values())
        if (prior.name === d.name && prior.state === 'not_executed' && prior.requestKey === request)
          this.supersede(prior, d.id);
    }
    if (d.name === 'read_tool_result') {
      const targets = this.objectIds.get(d.id);
      if (!targets?.length) return;
      // Different page arguments can repair a lookup for the same receipt.
      // Keep this evidence out of the live observation pool.
      for (const prior of [...this.lookupFailures.values(), ...this.failures.values()])
        if (prior.name === d.name && prior.targets?.[0] === targets[0]) this.supersede(prior, d.id);
      this.archiveReads.set(d.id, {
        ref: d.id,
        name: d.name,
        call: d.toolCallId,
        order,
        external: false,
        source: hash(provider(d.name)),
        targets,
      });
      return;
    }
    const commandPassed = command && meta.status === 'exited' && meta.exit_code === 0;
    if (command && (!commandPassed || meta.probe || !context ||
        (meta.run_id !== undefined && meta.run_id !== this.scope.runId))) return;
    if (d.name === 'capture_visual_output' && dictionary(meta.basicCheck).passed !== true) return;
    const verifiedOutputs = commandPassed ? outputKeys(meta.outputs) : undefined;
    for (const [id, prior] of this.failures) {
      // An Act run owns a single working plan. A successful resubmission
      // replaces rejected revisions, without certifying any of their steps.
      if (d.name === 'update_plan' && prior.name === d.name && prior.runId === this.scope.runId) {
        this.supersede(prior, d.id);
        continue;
      }
      if (d.name === 'load_capabilities' && prior.name === d.name &&
          prior.runId === this.scope.runId && !prior.fingerprint &&
          this.coveredDeclaration(prior, args ?? this.archivedCall(d.id)?.arguments)) {
        this.supersede(prior, d.id);
        continue;
      }
      if (prior.runId === this.scope.runId && !prior.fingerprint && prior.name === d.name &&
          d.name === 'read_file' && correctedTableRead(this.archivedCall(id)?.arguments,
            args ?? this.archivedCall(d.id)?.arguments)){
        this.supersede(prior,d.id);
        continue;
      }
      const sameIntent = op?.intentKey && prior.intentKey === op.intentKey;
      const priorKey = prior.fingerprint || prior.requestKey;
      const sameTarget = prior.targets?.length &&
        prior.targets.every((key) => this.objectIds.get(d.id)?.includes(key));
      const sameCommand = commandPassed && context && shellCommand(prior.name) &&
        context.started > (this.order.get(id) ?? 0) &&
        (prior.expectedOutputs?.length
          ? prior.expectedOutputs.every(key => verifiedOutputs?.includes(key))
          : sameTarget || context.replaces === id);
      if (shellCommand(prior.name) && !sameCommand) continue;
      const correctedCapture = d.name === 'capture_visual_output' && prior.name === d.name && sameTarget;
      if (prior.name === 'capture_visual_output' && !correctedCapture) continue;
      if (
        !sameCommand &&
        !correctedCapture &&
        !sameIntent &&
        (prior.intentKey ||
          op?.intentKey ||
          prior.name !== d.name ||
          !priorKey ||
          priorKey !== request)
      )
        continue;
      // A correction is tied to the exact original request or its declared
      // business identity. A different successful file cannot erase a failure.
      this.supersede(prior, d.id);
    }
    if (
      [
        'search_tool_result',
        'search_archive',
        'load_capabilities',
        'update_plan',
        'read_session_history',
        'project_memory',
        'read_progress',
        'record_progress',
      ].includes(d.name)
    )
      return;
    // Expired/saved snapshots, protocol acknowledgments and archive reads are
    // not fresh external evidence. Preserve only a verifiable receipt ID.
    const live =
      (meta.observed === true &&
        !meta.localPreview &&
        !meta.readOnly &&
        !meta.requiresObservation) ||
      (this.reads.has(d.name) && meta.outcome === 'completed');
    if (!external(d.name) || live || (op && d.name.startsWith('mcp_'))) {
      const current = this.views.get(d.name)?.();
      if (live && this.views.has(d.name) && current?.call !== d.toolCallId) return;
      this.observations.set(d.id, {
        ref: d.id,
        name: d.name,
        call: d.toolCallId,
        order: context?.started ?? readStart ?? order,
        external: live,
        source: hash(current?.source ?? provider(d.name)),
        targets: this.objectIds.get(d.id),
        commandPassed,
        verifiedOutputs,
      });
    }
  }
  private supersede(op: Operation, evidence: string) {
    this.persist({ ...op, state: 'superseded', evidence });
    this.failures.delete(op.id);
    this.lookupFailures.delete(op.id);
  }
  private entries() {
    return [...this.pending.values(), ...this.failures.values(), ...this.prior.values()];
  }
  private describe(op: Operation) {
    return {
      id: short(op.id),
      tool: op.name,
      action: op.action,
      state: op.state,
      ...(op.recheckOf && { recheckOf: short(op.recheckOf), businessId: op.businessId }),
      ...(this.prior.has(op.id) && { previousRun: true }),
    };
  }
  hint() {
    if (!this.required && !this.prior.size) return '';
    const entries = this.entries();
    return (
      '交付前用 resolve_operation 处理下列事项，list 可分页。修改或提交报告不会解除失败。未知先查原单，勿重发。上轮事项仅在相关时处理。' +
      (entries.some(o => o.commandRef || o.intent && o.requireExternal) ?
        '按原账号和对象逐项核对。通过浏览器、桌面或只读 MCP 查原记录，actual.state 使用可见原文，核实账号、对象和状态。Shell 输出、报告、写入响应不能替代独立观察。' : '') +
      (entries.some(o => shellCommand(o.name)) ?
        '非必需探查失败可用 diagnosed 逐条说明。换用命令时用 replaces 指定失败引用，输出文件用 outputs；已换方案可用 superseded 引用成功回执和 objects 中的已验证产物。' : '') +
      JSON.stringify({
        operations: entries.slice(0, 6).map((o) => this.describe(o)),
        total: entries.length,
        evidence: [...this.observations.values()].slice(-4).map((o) => [short(o.ref), o.name]),
      })
    );
  }
  // The model decides business meaning. The host checks receipt provenance,
  // scope and ordering; no provider prose or site-specific string is trusted.
  // A write response from MCP can be its own receipt only with a
  // structured business identifier. A transport acknowledgement is not one.
  private hasBusinessReceipt(op: Operation, businessId: unknown) {
    if (!op.name.startsWith('mcp_') || typeof businessId !== 'string' || !businessId.trim())
      return false;
    const payload = this.store.get<{ text: string }>('tool-payload', op.id, this.scope.ownerId);
    if (!payload) return false;
    try {
      const wire = JSON.parse(payload.text).result.content[0].text;
      const fields = dictionary(JSON.parse(wire).structuredContent);
      return Object.entries(fields).some(
        ([key, value]) =>
          /^(?:id|(?:business|item|job|post|order|record|message|object|task|request|video)_?id)$/i.test(
            key,
          ) &&
          (typeof value === 'string' || typeof value === 'number') &&
          String(value) === businessId,
      );
    } catch {
      return false;
    }
  }
  private proofText(proof: Observation) {
    const current = this.views.get(proof.name);
    if (current) {
      const live = current();
      if (live?.call !== proof.call) throw Error('原界面观察已更新，请重新观察并引用新回执。');
      return live.text ?? '';
    }
    // Never scan original arguments: only an actual result can prove a claim.
    const payload = this.store.get<{ text: string }>('tool-payload', proof.ref, this.scope.ownerId);
    if (!payload) return '';
    try {
      const content = JSON.parse(payload.text).result.content as { text?: string }[];
      return content.flatMap((part) => (part.text ? [part.text] : [])).join('\n');
    } catch {
      return '';
    }
  }
  // Reserve a receipt for one operation unless the actual observation
  // independently identifies each object. Do not infer business meaning from
  // localized strings such as "published": that decision belongs to the agent.
  private evidenceKeys(
    op: Operation,
    proof: Observation,
    args: Record<string, unknown>,
    text: string,
  ) {
    const sameSource = (op.source ?? hash(provider(op.name))) === proof.source;
    const direct = op.id === proof.ref;
    if (direct) return ['*'];
    const objects = Array.isArray(args.objects) ? args.objects : [];
    const possible = [op.intent?.object, ...(this.uploadLabels.get(op.id) ?? []), ...objects];
    const matches = new Set(proof.targets);
    for (const value of possible) {
      if (typeof value === 'string' && value.trim() && mentions(text, value))
        matches.add(hash(value));
    }
    const byIntent = op.intent && matches.has(hash(op.intent.object));
    const byRequest = op.targets?.length && op.targets.every((key) => matches.has(key));
    if (
      !sameSource &&
      !(byIntent && mentions(text, op.intent!.object) && mentions(text, op.intent!.account))
    )
      throw Error('回执来源不同。请查询同一站点、窗口或插件，或提供能逐项对应原对象的独立回执。');
    if (byIntent) return [hash(op.intent!.object)];
    if (shellCommand(op.name) && proof.commandPassed && sameSource) {
      if (op.expectedOutputs?.length) {
        if (op.expectedOutputs.every(key => proof.verifiedOutputs?.includes(key))) return op.expectedOutputs;
        throw Error('原命令有指定产物，请提供全部产物已核验的成功回执。');
      }
      const files = outputKeys(objects);
      if (files?.every(key => proof.verifiedOutputs?.includes(key))) return files;
    }
    if (byRequest) return op.targets!;
    if (op.intent || op.targets?.length)
      throw Error(
        '回执未关联原对象。请用原编号查单，或在 objects 中列出回执内可复核的原文件名或对象编号。',
      );
    return ['*'];
  }
  private resolve(input: unknown, callId: string) {
    const args = dictionary(input);
    const status = String(args.status);
    if (status === 'record_pending') {
      if (!this.scope.requireExternal) throw Error('仅外部委托可补登待核对项。');
      const reason = this.registerBatch(idOf(this.scope, callId), args.intents, true);
      if (reason) throw Error(reason);
      // A late declaration never grants permission to reissue a write. Only
      // a subsequent independent observation may confirm its result.
    }
    if (status === 'list' || status === 'record_pending') {
      const offset = Number(args.offset ?? 0),
        entries = this.entries();
      const previous = new Map<string, Operation>();
      if (this.scope.requireExternal && this.scope.workRevision !== undefined) {
        for (const op of this.confirmed.values())
          if (op.intent && this.previousWorkVersion(op)) previous.set(businessKey(op.intent), op);
        for (const op of [...this.confirmed.values(), ...this.pending.values()])
          if (op.intent && !this.previousWorkVersion(op)) previous.delete(businessKey(op.intent));
      }
      return {
        ...(this.scope.requireExternal && { business: externalOperationSummary(this.store, this.scope) }),
        ...(previous.size && {
          earlier: [...previous.values()].slice(offset, offset + 8)
            .map(op => ({ id: short(op.id), intent: op.intent, businessId: op.businessId })),
          recheck: '旧版已确认项不能重发。本版仍需核实时，先 record_pending 登记所需 intents，再只读查原单，逐项确认。',
        }),
        operations: entries
          .slice(offset, offset + 8)
          .map((o) => ({ ...this.describe(o), intent: o.intent })),
        nextOffset: Math.max(entries.length, previous.size) > offset + 8 ? offset + 8 : null,
      };
    }
    if (dispositions.some((v) => v === status)) {
      if (!this.required && !this.externalIssue()) throw Error('没有需要标记的本轮事项。');
      this.disposition = status as (typeof dispositions)[number];
      this.diagnostic = typeof args.finding === 'string' ? args.finding : undefined;
      return { status, remaining: this.pending.size + this.failures.size };
    }
    if (status === 'diagnosed') {
      const matches = [...this.failures.values(), ...this.lookupFailures.values()].filter(
        (op) => this.matchesFailure(op, args.evidence),
      );
      const op = matches[0];
      if (matches.length !== 1)
        throw Error(
          'diagnosed 的 evidence 必须是单条失败回执，不能填成功回执。已修正的辅助回读无需核销。',
        );
      if (
        Array.isArray(args.ids) &&
        args.ids.length &&
        (args.ids.length !== 1 || !this.matchesFailure(op, args.ids[0]))
      )
        throw Error(
          'diagnosed 每次只诊断一个失败。请省略 ids 或仅填写与 evidence 相同的失败编号。',
        );
      if (!String(args.finding ?? '').trim()) throw Error('请在 finding 中说明失败原因。');
      // Reading a marketplace skill may install it. Unknown or absent arguments
      // cannot establish that the failed request was a local documentation read.
      const skillId = op.name === 'read_skill_resource'
        ? dictionary(this.archivedCall(op.id)?.arguments).skillId : undefined;
      const localGuide = typeof skillId === 'string' && !!skillId.trim() && !skillId.trim().startsWith('market:');
      if (
        op.fingerprint ||
        op.expectedOutputs?.length ||
        !(
          this.reads.has(op.name) ||
          optionalLookup.has(op.name) ||
          op.name === 'search_capabilities' || localGuide ||
          (op.state === 'not_executed' && !op.requestKey && fileMutation(op.name)) ||
          [
            'bash',
            'powershell',
            'process_read',
            'read_tool_result',
            'read_file',
            'list_files',
            'search_project',
            'get_media_job',
            'wait_media_job',
            'browser_observe',
            'computer_observe',
            'computer_wait',
            'computer_list_windows',
          ].includes(op.name)
        )
      )
        throw Error('该操作不支持 diagnosed。请使用实际核验结果或报告阻塞。');
      this.supersede(op, op.id);
      return { status, remaining: this.pending.size + this.failures.size };
    }
    if (
      !['confirmed', 'not_applied', 'superseded'].includes(status) ||
      !Array.isArray(args.ids) ||
      !args.ids.length ||
      !String(args.finding ?? '').trim()
    )
      throw Error('请提供操作编号、核验发现及证据回执。');
    const refs = [...this.observations.values(), ...this.archiveReads.values()].filter(
      (o) => matchesReceipt(o.ref, args.evidence),
    );
    if (refs.length !== 1) throw Error('evidence 只接受本轮一条有效成功回执。多份证据请分次提交。');
    const proof = refs[0];
    const used = new Set(this.used.get(proof.ref));
    const text = proof.external ? this.proofText(proof) : '';
    const readbacks = new Map<string, string>();
    const ops = [...new Set(args.ids)].map((id) => {
      const matches = [...this.entries(), ...this.lookupFailures.values()].filter(
        (o) => this.matchesFailure(o, id),
      );
      if (matches.length !== 1) throw Error('操作编号无效或已经处理。');
      const op = matches[0];
      if (proof.name === 'read_tool_result' && (op.name !== proof.name || status !== 'superseded'))
        throw Error('回读只可核销回读失败，不能证明命令或外部操作已完成。');
      if (this.lookupFailures.has(op.id) && proof.name !== op.name)
        throw Error('辅助读取错误无需核销。如需关联修正，只能引用同一读取工具的回执。');
      if (
        (op.runId === this.scope.runId && op.state === 'dispatching') ||
        (this.order.get(op.id) !== undefined && proof.order < this.order.get(op.id)!)
      )
        throw Error('不能使用操作前的回执，请重新核对。');
      if (open(op)) {
        if (op.intent) {
          const current = this.store.get<Operation>(kind, op.id, this.scope.ownerId);
          if (!current || !open(current) || current.state !== op.state)
            throw Error('原操作的状态已经变化，请重新核对原记录。');
          const actual = dictionary(args.actual);
          if (
            !Object.keys(targetFields).every((key) =>
              key === 'state' && status === 'not_applied'
                ? typeof actual.state === 'string' &&
                  !!actual.state.trim() &&
                  actual.state !== op.intent?.state
                : actual[key] === dictionary(op.intent)[key],
            )
          )
            throw Error(
              '实查账号、对象、动作或状态与目标不一致。用 list 查看原操作，报告当前进度或继续核对。',
            );
          const independent = proof.external && proof.ref !== op.id &&
            (this.reads.has(proof.name) || proof.name === 'browser_observe' || proof.name === 'computer_observe');
          if (op.recheckOf && (status !== 'confirmed' ||
            (op.businessId && args.businessId !== undefined && args.businessId !== op.businessId)))
            throw Error('复核原记录只能使用原业务编号确认，不能改换编号或解除防重。');
          const businessId = typeof args.businessId === 'string' ? args.businessId : op.businessId;
          const siblings = new Set([...this.pending.values(), ...this.confirmed.values()]
            .flatMap(row => row.intent?.account === actual.account && row.intent ? [row.intent.object] : []));
          const digest = independent && readbackDigest(text, actual as Target, businessId, siblings);
          if (digest) readbacks.set(op.id, digest);
          if (op.commandRef || op.requireExternal || this.scope.requireExternal) {
            if (!digest) throw Error(
              '请先通过只读工具查原单。回执需显示实查账号，同一条记录内须有对象、状态和所填业务编号，且只匹配一条。勿重发。',
            );
            if (status === 'confirmed' && businessId) {
              const clash = this.store.db.prepare(`
                SELECT id FROM records WHERE kind=? AND owner=?
                  AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=?
                  AND json_extract(data,'$.intent.account')=? AND json_extract(data,'$.intent.action')=?
                  AND json_extract(data,'$.intent.object')!=? AND json_extract(data,'$.businessId')=?
                  AND json_extract(data,'$.state')='confirmed'
                  AND (json_extract(data,'$.workId')=? OR json_extract(data,'$.goalId')=? OR json_extract(data,'$.runId')=?)
                LIMIT 1`).get(kind, op.ownerId, op.projectId, op.sessionId, op.intent.account,
                  op.intent.action, op.intent.object, businessId, op.workId ?? null, op.goalId ?? null, op.runId);
              if (clash) throw Error('这个业务编号已经核对过其他对象。请复核原记录，勿重发。');
            }
          }
        }
        const direct = op.id === proof.ref && this.hasBusinessReceipt(op, args.businessId);
        if (
          (!proof.external && !direct) ||
          status === 'superseded' ||
          (op.id === proof.ref &&
            (op.state !== 'dispatched' || op.action === 'upload' || status === 'not_applied'))
        )
          throw Error(
            '需观察目标或用只读工具查单。MCP 写回执须匹配结构化编号，上传与未知写入须独立复查。',
          );
      } else if (status !== 'superseded')
        throw Error('已明确失败的调用只能用替代方案的成功结果核销。');
      else {
        const command = shellCommand(op.name);
        if (
          command
            ? !proof.commandPassed
            : proof.name !== op.name &&
              !(op.action && this.confirmed.get(op.intentKey ?? op.fingerprint)?.id === proof.ref)
        )
          throw Error('替代回执必须来自对应的执行工具。命令须实际退出成功，读取列表不能代替执行。');
      }
      const keys = readbacks.has(op.id) && op.intent
        ? [hash(body([op.intent.account, op.intent.object]))]
        : this.evidenceKeys(op, proof, args, text);
      if (used.has('*') || keys.some((key) => used.has(key) || (key === '*' && used.size > 0)))
        throw Error('这份回执无法逐项区分原操作。请提供含独立对象编号的清单，或逐项重新核验。');
      for (const key of keys) used.add(key);
      return op;
    });
    let link: string | undefined;
    if (typeof args.link === 'string') {
      const url = URL.parse(args.link);
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw Error('请提供不含凭据的结果网页链接。');
      link = url.origin + url.pathname;
    }
    // A diagnostic correction cannot consume the receipt needed by a real
    // operation, or reset the user's outstanding delivery decision.
    const affectsDelivery = ops.some((op) => !this.lookupFailures.has(op.id));
    if (affectsDelivery) this.used.set(proof.ref, used);
    for (const op of ops) {
      const resolved: Operation = {
        ...op,
        state: status as Operation['state'],
        evidence: proof.ref,
        readback: readbacks.get(op.id),
        ...(readbacks.has(op.id) && this.previousWorkVersion(op) &&
          { checkedWorkRevision: this.scope.workRevision }),
        method: readbacks.has(op.id)
          ? proof.name === 'browser_observe' || proof.name === 'computer_observe' ? proof.name : 'mcp_read'
          : undefined,
        actual: args.actual as Target | undefined,
        link,
        checkedAt: new Date().toISOString(),
        businessId: typeof args.businessId === 'string' ? args.businessId : op.businessId,
      };
      this.persist(resolved);
      if (
        status === 'confirmed' &&
        (resolved.intentKey ||
          resolved.businessId ||
          op.action === 'upload' ||
          op.name.startsWith('mcp_'))
      )
        this.rememberConfirmed(resolved);
      this.pending.delete(op.id);
      this.prior.delete(op.id);
      this.failures.delete(op.id);
      this.lookupFailures.delete(op.id);
      if (status === 'not_applied') this.failures.set(op.id, resolved);
      if (status === 'confirmed' && resolved.intentKey) {
        for (const prior of this.failures.values())
          if (prior.id !== op.id && (prior.intentKey === resolved.intentKey ||
            (prior.commandRef && prior.intent && resolved.intent &&
              businessKey(prior.intent) === businessKey(resolved.intent))))
            this.supersede(prior, proof.ref);
      }
    }
    if (affectsDelivery) {
      this.disposition = undefined;
      this.diagnostic = undefined;
    }
    return { status, remaining: this.pending.size + this.failures.size };
  }
  get tool(): AgentTool {
    return {
      name: 'resolve_operation',
      label: '核对操作结果',
      executionMode: 'sequential',
      description:
        'list 分页列待核验项。检查真实目标后提交 ids、evidence 回执及 finding 依据，附 businessId、link 和实查 actual（声明过 lightmaoIntent 时必填，未生效也要填实查状态）。confirmed 已达到目标，not_applied 已核实未生效可重试，superseded 失败已由其他方法弥补（换命令时 objects 填成功回执中经宿主核对的 outputs）。非必需探查或仅需诊断时用 diagnosed 和单条失败 evidence，说明其不影响交付的原因，不证明任务成功。无法完成用 partial/blocked/awaiting_user/unverified。附 finding 交接已完成、阻塞原因及下一步。共用清单须能逐项核对对象，用 objects 列回执中可见的原文件名或编号。不能把按钮点击当作发布成功。',
      parameters: Type.Object(
        {
          status: Type.Enum([
            'list',
            ...(this.scope.requireExternal ? ['record_pending'] : []),
            'confirmed',
            'not_applied',
            'superseded',
            'diagnosed',
            ...dispositions,
          ]),
          ...(this.scope.requireExternal && { intents: Type.Optional(Type.Array(intentSchema, {
            minItems: 1, maxItems: 32, description: '外部委托已提交但漏登或复用旧版成果时用 record_pending 登记，再只读查单。不会执行提交。',
          })) }),
          ids: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 32 })),
          evidence: Type.Optional(
            Type.String({
              description:
                '单条回执。diagnosed 填该失败本身，superseded 填替代成功回执。辅助回读和未找到进程编号可直接纠正，无需核销。',
            }),
          ),
          objects: Type.Optional(
            Type.Array(field, {
              description: '回执实际包含的原始对象编号或文件名。核对多项时逐项列出。',
            }),
          ),
          finding: Type.Optional(Type.String({ maxLength: 600 })),
          actual: Type.Optional(Type.Object(targetFields, { additionalProperties: false })),
          link: Type.Optional(Type.String({ maxLength: 2048 })),
          businessId: Type.Optional(Type.String({ maxLength: 160 })),
          offset: Type.Optional(Type.Integer({ minimum: 0 })),
        },
        { additionalProperties: false },
      ),
      execute: async (callId, args) => {
        try {
          return {
            content: [{ type: 'text', text: JSON.stringify(this.resolve(args, callId)) }],
            details: {},
          };
        } catch (e) {
          return {
            content: [{ type: 'text', text: (e as Error).message }],
            details: { failed: true, notExecuted: true },
          };
        }
      },
    };
  }
  finish(retry = true) {
    if (!this.required) return;
    const remaining = this.pending.size + this.failures.size;
    const previous = this.correction;
    // A smaller queue is real progress. Fresh receipts merit a bounded
    // follow-up, but simply submitting the same draft again is not progress.
    const improved = !previous || remaining < previous.remaining;
    const followUp = previous && previous.stalled < 1 && this.observations.size > previous.evidence;
    if (retry && !this.disposition && (improved || followUp)) {
      this.correction = {
        remaining: Math.min(remaining, previous?.remaining ?? remaining),
        evidence: this.observations.size,
        stalled: improved ? 0 : previous!.stalled + 1,
      };
      return 'retry';
    }
    return this.disposition ?? (this.pending.size ? 'unverified' : 'failed');
  }
  hold(run: Run) {
    const status = this.disposition ?? (this.pending.size ? 'unverified' : 'failed');
    run.delivery = {
      status,
      refs: this.entries()
        .filter((o) => !this.prior.has(o.id))
        .map((o) => o.ref ?? o.id),
    };
    run.status = status === 'failed' ? 'failed' : 'interrupted';
    const labels = {
      partial: '部分完成',
      blocked: '任务受阻',
      awaiting_user: '等待用户操作',
      unverified: '结果待核实',
      failed: '任务未完成',
    };
    const summary = this.entries()
      .filter(op => !this.prior.has(op.id))
      .slice(0, this.scope.requireExternal ? 4 : undefined)
      .map(op => (op.commandRef ? '外部操作' : op.name) + ' ' + short(op.id))
      .join('、');
    run.error = !run.delivery.refs.length
      ? labels[status] + '。外部委托尚未取得可核实的回执。'
      : labels[status] + '。还有 ' + run.delivery.refs.length + ' 项待核实（' + summary + '）。' +
      (this.pending.size ? '外部操作结果尚未确认，继续时请先核对原记录，避免重复提交。' :
        '请打开执行详情核对已有结果。');
    if (this.scope.requireExternal) {
      const verified = externalOperationSummary(this.store, this.scope).confirmed;
      if (verified) run.error = '已核实 ' + verified + ' 项外部操作。' + run.error;
    }
    const reason =
      this.diagnostic ?? [...this.failures.keys()].map((id) => this.errors.get(id)).find(Boolean);
    if (reason) run.error += '\n' + reason;
    run.text = '';
  }
}
