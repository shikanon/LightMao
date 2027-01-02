import type { TaskConstraint } from '../../packages/shared/task-requirements.ts';
import { patchPaths } from './project-patch.ts';
import type { TextChange } from '../../packages/shared/file-changes.ts';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, GoalEvidence } from '../../packages/shared/types.ts';
import { tableShape } from './table-check.ts';
import { observedDirectoryPath } from './missing-directory-observation.ts';
import { sourceMutationReceipt, sourceMutationDigest } from './source-mutation.ts';

const kind = 'goal-execution-feedback';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const tools = z.enum([
  'list_files',
  'read_file',
  'search_project',
  'inspect_module_links',
  'update_plan',
  'write_file',
  'edit_file',
  'delete_file',
  'apply_patch',
  'promote_visual_candidate',
  'complete_goal',
]);
type Tool = z.infer<typeof tools>;
const mutations = new Set<Tool>([
  'write_file',
  'edit_file',
  'delete_file',
  'apply_patch',
  'promote_visual_candidate',
]);
const reasons = z.enum([
  'missing',
  'path',
  'permissions',
  'conflict',
  'anchor',
  'stale',
  'arguments',
  'evidence',
  'unknown',
  'invalid_json',
  'invalid_table',
  'column_mismatch',
  'row_mismatch',
  'module',
  'failed',
]);
type Cause = z.infer<typeof reasons>;
const failedChecks = new Set<Cause>([
  'invalid_table',
  'column_mismatch',
  'row_mismatch',
  'module',
  'invalid_json',
]);

// Text in files, compiler errors and proposed arguments is untrusted. Only
// host-selected categories, digests and archive references enter the system message.
const guidance: Record<Cause, string> = {
  missing: '目标缺失，检查实际父目录或搜索位置后再定位。',
  path: '文件工具拒绝了路径。先核对本轮工具的路径范围、目录和分隔符，修正后再试。不要据此要求系统提权。',
  permissions: '权限不足，停止写入或提交，说明具体缺少的权限。',
  conflict: '创建目标已存在，核对原文件。未经授权不要覆盖。',
  anchor: '锚点不唯一、缺失或重叠，按当前内容重新选择唯一原文。',
  stale: '文件版本有变化，重新读取，保留其他修改并校准版本。',
  arguments: '参数未通过校验，按本次可用工具声明更正，不重复相同参数。',
  evidence: '验收未通过，对照当前用户约束补足实证，勿重复提交同一组证据。',
  unknown: '执行结果未确认，先查原始回执、核对当前文件。不能直接重放操作。',
  invalid_json: '实际写入内容不是有效 JSON，检查结构后按原要求修正。',
  invalid_table: '实际表格的引号或行宽不符合明确的解析要求，检查分隔符、转义和换行后复验。',
  column_mismatch: '实际表格的列数不符合用户要求，核对分隔符、表头和每一行。',
  row_mismatch: '实际表格的数据行数不符合用户要求，回读完整记录并核对表头和筛选范围。',
  module: '模块检查已发现结构问题，定位实际引用与导出，修复后重新核对。',
  failed: '操作未成功，先核对失败回执，换用不同路径或补齐前提。',
};

const issueSchema = z
  .object({
    tool: tools,
    cause: reasons,
    operation: sha,
    target: sha.optional(),
    source: sha.optional(),
    environment: sha.optional(),
    version: sha.optional(),
    intended: sha.optional(),
    reconciled: sha.optional(),
    verificationFailed: z.boolean().optional(),
    ref: sha,
    count: z.number().int().positive(),
    required: z.boolean(),
    check: sha.optional(),
  })
  .strict();
type Issue = z.infer<typeof issueSchema>;
const recordSchema = z
  .object({
    id: sha,
    projectId: z.string(),
    sessionId: z.string(),
    goalId: z.string(),
    contractHash: sha,
    issues: z.array(issueSchema).max(32),
  })
  .strict();
