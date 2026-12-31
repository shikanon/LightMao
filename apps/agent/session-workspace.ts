import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { Store } from '../../packages/shared/store.ts';
import type { Session, Run } from '../../packages/shared/types.ts';
import type {
  WorkspaceItem,
  WorkspaceRequest,
  WorkspaceResponse,
  WorkspaceReview,
  WorkspaceRef,
} from '../../packages/shared/session-workspace.ts';
import { archiveFtsSupported } from './archive-fts.ts';
import {
  atomic,
  hash,
  initWorkspace,
  maintainWorkspaces,
  readPage,
  readBlob,
  saveBlob,
} from './workspace-storage.ts';
export {
  initWorkspace,
  maintainWorkspaces,
  checkpointWorkspace,
  forkWorkspace,
  collectWorkspaceGarbage,
  purgeWorkspace,
} from './workspace-storage.ts';

export type WorkspaceScope = {
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId?: string;
  visibleRun?: (id: string) => boolean;
};
type Meta = {
  sources: WorkspaceRef[];
  refs: string[];
  origins: string[];
  summary?: string;
  pinned?: boolean;
  archived?: boolean;
  base?: WorkspaceRef;
  target?: string;
};
type Row = {
  seq: number;
  id: string;
  version: number;
  path: string;
  kind: WorkspaceItem['kind'];
  blob: string;
  at: string;
  run_id: string;
  meta: string;
  bytes: number;
  compressed: number;
  currentVersion: number;
  pinned: number;
  archived: number;
  delivery?: string;
  rendered?: string;
  exported?: string;
  review?: string;
};
const columns = `SELECT v.*,h.version currentVersion,h.pinned,h.archived,b.bytes,b.compressed,d.at delivery,d.exported,d.rendered,
  (SELECT data FROM workspace_reviews r WHERE r.owner=v.owner AND r.session_id=v.session_id AND r.id=v.id AND r.version=v.version ORDER BY r.seq DESC LIMIT 1) review
  FROM workspace_versions v JOIN workspace_heads h USING(owner,session_id,id) JOIN workspace_blobs b ON b.blob=v.blob
  LEFT JOIN workspace_delivery d ON d.owner=v.owner AND d.session_id=v.session_id AND d.id=v.id AND d.version=v.version
  WHERE v.owner=? AND v.session_id=? AND v.project=?`;

function conflict(message: string): never {
  throw Object.assign(Error(message), { statusCode: 409, code: 'WORKSPACE_CONFLICT' });
}
function pathOf(value?: string) {
  const path = value?.trim().normalize('NFC');
  if (
    !path ||
    /[\\:\u0000-\u001f]/.test(path) ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  )
    conflict('请使用会话内相对文件名。');
  return path;
}
const refOf = (v: WorkspaceRef): WorkspaceRef => ({ id: v.id, version: v.version });
const stamp = () => new Date().toISOString();

