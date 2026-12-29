import { unquotedInstructions } from '../../packages/shared/general-request-mode.ts';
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
function classify(tool: Tool, text: string, unknown: boolean, dispatched: boolean, code?: unknown): Cause {
  if (unknown) return 'unknown';
  if (code === 'PROJECT_PATH_FORBIDDEN' || code === 'WINDOWS_DRIVE_RELATIVE') return 'path';
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return 'missing';
  if (code === 'EACCES' || code === 'EPERM' || code === 'PROJECT_READ_ONLY' || code === 'FILE_AUTH_CHANGED')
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

// Only an attempted named delivery is subject to a mandatory corrective turn.
// Probes, negative tests, general diagnostics and speculative files must not
// acquire new write authority or a new acceptance condition from this journal.
function requested(text: string, path: string) {
  const explicit = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Scope exceptions to the named deliverable. A restriction on another
  // file must not veto validation or trigger extra writes to a read-only file.
  const target = new RegExp('(?<![\\w./-])(?:\\./)?' + explicit + '(?![\\w/-]|\\.[\\w-])', 'u');
  return text.split(/[，,；;。\n]/u).some(part=>target.test(part) &&
    !/只读|不要(?:再|直接)?(?:写|修改|创建|删除|覆盖|替换)|禁止写|不得写|故意|预期失败|模拟失败|\b(?:read.only|do not (?:write|modify|delete|overwrite|change)|intentionally|invalid fixture|negative test)\b/iu.test(part) &&
    /写入|创建|修改|修复|更新|新建|改为|保存|生成|导出|转换|交付|删除|替换|\b(?:create|write|fix|modify|save|generate|deliver|update|delete|replace|edit|export|convert)\b/iu.test(part));
}
function jsonRequired(text: string, path: string) {
  return (
    !/(?:^|\/)(?:tsconfig(?:\..+)?|jsconfig|settings|tasks|launch)\.json$/i.test(path) &&
    !/JSONC|带注释|保留注释|非法样例|反例|无效示例|invalid sample|malformed fixture/iu.test(text)
  );
}

// Only compare an explicit, unambiguous requirement to the native worker's
// actual snapshot. Never turn a model-supplied expectedRows into a user rule.
export function tableProblem(text: string, path: string, shape: unknown): Cause | undefined {
  if (
    !/\.(?:csv|tsv)$/i.test(path) ||
    text.match(/\.(?:csv|tsv)\b/gi)?.length !== 1 ||
    /故意构造反例|预期失败|模拟失败|negative test|无需|不必|不要求|不限|不限定|允许|至少|至多|最多|不少于|约\s*\d|示例|样例|举例|非标准|无表头|不含表头的文件|\b(?:at least|up to|optional|example|headerless|without a header|approx(?:imately)?|not required)\b/iu.test(
      text,
    )
  )
    return;
  const actual = record(shape);
  const parse =
    /可(?:正常)?解析|有效\s*(?:CSV|TSV)|合法\s*(?:CSV|TSV)|\b(?:parseable|valid\s+(?:csv|tsv))\b/iu.test(
      text,
    );
  const consistent =
    /固定列数|列数(?:保持)?一致|每行列数相同|各行列数相同|\bconsistent column count\b/iu.test(text);
  const columns = [
    ...text.matchAll(
      /(?:固定|必须(?:有|为)?|恰好|严格|正好|要求|每行|共|只有|应有|exactly)\s*(\d{1,3})\s*(?:列|columns\b)/giu,
    ),
  ];
  const rows = [
    ...text.matchAll(
      /(?:固定|必须(?:有|为)?|恰好|严格|正好|要求|共|只有|应有|exactly)\s*(\d{1,7})\s*(?:行数据|条记录|个?数据行|data rows\b|records\b)/giu,
    ),
  ];
  const expectedCols = columns.length === 1 ? Number(columns[0][1]) : undefined;
  const expectedRows = rows.length === 1 ? Number(rows[0][1]) : undefined;
  if (actual.error === 'ragged' && (consistent || expectedCols !== undefined))
    return 'column_mismatch';
  if (parse && ['ragged', 'quotes'].includes(String(actual.error))) return 'invalid_table';
  if (
    typeof actual.columns === 'number' &&
    expectedCols !== undefined &&
    actual.columns !== expectedCols
  )
    return 'column_mismatch';
  if (typeof actual.rows === 'number' && expectedRows !== undefined && actual.rows !== expectedRows)
    return 'row_mismatch';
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
  private instruction: string;
  updateInstruction(text: string) {
    if(this.binding || this.instruction===text)return;
    this.instruction = text;
    this.corrections = 0;
  }
  constructor(private readonly scope: Scope) {
    const goal = scope.goal();
    this.instruction = goal
      ? [goal.objective, ...(goal.userConstraints ?? []).map((c) => c.text)].join('\n')
      : scope.prompt;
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
    return !this.scope.goalId && (this.issues.some((i) => i.required) || this.writes.size > 0);
  }

  async observe(input: Observation, read?: FileCheck) {
    if (input.name !== 'apply_patch') return this.observePath(input, read);
    let paths: string[];
    try { paths = patchPaths(record(input.args).patch as string); }
    catch { return this.observePath(input, read); }
    let problem;
    for (const path of paths) {
      const file = input.patchFiles?.find(f => f.path === path);
      const observed = await this.observePath(input, read, path, file?.after);
      if (observed) problem = observed;
    }
    return problem;
  }

  private async observePath(input: Observation, read?: FileCheck, patchPath?: string, after?: string | null) {
    const parsed = tools.safeParse(input.name);
    if (!parsed.success || !sha.safeParse(input.ref).success || !this.current()) return;
    const tool = parsed.data;
    const args: Record<string, unknown> = patchPath
      ? {...record(input.args), path: patchPath, ...(typeof after === 'string' ? {content:after} : {})}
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
    const required = !!path && mutations.has(tool) && requested(this.instruction, path);
    const runtime = this.scope.goal()?.runtime;
    const intended =
      (tool === 'write_file' || tool === 'apply_patch') && typeof args.content === 'string' ? digest(args.content) : undefined;
    const invalidContent = () => {
      if ((tool !== 'write_file' && tool !== 'apply_patch') || !path || typeof args.content !== 'string') return;
      if (/\.json$/i.test(path) && jsonRequired(this.instruction, path)) {
        try {
          JSON.parse(args.content.replace(/^\uFEFF/, ''));
        } catch {
          return 'invalid_json' as const;
        }
      }
      if (required && /\.(?:csv|tsv)$/i.test(path))
        return tableProblem(this.instruction, path, tableShape(path, args.content));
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
      if (payload.invalidJson === true && jsonRequired(this.instruction, path))
        return issue('invalid_json');
      const problem =
        payload.tableShape && required
          ? tableProblem(this.instruction, path, payload.tableShape)
          : invalidContent();
      if (problem) return issue(problem);
      if (record(payload.moduleLinks).status === 'faults' ||
          (tool === 'apply_patch' && Array.isArray(payload.moduleChecks) &&
            payload.moduleChecks.some(item => record(item).path === path && record(item).status === 'faults')))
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
    if (!this.current() || !this.issues.length) return '';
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
        const problem = await this.beforePath(name, {...record(args), path}, read);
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
      previous.required &&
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
      if (!issue.required || !issue.target) continue;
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
    const unresolved = this.issues.filter((i) => i.required);
    if (unresolved.length) {
      const stop = unresolved.find(
        (i) => i.cause === 'unknown' || i.cause === 'permissions' || i.tool === 'delete_file',
      );
      const reason =
        '请求的文件操作或校验尚未通过。' + guidance[(stop ?? unresolved.at(-1)!).cause];
      const policy = this.scope.retryPolicy?.();
      const noRetry = policy ? policy === 'forbid' : unquotedInstructions(this.instruction)
        .split(/[。.,，；;！!\n]/u).some(clause => ['不要重试','不重试','若失败不要重试','失败后停止','失败就停止',
          '仅尝试一次','do not retry','only try once'].includes(clause.trim().toLowerCase()));
      if (!stop && !noRetry && !this.externalEffect && this.corrections++ < 2)
        return { action: 'continue', reason };
      return { action: 'end', reason };
    }
    for (const [path, expected] of this.writes) {
      const actual = await read(path);
      if (!actual || actual !== expected)
        return {
          action: 'end',
          reason:
            '提交后无法确认指定文件仍与写入回执一致，已保留当前文件。请核对外部变化或读取权限。',
        };
    }
  }
}
