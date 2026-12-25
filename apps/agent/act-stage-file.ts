import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProgressNote } from './workflows.ts';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const limit = 256 * 1024;

/** A private, run-scoped Markdown journal. Only the model's explicit, validated
 * record_progress calls write entries. Never accept a model-provided path. */
export class ActStageFile {
  private directory?: string;
  private hash?: string;
  private lastId?: string;
  private entries = 0;

  constructor(private readonly dataDir: string, private readonly scope: {
    ownerId: string; projectId: string; sessionId: string; runId: string;
  }) {}

  get available() { return !!this.hash; }

  private content() {
    if (!this.directory || !this.hash) throw Error('本轮暂无阶段记录。');
    const body = readFileSync(join(this.directory, 'progress.md'), 'utf8');
    if (digest(body) !== this.hash) throw Error('阶段记录已变化，无法核对来源。');
    return body;
  }

  append(note: Pick<ProgressNote, 'ownerId' | 'projectId' | 'sessionId' | 'goalId' |
    'id' | 'summary' | 'gaps' | 'unknowns' | 'evidenceRefs'>) {
    if (note.ownerId !== this.scope.ownerId || note.sessionId !== this.scope.sessionId ||
        note.projectId !== this.scope.projectId || note.goalId) throw Error('阶段记录范围不符。');
    const previous = this.hash ? this.content() : '# 阶段进度\n';
    if (this.lastId !== note.id) {
      const section = (title: string, items: string[]) =>
        items.length ? '\n' + title + '\n' + items.map(item => '- ' + item).join('\n') + '\n' : '';
      const body = previous + '\n## ' + (this.entries + 1) + '\n\n' + note.summary + '\n' +
        section('验证依据', note.evidenceRefs.map(e => e.kind + ' · ' + e.ref)) +
        section('未决问题', note.unknowns) + section('待完成', note.gaps);
      if (Buffer.byteLength(body) > limit) throw Error('本轮进度文件已满。');
      this.directory ??= mkdtempSync(join(this.dataDir, 'act-' + digest(this.scope.runId).slice(0, 12) + '-'));
      const tmp = join(this.directory, 'progress.tmp');
      try {
        writeFileSync(tmp, body, { mode: 0o600, flag: 'wx' });
        renameSync(tmp, join(this.directory, 'progress.md'));
      } finally {
        rmSync(tmp, { force: true });
      }
      this.entries++;
      this.hash = digest(body);
      this.lastId = note.id;
    }
    return { file: 'progress.md', entries: this.entries, sha256: this.hash };
  }

  read(end?: number) {
    const body = this.content();
    const until = end ?? body.length;
    if (!Number.isSafeInteger(until) || until < 1 || until > body.length) throw Error('阶段记录页码不合法。');
    let start = Math.max(0, until - 1100);
    if (start && /[\uDC00-\uDFFF]/.test(body[start])) start--;
    return { file: 'progress.md', reportedOnly: true, text: body.slice(start, until), previousEnd: start || undefined };
  }
}
