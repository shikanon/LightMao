import type { Store } from '../../packages/shared/store.ts';
import type { Run, ToolDetail } from '../../packages/shared/types.ts';
import { deliveryRequirement, tableProblem } from './execution-feedback.ts';
import { replaceExactFileEdits } from './file-edit-batch.ts';
import { memoryContentSha } from './memory-evidence.ts';
import type { FailureHint } from './memory-failure-hints.ts';
import { captureForRepair, controlChecks, replayControlFix } from './memory-visual-repairs.ts';
import type { VisualArtifact } from './visual-artifacts.ts';
import { verifiedModuleLinkReport } from './module-link-context.ts';
import { observedDirectoryPath } from './missing-directory-observation.ts';
import { changePath, lessonObservation, memoryToolReceipt } from './project-memory-receipts.ts';
import { sourceMutationDigest as digest } from './source-mutation.ts';
import { tableShape } from './table-check.ts';

// Only keep pointers, never a diff, path, user prompt, compiler output or original file.
const kind = 'memory-file-repair-v1';
const lifetime = 7 * 86_400_000;
// A sibling run can observe a recurrence while an earlier run still has
// a provisional fix in memory. A missing or superseded token fails closed.
const latestFailure = new WeakMap<Store, Map<string, string>>();
const checks = {
  ...controlChecks,
  first_pass: '写入后完整回读、比对版本和内容，再复核当前格式要求',
  invalid_json: '完整解析 JSON，核对引号、逗号及值类型',
  invalid_table: '按实际分隔符重新解析整表，核对转义和引号',
  column_mismatch: '按表头逐行检查字段数，核对分隔符与列数要求',
  row_mismatch: '剔除表头后重算数据行数，核对筛选范围',
  module: '核对入口、相对路径和具名导出，重新检查静态模块链接',
};
type Cause = keyof typeof checks;
type Proof = { ref: string; sha: string };
type Repair = {
  id: string;
  projectId: string;
  revision: number;
  sessionId: string;
  runId: string;
  cause: Cause;
  before: Proof;
  after?: Proof;
  change?: Proof;
  at: number;
};
type Issue = { ref: string; tool: string; required: boolean; cause: string };
const key = (owner: string, project: string, revision: number, path: string, cause: Cause) =>
  digest([kind, owner, project, revision, path, cause]);

function eligible(run: Run) {
  return (
    !run.expertTeamId &&
    !run.taskId &&
    !run.taskOccurrenceId &&
    (run.workMode === 'act' || run.workMode === 'goal')
  );
}

function receipt(store: Store, owner: string, run: Run, proof: Proof) {
  const detail = store.get<ToolDetail>('tool-detail', proof.ref, owner);
  if (
    !detail ||
    detail.sha256 !== proof.sha ||
    detail.payloadChars > 128_000 ||
    detail.state !== 'completed' ||
    !detail.sourceMutation
  )
    return;
  const r = memoryToolReceipt(
    store,
    owner,
    run.projectId,
    run.sessionId,
    new Set([run.id]),
    proof.ref,
  );
  if (!r || r.resultDetails?.outcome === 'unknown' || !r.value) return;
  const path = changePath(r);
  if (!path || observedDirectoryPath(path) !== path) return;
  const { moduleLinks, ...native } = r.value;
  if (
    native.path !== path ||
    !r.detail.sourceMutation?.effects.some(
      (e) =>
        e.protocol === 'project-file-effects-v1' &&
        e.operation === detail.name &&
        e.paths.length === 1 &&
        e.paths[0] === path &&
        e.outcome === 'completed' &&
        e.argumentsSha256 === digest(r.args) &&
        e.resultSha256 === digest({ ok: true, value: native }),
    )
  )
    return;
  return { path, args: r.args, tool: detail.name, native, moduleLinks, at: Date.parse(detail.at) };
}
type Mutation = NonNullable<ReturnType<typeof receipt>>;

function check(m: Mutation, text: string, run: Run) {
  const { path, native } = m;
  if (native.bytes !== Buffer.byteLength(text)) return;
  if (/\.json$/i.test(path)) {
    let failed = false;
    try {
      JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
      failed = true;
    }
    if (failed !== (native.invalidJson === true)) return;
    return failed ? 'invalid_json' : 'passed';
  }
  if (/\.(csv|tsv)$/i.test(path)) {
    const shape = tableShape(path, text);
    if (!shape || digest(shape) !== digest(native.tableShape ?? null)) return;
    return tableProblem(deliveryRequirement(run.requirements?.constraints, path), path, shape) ?? ('error' in shape ? undefined : 'passed');
  }
  const module = verifiedModuleLinkReport(m.moduleLinks);
  if (
    !module ||
    module.entry !== path ||
    !module.files.some((f) => f.path === path && f.sha256 === memoryContentSha(text))
  )
    return;
  if (module.status === 'faults' && module.diagnostics.length) return 'module';
  if (module.status === 'no_confirmed_fault' && module.complete) return 'passed';
}

