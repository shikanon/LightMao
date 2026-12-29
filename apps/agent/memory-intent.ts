import { z } from 'zod';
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
const localPrefix =
  /^(?:仅限?|只限?)?(这次会话|本次会话|本次|这次|这一次|本轮|这一轮|当前轮次|本会话|当前会话|本分支|当前分支|这个分支|这里|this turn|this session|this branch)\s*[:：，,]?\s*/iu;
const stripDeclaration = (text: string) =>
  text.trim().replace(/^(?:请记住|项目记忆|Remember|更正|纠正|Correction)\s*[:：]\s*/iu, '');
const localSuffix =
  /(?:[（(，,]|\s)\s*(?:仅限?|只限?)?(本次会话|这次会话|本次|这次|本轮|本会话|当前会话|本分支|当前分支|这个分支|this turn|this session|this branch)(?:使用|有效|生效|适用|为准| only)?[）)]?[。.]?$/iu;
export function isLocalIntent(text: string) {
  const body = stripDeclaration(text);
  // “当前分支 = main” is a transient observation, not an override of a default.
  return (
    !/^当前分支(?:名)?(?:\s*=|$)/u.test(body) &&
    (localPrefix.test(body) ||
      localSuffix.test(body) ||
      /(?:仅限?|只限?)(?:这次|本次|本轮|本会话|本分支|当前会话|当前分支)/u.test(body))
  );
}

export function parseLocalIntent(text: string) {
  const line = stripDeclaration(text);
  if (
    line.length > 280 ||
    /[\r\n\u2028\u2029?？]|例如|举例|假设|如果|不确定|也许|示例|比如|引述|引用|据说/u.test(line)
  )
    return;
  if (!isLocalIntent(line)) return;
  const prefix = line.match(localPrefix);
  const suffix = line.match(localSuffix);
  if (!!prefix === !!suffix) return;
  const pair = (prefix ? line.slice(prefix[0].length) : line.slice(0, suffix!.index)).match(
    /^(.{1,60}?)\s*(?:=|：|:|临时改用|临时用|改用|只试用|只试|试用|使用)\s*(.+?)。?$/u,
  );
  if (
    !pair ||
    /[；;，。]|(?:不要|不能|不用|取消|作废|引述|除外|改回|但是|仅当|除非)/u.test(
      pair[1] + pair[2],
    ) ||
    !name.safeParse(pair[1]).success ||
    !value.safeParse(pair[2]).success
  )
    return;
  const scope = /会话|分支|这里|session|branch/iu.test((prefix ?? suffix)![1]) ? 'session' : 'turn';
  return { title: pair[1].trim(), text: pair[2].trim(), scope } as const;
}

export function resetsIntent(value?: string) {
  return !!value && /^(?:恢复默认|使用默认|reset)$/iu.test(value);
}

/** Standalone assignments change conversation state, never the shared workspace.
 * Do not suppress ordinary requests that include a task alongside a preference. */
export function sessionSettingOnly(prompt: string) {
  const item = parseLocalIntent(prompt);
  return (
    item?.scope === 'session' &&
    /[=：:]|(?:恢复默认|使用默认|reset)[。.]?$/iu.test(
      stripDeclaration(prompt).replace(localPrefix, ''),
    ) &&
    !/(?:请|写入|写到|生成|修改|编辑|删除|执行|创建|运行|保存到|更新文件)|\b(?:write|edit|generate|delete|run)\b/iu.test(
      item.title,
    ) &&
    !/[,;；。！？!?]|并|同时|然后|接着|随后|以及|再请|(?:请|再)?(?:写入|写到|生成|修改|编辑|更新|保存|删除|导出到|执行|创建|运行)|\b(?:write|edit|generate|delete|and|then|run)\b/iu.test(
      item.text,
    )
  );
}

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
      CASE WHEN length(json_extract(m.value,'$.text'))<=300 THEN json_extract(m.value,'$.text') END AS text
    FROM s CROSS JOIN json_each(s.messages) m
    WHERE m.key > s.boundary AND json_extract(m.value,'$.role')='user'
      AND json_extract(m.value,'$.origin') IS NULL AND coalesce(json_extract(m.value,'$.sample'),0)=0
      AND NOT EXISTS (SELECT 1 FROM records r WHERE r.kind='run' AND r.owner=s.owner
        AND r.id=json_extract(m.value,'$.runId') AND
        (json_extract(r.data,'$.taskOccurrenceId') IS NOT NULL OR json_extract(r.data,'$.taskId') IS NOT NULL))
    ORDER BY cast(m.key as integer) DESC`,
    )
    .iterate(owner, ctx.sessionId, project);
  const session = new Map<string, ReturnType<typeof parseLocalIntent>>();
  let turn: ReturnType<typeof parseLocalIntent>;
  let latest = true;
  for (const row of changes) {
    const current = latest;
    latest = false;
    if (typeof row.text !== 'string') continue;
    const item = parseLocalIntent(row.text);
    if (!item) continue;
    if (item.scope === 'turn') {
      if (current && (ctx.turnId ? ctx.turnId === row.id : ctx.prompt === row.text)) turn = item;
      continue;
    }
    const key = memoryRuleKey(item.title);
    if (!session.has(key)) session.set(key, item);
  }
  for (const item of [...session.values()].reverse()) {
    if (item && !resetsIntent(item.text)) put(item);
  }
  if (turn) {
    if (resetsIntent(turn.text)) {
      const key = memoryRuleKey(turn.title);
      active.delete(key);
      const prior = readProjectIntents(store, owner, project).entries.find(
        (item) => memoryRuleKey(item.title) === key,
      );
      if (prior) put({ ...prior, scope: 'project' });
    } else put(turn);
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
