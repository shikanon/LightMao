import { createHash, randomUUID } from 'node:crypto';
import { now } from '../../../packages/shared/types.ts';
import {
  defaultPersonalPreferences,
  type PersonalDraft,
  type PersonalMemory,
  type PersonalMessage,
  type PersonalPreferences,
} from '../../../packages/shared/personal-agent.ts';
import type { Store } from '../../../packages/shared/store.ts';
import { personalDisplayText } from './display.ts';

export function reject(statusCode: number, message: string): never {
  throw Object.assign(Error(message), { statusCode });
}
export const hash = (value: unknown) =>
  createHash('sha256')
    .update(Buffer.isBuffer(value) ? value : JSON.stringify(value))
    .digest('hex');
export type RecordMessage = PersonalMessage & {
  reportHash?: string;
  revisions?: Record<string, number>;
  requestId?: string;
  requestDigest?: string;
  cardScope?: string;
  replyTo?: string;
  sourceVersion?: number;
  sourceFrom?: string;
  topic?: string;
  interest?: { projectId: string; enabled: boolean };
  hidden?: boolean;
};
export type WorkTarget = {
  projectId?: string;
  projectName: string;
  projectRevision?: number;
  root?: string;
  reservedId?: string;
};
export type Brief = {
  /** Optional method hints chosen with this plan. Never part of the user prompt. */
  experiences?: { id: string; revision: number }[];
  /** Explicitly chosen during planning. Older briefs always run in Act. */
  workMode?: 'act' | 'goal';
  externalActions?: string[];
  externalCount?: number;
  textOnly?: boolean;
  objective: string;
  constraints: string[];
  acceptance: string[];
  instructions: string;
  sourceIds: string[];
  // Bind each user turn to its exact project-specific quotation. The model's
  // objective and constraints are guidance, not a source of authorization.
  sourceTexts?: string[];
  expectFiles?: boolean;
  review?: boolean;
  intent: 'execute' | 'research';
  assets: string[];
  title: string;
  discussion?: { id: string; seq: number; digest: string };
};
export type Binding = {
  projectId: string;
  laneId: string;
  taskId: string;
  sessionId: string;
  runId?: string;
  goalId?: string;
  contractHash?: string;
};
export type Work = WorkTarget &
  Brief & {
    id: string;
    requestId: string;
    planId: string;
    version: number;
    revision: number;
    state: import('../../../packages/shared/personal-agent.ts').WorkState;
    createdAt: string;
    updatedAt: string;
    seen?: boolean;
    approved?: boolean;
    binding?: Binding;
    pendingGoal?: Binding & { revision: number; appliedSources: string[] };
    // The assistant's goal survives a change of project run, task or project Goal.
    loop?: {
      id: string;
      rounds: string[];
      gap?: string;
      verdict?: 'complete' | 'repair' | 'needs_user' | 'insufficient';
      assessment?: string;
      checkOnly?: boolean;
    };
    previous?: Binding[];
    sessionId?: string;
    sessionTitle?: string;
    detail?: string;
    progress?: { seq: number; phase: string; runId?: string };
    decision?: import('../../../packages/shared/personal-agent.ts').WorkDecision;
    stopAs?: 'paused' | 'stopped' | 'taken';
    dependsOn?: { id: string; revision: number }[];
    notice?: 'confirm' | 'inform';
    attempt?: number;
    sourceRevision?: number;
  };
export const activeWork = (w: Pick<Work, 'state'>) =>
  !['taken', 'completed', 'reported', 'stopped'].includes(w.state);
export interface TurnRecord {
  id: string;
  messageId: string;
  requestId: string;
  startedAt: string;
}
export interface Note extends PersonalMemory {
  muted?: boolean;
}
type Kind =
  | 'soul'
  | 'dream-lesson'
  | 'settings'
  | 'draft'
  | 'memory'
  | 'message'
  | 'counter'
  | 'work'
  | 'turn'
  | 'assessment'
  | 'brief'
  | 'source'
  | 'im'
  | 'suggestion'
  | 'activity'
  | 'grant'
  | 'usage'
  | 'link'
  | 'attachment'
  | 'action';
