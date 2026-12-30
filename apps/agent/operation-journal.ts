import { createHash } from 'node:crypto';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { operationView, type OperationView } from './operation-view.ts';
import { notDelivered } from './tool-feedback.ts';
import type { Store } from '../../packages/shared/store.ts';
import type { Run, ToolDetail } from '../../packages/shared/types.ts';

type Scope = Pick<ToolDetail, 'ownerId' | 'projectId' | 'sessionId' | 'runId'> & {
  goalId?: string;
  occurrenceId?: string;
  revision?: number;
};
type Target = { account: string; object: string; action: string; state: string };
const field = Type.String({ minLength: 1, maxLength: 160 });
const targetFields = { account: field, object: field, action: field, state: field };
const intentSchema = Type.Object(targetFields, {
  additionalProperties: false,
  description:
    '关键外部提交填写稳定的账号、对象、业务动作及期望状态。切换工具沿用同一组值，不含凭据。',
});
type Operation = Scope & {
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
  uploadPaths?: string[];
  requestKey?: string;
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
};
type Lineage = Pick<Scope, 'ownerId' | 'projectId' | 'sessionId' | 'revision'> & {
  id: string;
  previous: string;
};
const lineage = 'operation-lineage-v1';
const failureKind = 'operation-failure-v1';
const kind = 'external-operation-v1';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const idOf = (s: Scope, call: string) => hash(s.projectId + '\0' + s.runId + '\0' + call);
const short = (id: string) => 'r_' + id.slice(0, 12);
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
  if (shellCommand(name) && typeof input.command === 'string')
    return [hash(body([name, input.cwd ?? '.', input.command.trim()]))];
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
  private readonly nativeIntent = new Set<string>();
  private readonly confirmed = new Map<string, Operation>();
  private readonly skipped = new Set<string>();
  private readonly requests = new Map<string, string>();
  private readonly errors = new Map<string, string>();
  private readonly prior = new Map<string, Operation>();
  private readonly observations = new Map<string, Observation>();
  private readonly order = new Map<string, number>();
  private serial = 0;
  private correction = false;
  private diagnostic?: string;
  private disposition?: (typeof dispositions)[number];
  private failures = new Map<string, Operation>();
  private readonly reads: Set<string>;
  private readonly views = new Map<string, OperationView>();
  private readonly uploadLabels = new Map<string, string[]>();
  private readonly objectIds = new Map<string, string[]>();
  private readonly processes = new Map<string, string[]>();
  private readonly resumedRunIds = new Set<string>();
  private readonly used = new Map<string, Set<string>>();
  private dispatched = false;

  constructor(
    private store: Store,
    private scope: Scope,
    readMcp: Iterable<string> = [],
    resumedRunIds: readonly string[] = [],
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
      if (op.revision !== scope.revision) continue;
      const same =
        op.runId === scope.runId ||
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
        if (!same) continue;
        this.failures.set(op.id, op);
        const d = store.get<ToolDetail>('tool-detail', op.id, scope.ownerId);
        const reason = d?.diagnostic?.reason ?? d?.feedback?.hint;
        if (reason) this.errors.set(op.id, reason.slice(0, 180));
      } else if (same) {
        this.prior.delete(op.id);
        this.pending.set(op.id, op);
      } else this.prior.set(op.id, op);
    }
  }
  get required() {
    return !!(this.pending.size || this.failures.size);
  }
  get available() {
    return this.required || !!this.prior.size;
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
    if (!desktop && !this.isWrite(tool.name, {})) return tool;
    const schema = dictionary(tool.parameters);
    const properties = dictionary(schema.properties);
    if (Object.hasOwn(properties, 'lightmaoIntent')) {
      this.nativeIntent.add(tool.name);
      return tool;
    }
    return {
      ...tool,
      parameters: Type.Unsafe({
        ...schema,
        properties: {
          ...properties,
          lightmaoIntent: intentSchema,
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
  // Synchronous with handing the call to the executor. On a hard exit a
  // dispatching operation stays unresolved, even without a tool-end event.
  start(callId: string, name: string, args: unknown): string | undefined {
    const id = idOf(this.scope, callId);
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
    const original = { ...input };
    for (const field of ['view', 'screenshot', 'waitMs', 'lightmaoLookup']) delete original[field];
    const initialFingerprint = action ? hash(body([name, original])) : undefined;
    if (ids) this.objectIds.set(id, ids);
    if (action === 'upload') this.uploadLabels.set(id, uploadNames(input));
    const lookup =
      action &&
      !intent &&
      (action === 'click' || action === 'press') &&
      [...this.pending.values()].some(
        (o) => input.lightmaoLookup === short(o.id) || input.lightmaoLookup === o.id,
      );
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
    const fingerprint = hash(body(action ? [name, source, input] : [name, input]));
    this.requests.set(id, fingerprint);
    if (!this.isWrite(name, args)) return;
    this.dispatched = true;
    const completed =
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
    let previous = [...this.pending.values(), ...this.prior.values()].find((o) =>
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
  observe(d: ToolDetail, details: unknown) {
    if (
      d.name === 'resolve_operation' ||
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
    if (this.skipped.delete(d.id)) return;
    const op = this.pending.get(d.id);
    const request = this.requests.get(d.id);
    const command = shellCommand(d.name);
    if (command && typeof meta.process_id === 'string') {
      const keys = this.objectIds.get(d.id) ?? this.processes.get(meta.process_id);
      if (keys) {
        this.processes.set(meta.process_id, keys);
        this.objectIds.set(d.id, keys);
      }
    }
    const failed = d.isError || d.state !== 'completed' || !!d.deliveryError;
    const notExecuted = notDelivered(meta);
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
    if (failed) {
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
          source: hash(provider(d.name)),
          // Permission and argument refusals bypass start() and never dispatch.
          state:
            notExecuted || (!request && fileMutation(d.name) && !meta.dispatched)
              ? 'not_executed'
              : 'failed',
          ref: d.id,
          updatedAt: d.at,
        };
        if (!op) this.persist(failure);
        this.failures.set(d.id, failure);
      }
      return;
    }
    const commandPassed = command && meta.status === 'exited' && meta.exit_code === 0;
    if (command && !commandPassed) return;
    for (const [id, prior] of this.failures) {
      const sameIntent = op?.intentKey && prior.intentKey === op.intentKey;
      const priorKey = prior.fingerprint || prior.requestKey;
      const sameCommand =
        commandPassed &&
        shellCommand(prior.name) &&
        prior.targets?.length &&
        prior.targets.every((key) => this.objectIds.get(d.id)?.includes(key));
      if (
        !sameCommand &&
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
        'read_tool_result',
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
        order,
        external: live,
        source: hash(current?.source ?? provider(d.name)),
        targets: this.objectIds.get(d.id),
        commandPassed,
      });
    }
  }
  private supersede(op: Operation, evidence: string) {
    this.persist({ ...op, state: 'superseded', evidence });
    this.failures.delete(op.id);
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
      ...(this.prior.has(op.id) && { previousRun: true }),
    };
  }
  hint() {
    if (!this.available) return '';
    const entries = this.entries();
    return (
      '按用户目标核验结果。已派发不等于成功，未知先查原单，勿重发。仅诊断失败时用 diagnosed 引用失败回执。用 resolve_operation 结合真实证据登记结果或报告阻塞。上轮事项仅在相关时处理。' +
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
    if (byRequest) return op.targets!;
    if (op.intent || op.targets?.length)
      throw Error(
        '回执未关联原对象。请用原编号查单，或在 objects 中列出回执内可复核的原文件名或对象编号。',
      );
    return ['*'];
  }
  private resolve(input: unknown) {
    const args = dictionary(input);
    const status = String(args.status);
    if (status === 'list') {
      const offset = Number(args.offset ?? 0),
        entries = this.entries();
      return {
        operations: entries
          .slice(offset, offset + 8)
          .map((o) => ({ ...this.describe(o), intent: o.intent })),
        nextOffset: entries.length > offset + 8 ? offset + 8 : null,
      };
    }
    if (dispositions.some((v) => v === status)) {
      if (!this.required) throw Error('没有需要标记的本轮事项。');
      this.disposition = status as (typeof dispositions)[number];
      this.diagnostic = typeof args.finding === 'string' ? args.finding : undefined;
      return { status, remaining: this.pending.size + this.failures.size };
    }
    if (status === 'diagnosed') {
      const matches = [...this.failures.values()].filter(
        (op) => op.id === args.evidence || short(op.id) === args.evidence,
      );
      const op = matches[0];
      if (
        matches.length !== 1 ||
        !String(args.finding ?? '').trim() ||
        op.fingerprint ||
        !(
          this.reads.has(op.name) ||
          (op.state === 'not_executed' && !op.requestKey && fileMutation(op.name)) ||
          [
            'bash',
            'powershell',
            'process_read',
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
        throw Error(
          '仅在用户要求诊断时，引用失败的查询、命令或执行前已拒绝的文件操作回执并说明原因。',
        );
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
    const refs = [...this.observations.values()].filter(
      (o) => args.evidence === o.ref || args.evidence === short(o.ref),
    );
    if (refs.length !== 1) throw Error('请提供本轮实际复查成功的回执，不能使用旧快照或历史摘要。');
    const proof = refs[0];
    const used = new Set(this.used.get(proof.ref));
    const text = proof.external ? this.proofText(proof) : '';
    const ops = [...new Set(args.ids)].map((id) => {
      const matches = this.entries().filter((o) => o.id === id || short(o.id) === id);
      if (matches.length !== 1) throw Error('操作编号无效或已经处理。');
      const op = matches[0];
      if (
        (op.runId === this.scope.runId && op.state === 'dispatching') ||
        (this.order.get(op.id) !== undefined && proof.order < this.order.get(op.id)!)
      )
        throw Error('不能使用操作前的回执，请重新核对。');
      if (open(op)) {
        if (op.intent) {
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
      const keys = this.evidenceKeys(op, proof, args, text);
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
    this.used.set(proof.ref, used);
    for (const op of ops) {
      const resolved = {
        ...op,
        state: status as Operation['state'],
        evidence: proof.ref,
        actual: args.actual as Target | undefined,
        link,
        checkedAt: new Date().toISOString(),
        businessId: typeof args.businessId === 'string' ? args.businessId : undefined,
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
      if (status === 'not_applied') this.failures.set(op.id, resolved);
    }
    this.disposition = undefined;
    this.diagnostic = undefined;
    return { status, remaining: this.pending.size + this.failures.size };
  }
  readonly tool: AgentTool = {
    name: 'resolve_operation',
    label: '核对操作结果',
    executionMode: 'sequential',
    description:
      'list 分页列待核验项。检查真实目标后提交 ids、evidence 回执及 finding 依据，附 businessId、link 和实查 actual（声明过 lightmaoIntent 时必填，未生效也要填实查状态）。confirmed 已达到目标，not_applied 已核实未生效可重试，superseded 失败已由其他方法弥补。诊断查询、命令或文件权限预检失败时用 diagnosed 和该条失败 evidence，不证明交付成功。无法完成用 partial/blocked/awaiting_user/unverified。附 finding 交接已完成、阻塞原因及下一步。共用清单须能逐项核对对象，用 objects 列回执中可见的原文件名或编号。不能把按钮点击当作发布成功。',
    parameters: Type.Object(
      {
        status: Type.Enum([
          'list',
          'confirmed',
          'not_applied',
          'superseded',
          'diagnosed',
          ...dispositions,
        ]),
        ids: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 32 })),
        evidence: Type.Optional(Type.String()),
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
    execute: async (_, args) => {
      try {
        return {
          content: [{ type: 'text', text: JSON.stringify(this.resolve(args)) }],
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
  finish() {
    if (!this.required) return;
    if (!this.correction && !this.disposition) {
      this.correction = true;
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
    run.error =
      labels[status] +
      '。' +
      this.entries()
        .filter((o) => !this.prior.has(o.id))
        .slice(0, 4)
        .map((o) => o.name + ' ' + short(o.id))
        .join('、') +
      '。' +
      (this.pending.size ? blocked : '请核对失败回执后继续。');
    const reason =
      this.diagnostic ?? [...this.failures.keys()].map((id) => this.errors.get(id)).find(Boolean);
    if (reason) run.error += '\n' + reason;
    run.text = '';
  }
}