type Scope = {
  store: Store;
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  revision: number;
  prompt: string;
  constraints?: () => readonly TaskConstraint[];
  readText?: FileCheck;
  onQualityGap?: () => void;
  verifyDerived?: (path: string, content: string) => Promise<void>;
  retryPolicy?: () => 'require' | 'forbid' | undefined;
  goalId?: string;
  goal: () => AgentGoal | undefined;
};
type Observation = {
  name: string;
  args: unknown;
  result: { content: readonly { type: string; text?: string }[]; details?: unknown };
  failed: boolean;
  ref: string;
  callId: string;
  dispatched: boolean;
  patchFiles?: TextChange[];
  source?: { files: { path: string; sha256: string }[] };
};
type ActDecision = { action: 'continue' | 'end'; reason: string };
type FileCheck = (path: string) => Promise<string | undefined>;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const pathOf = (args: unknown) => observedDirectoryPath(record(args).path);
function signature(tool: Tool, args: unknown) {
  const values = record(args);
  return digest(
    JSON.stringify([
      tool,
      Object.keys(values)
        .sort()
        .map((k) => [k, k === 'path' ? (pathOf(values) ?? values[k]) : values[k]]),
    ]),
  );
}
function classify(
  tool: Tool,
  text: string,
  unknown: boolean,
  dispatched: boolean,
  code?: unknown,
): Cause {
  if (unknown) return 'unknown';
  if (code === 'PROJECT_PATH_FORBIDDEN' || code === 'WINDOWS_DRIVE_RELATIVE') return 'path';
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return 'missing';
  if (
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'PROJECT_READ_ONLY' ||
    code === 'FILE_AUTH_CHANGED'
  )
    return 'permissions';
  if (/EACCES|EPERM|权限|授权|停用|只读|锁定|permission denied|Tool [a-z_]+ not found/iu.test(text))
    return 'permissions';
  if (tool === 'complete_goal') return 'evidence';
  if (!dispatched) return 'arguments';
  if (/ENOENT|PROJECT_DIRECTORY_MISSING|文件不存在/u.test(text)) return 'missing';
  if (/EEXIST|目标已存在|文件已存在/u.test(text)) return 'conflict';
  if (/原文片段|唯一上下文|补丁原文|上下文不唯一|匹配多处|无法匹配/u.test(text)) return 'anchor';
  if (/文件版本已变化|文件已变化/u.test(text)) return 'stale';
  return 'failed';
}

// Only the model declares what the user asked for. Match the canonical path
// exactly and compare the corresponding snapshot, never a neighbouring file.
export function deliveryRequirement(rules: readonly TaskConstraint[] | undefined, path: string) {
  const rule = rules?.findLast((r) => r.action === 'deliver' && (r.path === path || r.projectRef === path));
  return rule?.value === 'require' ? rule : undefined;
}
function jsonRequired(rule: TaskConstraint | undefined, path: string) {
  return (
    rule?.format === 'json' ||
    (rule?.format !== 'raw' &&
      /\.json$/iu.test(path) &&
      !/(?:^|\/)(?:tsconfig(?:\..+)?|jsconfig|settings|tasks|launch)\.json$/iu.test(path))
  );
}

export function tableProblem(
  rule: TaskConstraint | undefined,
  path: string,
  shape: unknown,
): Cause | undefined {
  if (!rule || rule.path !== path || rule.format === 'raw' || !/\.(csv|tsv)$/iu.test(path)) return;
  const actual = record(shape);
  if (actual.error === 'ragged' && (rule.consistent || rule.columns !== undefined))
    return 'column_mismatch';
  if (
    (rule.format === 'csv' || rule.format === 'tsv') &&
    ['ragged', 'quotes'].includes(String(actual.error))
  )
    return 'invalid_table';
  if (
    typeof actual.columns === 'number' &&
    rule.columns !== undefined &&
    actual.columns !== rule.columns
  )
    return 'column_mismatch';
  if (typeof actual.rows === 'number' && rule.rows !== undefined && actual.rows !== rule.rows)
    return 'row_mismatch';
}

function contentProblem(
  rule: TaskConstraint | undefined,
  path: string,
  content: string,
): Cause | undefined {
  if (jsonRequired(rule, path)) {
    try {
      JSON.parse(content.replace(/^\uFEFF/, ''));
    } catch {
      return 'invalid_json';
    }
  }
  if (rule && /\.(csv|tsv)$/iu.test(path))
    return tableProblem(rule, path, tableShape(path, content));
}

/** Bounded, advisory history. Never a permission, verified observation, review
 * result or scheduler wake-up. Persistent only inside the same Goal revision.
 * Ordinary Act uses only this run's observations. */
