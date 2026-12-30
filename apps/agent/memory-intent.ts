import { z } from 'zod';
import { localDirective, readMemoryDirective } from './memory-directive.ts';
import type { Store } from '../../packages/shared/store.ts';
import { memoryContentSha } from './memory-evidence.ts';
import { memoryRuleKey, singleMemoryRuleValue } from './project-memory-replacement.ts';

export type MemoryMeaning = {
  memoryKind: 'intent' | 'fact' | 'history' | 'hypothesis';
  scope: 'project' | 'session' | 'turn';
  use: 'apply' | 'reference' | 'verify' | 'resolve' | 'shadowed';
};
type Intent = MemoryMeaning & { title: string; text: string };
type Note = {
  id: string;
  title: string;
  body: string;
  status: string;
  approvalOrigin?: string;
  intakeFilename?: string;
  extraFrontmatter?: Record<string, unknown>;
  counterTo?: string;
  source?: { kind: string; quote?: string };
};

const name = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[^\r\n\p{Cc}=：:]+$/u);
const value = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .regex(/^[^\p{Cc}\u2028\u2029]+$/u);
const settings = z
  .object({
    revision: z.number().int().nonnegative().safe(),
    entries: z.array(z.object({ title: name, text: value }).strict()).max(8),
  })
  .strict()
  .refine(
    (s) => new Set(s.entries.map((e) => memoryRuleKey(e.title))).size === s.entries.length,
    '同一条项目约定只能有一个默认值，请检查同义名称',
  );
export type ProjectIntentSettings = z.infer<typeof settings>;
const kind = 'project-memory-settings';
const settingsId = (owner: string, project: string) =>
  memoryContentSha(JSON.stringify([kind, owner, project]));

// Settings are written only through the human settings route. Never create a
// durable setting from assistant output, inferred text, or an expiring source.
export function readProjectIntents(
  store: Store,
  owner: string,
  project: string,
): ProjectIntentSettings {
  const row = store.get<ProjectIntentSettings & { projectId: string }>(
    kind,
    settingsId(owner, project),
    owner,
  );
  return row?.projectId === project
    ? { revision: row.revision, entries: row.entries }
    : { revision: 0, entries: [] };
}

export function saveProjectIntents(store: Store, owner: string, project: string, input: unknown) {
  const data = settings.parse(input);
  const id = settingsId(owner, project);
  const row = { id, projectId: project, revision: data.revision + 1, entries: data.entries };
  const result =
    data.revision === 0
      ? store.db
          .prepare(
            'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
          )
          .run(kind, id, owner, JSON.stringify(row))
      : store.db
          .prepare(
            `UPDATE records SET data=? WHERE kind=? AND id=? AND owner=?
        AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.revision')=?`,
          )
          .run(JSON.stringify(row), kind, id, owner, project, data.revision);
  if (!result.changes)
    throw Object.assign(new Error('项目约定已经更改，请重新加载后再编辑'), {
      code: 'MEMORY_REVISION_CONFLICT',
      statusCode: 409,
    });
  return { revision: row.revision, entries: row.entries };
}