// Re-run structural checks on the authenticated before/after bytes. A successful
// operation, an absent error field or a completed run alone cannot pass.
function replay(store: Store, owner: string, run: Run, record: Repair) {
  if (!record.after || !Object.hasOwn(checks, record.cause)) return;
  if (Object.hasOwn(controlChecks, record.cause)) {
    const change = record.change && receipt(store, owner, run, record.change);
    if (!change) return;
    const hit = replayControlFix(
      store,
      owner,
      run,
      record.cause,
      record.before,
      record.after,
      change,
      record.at,
    );
    if (hit && key(owner, run.projectId, record.revision, hit.path, record.cause) === record.id)
      return hit;
    return;
  }
  const a = receipt(store, owner, run, record.before);
  if (record.cause === 'first_pass') {
    if (
      !a ||
      a.tool !== 'write_file' ||
      typeof a.args.content !== 'string' ||
      !deliveryRequirement(run.requirements?.constraints, a.path) ||
      !/\.(?:json|csv|tsv)$/i.test(a.path) ||
      key(owner, run.projectId, record.revision, a.path, record.cause) !== record.id ||
      check(a, a.args.content, run) !== 'passed'
    )
      return;
    const read = memoryToolReceipt(
      store,
      owner,
      run.projectId,
      run.sessionId,
      new Set([run.id]),
      record.after.ref,
    );
    if (
      !read ||
      read.detail.sha256 !== record.after.sha ||
      read.detail.name !== 'read_file' ||
      read.detail.state !== 'completed' ||
      read.args.path !== a.path ||
      read.resultDetails?.outcome === 'unknown'
    )
      return;
    const at = Date.parse(read.detail.at),
      observed = lessonObservation(read);
    const inspection = read.resultDetails?.inspection as { fileSha256?: string } | undefined;
    if (
      !(Date.parse(run.startedAt) <= a.at && a.at < at && at <= record.at) ||
      !observed?.complete ||
      !observed.passed ||
      observed.text !== a.args.content ||
      inspection?.fileSha256 !== memoryContentSha(observed.text)
    )
      return;
    return { path: a.path, tool: 'read_file' };
  }
  const b = receipt(store, owner, run, record.after);
  if (
    !a ||
    !b ||
    a.path !== b.path ||
    a.tool !== 'write_file' ||
    !deliveryRequirement(run.requirements?.constraints, a.path) ||
    !(Date.parse(run.startedAt) <= a.at && a.at < b.at && b.at <= record.at) ||
    key(owner, run.projectId, record.revision, a.path, record.cause) !== record.id
  )
    return;
  const before = a.args.content;
  if (typeof before !== 'string' || check(a, before, run) !== record.cause) return;
  let after = b.args.content;
  if (b.tool === 'edit_file') {
    if (b.native.previousSha256 !== memoryContentSha(before)) return;
    after = replaceExactFileEdits(
      before,
      b.args.edits ?? [{ oldText: b.args.oldText, newText: b.args.newText }],
    );
    if (b.native.sha256 !== memoryContentSha(String(after))) return;
  }
  if (typeof after !== 'string' || after === before || check(b, after, run) !== 'passed')
    return;
  return { path: a.path, tool: b.tool };
}

export class FileRepairLearning {
  private pending = new Map<string, Repair>();
  private initial = new Map<string, Repair>();
  private touched = new Set<string>();
  private visual = new Map<string, Repair>();
  private latest: Map<string, string>;
  constructor(
    private store: Store,
    private owner: string,
    private run: Run,
    private revision: number,
  ) {
    this.latest = latestFailure.get(store) ?? new Map();
    latestFailure.set(store, this.latest);
  }

  private begin(path: string, cause: Cause, before: Proof): Repair {
    const { projectId, sessionId, id: runId } = this.run;
    const id = key(this.owner, projectId, this.revision, path, cause);
    // A recurrence supersedes earlier advice even if this attempt is abandoned.
    this.store.remove(kind, id, this.owner);
    this.latest.delete(id);
    this.latest.set(id, before.ref);
    if (this.latest.size > 128) this.latest.delete(this.latest.keys().next().value!);
    return { id, projectId, revision: this.revision, sessionId, runId, cause, before, at: 0 };
  }

