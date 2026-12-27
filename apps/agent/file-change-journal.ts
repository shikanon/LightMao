import { createHash } from 'node:crypto';
import type { TextChange, FileChangeView } from '../../packages/shared/file-changes.ts';
import type { Store } from '../../packages/shared/store.ts';
import type { Project, ToolDetail } from '../../packages/shared/types.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { observedDirectoryPath } from './missing-directory-observation.ts';
import { replaceExactFileEdits } from './file-edit-batch.ts';
import { patchPaths, planProjectPatch } from './project-patch.ts';

// The common macOS and Windows volumes treat case and equivalent Unicode spellings as aliases.
const versionKey = (path: string) =>
  process.platform === 'linux' ? path : path.normalize('NFC').toUpperCase();
function uncertain(error: unknown) {
  const e = error as { code?: string; isolatedProcessStarted?: boolean };
  return e?.code === 'PARTIAL_TEXT_CHANGE' || !!e?.isolatedProcessStarted;
}

export const textDigest = (text: string | null) =>
  text === null ? null : createHash('sha256').update(text).digest('hex');

export type AppliedTextChange = { files: TextChange[]; status: 'applied' | 'partial' };
export interface FileChangeHooks {
  // Called at the serialized write boundary, after async reads and checks.
  authorize: (paths: string[], operation: string, signal?: AbortSignal) => Promise<void>;
  record: (id: string, change: AppliedTextChange) => void;
}

export async function commitTextChanges(
  executor: IsolatedExecutor,
  root: string,
  files: TextChange[],
  beforeWrite: () => Promise<void>,
  signal?: AbortSignal,
) {
  const changes = files.map((f) => ({
    path: f.path,
    expected: textDigest(f.before),
    content: f.after,
  }));
  // Forward and inverse plans must both fit the isolated worker's transaction budget.
  if (
    [
      changes,
      files.map((f) => ({ path: f.path, expected: textDigest(f.after), content: f.before })),
    ].some((plan) => Buffer.byteLength(JSON.stringify(plan)) > 512000)
  )
    throw Error('文件内容总量超出 512 KB，请拆成较小的补丁');
  return executor.file<{ applied: { path: string; sha256: string | null }[] }>(
    root,
    true,
    'commit_text_changes',
    { changes },
    signal,
    beforeWrite,
  );
}