export class ExecutionFeedback {
  private issues: Issue[] = [];
  private corrections = 0;
  private refused = 0;
  private repeatedInvalid = 0;
  private externalEffect = false;
  private readonly writes = new Map<string, string>();
  private readonly binding?: z.infer<typeof recordSchema>;
  private missing?: string;
  private get deliveries() {
    const rules = this.scope.constraints?.() ?? [];
    const current = new Map<string, TaskConstraint & { path: string }>();
    for (const rule of rules) {
      if (rule.action !== 'deliver' || !rule.path) continue;
      if (rule.value === 'forbid') current.delete(rule.path);
      else current.set(rule.path, { ...rule, path: rule.path });
    }
    return [...current.values()];
  }
  private active(issue: Issue) {
    if (!issue.required) return false;
    const rule = this.deliveries.find((r) => digest(r.path) === issue.target);
    // A withdrawn or changed format check must not prohibit a corrected retry.
    return !!rule && (!issue.check || issue.check === sourceMutationDigest(rule));
  }
  updateInstruction(_text: string) {
    this.corrections = this.refused = this.repeatedInvalid = 0;
    this.missing = undefined;
  }
  constructor(private readonly scope: Scope) {
    const goal = scope.goal();
    if (
      scope.goalId &&
      goal?.id === scope.goalId &&
      goal.contractHash &&
      goal.projectId === scope.projectId &&
      goal.sessionId === scope.sessionId
    ) {
      const id = sourceMutationDigest([
        kind,
        scope.ownerId,
        scope.projectId,
        scope.sessionId,
        goal.id,
        goal.contractHash,
        scope.revision,
      ]);
      this.binding = {
        id,
        projectId: scope.projectId,
        sessionId: scope.sessionId,
        goalId: goal.id,
        contractHash: goal.contractHash,
        issues: [],
      };
      const prior = recordSchema.safeParse(scope.store.get(kind, id, scope.ownerId));
      if (
        prior.success &&
        prior.data.id === id &&
        prior.data.projectId === scope.projectId &&
        prior.data.sessionId === scope.sessionId &&
        prior.data.goalId === goal.id &&
        prior.data.contractHash === goal.contractHash
      )
        this.issues = prior.data.issues;
    }
  }
  private current() {
    if (!this.scope.goalId) return true;
    const goal = this.scope.goal();
    return (
      !!this.binding &&
      goal?.id === this.binding.goalId &&
      goal.projectId === this.scope.projectId &&
      goal.sessionId === this.scope.sessionId &&
      goal.status === 'active' &&
      goal.currentRunId === this.scope.runId &&
      goal.contractHash === this.binding.contractHash
    );
  }
  private save() {
    if (this.binding && this.current())
      this.scope.store.put(kind, this.scope.ownerId, { ...this.binding, issues: this.issues });
  }
  private note(issue: Issue) {
    const prev = this.issues.find(
      (i) => i.operation === issue.operation && i.cause === issue.cause,
    );
    if (
      prev &&
      prev.version === issue.version &&
      prev.environment === issue.environment &&
      prev.source === issue.source
    )
      issue.count = prev.count + 1;
    this.repeatedInvalid =
      issue.required && ['arguments', 'permissions', 'failed'].includes(issue.cause)
        ? issue.count
        : 0;
    // Keep confirmed unresolved deliveries ahead of transient diagnostic noise.
    const previous = this.issues.filter((i) => i.operation !== issue.operation);
    if (previous.length >= 32) {
      const expendable = previous.findIndex((i) => !i.required && i.cause !== 'unknown');
      if (expendable < 0 && !issue.required && issue.cause !== 'unknown') return;
      previous.splice(Math.max(0, expendable), 1);
    }
    this.issues = [...previous, issue];
    this.save();
    if (this.active(issue) && failedChecks.has(issue.cause)) this.scope.onQualityGap?.();
    return {
      tool: issue.tool,
      cause: issue.cause,
      attempts: issue.count,
      ref: issue.ref,
      required: issue.required,
    };
  }

  // An external or paid effect has its own reconciliation procedure. Never
  // start extra model turns for a file-only repair after dispatching one.
  externalDispatched() {
    this.externalEffect = true;
  }

  get awaitingVerification() {
    return !this.scope.goalId && this.deliveries.length > 0;
  }

  async observe(input: Observation, read?: FileCheck) {
    if (input.name !== 'apply_patch') return this.observePath(input, read);
    let paths: string[];
    try {
      paths = patchPaths(record(input.args).patch as string);
    } catch {
      return this.observePath(input, read);
    }
    let problem;
    for (const path of paths) {
      const file = input.patchFiles?.find((f) => f.path === path);
      const observed = await this.observePath(input, read, path, file?.after);
      if (observed) problem = observed;
    }
    return problem;
  }

