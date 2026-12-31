import { randomUUID } from 'node:crypto';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import type { Run } from '../../packages/shared/types.ts';
import type {
  WorkspaceRef,
  WorkspaceReview,
  WorkspaceItem,
} from '../../packages/shared/session-workspace.ts';
import { SessionWorkspace } from './session-workspace.ts';
import { atomic, hash, blobPath } from './workspace-storage.ts';
import { serializeReadPage, textPageLimit } from './read-page-limit.ts';

const changed = () => Error('待核验的文件、依据或需求版本已变化，请重新读取并提交。');
const refOf = ({ id, version }: WorkspaceRef) => ({ id, version });
export class ReportDraft {
  private ref?: WorkspaceRef;
  private explicit = false;
  private members: (WorkspaceRef & { sha256: string })[] = [];
  private projectCorrectionAt?: number;
  private reviewing?: { ref: WorkspaceRef; sha: string; requirements?: string };
  private readonly keys: [string, string, string];
  constructor(private files: SessionWorkspace) {
    const { ownerId, sessionId, runId } = files.scope;
    if (!runId) throw Error('报告需要运行标识。');
    this.keys = [ownerId, sessionId, runId];
    this.ref = this.lookup(runId);
  }
  private lookup(run: string) {
    const ref = this.files.db
      .prepare(
        'SELECT id,version,members FROM workspace_runs WHERE owner=? AND session_id=? AND run_id=?',
      )
      .get(this.keys[0], this.keys[1], run) as (WorkspaceRef & { members: string }) | undefined;
    if (!ref) return;
    this.files.get(ref);
    this.members = JSON.parse(ref.members);
    for (const input of this.members) this.files.get(input);
    return refOf(ref);
  }
  get available() {
    return !!this.ref;
  }
  get version() {
    return this.ref?.version;
  }
  get reference() {
    return this.ref && refOf(this.ref);
  }
  private link(ref: WorkspaceRef, members = this.members) {
    this.files.db
      .prepare('INSERT OR REPLACE INTO workspace_runs VALUES(?,?,?,?,?,?)')
      .run(...this.keys, ref.id, ref.version, JSON.stringify(members));
    this.members = members;
    this.ref = refOf(ref);
  }
  private member(ref: WorkspaceRef) {
    const item = this.files.get(ref);
    if (
      item.version !== item.currentVersion ||
      item.stale ||
      !['file', 'report', 'answer'].includes(item.kind)
    )
      throw changed();
    this.files.text(item);
    this.files.verifyInputs(item);
    return item;
  }
  private checkMembers() {
    return this.members.map((ref) => {
      const item = this.member(ref);
      if (item.sha256 !== ref.sha256) throw changed();
      return item;
    });
  }
  select(ref: WorkspaceRef, additional?: WorkspaceRef[]) {
    const item = this.files.get(ref);
    if (
      item.version !== item.currentVersion ||
      item.stale ||
      !['report', 'file', 'answer'].includes(item.kind)
    )
      throw changed();
    if (!this.files.text(item).trim()) throw Error('报告不能为空。');
    this.files.verifyInputs(item);
    const seen = new Set([item.id]);
    const members = (additional ?? (item.id === this.ref?.id ? this.members : [])).map((ref) => {
      const file = this.member(ref);
      if (seen.has(file.id)) throw Error('提交清单同一成果只能包含一个版本。');
      seen.add(file.id);
      return { ...refOf(file), sha256: file.sha256 };
    });
    this.link(item, members);
    this.explicit = true;
  }
  resume(source: Run) {
    if (
      source.sessionId !== this.files.scope.sessionId ||
      source.projectId !== this.files.scope.projectId ||
      this.ref
    )
      return;
    const ref = this.lookup(source.id);
    if (ref) {
      this.link(this.files.head(ref.id));
      this.explicit = true;
    }
  }
  begin(answer?: string, run?: Run, ordinary = false) {
    return atomic(this.files.db, () => {
      if (!this.ref) {
        if (!answer?.trim()) throw Error('没有报告正文。');
        const title = ordinary ? '回答' : '报告';
        const item = this.files.capture(
          ordinary ? 'answer' : 'report',
          title + '/' + this.keys[2] + '.md',
          answer,
        );
        this.link(item);
      }
      let item = this.files.get(this.ref!);
      if (item.version !== item.currentVersion || item.stale) throw changed();
      let text = this.files.text(item);
      if (answer?.trim() && text !== answer) {
        // A new final answer following corrective work is a separate candidate.
        // Never overwrite the held document or credit its old wording with the new checks.
        if (
          !this.explicit &&
          this.projectCorrectionAt !== undefined &&
          (run?.toolCount ?? 0) > this.projectCorrectionAt
        ) {
          item = this.files.capture('answer', '回答/' + randomUUID() + '.md', answer);
          this.link(item);
          text = answer;
        } else if (this.files.autoSave)
          this.files.capture('note', '补充/' + this.keys[2] + '/' + randomUUID() + '.md', answer);
      }
      this.reviewing = {
        ref: refOf(item),
        sha: item.sha256,
        requirements: run ? hash(JSON.stringify(run.requirements ?? null)) : undefined,
      };
      return text;
    });
  }
  check(run?: Run) {
    const p = this.reviewing;
    if (!p || !this.ref || p.ref.id !== this.ref.id || p.ref.version !== this.ref.version)
      throw changed();
    const current = this.files.head(this.ref.id);
    if (
      current.version !== p.ref.version ||
      current.sha256 !== p.sha ||
      current.stale ||
      (p.requirements && p.requirements !== hash(JSON.stringify(run?.requirements ?? null)))
    )
      throw changed();
    this.files.verifyInputs(current);
    this.checkMembers();
    return this.files.text(current);
  }
  review(run: Run, outcome: WorkspaceReview['outcome'], reasons: string[], refs: string[] = []) {
    if (!this.ref) return;
    if (
      run.id !== this.keys[2] ||
      run.sessionId !== this.keys[1] ||
      run.projectId !== this.files.scope.projectId
    )
      throw changed();
    const db = this.files.db;
    const ref = this.reviewing?.ref ?? this.ref;
    return atomic(db, () => {
      const text = outcome === 'accepted' ? this.check(run) : undefined;
      const item = this.files.get(ref);
      const submission = this.members.length
        ? { primary: refOf(item), deliverables: this.members }
        : undefined;
      for (const file of [item, ...this.members.map((member) => this.files.get(member))])
        this.files.recordReview(run, file, outcome, reasons, refs, submission);
      this.projectCorrectionAt = undefined;
      this.reviewing = undefined;
      return text;
    });
  }
  // Only a host check requiring a corrected project deliverable can
  // make a later final reply a distinct delivery. Reading pending receipts
  // or preparing new evidence alone must not demote the original report.
  expectProjectCorrection(run: Run) {
    if (!this.explicit) this.projectCorrectionAt = run.toolCount;
  }
  deliver(run: Run) {
    if (!this.ref || run.status !== 'completed') return;
    const db = this.files.db;
    // The host catches a late conflict inside its session transaction. Roll
    // back even the first member if the last member cannot be published.
    db.exec('SAVEPOINT publish_workspace');
    try {
      const current = this.member(this.ref);
      const batch = [current, ...this.checkMembers()];
      const requirements = hash(JSON.stringify(run.requirements ?? null));
      if (this.files.text(current) !== run.text) throw changed();
      for (const item of batch) {
        if (
          item.review?.outcome !== 'accepted' ||
          item.review.runId !== run.id ||
          item.review.requirementsHash !== requirements ||
          item.review.sha256 !== item.sha256 ||
          JSON.stringify(item.review.submission?.deliverables ?? []) !==
            JSON.stringify(this.members) ||
          (item.review.submission && item.review.submission.primary.id !== current.id)
        )
          throw changed();
        this.files.markDelivered(item);
      }
      db.exec('RELEASE publish_workspace');
    } catch (error) {
      db.exec('ROLLBACK TO publish_workspace; RELEASE publish_workspace');
      throw error;
    }
  }
  private reviews() {
    return this.files.execute({ action: 'review', ...this.ref }).reviews ?? [];
  }
  inspect() {
    if (!this.ref) throw Error('没有待核验文件。');
    const item = this.files.get(this.ref);
    const record = this.files.db
      .prepare(
        'SELECT blob FROM workspace_versions WHERE owner=? AND session_id=? AND id=? AND version=?',
      )
      .get(this.keys[0], this.keys[1], item.id, item.version)!;
    const versions = this.files.db
      .prepare(
        `SELECT id,version FROM workspace_versions WHERE owner=? AND session_id=?
        AND ((id=? AND version<?) OR (kind='note' AND run_id=?)) ORDER BY kind='note',seq DESC`,
      )
      .all(this.keys[0], this.keys[1], item.id, item.version, this.keys[2])
      .map((r) => ({ id: String(r.id), version: Number(r.version) }));
    const drafts = new Set([this.files.text(item)]);
    for (const previous of versions) drafts.add(this.files.text(previous));
    return {
      drafts: [...drafts],
      workspace: refOf(item),
      workingFile: item.compressed ? '' : blobPath(this.files.db, String(record.blob)),
      reasons:
        this.reviews().find((r) => r.runId === this.keys[2])?.reasons ?? item.review?.reasons ?? [],
    };
  }
  hint() {
    if (!this.ref) return '';
    const item = this.files.head(this.ref.id);
    return (
      '未交付草稿 ' +
      item.id +
      ' 版本 ' +
      item.version +
      '。用户可预览，尚未正式交付。先用 report_draft 的 review 查看验收原因，read 分页读正文，edit 局部修改或 replace 重写完整正文。核对事实后单独用 submit 提交当前版本复验。普通补充说明不会替换正文。不要重发已提交的操作。'
    );
  }
  readonly tool: AgentTool = {
    name: 'report_draft',
    label: '修订待核验报告',
    executionMode: 'sequential',
    description:
      '本次待核验的会话文件。read 读正文，review 查原因和证据，按 nextOffset 续读。修改和提交带当前 version。edit 唯一替换 oldText，replace 写完整 text，submit 单独调用提交该版本。',
    parameters: Type.Object(
      {
        action: Type.Enum(['read', 'review', 'edit', 'replace', 'submit']),
        version: Type.Optional(Type.Integer({ minimum: 1 })),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        oldText: Type.Optional(Type.String()),
        text: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    execute: async (_, args, signal) => {
      signal?.throwIfAborted();
      if (!this.ref) throw Error('没有待核验文件。');
      const {
        action,
        version,
        offset = 0,
        text,
        oldText,
      } = args as {
        action: string;
        version?: number;
        offset?: number;
        text?: string;
        oldText?: string;
      };
      let item: WorkspaceItem = this.files.head(this.ref.id);
      const reading = action === 'read' || action === 'review';
      if ((!reading || version != null) && version !== item.version)
        throw Error('草稿版本不匹配。当前版本 ' + item.version + '，请重新读取。');
      if (reading) {
        const content =
          action === 'review'
            ? JSON.stringify({ reviews: this.reviews(), sources: item.sources, refs: item.refs })
            : this.files.text(item);
        if (offset > content.length) throw Error('位置超出正文。');
        const end = Math.min(content.length, offset + textPageLimit.maximum);
        return {
          content: [
            {
              type: 'text',
              text: serializeReadPage({
                ...refOf(item),
                totalChars: content.length,
                offset,
                text: content.slice(offset, end),
                nextOffset: end < content.length ? end : null,
              }),
            },
          ],
          details: {},
        };
      }
      if (action === 'edit' || action === 'replace') {
        item = this.files.execute({ action, ...refOf(item), oldText, text }).item!;
        this.link(item);
        this.explicit = true;
      } else if (action === 'submit') this.select(item);
      else throw Error('未知的报告操作。');
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ...refOf(item),
              state: action === 'submit' ? 'pending_review' : 'edited',
              verified: false,
            }),
          },
        ],
        details: {},
      };
    },
  };
}