// One instance per run. Actual file contents stay in the host and never enter
// the model's tool result, tool payload archive or session history.
export class FileEdits {
  private readonly seen = new Map<string, string | null>();
  constructor(
    private root: string,
    private executor: IsolatedExecutor,
    private hooks: FileChangeHooks,
    private scope?: 'external',
  ) {}
  noteRead(raw: string, digest: string) {
    const path = observedDirectoryPath(raw);
    if (path) this.seen.set(versionKey(path), digest);
  }
  private async bases(paths: string[], signal?: AbortSignal) {
    const values = await this.executor.file<(string | null)[]>(
      this.root,
      false,
      'read_text_bases',
      { paths },
      signal, undefined, undefined, this.scope,
    );
    if (values.length !== paths.length) throw Error('文件检查未完成');
    return new Map(paths.map((path, index) => [path, values[index]]));
  }
  private check(path: string, digest: string | null, expected?: unknown) {
    if (
      (typeof expected === 'string' && digest !== expected) ||
      (expected == null &&
        this.seen.has(versionKey(path)) &&
        digest !== this.seen.get(versionKey(path)))
    )
      throw Error('文件版本已变化，未写入。请用 read_file 回读后重新编辑：' + path);
  }
  private applied(id: string, files: TextChange[]) {
    for (const file of files) this.seen.set(versionKey(file.path), textDigest(file.after));
    const modified = files.filter((f) => f.before !== f.after);
    if (modified.length) this.hooks.record(id, { files: modified, status: 'applied' });
  }
  async prepareSingle(operation: string, args: Record<string, unknown>, signal?: AbortSignal) {
    const path = observedDirectoryPath(args.path);
    if (!path) throw Error('需要项目内的普通文件路径');
    let before: string | null;
    try {
      before = (await this.bases([path], signal)).get(path)!;
    } catch (error) {
      // Asset deletion remains supported. Never reconstruct binary data from decoded text.
      if (
        operation === 'delete_file' &&
        ((error as NodeJS.ErrnoException).code === 'NOT_TEXT' ||
          (error as NodeJS.ErrnoException).code === 'FILE_TOO_LARGE')
      ) {
        const { sha256 } = await this.executor.file<{ sha256: string }>(
          this.root,
          false,
          'hash_file',
          { path },
          signal, undefined, undefined, this.scope,
        );
        this.check(path, sha256, args.expectedSha256);
        await this.hooks.authorize([path], operation, signal);
        return {
          expectedVersion: sha256,
          committed: () => {
            this.seen.set(versionKey(path), null);
          },
        };
      }
      throw error;
    }
    this.check(path, textDigest(before), args.expectedSha256);
    if (before === null && operation !== 'write_file')
      throw Error('未找到文件，请核对路径：' + path);
    if (before !== null && args.createOnly === true)
      throw Error('文件已存在，未覆盖。请先读取，再用 edit_file 修改');
    if (
      before !== null &&
      operation === 'write_file' &&
      Buffer.byteLength(before) > 8000 &&
      !this.seen.has(versionKey(path)) &&
      !args.expectedSha256
    )
      throw Error('未覆盖已有大文件。请先 read_file，局部修改使用 edit_file 或 apply_patch。');
    const after =
      operation === 'delete_file'
        ? null
        : operation === 'write_file'
          ? String(args.content)
          : replaceExactFileEdits(
              before!,
              args.edits ?? [{ oldText: args.oldText, newText: args.newText }],
            );
    if (after !== null && (after.includes('\0') || Buffer.from(after).toString('utf8') !== after))
      throw Error('写入内容必须为有效的 UTF-8 文本');
    if (after !== null && Buffer.byteLength(JSON.stringify(after)) > 511000)
      throw Error('转义后的文件过长，无法安全撤销，请拆分模块。');
    await this.hooks.authorize([path], operation, signal);
    return {
      // Keep the host's conditional write separate from model arguments and receipt digests.
      expectedVersion: textDigest(before),
      committed: (id: string) => this.applied(id, [{ path, before, after }]),
    };
  }
  async patch(id: string, patch: string, signal?: AbortSignal) {
    const paths = patchPaths(patch);
    const bases = await this.bases(paths, signal);
    const files = await planProjectPatch(patch, async (path) => bases.get(path)!);
    for (const f of files) this.check(f.path, textDigest(f.before));
    try {
      const value = await commitTextChanges(
        this.executor,
        this.root,
        files,
        () => this.hooks.authorize(paths, 'apply_patch', signal),
        signal,
      );
      this.applied(id, files);
      return value;
    } catch (error) {
      // A killed worker might have committed a prefix. Never replay or undo
      // uncertain effects. Show only changes verified by an independent read.
      const e = error as Error & { code?: string; isolatedProcessStarted?: boolean };
      if (uncertain(e)) {
        const actual = await this.bases(paths).catch(() => undefined);
        const matched = files.filter((f) => actual?.get(f.path) === f.after);
        if (matched.length) this.hooks.record(id, { files: matched, status: 'partial' });
        throw Object.assign(
          Error('部分文件可能已修改，请回读所有目标，勿重放原补丁。' + e.message),
          { code: 'TOOL_PATCH_UNCERTAIN' },
        );
      }
      throw error;
    }
  }
}

type Entry = {
  id: string;
  runId: string;
  toolCallId: string;
  projectId: string;
  root: string;
  revision: number;
  payloadSha256: string;
  files: TextChange[];
  status: FileChangeView['status'];
};
const kind = 'text-change-journal';

