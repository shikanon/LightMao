import { createHash } from 'node:crypto';
import type { WorkspaceItem } from '../../packages/shared/session-workspace.ts';
import type { SessionWorkspace } from './session-workspace.ts';
import { atomic } from './workspace-storage.ts';
import type { ProgressNote } from './workflows.ts';

type Scope = {
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  resumeFromRunId?: string;
};
type Entry = Pick<
  ProgressNote,
  | 'ownerId'
  | 'projectId'
  | 'sessionId'
  | 'goalId'
  | 'id'
  | 'summary'
  | 'gaps'
  | 'unknowns'
  | 'evidenceRefs'
>;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');

/** A model-authored view over record_progress notes, never a verification
 * receipt. Only host-bound runs may append to the session's progress file. */
export class ActStageFile {
  private current?: WorkspaceItem;

  constructor(
    private readonly workspace: SessionWorkspace,
    private readonly scope: Scope,
  ) {
    const bound = workspace.scope;
    if (
      bound.ownerId !== scope.ownerId ||
      bound.projectId !== scope.projectId ||
      bound.sessionId !== scope.sessionId ||
      bound.runId !== scope.runId
    )
      throw Error('阶段记录范围不符。');
    // One logical file survives an explicit continuation. An unrelated new
    // request cannot inherit whichever run happened to finish most recently.
    const seen = new Set<string>();
    let run: string | undefined = scope.runId;
    while (run && !seen.has(run)) {
      if (bound.visibleRun && !bound.visibleRun(run)) break;
      seen.add(run);
      const row = workspace.db
        .prepare(
          `SELECT v.id FROM workspace_versions v
        JOIN workspace_heads h USING(owner,session_id,id,version)
        WHERE v.owner=? AND v.project=? AND v.session_id=? AND v.run_id=? AND v.kind='progress'
        ORDER BY v.seq DESC LIMIT 1`,
        )
        .get(scope.ownerId, scope.projectId, scope.sessionId, run);
      if (row) {
        this.current = workspace.head(String(row.id));
        break;
      }
      // A restarted run may itself have stopped before its first progress note.
      // Follow only the host's own chain within this exact session and project.
      if (run === scope.runId) run = scope.resumeFromRunId;
      else {
        const previous = workspace.db
          .prepare(
            `SELECT json_extract(data,'$.resumeFromRunId') AS prior
          FROM records WHERE kind='run' AND owner=? AND id=?
            AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.projectId')=?`,
          )
          .get(scope.ownerId, run, scope.sessionId, scope.projectId);
        run = typeof previous?.prior === 'string' ? previous.prior : undefined;
      }
    }
  }

  get available() {
    return !!this.current;
  }

  append(note: Entry) {
    const { ownerId, projectId, sessionId, runId } = this.scope;
    if (
      note.ownerId !== ownerId ||
      note.sessionId !== sessionId ||
      note.projectId !== projectId ||
      note.goalId
    )
      throw Error('阶段记录范围不符。');
    const item = atomic(this.workspace.db, () => {
      const base = this.current;
      const previous = base ? this.workspace.text(base) : '# 阶段进度\n';
      const path = base?.path ?? '进度/' + runId + '/progress.md';
      const operation = 'progress:' + digest(JSON.stringify([path, note.id]));
      const fingerprint = digest(
        JSON.stringify([note.summary, note.evidenceRefs, note.unknowns, note.gaps]),
      );
      const prior = this.workspace.db
        .prepare(
          'SELECT id,fingerprint FROM workspace_operations WHERE owner=? AND session_id=? AND op=?',
        )
        .get(ownerId, sessionId, operation);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw Error('阶段记录编号与已有内容不符。');
        const saved = this.workspace.head(String(prior.id));
        if (saved.runId !== runId && saved.version !== base?.version)
          throw Error('阶段记录已经由后续运行接管。');
        return saved;
      }
      const section = (title: string, items: string[]) =>
        items.length
          ? '\n' + title + '\n' + items.map((item) => '- ' + item).join('\n') + '\n'
          : '';
      const body =
        previous +
        '\n## ' +
        ((base?.version ?? 0) + 1) +
        '\n\n' +
        note.summary +
        '\n' +
        section(
          '验证依据',
          note.evidenceRefs.map((e) => e.kind + ' · ' + e.ref),
        ) +
        section('未决问题', note.unknowns) +
        section('待完成', note.gaps);
      const saved = this.workspace.capture('progress', path, body, base);
      this.workspace.db
        .prepare(
          `INSERT INTO workspace_operations(owner,session_id,op,fingerprint,id,version)
        VALUES(?,?,?,?,?,?)`,
        )
        .run(ownerId, sessionId, operation, fingerprint, saved.id, saved.version);
      return saved;
    });
    this.current = item;
    return {
      file: 'progress.md',
      id: item.id,
      version: item.version,
      entries: item.version,
      sha256: item.sha256,
    };
  }

  read(end?: number) {
    if (!this.current) throw Error('本轮暂无阶段记录。');
    const body = this.workspace.text(this.current);
    const until = end ?? body.length;
    if (
      !Number.isSafeInteger(until) ||
      until < 1 ||
      until > body.length ||
      /[\uDC00-\uDFFF]/.test(body[until])
    )
      throw Error('阶段记录页码不合法。');
    let start = Math.max(0, until - 1100);
    if (start && /[\uDC00-\uDFFF]/.test(body[start])) start--;
    return {
      file: 'progress.md',
      id: this.current.id,
      version: this.current.version,
      reportedOnly: true,
      text: body.slice(start, until),
      previousEnd: start || undefined,
    };
  }
}
