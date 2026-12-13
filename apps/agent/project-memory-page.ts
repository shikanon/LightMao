import { createHash } from 'node:crypto';
import { TOOL_CONTEXT_LIMITS } from './tool-context.ts';
import { memoryMatchWindow, PROJECT_MEMORY_RECALL_LIMIT } from './project-memory-search.ts';

export type MemoryCursor = { offset?: number; version?: string; metadata?: boolean };
export type MemoryHit = Partial<import('./memory-intent.ts').MemoryMeaning> & {
  expiresAt?: string;
  incompleteConditions?: boolean;
  dependencyChanged?: boolean;
  id: string;
  revision?: number;
  status?: string;
  auditStatus?: string;
  topic?: string;
  title?: string;
  category?: string;
  codePaths?: string[];
  text?: string;
  claim?: string;
  appliesWhen?: string;
  verifyWith?: string;
  withdrawWhen?: string;
  requiresReview?: boolean;
  reviewObservations?: unknown[];
  rankingFeedback?: unknown;
  feedback?: unknown;
  conflicts?: { id: string }[];
  counterTo?: string;
  evidenceValid?: boolean;
  source?: { kind?: string; ref?: string } | object;
};
export type MemoryBucket = 'memories' | 'provisional' | 'trials';
export type MemoryRow = { bucket: MemoryBucket; note: MemoryHit };
export function memoryVersion(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
}
const encode = (data: object) =>
  JSON.stringify({ dataOnly: true, grantsPermissions: false, ...data });
const clip = (s: string | undefined, n: number) =>
  s &&
  Array.from(s.slice(0, n * 2))
    .slice(0, n)
    .join('');
function warning(note: MemoryHit) {
  return (
    [
      note.dependencyChanged && '依赖已变化或暂未核验，仅供查历史，以当前文件为准',
      note.incompleteConditions && '条件冲突或过长，回读来源核对',
      note.use === 'resolve' && '同项取值冲突，需核对',
      note.auditStatus === 'pending' && '工作稿待审，本页为上次批准版',
      note.evidenceValid === false && '来源不可核验',
      (note.rankingFeedback || note.feedback) && '有反例',
      note.reviewObservations?.length && '有待复核观察',
      note.conflicts?.length && '与已确认规则可能冲突',
      note.requiresReview && '待人工复核，不能视为已确认结论',
    ]
      .filter(Boolean)
      .join('，') || undefined
  );
}
function header(note: MemoryHit) {
  return {
    id: note.id,
    memoryKind: note.memoryKind, scope: note.scope, use: note.use, expiresAt: note.expiresAt,
    revision: note.revision,
    status: note.status,
    auditStatus: note.auditStatus,
    requiresReview: note.requiresReview,
    caution: warning(note),
    category: clip(note.category, 30),
    ...(note.claim !== undefined
      ? { title: clip(note.title, 60) }
      : { topic: clip(note.topic ?? note.title, 60) }),
    ...(note.codePaths?.length
      ? { codePaths: note.codePaths.slice(0, 2).map((s) => clip(s, 80)) }
      : {}),
    counterTo: clip(note.counterTo, 64),
    conflicts: note.conflicts?.slice(0, 5).map((x) => ({ id: x.id })),
  };
}
export function memoryPage(data: object, ids: string[] = [], complete = false) {
  const text = encode(data);
  if (text.length > TOOL_CONTEXT_LIMITS.page) throw new Error('项目记忆页超出工具直通上限');
  return { text, ids, complete };
}
export const staleMemoryPage = () =>
  memoryPage({
    memories: [],
    restart: true,
    message:
      '记忆或查询已更改，请从首页重新读取，续页须原样携带 version 和 nextOffset 对应的 offset。',
  });