  capture(artifact: VisualArtifact) {
    const run = this.run;
    if (!eligible(run)) return;
    const path = artifact.input.path;
    const prior = this.visual.get(path);
    this.visual.delete(path);
    const evidence = captureForRepair(this.store, this.owner, run, artifact);
    if (!evidence) return;
    const { proof, causes, mixed } = evidence;
    if (!causes.length) {
      if (!mixed && prior?.change) this.visual.set(path, { ...prior, after: proof });
      return;
    }
    return causes.map((cause) => {
      const repair = this.begin(path, cause, proof);
      if (!mixed && this.visual.size < 4) this.visual.set(path, repair);
      return repair.id;
    });
  }

  observe(ref: string, issue?: Issue) {
    const run = this.run;
    if (!eligible(run)) return;
    const detail = this.store.get<ToolDetail>('tool-detail', ref, this.owner);
    if (
      !detail ||
      detail.runId !== run.id ||
      detail.sessionId !== run.sessionId ||
      detail.projectId !== run.projectId
    )
      return;
    if (detail.name === 'read_file') {
      if (!this.initial.size || detail.payloadChars > 128000) return;
      const read = memoryToolReceipt(
        this.store,
        this.owner,
        run.projectId,
        run.sessionId,
        new Set([run.id]),
        ref,
      );
      if (!read || typeof read.args.path !== 'string') return;
      const prior = this.initial.get(read.args.path);
      if (prior) prior.after = { ref, sha: detail.sha256 };
      return;
    }
    const paths =
      detail.sourceMutation?.effects.flatMap((e) =>
        e.protocol === 'project-file-effects-v1' ? e.paths : [],
      ) ?? [];
    for (const path of paths) {
      for (const [entry, pending] of this.visual) {
        const source = this.store.get<{ observed?: string[] }>(
          'visual-artifact',
          pending.before.ref,
          this.owner,
        );
        if (!source?.observed?.includes(path)) continue;
        if (
          !issue &&
          paths.length === 1 &&
          detail.state === 'completed' &&
          detail.name !== 'delete_file'
        )
          this.visual.set(entry, {
            ...pending,
            change: { ref, sha: detail.sha256 },
            after: undefined,
          });
        else this.visual.delete(entry);
      }
      const first = !this.touched.has(path) && this.touched.size < 64;
      if (first) this.touched.add(path);
      this.initial.delete(path);
      const prior = this.pending.get(path);
      this.pending.delete(path);
      if (paths.length !== 1 || detail.state !== 'completed' || detail.name === 'delete_file')
        continue;
      const proof = { ref, sha: detail.sha256 };
      const delivery = deliveryRequirement(run.requirements?.constraints, path);
      if (
        /\.(?:json|csv|tsv)$/i.test(path) &&
        delivery && delivery.format !== 'raw' &&
        receipt(this.store, this.owner, run, proof)
      ) {
        const candidate = this.begin(path, 'first_pass', proof);
        if (
          first &&
          !issue &&
          detail.name === 'write_file' &&
          this.initial.size < 8
        )
          this.initial.set(path, candidate);
      }
      if (!issue) {
        if (prior && !prior.after) this.pending.set(path, { ...prior, after: proof });
        continue;
      }
      if (
        issue.cause === 'first_pass' ||
        !issue.required ||
        Object.hasOwn(controlChecks, issue.cause) ||
        issue.ref !== ref ||
        issue.tool !== detail.name ||
        !Object.hasOwn(checks, issue.cause) ||
        !receipt(this.store, this.owner, run, proof)
      )
        continue;
      const cause = issue.cause as Cause;
      const repair = this.begin(path, cause, proof);
      if (detail.name === 'write_file' && this.pending.size < 8) this.pending.set(path, repair);
      return repair.id;
    }
  }

  finish() {
    const run = this.run;
    if (run.status !== 'completed' || !run.endedAt || run.stopReason) return;
    let wrote = false;
    for (const pending of [
      ...this.pending.values(),
      ...this.visual.values(),
      ...this.initial.values(),
    ]) {
      if (this.latest.get(pending.id) !== pending.before.ref) continue;
      this.latest.delete(pending.id);
      const repair = { ...pending, at: Date.parse(run.endedAt) };
      try {
        if (replay(this.store, this.owner, run, repair)) {
          this.store.put(kind, this.owner, repair);
          wrote = true;
        }
      } catch {
        /* Discard invalid or missing proof without affecting delivery or other lessons. */
      }
    }
    if (wrote)
      this.store.db
        .prepare(
          `DELETE FROM records WHERE rowid IN (SELECT rowid FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.projectId')=? ORDER BY json_extract(data,'$.at') DESC LIMIT -1 OFFSET 24)`,
        )
        .run(kind, this.owner, run.projectId);
  }
}