export class FileChangeJournal {
  constructor(private store: Store) {
    // Match archive retention, including individual payload and session deletion.
    this.store.db.exec(`CREATE TRIGGER IF NOT EXISTS clear_text_change_journal
      AFTER DELETE ON records WHEN OLD.kind IN ('tool-payload','tool-detail')
      BEGIN DELETE FROM records WHERE owner=OLD.owner AND kind='text-change-journal' AND id=OLD.id; END;`);
  }
  undoNotice(owner: string, projectId: string, sessionId: string) {
    const changed = this.store.db
      .prepare(
        `SELECT 1 FROM records j JOIN records d
      ON d.kind='tool-detail' AND d.owner=j.owner AND d.id=j.id
      WHERE j.kind=? AND j.owner=? AND json_extract(j.data,'$.projectId')=?
        AND json_extract(d.data,'$.sessionId')=? AND json_extract(j.data,'$.status')!='applied' LIMIT 1`,
      )
      .get(kind, owner, projectId, sessionId);
    return changed
      ? '本会话有文件变更已撤销或部分未确认。历史回执不能证明当前内容，编辑前先回读文件。'
      : '';
  }
  save(detail: ToolDetail, root: string, revision: number, change: AppliedTextChange) {
    const owner = detail.ownerId;
    this.store.put<Entry>(kind, owner, {
      id: detail.id,
      runId: detail.runId,
      toolCallId: detail.toolCallId,
      projectId: detail.projectId,
      root,
      revision,
      payloadSha256: detail.sha256,
      ...change,
    });
    // Bounded per project; avoid decoding other file contents during cleanup.
    this.store.db
      .prepare(
        `DELETE FROM records WHERE kind=? AND owner=? AND id IN (
      SELECT id FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.projectId')=?
      ORDER BY rowid DESC LIMIT -1 OFFSET 100)`,
      )
      .run(kind, owner, kind, owner, detail.projectId);
  }
  find(owner: string, id: string, toolCallId: string, detailId?: string) {
    const ref =
      detailId ||
      this.store.db
        .prepare(
          `SELECT id FROM records WHERE owner=? AND kind=? AND
      json_extract(data,'$.runId')=? AND json_extract(data,'$.toolCallId')=? LIMIT 1`,
        )
        .get(owner, kind, id, toolCallId)?.id;
    if (typeof ref !== 'string') return;
    const detail = this.store.get<ToolDetail>('tool-detail', ref, owner);
    if (detail?.runId !== id || detail.toolCallId !== toolCallId) return;
    const entry = this.store.get<Entry>(kind, ref, owner);
    if (
      entry?.runId === id &&
      entry.toolCallId === toolCallId &&
      entry.projectId === detail.projectId &&
      entry.payloadSha256 === detail.sha256
    )
      return entry;
  }
  // Older tabs only have a path. Resolve those to the last write in their
  // conversation. A link in a reply can additionally identify the exact run.
  previewEntry(
    owner: string,
    project: Pick<Project, 'id' | 'root' | 'revision'>,
    path: string,
    sessionId: string,
    runId?: string,
  ) {
    const rows = this.store.db.prepare(`
      SELECT j.id, json_extract(d.data,'$.sessionId') AS sessionId,
        json_extract(d.data,'$.runId') AS runId, json_extract(d.data,'$.toolCallId') AS callId
      FROM records j JOIN records d ON d.kind='tool-detail' AND d.owner=j.owner AND d.id=j.id
      WHERE j.kind=? AND j.owner=? AND json_extract(j.data,'$.projectId')=?
        AND json_extract(j.data,'$.root')=? AND json_extract(j.data,'$.revision')=?
        AND json_extract(j.data,'$.status')='applied'
        AND json_extract(d.data,'$.state')='completed' AND json_extract(d.data,'$.isError')=0
        AND EXISTS (SELECT 1 FROM json_each(j.data,'$.files') f WHERE json_extract(f.value,'$.path')=?)
      ORDER BY j.rowid DESC`).all(kind, owner, project.id, project.root, project.revision ?? 0, path);
    const target = rows.find(row => row.sessionId === sessionId && (!runId || row.runId === runId));
    // Keep ordinary refresh working for the current author, including manual edits.
    if (!target || target === rows[0]) return;
    const change = this.find(owner, String(target.runId), String(target.callId), String(target.id));
    const file = change?.files.find(file => file.path === path);
    return file?.after ?? undefined;
  }
  async undo(
    owner: string,
    entry: Entry,
    executor: IsolatedExecutor,
    authorize: () => Promise<void>,
  ) {
    const inverse = [...entry.files]
      .reverse()
      .map((f) => ({ path: f.path, before: f.after, after: f.before }));
    const mark = (status: 'partial' | 'undone') => {
      this.store.db
        .prepare(
          `UPDATE records SET data=json_set(data,'$.status',?)
        WHERE kind=? AND owner=? AND id=? AND json_extract(data,'$.payloadSha256')=?`,
        )
        .run(status, kind, owner, entry.id, entry.payloadSha256);
    };
    try {
      await commitTextChanges(executor, entry.root, inverse, async () => {
        await authorize();
        const latest = this.find(owner, entry.runId, entry.toolCallId, entry.id);
        if (latest?.status !== 'applied' || latest.payloadSha256 !== entry.payloadSha256)
          throw Error('此变更已撤销或已过期');
      });
      mark('undone');
    } catch (error) {
      if (uncertain(error)) mark('partial');
      throw error;
    }
  }
}