/** The limit includes JSON escaping, control characters, warnings and cursor. */
export function detailMemoryPage(row: MemoryRow, cursor: MemoryCursor) {
  const { note, bucket } = row;
  const { text, claim, ...metadata } = note;
  const offset = cursor.offset ?? 0;
  const version = memoryVersion([bucket, note]);
  if ((cursor.version || offset) && version !== cursor.version) return staleMemoryPage();
  const wrap = (value: object) =>
    bucket === 'memories' ? { memories: value } : { memories: [], [bucket]: [value] };
  const full = { version, nextOffset: null, ...wrap({ ...header(note), ...note }) };
  if (!cursor.metadata && !offset && encode(full).length <= TOOL_CONTEXT_LIMITS.page)
    return memoryPage(full, [note.id], true);
  const value = cursor.metadata ? JSON.stringify(metadata) : (text ?? claim ?? '');
  const field = cursor.metadata ? 'metadataJSON' : text === undefined ? 'claim' : 'text';
  const midPair = (n: number) =>
    /[\uD800-\uDBFF]/u.test(value[n - 1] ?? '') && /[\uDC00-\uDFFF]/u.test(value[n] ?? '');
  if ((offset > 0 && offset >= value.length) || midPair(offset)) return staleMemoryPage();
  const src = note.source as { kind?: string; ref?: string } | undefined;
  let preview: object = {
    ...header(note),
    source: src && { kind: src.kind, ref: clip(src.ref, 100) },
    appliesWhen: clip(note.appliesWhen, 160),
    withdrawWhen: clip(note.withdrawWhen, 160),
  };
  const page = (end: number) => ({
    version,
    offset,
    totalChars: value.length,
    nextOffset: end < value.length ? end : null,
    metadata: !!cursor.metadata,
    hint: '续页沿用 id、version、metadata 并传 offset=nextOffset。metadata=true 可分段读完整来源及其余字段。',
    ...wrap({
      ...preview,
      [field]: value.slice(offset, end),
    }),
  });
  // A UTF-16 unit may cost six JSON characters. Leave room to advance the
  // cursor even when every optional field needs escaping.
  if (encode(page(offset)).length > TOOL_CONTEXT_LIMITS.page - 128) {
    preview = {
      id: note.id,
      memoryKind: note.memoryKind, scope: note.scope, use: note.use, expiresAt: note.expiresAt,
      revision: note.revision,
      status: note.status,
      auditStatus: note.auditStatus,
      requiresReview: note.requiresReview,
      caution: warning(note),
    };
  }
  let low = offset,
    high = Math.min(offset + TOOL_CONTEXT_LIMITS.page, value.length);
  while (low < high) {
    const end = Math.ceil((low + high) / 2);
    if (encode(page(end)).length <= TOOL_CONTEXT_LIMITS.page) low = end;
    else high = end - 1;
  }
  if (midPair(low)) low--;
  return memoryPage(page(low), [note.id], !cursor.metadata && !offset && low === value.length);
}

export function searchMemoryPage(
  rows: MemoryRow[],
  query: string,
  cursor: MemoryCursor,
  version: string,
  total: number,
  context: object = {},
) {
  const offset = cursor.offset ?? 0;
  if (((cursor.version || offset) && version !== cursor.version) || (offset && offset >= total))
    return staleMemoryPage();
  const groups: Partial<Record<MemoryBucket, object[]>> = { memories: [] };
  const ids: string[] = [];
  const page = () => ({
    version,
    offset,
    total,
    nextOffset: offset + ids.length < total ? offset + ids.length : null,
    hint: '按 id 读原文，续查请传相同 query、version 和 offset=nextOffset。',
    ...(!offset && context),
    ...groups,
  });
  for (const { bucket, note } of rows.slice(0, PROJECT_MEMORY_RECALL_LIMIT)) {
    const text = note.text ?? note.claim ?? '';
    const { text: excerpt, ...matches } = memoryMatchWindow(text, query, 145);
    const field = bucket === 'trials' ? 'claim' : 'text';
    const preview = {
      ...header(note),
      ...matches,
      [field]: excerpt,
      appliesWhen: clip(note.appliesWhen, 160),
      verifyWith: clip(note.verifyWith, 80),
      withdrawWhen: clip(note.withdrawWhen, 160),
    };
    (groups[bucket] ??= []).push(preview);
    ids.push(note.id);
    if (encode(page()).length > TOOL_CONTEXT_LIMITS.page) {
      // Even pathological escaped metadata must leave a usable cursor.
      if (ids.length === 1) {
        groups[bucket]![0] = {
          id: note.id,
          memoryKind: note.memoryKind, scope: note.scope, use: note.use, expiresAt: note.expiresAt,
          revision: note.revision,
          status: note.status,
          caution: warning(note),
          requiresReview: note.requiresReview,
          [field]: clip(excerpt, 80),
          partial: true,
        };
        break;
      }
      ids.pop();
      groups[bucket]!.pop();
      if (!groups[bucket]!.length) delete groups[bucket];
      break;
    }
  }
  return memoryPage(page(), ids);
}
