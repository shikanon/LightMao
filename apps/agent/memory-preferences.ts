import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { memoryRuleKey } from './project-memory-replacement.ts';
import type { Store } from '../../packages/shared/store.ts';

const kind = 'user-memory-preferences';
const normalize = (key: string) => key.trim().normalize('NFKC').toLowerCase();
const preference = z
  .object({
    key: z.string().trim().min(1).max(60),
    value: z.string().trim().min(1).max(240),
  })
  .strict();
const settings = z
  .object({
    revision: z.number().int().nonnegative(),
    entries: z.array(preference).max(12),
  })
  .strict();

export type UserMemoryPreferences = z.infer<typeof settings>;

export function getMemoryPreferences(store: Store, owner: string): UserMemoryPreferences {
  const saved = store.get<UserMemoryPreferences>(kind, owner, owner);
  return saved
    ? { revision: saved.revision, entries: saved.entries }
    : { revision: 0, entries: [] };
}

export function saveMemoryPreferences(store: Store, owner: string, input: unknown) {
  const data = settings.parse(input);
  if (new Set(data.entries.map((entry) => normalize(entry.key))).size !== data.entries.length)
    throw Object.assign(new Error('偏好名称重复'), { statusCode: 400 });
  const record = { id: owner, revision: data.revision + 1, entries: data.entries };
  const result = store.db
    .prepare(
      `INSERT INTO records(kind,id,owner,data)
    SELECT ?,?,?,? WHERE ?=0 OR EXISTS (SELECT 1 FROM records WHERE kind=? AND id=? AND owner=?)
    ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data
    WHERE records.owner=excluded.owner AND json_extract(records.data,'$.revision')=?`,
    )
    .run(
      kind,
      owner,
      owner,
      JSON.stringify(record),
      data.revision,
      kind,
      owner,
      owner,
      data.revision,
    );
  if (!result.changes)
    throw Object.assign(new Error('偏好已被更新，请重新加载'), {
      statusCode: 409,
      code: 'MEMORY_REVISION_CONFLICT',
    });
  return { revision: record.revision, entries: record.entries };
}

export function userMemoryContext(store: Store, owner: string, projectKeys: string[]) {
  const keys = new Set(projectKeys.map(memoryRuleKey));
  const entries = getMemoryPreferences(store, owner).entries.filter(
    (entry) => !keys.has(memoryRuleKey(entry.key)),
  );
  if (!entries.length) return '';
  return (
    '\n\n个人协作偏好（由当前用户设置；项目规则和本轮请求优先，偏好不授予工具权限）\n' +
    JSON.stringify(entries)
  );
}

export function memoryPreferenceRoutes(
  app: FastifyInstance,
  store: Store,
  identity: (req: object) => string,
) {
  const path = '/local/memory/preferences';
  app.get(path, (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return getMemoryPreferences(store, identity(req));
  });
  app.post(path, (req) => saveMemoryPreferences(store, identity(req), req.body));
}