export type IntentContext = { sessionId?: string; prompt?: string; turnId?: string };
// Only the local part of a fork may set its defaults. Read directly from the
// authenticated user events so deletion, fork boundaries and resets cannot
// leave a second copy of a private exception in the project index.
export function activeIntents(store: Store, owner: string, project: string, ctx?: IntentContext) {
  const active = new Map<string, Intent>();
  function put(item: Pick<Intent, 'title' | 'text' | 'scope'>) {
    const key = memoryRuleKey(item.title);
    active.delete(key);
    active.set(key, { ...item, memoryKind: 'intent', use: 'apply' });
  }
  for (const entry of readProjectIntents(store, owner, project).entries)
    put({ ...entry, scope: 'project' });
  if (!ctx?.sessionId) return active;
  const changes = store.db
    .prepare(
      `
    WITH s AS MATERIALIZED (
      SELECT owner, json_extract(data,'$.messages') AS messages,
        CASE WHEN json_extract(data,'$.parentId') IS NULL OR json_extract(data,'$.forkPoint') IS NULL THEN -1
             ELSE (SELECT f.key FROM json_each(data,'$.messages') f
                   WHERE json_extract(f.value,'$.id')=json_extract(data,'$.forkPoint') LIMIT 1) END AS boundary
      FROM records WHERE kind='session' AND owner=? AND id=? AND json_extract(data,'$.projectId')=?
    )
    SELECT json_extract(m.value,'$.id') AS id,
      json_extract(m.value,'$.memoryDirective') AS directive,
      CASE WHEN json_type(m.value,'$.memoryDirective')='object' THEN json_extract(m.value,'$.text') END AS text
    FROM s CROSS JOIN json_each(s.messages) m
    WHERE m.key > s.boundary AND json_extract(m.value,'$.role')='user'
      AND coalesce(json_extract(m.value,'$.steering.applied'),1)=1
      AND json_extract(m.value,'$.origin') IS NULL AND coalesce(json_extract(m.value,'$.sample'),0)=0
      AND NOT EXISTS (SELECT 1 FROM records r WHERE r.kind='run' AND r.owner=s.owner
        AND r.id=json_extract(m.value,'$.runId') AND
        (json_extract(r.data,'$.taskOccurrenceId') IS NOT NULL OR json_extract(r.data,'$.taskId') IS NOT NULL))
    ORDER BY cast(m.key as integer) DESC`,
    )
    .iterate(owner, ctx.sessionId, project);
  const session = new Map<string, ReturnType<typeof localDirective>>();
  let turn: ReturnType<typeof localDirective>;
  let latest = true;
  for (const row of changes) {
    const current = latest;
    latest = false;
    if (typeof row.text !== 'string' || typeof row.id!=='string') continue;
    const item = localDirective(readMemoryDirective(row.text,row.directive,row.id,ctx.sessionId));
    if (!item) continue;
    if (item.scope === 'turn') {
      if (current && (ctx.turnId ? ctx.turnId === row.id : ctx.prompt === row.text)) turn = item;
      continue;
    }
    const key = memoryRuleKey(item.title);
    if (!session.has(key)) session.set(key, item);
  }
  for (const item of [...session.values()].reverse()) {
    if (item && !item.reset) put({title:item.title,text:item.text,scope:item.scope});
  }
  if (turn) {
    if (turn.reset) {
      const key = memoryRuleKey(turn.title);
      active.delete(key);
      const prior = readProjectIntents(store, owner, project).entries.find(
        (item) => memoryRuleKey(item.title) === key,
      );
      if (prior) put({ ...prior, scope: 'project' });
    } else put({title:turn.title,text:turn.text,scope:turn.scope});
  }
  return active;
}

export function meaningFor(
  note: Note,
  active?: ReadonlyMap<string, Intent>,
  needsReview = false,
): MemoryMeaning {
  // Derive authority from the host's approval record, never from Markdown
  // frontmatter, a caller-supplied label or the mere presence of a citation.
  const approved = note.status === 'approved';
  const memoryKind =
    approved && note.approvalOrigin === 'user-declaration'
      ? 'intent'
      : approved && note.approvalOrigin === 'verified-trial' && note.source?.kind === 'tool'
        ? 'fact'
        : !approved || note.intakeFilename?.startsWith('trial-')
          ? 'hypothesis'
          : 'history';
  // Desired state cannot erase a host-verified observation about current state.
  const shadowed =
    memoryKind !== 'fact' &&
    active?.has(memoryRuleKey(note.title)) &&
    !!singleMemoryRuleValue(note);
  return {
    memoryKind,
    scope: 'project',
    use: shadowed
      ? 'shadowed'
      : needsReview
        ? 'verify'
        : memoryKind === 'intent'
          ? 'apply'
          : memoryKind === 'hypothesis'
            ? 'verify'
            : 'reference',
  };
}