  private async observePath(
    input: Observation,
    read?: FileCheck,
    patchPath?: string,
    after?: string | null,
  ) {
    const parsed = tools.safeParse(input.name);
    if (!parsed.success || !sha.safeParse(input.ref).success || !this.current()) return;
    const tool = parsed.data;
    if (mutations.has(tool)) this.missing = undefined;
    const args: Record<string, unknown> = patchPath
        ? {
            ...record(input.args),
            path: patchPath,
            ...(typeof after === 'string' ? { content: after } : {}),
          }
        : record(input.args),
      path = pathOf(args),
      target = path && digest(path);
    const raw = input.result.content.find((p) => p.type === 'text')?.text ?? '';
    const details = record(input.result.details);
    const receipt = sourceMutationReceipt(details.sourceMutation);
    const effect =
      receipt &&
      receipt.ownerId === this.scope.ownerId &&
      receipt.projectId === this.scope.projectId &&
      receipt.sessionId === this.scope.sessionId &&
      receipt.runId === this.scope.runId &&
      receipt.toolCallId === input.callId &&
      receipt.toolName === tool &&
      receipt.toolArgumentsSha256 === sourceMutationDigest(input.args)
        ? receipt.effects.find(
            (e) =>
              e.protocol === 'project-file-effects-v1' &&
              (tool === 'promote_visual_candidate'
                ? ['write_file', 'replace_visual_artifact'].includes(e.operation)
                : e.operation === (tool === 'apply_patch' ? 'commit_text_changes' : tool)) &&
              path &&
              e.paths.includes(path),
          )
        : undefined;
    const failed = input.failed || details.failed === true || details.outcome === 'failed';
    const unknown = effect?.outcome === 'unknown' || details.outcome === 'unknown';
    const operation = signature(tool, args);
    const rule =
      path && mutations.has(tool)
        ? deliveryRequirement(this.scope.constraints?.(), path)
        : undefined;
    const required = !!rule;
    const runtime = this.scope.goal()?.runtime;
    const intended =
      (tool === 'write_file' || tool === 'apply_patch') && typeof args.content === 'string'
        ? digest(args.content)
        : undefined;
    const invalidContent = () => {
      if (
        (tool !== 'write_file' && tool !== 'apply_patch') ||
        !path ||
        typeof args.content !== 'string'
      )
        return;
      return contentProblem(rule, path, args.content);
    };
    let version = input.source?.files.find((f) => f.path === path)?.sha256;
    const issue = (cause: Cause) =>
      this.note({
        tool,
        cause,
        operation,
        target,
        ref: input.ref,
        count: 1,
        intended,
        required,
        ...(rule &&
          failedChecks.has(cause) &&
          cause !== 'module' && { check: sourceMutationDigest(rule) }),
        source: runtime?.sourceVersion,
        environment: runtime?.environmentVersion,
        version,
        verificationFailed:
          (details.writeApplied === true && failed) ||
          (cause === 'unknown' && invalidContent() !== undefined) ||
          undefined,
      });
    if (failed || unknown) {
      if (path && unknown && mutations.has(tool)) this.writes.delete(path);
      const cause = classify(tool, raw.slice(0, 1000), unknown, input.dispatched, details.code);
      if (
        !version &&
        path &&
        mutations.has(tool) &&
        ['anchor', 'stale', 'conflict'].includes(cause)
      ) {
        version = await read?.(path);
        if (!this.current()) return;
      }
      return issue(cause);
    }
    if (!input.dispatched) return;
    let payload: Record<string, unknown> = {};
    if (mutations.has(tool) || tool === 'inspect_module_links') {
      try {
        payload = record(JSON.parse(raw));
      } catch {
        /* Only the native receipt can establish a write. */
      }
    }
    if (mutations.has(tool) && path) {
      if (effect?.outcome !== 'completed' || (tool === 'apply_patch' && after === undefined))
        return issue('unknown');
      this.issues = this.issues.filter((i) => i.target !== target);
      this.refused = 0;
      this.repeatedInvalid = 0;
      const sha256 =
        intended ?? (sha.safeParse(payload.sha256).success ? String(payload.sha256) : undefined);
      if (!this.scope.goalId && sha256 && required) this.writes.set(path, sha256);
      else this.writes.delete(path);
      version = sha256 ?? version;
      if (payload.invalidJson === true && jsonRequired(rule, path)) return issue('invalid_json');
      const problem =
        payload.tableShape && required
          ? tableProblem(rule, path, payload.tableShape)
          : invalidContent();
      if (problem) return issue(problem);
      if (
        record(payload.moduleLinks).status === 'faults' ||
        (tool === 'apply_patch' &&
          Array.isArray(payload.moduleChecks) &&
          payload.moduleChecks.some(
            (item) => record(item).path === path && record(item).status === 'faults',
          ))
      )
        return issue('module');
    } else {
      const oldCount = this.issues.length;
      const file = record(details.inspection);
      let reconciled = false;
      this.issues = this.issues.filter((i) => {
        if (i.operation === operation) return false;
        if (!target || i.target !== target) return true;
        if (
          tool === 'inspect_module_links' &&
          i.cause === 'module' &&
          payload.status === 'no_confirmed_fault'
        )
          return false;
        if (
          tool === 'read_file' &&
          file.path === path &&
          (file.origin === undefined || file.origin === 'project-file') &&
          sha.safeParse(file.fileSha256).success
        ) {
          // A read establishes bytes, never that an edit/derivation succeeded.
          if (i.cause === 'unknown') {
            if (i.intended === file.fileSha256 && !i.verificationFailed) {
              if (path && i.intended && i.required && !this.scope.goalId)
                this.writes.set(path, i.intended);
              return false;
            }
            i.reconciled = String(file.fileSha256);
            reconciled = true;
            return true;
          }
          if (i.intended === file.fileSha256 && !failedChecks.has(i.cause)) return false;
        }
        return true;
      });
      if (!reconciled && oldCount === this.issues.length) return;
    }
    this.refused = 0;
    this.save();
  }