const kindName = (k: Kind) => 'personal-' + k;
export class Account {
  readonly key: string;
  readonly environment: string;
  constructor(
    readonly store: Store,
    readonly owner: string,
    readonly globalDir: string,
    backend: string,
  ) {
    this.environment = hash(backend.replace(/\/$/, '')).slice(0, 24);
    this.key = hash(['personal', this.environment, owner]);
  }
  get<T>(kind: Kind, id = this.key) {
    return this.store.get<T>(kindName(kind), id, this.key);
  }
  put<T extends { id: string }>(kind: Kind, value: T) {
    return this.store.put<T>(kindName(kind), this.key, value);
  }
  remove(kind: Kind, id = this.key) {
    this.store.remove(kindName(kind), id, this.key);
  }
  list<T>(kind: Kind) {
    return this.store.list<T>(kindName(kind), this.key);
  }
  transaction<T>(work: () => T) {
    const db = this.store.db;
    if (db.isTransaction) return work();
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      db.exec('COMMIT');
      return value;
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw err;
    }
  }
  preferences(): PersonalPreferences {
    const prefs = {
      ...defaultPersonalPreferences,
      ...this.get<{ value: PersonalPreferences }>('settings')?.value,
    };
    if (prefs.focusUntil && Date.parse(prefs.focusUntil) <= Date.now()) {
      const value = { ...prefs, revision: prefs.revision + 1, focus: '', focusUntil: undefined };
      this.put('settings', { id: this.key, value });
      return value;
    }
    return prefs;
  }
  configure(change: Partial<PersonalPreferences>, expected: number) {
    const prefs = this.preferences();
    if (prefs.revision !== expected) reject(409, '设置已在其他窗口变更，请重新打开设置。');
    const next = { ...prefs, ...change, revision: expected + 1 };
    if ('focus' in change && (!change.focus || !('focusUntil' in change)))
      next.focusUntil = undefined;
    this.put('settings', { id: this.key, value: next });
    return next;
  }
  draft(): PersonalDraft {
    const value = this.get<{ value: PersonalDraft }>('draft')?.value;
    if (!value) return { revision: 0, text: '', attachments: [] };
    if (!value.replyTo) return value;
    const source = this.get<RecordMessage>('message', value.replyTo);
    return {
      ...value,
      replyPreview:
        !source || source.hidden
          ? '引用已失效'
          : personalDisplayText(source.text).slice(0, 180) ||
            source.attachments?.[0]?.name ||
            '原消息',
    };
  }
  saveDraft(input: PersonalDraft) {
    if (this.draft().revision !== input.revision)
      reject(409, '另一窗口已更新草稿，请保留当前内容后重新加载。');
    const { replyPreview, ...fields } = input;
    const value = { ...fields, revision: input.revision + 1 };
    this.put('draft', { id: this.key, value });
    return value;
  }
  memory() {
    const notes = this.list<Note>('memory');
    for (const note of notes)
      if (note.expiresAt && Date.parse(note.expiresAt) <= Date.now())
        this.remove('memory', note.id);
    return notes.filter((n) => !n.muted && (!n.expiresAt || Date.parse(n.expiresAt) > Date.now()));
  }
  get historyRevision() {
    return this.get<{ revision: number }>('counter')?.revision ?? 0;
  }
  cleared() {
    this.put('counter', { id: this.key, seq: this.seq, revision: this.historyRevision + 1 });
  }
  get seq() {
    return this.get<{ seq: number }>('counter')?.seq ?? 0;
  }
  say(text: string, fields: Partial<RecordMessage> = {}): RecordMessage {
    return this.transaction(() => {
      const seq = this.seq + 1;
      this.put('counter', { id: this.key, seq, revision: this.historyRevision });
      const revisions = fields.workIds?.length
        ? Object.fromEntries(fields.workIds.map((id) => [id, this.work(id).revision]))
        : undefined;
      return this.put<RecordMessage>('message', {
        id: randomUUID(),
        at: now(),
        kind: 'chat',
        role: 'assistant',
        ...fields,
        revisions,
        seq,
        text,
      });
    });
  }
  messageFor(requestId: string) {
    return this.get<RecordMessage>('message', hash([this.key, requestId]));
  }
  page(before = Number.MAX_SAFE_INTEGER, limit = 60, after = 0) {
    const rows = this.store.db
      .prepare(
        `SELECT data FROM records WHERE kind='personal-message' AND owner=?
      AND json_extract(data,'$.seq')<? AND json_extract(data,'$.seq')>? AND json_extract(data,'$.hidden') IS NOT 1
      ORDER BY json_extract(data,'$.seq') DESC LIMIT ?`,
      )
      .all(this.key, before, after, limit + 1) as { data: string }[];
    return {
      messages: rows
        .slice(0, limit)
        .map((r) => JSON.parse(r.data) as RecordMessage)
        .reverse(),
      hasEarlier: rows.length > limit,
    };
  }
  works() {
    return this.list<Work>('work');
  }
  overviewRows() {
    // Overview requests from the sidebar need no briefs or attachment lists.
    return this.store.db
      .prepare(
        `SELECT json_extract(data,'$.state') AS state,
      json_extract(data,'$.sessionId') AS sessionId FROM records
      WHERE kind='personal-work' AND owner=? AND json_extract(data,'$.state') NOT IN ('taken','stopped')
      ORDER BY rowid`,
      )
      .all(this.key) as { state: Work['state']; sessionId: string | null }[];
  }
  timelineWorks(refs: string[]) {
    const rows = this.store.db
      .prepare(
        `SELECT data FROM records WHERE kind='personal-work' AND owner=?
      AND (json_extract(data,'$.state') NOT IN ('taken','completed','reported','stopped')
        OR id IN (SELECT value FROM json_each(?))) ORDER BY rowid`,
      )
      .all(this.key, JSON.stringify(refs));
    return rows.map((row) => JSON.parse(String(row.data)) as Work);
  }
  watched() {
    // The idle timer must not load old instructions, results or file metadata.
    const rows = this.store.db
      .prepare(
        `SELECT data FROM records WHERE kind='personal-work' AND owner=?
      AND (json_extract(data,'$.state') IN ('running','queued','decision','stopping','assessing')
        OR (json_extract(data,'$.binding.goalId') IS NOT NULL
          AND json_extract(data,'$.state') IN ('blocked','paused')))`,
      )
      .all(this.key);
    return rows.map((r) => JSON.parse(String(r.data)) as Work);
  }
  hasPreparing() {
    return !!this.store.db
      .prepare(
        `SELECT 1 FROM records WHERE kind='personal-work' AND owner=?
      AND json_extract(data,'$.state')='preparing' LIMIT 1`,
      )
      .get(this.key);
  }
  bound(sessionId: string) {
    const row = this.store.db
      .prepare(
        `SELECT data FROM records WHERE kind='personal-work' AND owner=?
      AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.state') NOT IN ('taken','stopped')
      ORDER BY json_extract(data,'$.state') IN ('completed','reported'), rowid DESC LIMIT 1`,
      )
      .get(this.key, sessionId);
    return row ? (JSON.parse(String(row.data)) as Work) : undefined;
  }
  work(id: string) {
    return this.get<Work>('work', id) ?? reject(404, '找不到这项委托。');
  }
  update(w: Work, changes: Partial<Work>) {
    if (this.work(w.id).version !== w.version) reject(409, '委托已变化，请查看最新消息。');
    return this.put<Work>('work', { ...w, ...changes, version: w.version + 1, updatedAt: now() });
  }
}
export function setupIndex(store: Store) {
  store.db
    .exec(`CREATE UNIQUE INDEX IF NOT EXISTS personal_message_sequence_v1 ON records(owner,json_extract(data,'$.seq')) WHERE kind='personal-message';
    CREATE INDEX IF NOT EXISTS personal_work_state_v1 ON records(owner,json_extract(data,'$.state')) WHERE kind='personal-work';
    CREATE INDEX IF NOT EXISTS personal_work_session_v1 ON records(owner,json_extract(data,'$.sessionId')) WHERE kind='personal-work';
    CREATE INDEX IF NOT EXISTS personal_activity_time_v1 ON records(owner,json_extract(data,'$.at')) WHERE kind='personal-activity';`);
}
