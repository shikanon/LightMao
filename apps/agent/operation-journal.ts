import { createHash } from 'node:crypto';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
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
type Observation = { ref: string; name: string; order: number; external: boolean };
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

  constructor(
    private store: Store,
    private scope: Scope,
    readMcp: Iterable<string> = [],
    private readonly resumedRunIds: readonly string[] = [],
  ) {
    this.reads = new Set(readMcp);
    const rows = store.db
      .prepare(
        `SELECT data FROM records WHERE kind=? AND owner=?
      AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=?
      AND json_extract(data,'$.state') IN ('dispatching','dispatched','unknown','confirmed','not_applied')`,
      )
      .all(kind, scope.ownerId, scope.projectId, scope.sessionId);
    for (const row of rows) {
      const op: Operation = JSON.parse(String(row.data));
      if (op.revision !== scope.revision) continue;
      // An old Act is discoverable, but must not block an unrelated new task.
      const same =
        op.runId === scope.runId ||
        resumedRunIds.includes(op.runId) ||
        (scope.goalId && op.goalId === scope.goalId) ||
        (scope.occurrenceId && scope.occurrenceId === op.occurrenceId);
      if (op.state === 'confirmed') {
        if (
          same &&
          (op.intentKey || op.businessId || op.action === 'upload' || op.name.startsWith('mcp_'))
        )
          this.rememberConfirmed(op);
      } else if (op.state === 'not_applied') {
        if (same) this.failures.set(op.id, op);
      } else (same ? this.pending : this.prior).set(op.id, op);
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
    if (!['computer_action', 'browser_action'].includes(tool.name) && !this.isWrite(tool.name, {}))
      return tool;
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
        properties: { ...properties, lightmaoIntent: intentSchema },
      }),
      execute: (id, raw, signal, update) => {
        const { lightmaoIntent: _intent, ...payload } = dictionary(raw);
        return tool.execute(id, payload, signal, update);
      },
    };
  }
  private rememberConfirmed(op: Operation) {
    this.confirmed.set(op.fingerprint, op);
    if (op.intentKey) this.confirmed.set(op.intentKey, op);
  }
  private persist(op: Operation) {
    this.store.put(kind, this.scope.ownerId, { ...op, updatedAt: new Date().toISOString() });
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
    if (action) {
      for (const field of ['view', 'screenshot', 'waitMs']) delete input[field];
    }
    const fingerprint = hash(body([name, input]));
    this.requests.set(id, fingerprint);
    if (!this.isWrite(name, args)) return;
    // An interrupted dispatch might have succeeded. A model-generated new
    // click, different arguments or switching tools cannot bypass the check.
    if ([...this.pending.values()].some(op => this.resumedRunIds.includes(op.runId))) {
      this.skipped.add(id);
      return blocked;
    }
    const completed = this.confirmed.get(intentKey ?? fingerprint);
    if (completed) {
      this.skipped.add(id);
      return (
        '操作已核实完成，跳过重复执行。原回执 ' +
        short(completed.id) +
        (completed.businessId ? ' 业务编号 ' + completed.businessId : '')
      );
    }
    let previous = [...this.pending.values(), ...this.prior.values()].find((o) =>
      intentKey && o.intentKey ? o.intentKey === intentKey : o.fingerprint === fingerprint,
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
    if (this.store.get(kind, id, this.scope.ownerId)) return '该操作编号已使用，请核对原回执。';
    const op: Operation = {
      ...this.scope,
      id,
      name,
      action,
      intent,
      intentKey,
      fingerprint,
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
      if (!op || !open(op))
        this.failures.set(
          d.id,
          op ?? {
            ...this.scope,
            id: d.id,
            name: d.name,
            fingerprint: '',
            state: notExecuted ? 'not_executed' : 'failed',
            ref: d.id,
            updatedAt: d.at,
          },
        );
      return;
    }
    for (const [id, prior] of this.failures) {
      const sameIntent = op?.intentKey && prior.intentKey === op.intentKey;
      if (!sameIntent) {
        if (
          (op?.intentKey && prior.intentKey) ||
          prior.name !== d.name ||
          (prior.action && prior.action !== op?.action)
        )
          continue;
        const priorKey = prior.fingerprint || this.requests.get(id);
        // A healthy lookup with different arguments never resolves a failed
        // MCP request, even if that request failed while connecting.
        if (
          priorKey &&
          priorKey !== request &&
          (prior.state !== 'not_executed' || prior.name.startsWith('mcp_'))
        )
          continue;
      }
      if (prior.state === 'not_applied')
        this.persist({ ...prior, state: 'superseded', evidence: d.id });
      this.failures.delete(id);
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
      this.observations.set(d.id, { ref: d.id, name: d.name, order, external: live });
    }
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
          [
            'bash',
            'powershell',
            'process_read',
            'read_file',
            'list_files',
            'search_project',
            'browser_observe',
            'computer_observe',
            'computer_wait',
            'computer_list_windows',
          ].includes(op.name)
        )
      )
        throw Error('仅在用户要求诊断时，引用一条失败的查询或命令回执并说明原因。');
      this.failures.delete(op.id);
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
    const ops = [...new Set(args.ids)].map((id) => {
      const matches = this.entries().filter((o) => o.id === id || short(o.id) === id);
      if (matches.length !== 1) throw Error('操作编号无效或已经处理。');
      const op = matches[0];
      if (this.order.get(op.id) !== undefined && proof.order < this.order.get(op.id)!)
        throw Error('不能使用操作前的回执，请重新核对。');
      if (open(op)) {
        if (op.intent && status === 'confirmed') {
          const actual = dictionary(args.actual);
          if (!Object.keys(targetFields).every((key) => actual[key] === dictionary(op.intent)[key]))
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
      return op;
    });
    let link: string | undefined;
    if (typeof args.link === 'string') {
      const url = URL.parse(args.link);
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw Error('请提供不含凭据的结果网页链接。');
      link = url.origin + url.pathname;
    }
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
      if (op.fingerprint) this.persist(resolved);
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
      'list 分页列待核验项。检查真实目标后提交 ids、evidence 回执及 finding 依据，附 businessId、link 和实查 actual（若写入时声明过 lightmaoIntent 则必须逐项匹配）。confirmed 已达到目标，not_applied 已核实未生效可重试，superseded 失败已由其他方法弥补。仅诊断命令或查询失败时用 diagnosed 和该条失败 evidence。无法完成用 partial/blocked/awaiting_user/unverified。附 finding 交接已完成、阻塞原因及下一步。不能把按钮点击当作发布成功。',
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