  hint() {
    if (!this.current()) return '';
    if (this.missing) return this.missing;
    if (!this.issues.length) return '';
    const runtime = this.scope.goal()?.runtime;
    const ordered = [
      ...this.issues.filter((i) => !i.required),
      ...this.issues.filter((i) => i.required),
    ];
    const list = ordered.slice(-5).map((i) => {
      const changed =
        i.source !== runtime?.sourceVersion || i.environment !== runtime?.environmentVersion;
      return (
        i.tool +
        ' ×' +
        i.count +
        '，详情 ' +
        i.ref +
        '。' +
        (changed ? '版本或环境已变化，先核对是否仍适用。' : '') +
        guidance[i.cause]
      );
    });
    return (
      '宿主反馈仅用于诊断。保持当前用户目标和约束，不把尝试、计划状态或历史结论当作成功。根据真实回执选择下一步，修复后复验；不扩大授权。\n' +
      list.join('\n')
    );
  }

  // Recheck actual target bytes at the point of refusal. Never prohibit a
  // retry because a path string or an older diagnostic merely looks similar.
  async before(name: string, args: unknown, read: FileCheck) {
    if (name === 'apply_patch') {
      for (const path of patchPaths(record(args).patch as string)) {
        const problem = await this.beforePath(name, { ...record(args), path }, read);
        if (problem) return problem;
      }
      return;
    }
    return this.beforePath(name, args, read);
  }
  private async beforePath(name: string, args: unknown, read: FileCheck) {
    const tool = tools.safeParse(name);
    const path = pathOf(args);
    if (!tool.success || !mutations.has(tool.data) || !path || !this.current()) return;
    const target = digest(path);
    const op = signature(tool.data, args);
    const unknown = this.issues.find(
      (i) => mutations.has(i.tool) && i.target === target && i.cause === 'unknown',
    );
    if (unknown) {
      if (
        unknown.reconciled &&
        tool.data === 'edit_file' &&
        unknown.operation !== op &&
        record(args).expectedSha256 === unknown.reconciled
      )
        return;
      this.refused++;
      return guidance.unknown + '回读后如需修正，使用不同的精确编辑，并绑定当前 expectedSha256。';
    }
    const previous = this.issues.find((i) => i.operation === op);
    if (
      !previous?.version ||
      previous.environment !== this.scope.goal()?.runtime?.environmentVersion
    )
      return;
    const sameInvalidContent =
      this.active(previous) &&
      tool.data === 'write_file' &&
      failedChecks.has(previous.cause) &&
      previous.cause !== 'module';
    if (
      !sameInvalidContent &&
      (previous.count < 2 || !['anchor', 'stale', 'conflict'].includes(previous.cause))
    )
      return;
    const current = await read(path);
    if (!current || !this.current()) return;
    if (previous.version !== current) return;
    this.refused++;
    return (
      (sameInvalidContent
        ? '没有重复覆盖已知未通过校验的相同内容。'
        : '相同文件版本和相同参数已多次失败，未重复执行。') + guidance[previous.cause]
    );
  }