export class SessionWorkspace {
  readonly db: DatabaseSync;
  private keys: [string, string];
  constructor(
    private store: Store,
    private dataDir: string,
    readonly scope: WorkspaceScope,
  ) {
    this.db = store.db;
    initWorkspace(this.db, dataDir);
    this.keys = [scope.ownerId, scope.sessionId];
  }
  private guard() {
    if (
      this.db
        .prepare('SELECT 1 FROM workspace_deleted WHERE owner=? AND session_id=?')
        .get(...this.keys)
    )
      conflict('会话已删除，已撤销写入资格。');
    const state = this.db
      .prepare(
        "SELECT json_extract(data,'$.projectId') project,json_extract(data,'$.archivedAt') archived FROM records WHERE kind='session' AND owner=? AND id=?",
      )
      .get(...this.keys);
    if (state && (state.project !== this.scope.projectId || state.archived))
      conflict('会话已封存或项目发生变化。');
  }
  get autoSave() {
    return (
      this.db
        .prepare('SELECT auto_save FROM workspace_preferences WHERE owner=? AND session_id=?')
        .get(...this.keys)?.auto_save !== 0
    );
  }
  private visible(row: Row) {
    const ok = this.scope.visibleRun;
    return (
      !ok || ((!row.run_id || ok(row.run_id)) && (JSON.parse(row.meta) as Meta).origins.every(ok))
    );
  }
  private row(id?: string, version?: number): Row {
    if (!id) conflict('需要文件引用 id。');
    const params = [...this.keys, this.scope.projectId];
    let row = this.db
      .prepare(columns + ' AND v.id=? AND v.version=coalesce(?,h.version)')
      .get(...params, id, version ?? null) as Row | undefined;
    if (!row && /^(?:f_)?[a-f0-9]{6,}$/.test(id)) {
      const prefix = id.startsWith('f_') ? id : 'f_' + id;
      const matches = (
        this.db
          .prepare(columns + ' AND substr(v.id,1,?)=? AND v.version=coalesce(?,h.version)')
          .all(...params, prefix.length, prefix, version ?? null) as Row[]
      ).filter((r) => this.visible(r));
      if (matches.length > 1) conflict('引用不唯一，请从目录选择完整 id。');
      row = matches[0];
    }
    if (!row || !this.visible(row)) conflict('会话中没有可读取的该文件版本，请重新列目录。');
    return row;
  }
  private stale(meta: Meta, seen = new Set<string>()): boolean {
    for (const source of meta.sources) {
      if (source.fixed) continue;
      const key = source.id + '@' + source.version;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const row = this.row(source.id);
        if (row.version !== source.version || this.stale(JSON.parse(row.meta), seen)) return true;
      } catch {
        return true;
      }
    }
    return false;
  }
  private item(row: Row): WorkspaceItem {
    const meta: Meta = JSON.parse(row.meta);
    const review: WorkspaceReview | undefined = row.review && JSON.parse(row.review);
    const stale = this.stale(meta);
    return {
      id: row.id,
      version: row.version,
      currentVersion: row.currentVersion,
      kind: row.kind,
      path: row.path,
      bytes: row.bytes,
      sha256: row.blob.slice(-64),
      updatedAt: row.at,
      pinned: !!row.pinned,
      archived: !!row.archived,
      compressed: !!row.compressed,
      stale,
      runId: row.run_id || undefined,
      sources: meta.sources,
      refs: meta.refs,
      summary: stale ? undefined : meta.summary,
      review:
        review && (!this.scope.visibleRun || this.scope.visibleRun(review.runId))
          ? review
          : undefined,
      deliveredAt: row.delivery || undefined,
      renderedAt: row.rendered || undefined,
      exportedTo: row.exported || undefined,
    };
  }
  get(ref: WorkspaceRef) {
    return this.item(this.row(ref.id, ref.version));
  }
  head(id: string) {
    return this.item(this.row(id));
  }
  text(ref: WorkspaceRef) {
    const row = this.row(ref.id, ref.version);
    return readBlob(this.db, row.blob, !!row.compressed);
  }
  // Follow every pinned input too. Fixed snapshots ignore changes to the
  // source head, never corruption of the actual bytes used for this review.
  verifyInputs(item: WorkspaceItem) {
    const queue = [...item.sources],
      verified = new Set<string>();
    while (queue.length) {
      const ref = queue.pop()!;
      const key = ref.id + '@' + ref.version;
      if (verified.has(key)) continue;
      const row = this.row(ref.id, ref.version);
      readBlob(this.db, row.blob, !!row.compressed);
      verified.add(key);
      queue.push(...(JSON.parse(row.meta) as Meta).sources);
    }
  }
  private storage() {
    const r = this.db
      .prepare(
        `SELECT count(DISTINCT id) files,count(*) versions,coalesce(sum(b.bytes),0) bytes,
      (SELECT coalesce(sum(stored),0) FROM workspace_blobs WHERE blob IN
        (SELECT blob FROM workspace_versions WHERE owner=? AND session_id=?)) storedBytes
      FROM workspace_versions v JOIN workspace_blobs b USING(blob) WHERE v.owner=? AND v.session_id=?`,
      )
      .get(...this.keys, ...this.keys);
    return r as WorkspaceResponse['storage'];
  }
  private list(q: WorkspaceRequest): WorkspaceResponse {
    const scope = q.scope ?? 'active',
      query = q.query?.trim() ?? '';
    const limit = Math.max(1, Math.min(q.limit ?? 30, 100));
    const filter =
      scope === 'active'
        ? ' AND v.version=h.version AND h.archived=0'
        : scope === 'delivered'
          ? ' AND (d.at IS NOT NULL OR d.exported IS NOT NULL)'
          : scope === 'history' && !q.id
            ? ' AND (v.version!=h.version OR h.archived=1)'
            : '';
    const params: (string | number)[] = [...this.keys, this.scope.projectId];
    let sql = columns + filter;
    if (q.id) {
      sql += ' AND v.id=?';
      params.push(this.row(q.id).id);
    }
    if (q.path) {
      sql += ' AND substr(v.path,1,length(?))=?';
      params.push(q.path, q.path);
    }
    if (
      query &&
      Array.from(query).length >= 3 &&
      !query.includes('\0') &&
      archiveFtsSupported(this.db)
    ) {
      sql += ` AND (b.indexed=0 OR b.rowid IN (SELECT rowid FROM workspace_index WHERE workspace_index MATCH ?)
        OR instr(lower(v.path),lower(?)) OR instr(lower(coalesce(json_extract(v.meta,'$.summary'),'')),lower(?)))`;
      params.push('"' + query.replaceAll('"', '""') + '"', query, query);
    }
    const cursor = Number(q.cursor ?? 0);
    if (!Number.isSafeInteger(cursor) || cursor < 0) conflict('翻页位置无效。');
    const order = scope === 'active' ? 'h.pinned DESC,' : '';
    const rows = this.db
      .prepare(sql + ' ORDER BY ' + order + 'v.seq DESC LIMIT 201 OFFSET ?')
      .all(...params, cursor) as Row[];
    const items: WorkspaceItem[] = [];
    let count = 0,
      damaged = 0;
    for (const row of rows) {
      if (count === 200 || items.length === limit) break;
      count++;
      if (!this.visible(row)) continue;
      const item = this.item(row);
      if (query) {
        const lower = query.toLowerCase();
        let contents: string;
        try {
          contents = readBlob(this.db, row.blob, !!row.compressed);
        } catch (error) {
          if ((error as { code?: string }).code !== 'WORKSPACE_DAMAGED') throw error;
          damaged++;
          item.damaged = true;
          if (
            item.path.toLowerCase().includes(lower) ||
            item.summary?.toLowerCase().includes(lower)
          )
            items.push(item);
          continue;
        }
        const pos = contents.toLowerCase().indexOf(lower);
        if (
          pos === -1 &&
          !item.path.toLowerCase().includes(lower) &&
          !item.summary?.toLowerCase().includes(lower)
        )
          continue;
        if (pos >= 0) {
          item.match = contents.slice(Math.max(0, pos - 48), pos + query.length + 72);
          item.matchOffset = pos;
        }
      }
      items.push(item);
    }
    const complete = count === rows.length;
    return {
      items,
      nextCursor: complete ? null : String(cursor + count),
      coverage: { scope, complete, ...(damaged && { damaged }) },
      ...(!this.scope.visibleRun && { storage: this.storage(), autoSave: this.autoSave }),
    };
  }
  briefing() {
    const result = this.list({ action: 'list', limit: 12 });
    const lines = (result.items ?? []).map((i) =>
      [
        i.id + '@' + i.version,
        i.path,
        i.pinned ? '已固定' : '',
        i.stale
          ? '输入有新版，需复核'
          : i.deliveredAt
            ? '已交付'
            : i.review?.outcome === 'held' || i.review?.outcome === 'retry'
              ? '待核对'
              : '已保存',
        i.summary?.slice(0, 120),
      ]
        .filter(Boolean)
        .join(' '),
    );
    if (!lines.length) return result.nextCursor ? JSON.stringify({ files: [], more: true }) : '';
    // Keep the first pinned items when optional summaries exceed the model budget.
    let more = !!result.nextCursor;
    while (lines.length > 1 && Buffer.byteLength(JSON.stringify(lines)) > 1600) {
      lines.pop();
      more = true;
    }
    return JSON.stringify({ files: lines, more });
  }
  private sources(sources: WorkspaceRef[], own?: string) {
    return sources.map((input) => {
      if (!Number.isSafeInteger(input.version)) conflict('输入必须指定版本。');
      const r = this.row(input.id, input.version);
      if (r.id === own) conflict('文件不能依赖自身。');
      if (!input.fixed && r.version !== r.currentVersion)
        conflict('输入文件已更新，确认要沿用旧版时请指定 fixed。');
      return { ...refOf(r), ...(input.fixed && { fixed: true }) };
    });
  }
  evidence(refs: string[], runOnly = false) {
    const ids: string[] = [];
    for (const ref of new Set(refs)) {
      const prefix = ref.replace(/^r_/, '');
      if (!/^[a-f0-9]{6,64}$/.test(prefix)) conflict('请传入工具回执引用。');
      const matches = this.db
        .prepare(
          `SELECT id,json_extract(data,'$.runId') run FROM records
        WHERE kind='tool-detail' AND owner=? AND json_extract(data,'$.sessionId')=?
        AND json_extract(data,'$.projectId')=? AND id>=? AND id<?`,
        )
        .all(...this.keys, this.scope.projectId, prefix, prefix + 'g')
        .filter((x) => !this.scope.visibleRun || this.scope.visibleRun(String(x.run)));
      if (matches.length !== 1 || (runOnly && matches[0].run !== this.scope.runId))
        conflict('回执不可见或引用不唯一，请回查当前会话。');
      const m = matches[0];
      this.db
        .prepare('INSERT OR IGNORE INTO workspace_evidence VALUES(?,?,?,?)')
        .run(...this.keys, m.run, m.id);
      ids.push(String(m.id));
    }
    return ids;
  }

  private save(path: string, kind: WorkspaceItem['kind'], text: string, meta: Meta, base?: Row) {
    this.guard();
    path = pathOf(path);
    const id = base?.id ?? 'f_' + randomUUID().replaceAll('-', '');
    const version = (base?.version ?? 0) + 1;
    if (base && base.currentVersion !== base.version) conflict('基线版本已变化，请重新读取。');
    const other = this.db
      .prepare('SELECT id FROM workspace_heads WHERE owner=? AND session_id=? AND path=?')
      .get(...this.keys, path);
    if (other && other.id !== id) conflict('已有同名文件，请使用不同路径或按当前版本修订。');
    const origins = new Set(meta.origins);
    if (base?.run_id) origins.add(base.run_id);
    for (const source of meta.sources) {
      const row = this.row(source.id, source.version);
      if (row.run_id) origins.add(row.run_id);
      for (const origin of (JSON.parse(row.meta) as Meta).origins) origins.add(origin);
    }
    for (const ref of meta.refs) {
      const source = this.db
        .prepare('SELECT run_id FROM workspace_evidence WHERE owner=? AND session_id=? AND ref=?')
        .get(...this.keys, ref);
      if (source) origins.add(String(source.run_id));
    }
    const blob = saveBlob(
      this.db,
      this.scope.ownerId,
      this.scope.projectId,
      this.scope.sessionId,
      text,
    );
    this.db
      .prepare(
        `INSERT INTO workspace_versions(owner,session_id,project,id,version,path,kind,run_id,at,blob,meta)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        ...this.keys,
        this.scope.projectId,
        id,
        version,
        path,
        kind,
        this.scope.runId ?? '',
        stamp(),
        blob,
        JSON.stringify({ ...meta, origins: [...origins] }),
      );
    this.db
      .prepare(
        `INSERT INTO workspace_heads VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner,session_id,id)
      DO UPDATE SET version=excluded.version,path=excluded.path,pinned=excluded.pinned,archived=excluded.archived`,
      )
      .run(...this.keys, id, version, path, Number(!!meta.pinned), Number(!!meta.archived));
    return this.item(this.row(id));
  }
  capture(kind: WorkspaceItem['kind'], path: string, text: string, base?: WorkspaceRef) {
    return atomic(this.db, () => {
      const row = base ? this.row(base.id, base.version) : undefined;
      return this.save(
        path,
        kind,
        text,
        row
          ? { ...JSON.parse(row.meta), pinned: !!row.pinned, archived: !!row.archived }
          : { sources: [], refs: [], origins: [], archived: ['note', 'answer'].includes(kind) },
        row,
      );
    });
  }
  recordReview(
    run: Run,
    item: WorkspaceItem,
    outcome: WorkspaceReview['outcome'],
    reasons: string[],
    refs: string[] = [],
    submission?: WorkspaceReview['submission'],
  ) {
    if (
      run.id !== this.scope.runId ||
      run.sessionId !== this.scope.sessionId ||
      run.projectId !== this.scope.projectId
    )
      conflict('运行与验收工作区不一致。');
    const db = this.db;
    atomic(db, () => {
      this.guard();
      const rows = db
        .prepare(
          `SELECT id FROM records WHERE kind='tool-detail' AND owner=?
        AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.runId')=? AND json_extract(data,'$.projectId')=? ORDER BY rowid`,
        )
        .all(...this.keys, run.id, run.projectId);
      const evidence = rows.map((r) => String(r.id));
      const insert = db.prepare('INSERT OR IGNORE INTO workspace_evidence VALUES(?,?,?,?)');
      for (const id of evidence) insert.run(...this.keys, run.id, id);
      const review: WorkspaceReview = {
        at: new Date().toISOString(),
        runId: run.id,
        version: item.version,
        sha256: item.sha256,
        outcome,
        reasons: [...new Set(reasons.filter(Boolean))],
        refs: [...new Set([...refs, ...item.refs])],
        evidenceCount: evidence.length,
        evidenceRefs: evidence,
        requirements: run.requirements?.revision,
        requirementsHash: hash(JSON.stringify(run.requirements ?? null)),
        instructions: run.requirements?.messageIds ?? [],
        assets: run.assetIds ?? [],
        references: run.referenceIds ?? [],
        inputs: item.sources,
        submission,
      };
      db.prepare(
        'INSERT INTO workspace_reviews(owner,session_id,id,version,run_id,data) VALUES(?,?,?,?,?,?)',
      ).run(this.keys[0], this.keys[1], item.id, item.version, run.id, JSON.stringify(review));
    });
  }
  markDelivered(ref: WorkspaceRef, exported?: string) {
    const item = this.get(ref);
    if (
      !exported &&
      (item.currentVersion !== item.version || item.stale || item.review?.outcome !== 'accepted')
    )
      conflict('文件版本或验收状态已变化，未交付。');
    if (!exported) this.verifyInputs(item);
    this.db
      .prepare(
        `INSERT INTO workspace_delivery(owner,session_id,id,version,run_id,at,exported) VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner,session_id,id,version)
      DO UPDATE SET at=coalesce(workspace_delivery.at,excluded.at),exported=coalesce(excluded.exported,workspace_delivery.exported)`,
      )
      .run(
        ...this.keys,
        item.id,
        item.version,
        this.scope.runId ?? '',
        exported ? null : stamp(),
        exported ?? null,
      );
  }
  exportFile(ref: WorkspaceRef, path: string, relative: string) {
    writeFileSync(path, this.text(ref), { flag: 'wx', mode: 0o600, flush: true });
    this.markDelivered(ref, relative);
    return { item: this.get(ref), exportedTo: relative };
  }

  private mutation(q: WorkspaceRequest): WorkspaceItem {
    this.guard();
    if (q.action === 'import') {
      if (!q.sourceSessionId || !q.id || !q.version || q.sourceSessionId === this.scope.sessionId)
        conflict('请提供来源会话和准确版本。');
      const source = this.store.get<Session>('session', q.sourceSessionId, this.scope.ownerId);
      if (!source || source.projectId !== this.scope.projectId) conflict('来源不在当前项目。');
      const other = new SessionWorkspace(this.store, this.dataDir, {
        ...this.scope,
        sessionId: source.id,
        visibleRun: undefined,
      });
      const item = other.get({ id: q.id, version: q.version });
      if (this.scope.runId && !item.deliveredAt && !item.exportedTo)
        conflict('仅能跨会话导入明确交付的版本，私有稿请由用户选择导入。');
      if (this.scope.runId) {
        const team = this.store.get<Run>('run', this.scope.runId, this.scope.ownerId)?.expertTeamId;
        const previous = item.runId
          ? this.store.get<Run>('run', item.runId, this.scope.ownerId)
          : undefined;
        if (!previous || previous.expertTeamId !== team || previous.discoveredSkillIds?.length)
          conflict('来源权限需要用户确认，请由用户选择导入。');
      }
      return this.save(q.path || item.path, 'file', other.text(item), {
        sources: [],
        refs: [],
        origins: [],
        summary: '导入自 ' + item.id + '@' + item.version,
      });
    }
    if (q.action === 'create' || q.action === 'candidate') {
      if (typeof q.text !== 'string') conflict('缺少 text。');
      const base = q.action === 'candidate' && q.id ? this.row(q.id, q.version) : undefined;
      if (base && !q.version) conflict('候选需要明确的基线版本。');
      const candidate = q.action === 'candidate';
      const path = pathOf(q.path ?? base?.path);
      const origins = base
        ? [...(JSON.parse(base.meta) as Meta).origins, ...(base.run_id ? [base.run_id] : [])]
        : [];
      return this.save(
        candidate ? '候选/' + randomUUID().slice(0, 8) + '/' + path : path,
        candidate ? 'candidate' : 'file',
        q.text,
        {
          origins,
          sources: this.sources(q.sources ?? []),
          refs: this.evidence(q.refs ?? []),
          summary: q.summary,
          ...(candidate && { target: path, base: base && refOf(base) }),
        },
      );
    }
    if (!q.version) conflict('写入前请提供当前版本。');
    const row = this.row(q.id, q.version);
    const meta: Meta = JSON.parse(row.meta);
    if (row.version !== row.currentVersion) {
      if (['edit', 'replace', 'append'].includes(q.action) && typeof q.text === 'string') {
        const old = this.text(row);
        const text =
          q.action === 'replace'
            ? q.text
            : q.action === 'append'
              ? old + q.text
              : replaceUnique(old, q.oldText, q.text);
        return this.mutation({
          action: 'candidate',
          id: row.id,
          version: row.version,
          text,
          sources: meta.sources.map((s) => ({ ...s, fixed: true })),
        });
      }
      conflict('基线版本已变化，请读取当前版本。');
    }
    if (q.action === 'pin' || q.action === 'archive') {
      if (typeof q.value !== 'boolean') conflict('请用 value 指定是否开启。');
      const field = q.action === 'pin' ? 'pinned' : 'archived';
      this.db
        .prepare(
          'UPDATE workspace_heads SET ' + field + '=? WHERE owner=? AND session_id=? AND id=?',
        )
        .run(+q.value, ...this.keys, row.id);
      return this.head(row.id);
    }
    if (!['file', 'report', 'answer', 'candidate'].includes(row.kind))
      conflict('请先复制为工作文件后再修改。');
    let path = row.path,
      text = q.action === 'restore' ? '' : this.text(row);
    if (q.action === 'merge') {
      if (row.kind !== 'candidate' || !meta.target || row.archived)
        conflict('需要尚未合并的候选。');
      const base = meta.base ? this.row(meta.base.id, meta.base.version) : undefined;
      if (base) {
        const current = this.row(base.id);
        if (current.version !== base.version)
          text = mergeChanges(this.text(base), this.text(current), text);
        const prior: Meta = JSON.parse(current.meta);
        const merged = this.save(
          current.path,
          current.kind,
          text,
          {
            ...prior,
            pinned: !!current.pinned,
            archived: !!current.archived,
            origins: [...prior.origins, ...meta.origins, ...(row.run_id ? [row.run_id] : [])],
            sources: [...prior.sources, ...meta.sources],
            refs: [...new Set([...prior.refs, ...meta.refs])],
            summary: undefined,
          },
          current,
        );
        this.db
          .prepare('UPDATE workspace_heads SET archived=1 WHERE owner=? AND session_id=? AND id=?')
          .run(...this.keys, row.id);
        return merged;
      }
      const created = this.save(meta.target, 'file', text, {
        ...meta,
        base: undefined,
        target: undefined,
        origins: [...meta.origins, ...(row.run_id ? [row.run_id] : [])],
      });
      this.db
        .prepare('UPDATE workspace_heads SET archived=1 WHERE owner=? AND session_id=? AND id=?')
        .run(...this.keys, row.id);
      return created;
    }
    if (q.action === 'restore') {
      if (!q.fromVersion) conflict('缺少需要恢复的历史版本。');
      const old = this.row(row.id, q.fromVersion);
      text = this.text(old);
      Object.assign(meta, JSON.parse(old.meta), { summary: undefined });
    } else if (q.action === 'rename') path = pathOf(q.path);
    else if (q.action === 'cite') {
      if (!q.sources && !q.refs && !q.summary) conflict('请选择文件来源、回执或摘要。');
    } else if (['edit', 'replace', 'append'].includes(q.action) && typeof q.text === 'string') {
      text =
        q.action === 'edit'
          ? replaceUnique(text, q.oldText, q.text)
          : q.action === 'append'
            ? text + q.text
            : q.text;
      if (row.kind === 'report' && !text.trim()) conflict('报告不能为空。');
      meta.summary = undefined;
    } else conflict('不支持的工作文件操作或缺少正文。');
    if (q.sources) meta.sources = this.sources(q.sources, row.id);
    if (q.refs) meta.refs = this.evidence(q.refs);
    if (q.summary !== undefined) meta.summary = q.summary;
    return this.save(
      path,
      row.kind,
      text,
      { ...meta, pinned: !!row.pinned, archived: q.action === 'restore' ? false : !!row.archived },
      row,
    );
  }

  execute(q: WorkspaceRequest): WorkspaceResponse {
    if (q.action === 'autoSave')
      return atomic(this.db, () => {
        this.guard();
        if (this.scope.runId || typeof q.value !== 'boolean')
          conflict('仅用户可以更改自动保存设置。');
        if (
          this.store.get<Session>('session', this.scope.sessionId, this.scope.ownerId)?.activeRunId
        )
          conflict('请在本轮运行结束后更改自动保存设置。');
        this.db
          .prepare('INSERT OR REPLACE INTO workspace_preferences VALUES(?,?,?)')
          .run(...this.keys, Number(q.value));
        return { autoSave: this.autoSave };
      });
    if (q.action === 'rendered') {
      if (this.scope.runId || !q.version || !q.id) conflict('显示回执需要客户端提供确切版本。');
      const row = this.row(q.id, q.version);
      if (!row.delivery) conflict('该版本尚未交付。');
      if (!row.rendered)
        this.db
          .prepare(
            `UPDATE workspace_delivery SET rendered=? WHERE owner=? AND session_id=? AND id=? AND version=? AND at IS NOT NULL AND rendered IS NULL`,
          )
          .run(stamp(), ...this.keys, row.id, row.version);
      return {};
    }
    if (q.action === 'list') return this.list(q);
    if (q.action === 'organize')
      return {
        message: '已压缩 ' + maintainWorkspaces(this.db, this.scope) + ' 份历史内容。',
        storage: this.storage(),
      };
    if (q.action === 'read' || q.action === 'review') {
      const row = this.row(q.id, q.version);
      const item = this.item(row);
      if (q.action === 'review') {
        const reviews = this.db
          .prepare(
            'SELECT data FROM workspace_reviews WHERE owner=? AND session_id=? AND id=? ORDER BY seq DESC',
          )
          .all(...this.keys, row.id)
          .map((r) => JSON.parse(String(r.data)) as WorkspaceReview)
          .filter((r) => !this.scope.visibleRun || this.scope.visibleRun(r.runId))
          .filter((r) => {
            try {
              this.row(row.id, r.version);
              return true;
            } catch {
              return false;
            }
          });
        return { item, reviews };
      }
      const offset = q.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0)
        conflict('请从 0 或返回的 nextOffset 读取。');
      return {
        item,
        ...readPage(
          this.db,
          row.blob,
          !!row.compressed,
          offset,
          Math.max(2, Math.min(q.limit ?? 16000, 64000)),
        ),
      };
    }
    return atomic(this.db, () => {
      const fingerprint = hash(JSON.stringify(q));
      if (q.operationId) {
        const existing = this.db
          .prepare('SELECT * FROM workspace_operations WHERE owner=? AND session_id=? AND op=?')
          .get(...this.keys, q.operationId);
        if (existing) {
          if (fingerprint !== existing.fingerprint) conflict('操作编号被其他修改使用。');
          return { item: this.get({ id: String(existing.id), version: Number(existing.version) }) };
        }
      }
      const item = this.mutation(q);
      if (q.operationId)
        this.db
          .prepare('INSERT INTO workspace_operations VALUES(?,?,?,?,?,?)')
          .run(...this.keys, q.operationId, fingerprint, item.id, item.version);
      const collision = item.kind === 'candidate' && q.action !== 'candidate';
      return {
        item,
        ...(collision && { message: '基线版本已变化。修改已另存为候选，尚未覆盖原文件。' }),
      };
    });
  }
}

function replaceUnique(before: string, pattern?: string, replacement = '') {
  const start = pattern ? before.indexOf(pattern) : -1;
  if (!pattern || start === -1 || start !== before.lastIndexOf(pattern))
    conflict('oldText 必须在原文中唯一匹配。');
  return before.slice(0, start) + replacement + before.slice(start + pattern.length);
}

// Only merge provably disjoint single-span edits. Ambiguous edits keep both versions.
function mergeChanges(base: string, current: string, candidate: string) {
  if (current === candidate || base === candidate) return current;
  if (current === base) return candidate;
  const span = (s: string) => {
    let start = 0,
      tail = 0;
    while (start < base.length && base[start] === s[start]) start++;
    while (tail < Math.min(base.length, s.length) - start && base.at(-tail - 1) === s.at(-tail - 1))
      tail++;
    return { start, end: base.length - tail, text: s.slice(start, s.length - tail) };
  };
  const [a, b] = [span(current), span(candidate)].sort((x, y) => x.start - y.start);
  if (a.end > b.start || a.start === b.start)
    conflict('修改位置冲突，已保留当前稿和候选，请比较后修改。');
  return base.slice(0, a.start) + a.text + base.slice(a.end, b.start) + b.text + base.slice(b.end);
}