export function repairHints(
  store: Store,
  owner: string,
  projectId: string,
  query: string,
  id: string | undefined,
  limit: number,
  matches: (query: string, target: string) => boolean,
  dismissed: string,
  sessionId?: string,
) {
  if (limit <= 0 || (query && !id && !/\.(?:json|csv|tsv|html?|[cm]?[jt]sx?)\b/i.test(query)))
    return [];
  const project = store.get<{ revision: number }>('project', projectId, owner);
  if (!project || !Number.isSafeInteger(project.revision)) return [];
  const rows = store.db
    .prepare(
      `SELECT data FROM records WHERE kind=? AND owner=?
    AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.revision')=?
    AND json_extract(data,'$.at')>? AND (? IS NULL OR id=?) ORDER BY json_extract(data,'$.at') DESC LIMIT 24`,
    )
    .all(
      kind,
      owner,
      projectId,
      project.revision,
      Date.now() - lifetime,
      id ?? null,
      id ?? null,
    ) as { data: string }[];
  if (!rows.length) return [];
  // Read only scope fields. Never rehydrate a session transcript to match a hint.
  const inScope = store.db.prepare(`SELECT 1 FROM records WHERE kind='session' AND owner=? AND id=?
    AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.projectRevision')=?
    AND json_extract(data,'$.archivedAt') IS NULL AND json_extract(data,'$.worktree') IS NULL
    AND json_extract(data,'$.forkPoint') IS NULL AND json_extract(data,'$.parentId') IS NULL
    AND (? = 1 OR (json_extract(data,'$.activeRunId') IS NULL AND json_extract(data,'$.status') IN ('completed','failed','interrupted')))`);
  if (sessionId && !inScope.get(owner, sessionId, projectId, project.revision, 1)) return [];
  const hints: FailureHint[] = [];
  for (const row of rows) {
    try {
      const r = JSON.parse(row.data) as Repair;
      if (r.sessionId === sessionId || r.at > Date.now() || store.get(dismissed, r.id, owner))
        continue;
      if (query && !id) {
        const target = Object.hasOwn(controlChecks, r.cause)
          ? store.get<{ artifact: VisualArtifact }>('visual-artifact', r.before.ref, owner)
              ?.artifact.input.path
          : store
              .get<ToolDetail>('tool-detail', r.before.ref, owner)
              ?.sourceMutation?.effects.find((e) => e.protocol === 'project-file-effects-v1')
              ?.paths[0];
        if (!target || !matches(query, target)) continue;
      }
      const run = store.get<Run>('run', r.runId, owner);
      if (
        !run ||
        !eligible(run) ||
        run.id !== r.runId ||
        run.projectId !== projectId ||
        run.sessionId !== r.sessionId ||
        run.status !== 'completed' ||
        !run.endedAt ||
        Date.parse(run.endedAt) !== r.at ||
        run.stopReason
      )
        continue;
      if (!inScope.get(owner, r.sessionId, projectId, project.revision, 0)) continue;
      const verified = replay(store, owner, run, r);
      if (!verified || (!id && query && !matches(query, verified.path))) continue;
      const action = verified.tool === 'edit_file' ? '精确编辑' : '重写';
      hints.push({
        id: r.id,
        tool: verified.tool,
        signal: r.cause,
        title: r.cause === 'first_pass' ? '验证经验 · 写入与完整回读' : '修复经验 · ' + r.cause,
        text:
          (r.cause === 'first_pass'
            ? '同一文件曾在首次写入后通过结构检查，完整回读与写入内容一致。建议'
            : r.change
              ? '曾对页面相关文件进行' +
                action +
                '，按相同视口与操作复测，对应控件未再报告该问题。建议'
              : '同一文件曾在' + action + '后通过原结构检查。建议') +
          checks[r.cause] +
          '。仅作历史线索，仍需核对当前版本和实际结果。',
        expiresAt: new Date(r.at + lifetime).toISOString(),
        status: 'hint',
        priority: 'check-only',
        dataOnly: true,
        grantsPermissions: false,
      });
      if (hints.length >= limit) break;
    } catch {
      /* Expired or invalid evidence must not block other memories. */
    }
  }
  return hints;
}