  /** Existing Goal acceptance still performs independent verification. A file
   * hash alone cannot clear a rejected edit to that explicitly named output. */
  checkGoal(evidence: readonly GoalEvidence[], source?: Observation['source']) {
    if (!this.current() || !this.binding) return;
    const runtime = this.scope.goal()?.runtime;
    for (const issue of this.issues) {
      if (!this.active(issue) || !issue.target) continue;
      const file = evidence.find(
        (e) => e.kind === 'file' && digest(observedDirectoryPath(e.ref) ?? '') === issue.target,
      );
      if (
        file?.sha256 &&
        file.sha256 === issue.intended &&
        !failedChecks.has(issue.cause) &&
        issue.cause !== 'unknown'
      )
        continue;
      if (
        issue.cause === 'unknown' ||
        issue.source === runtime?.sourceVersion ||
        (issue.version &&
          (file?.sha256 === issue.version ||
            source?.files.some(
              (f) => f.sha256 === issue.version && digest(f.path) === issue.target,
            )))
      )
        throw Error('当前交付仍有未解决的操作。' + guidance[issue.cause]);
    }
  }

  async finishAct(terminal: boolean, read: FileCheck): Promise<ActDecision | undefined> {
    if (this.scope.goalId || !this.current()) return;
    if (this.refused >= 3 || this.repeatedInvalid >= 4)
      return { action: 'end', reason: '重复失败路径未改变，已停止重复执行并保留原始回执。' };
    if (!terminal) return;
    const unresolved = this.issues.filter((i) => this.active(i));
    if (unresolved.length) {
      const stop = unresolved.find(
        (i) => i.cause === 'unknown' || i.cause === 'permissions' || i.tool === 'delete_file',
      );
      const reason =
        '请求的文件操作或校验尚未通过。' + guidance[(stop ?? unresolved.at(-1)!).cause];
      return this.correction(reason, !!stop);
    }
    const missing = await this.deliveryProblem(read);
    this.missing = missing?.reason;
    if (missing) return this.correction(missing.reason, missing.changed);
  }

  private correction(reason: string, stop = false): ActDecision {
    const policy =
      this.scope.retryPolicy?.() ??
      this.scope.constraints?.().findLast((r) => r.action === 'retry')?.value;
    if (!stop && policy !== 'forbid' && !this.externalEffect && this.corrections++ < 2)
      return { action: 'continue', reason };
    return { action: 'end', reason };
  }

  async checkDeliveries(read: FileCheck) {
    if (!this.current()) return;
    const missing = await this.deliveryProblem(read);
    if (missing) throw Error(missing.reason);
  }

  // A successful shell or external operation may also supply the delivery.
  // Verify the actual file before asking for work. Never replay the producer.
  private async deliveryProblem(read: FileCheck) {
    for (const [index, rule] of this.deliveries.entries()) {
      const { path } = rule;
      const item = '第 ' + (index + 1) + ' 个交付项：';
      const expected = this.writes.get(path);
      const actual = await read(path);
      if (expected && expected !== actual)
        return {
          reason:
            item +
            '提交后无法确认指定文件仍与写入回执一致，已保留当前文件。请核对外部变化或读取权限。',
          changed: true,
        };
      if (!actual || !sha.safeParse(actual).success)
        return {
          reason:
            item +
            '尚未核验已登记的交付文件。核对目标路径、文件是否实际存在和读取权限，勿重复执行外部操作。',
        };
      if (
        this.scope.readText &&
        (rule.derive ||
          jsonRequired(rule, path) ||
          rule.format === 'csv' ||
          rule.format === 'tsv' ||
          rule.rows !== undefined ||
          rule.columns !== undefined ||
          rule.consistent)
      ) {
        const text = await this.scope.readText(path);
        if (text === undefined || digest(text) !== actual)
          return { reason: item + '无法读取与交付摘要一致的完整文件，请核对当前版本与文件格式。' };
        const cause = contentProblem(rule, path, text);
        if (cause) {
          if (failedChecks.has(cause)) this.scope.onQualityGap?.();
          return { reason: item + guidance[cause] };
        }
        if (rule.derive && this.scope.verifyDerived) {
          try {
            await this.scope.verifyDerived(path, text);
          } catch (error) {
            if (error instanceof Error && error.name === 'AbortError') throw error;
            return {
              reason:
                item +
                '派生值未通过复核。用 read_file.derive 重新读取当前来源，核对字段、计算结果与顺序。',
            };
          }
        }
      }
    }
  }
}
