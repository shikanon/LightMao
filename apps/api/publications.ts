import { nextDesktopRelease, watchDesktopReleases } from './desktop-release-feed.ts';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import { boards } from '../../packages/shared/official-resources.ts';
import {
  formats,
  maxResourceBytes,
  stableVersion,
  targets,
  validReleaseUrl,
  type Catalog,
  type Releases,
} from '../../packages/shared/publications.ts';

const revision = z.number().int().nonnegative();
const resource = z
  .object({
    board: z.enum(Object.keys(boards) as [keyof typeof boards, ...(keyof typeof boards)[]]),
    title: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[^<>:"/\\|?*\x00-\x1f]+$/, '标题不能包含文件名保留字符')
      .refine((s) => !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(s), '请更换标题'),
    intro: z.string().trim().max(160),
    format: z.enum(formats),
    content: z
      .string()
      .min(1)
      .refine(
        (s) => !!s.trim() && !s.includes('\0') && Buffer.byteLength(s) <= maxResourceBytes,
        '请选择非空的 UTF-8 文本文件，最大 128 KB',
      ),
  })
  .strict();
const change = z.discriminatedUnion('action', [
  z.object({ revision, action: z.literal('upload'), resource }),
  z.object({ revision, action: z.enum(['publish', 'withdraw', 'remove']), id: z.string().max(64) }),
]);
const target = z.enum(Object.keys(targets) as [keyof typeof targets, ...(keyof typeof targets)[]]);
const update = z.discriminatedUnion('action', [
  z.object({
    revision,
    target,
    action: z.literal('publish'),
    version: z.string().regex(stableVersion),
    url: z.string().trim().max(512),
    notes: z.string().trim().max(500),
  }),
  z.object({ revision, target, action: z.literal('withdraw') }),
]);
function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}

export function registerPublications(
  app: FastifyInstance,
  store: Store,
  actor: (req: object) => { id: string },
  audit: (userId: string, action: string, detail: string) => void,
  automatic = false,
) {
  const catalog = () => store.get<Catalog>('publication', 'resources', 'system')!;
  const releases = () => store.get<Releases>('publication', 'releases', 'system')!;
  // Legacy samples used fixed slugs. Admin uploads have UUIDs and must survive this migration.
  const previous = catalog();
  const samples = new Set([
    'writing',
    'minutes',
    'tide',
    'canvas',
    'sales',
    'debounce',
    'compare',
    'weekly',
    'type',
    'data-review',
    'format',
    'schedules',
    'ideas',
    'roadmap',
    'spacing',
    'metrics',
    'group',
    'library',
  ]);
  if (!previous || previous.items.some((t) => samples.has(t.id))) {
    store.put('publication', 'system', {
      id: 'resources',
      revision: (previous?.revision ?? 0) + 1,
      items: previous?.items.filter((t) => !samples.has(t.id)) ?? [],
    });
  }
  if (!releases()) store.put('publication', 'system', { id: 'releases', revision: 0, items: [] });

  function commit(
    id: 'resources' | 'releases',
    data: Catalog | Releases,
    expected: number,
    userId: string,
    action: string,
    detail: string,
  ) {
    store.db.exec('BEGIN IMMEDIATE');
    try {
      const current = store.get<{ revision: number }>('publication', id, 'system');
      if (expected !== current?.revision) fail(409, '其他管理员已修改内容，请刷新后重试');
      const next = { ...data, id, revision: expected + 1 };
      store.put('publication', 'system', next);
      audit(userId, id + '.' + action, detail);
      store.db.exec('COMMIT');
      return next;
    } catch (e) {
      store.db.exec('ROLLBACK');
      throw e;
    }
  }

  if (automatic) {
    const stop = watchDesktopReleases((raw) => {
      const next = nextDesktopRelease(releases(), raw);
      if (next) commit('releases', next, next.revision, 'system', 'automatic', next.lastAutomaticVersion!);
    });
    app.addHook('onClose', async () => stop());
  }

  app.get<{ Querystring: { since?: string } }>('/api/official-resources', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { items, revision } = catalog();
    if (req.query.since === String(revision)) return { revision };
    return { revision, items: items.filter((item) => item.published) };
  });
  app.get('/api/desktop-releases', async (_, reply) => {
    reply.header('Cache-Control', 'no-store');
    return releases();
  });
  app.get('/api/admin/official-resources', async () => catalog());
  app.post('/api/admin/official-resources', async (req) => {
    const input = change.parse(req.body);
    const data = catalog();
    let title: string;
    if (input.action === 'upload') {
      const item = input.resource;
      if (item.format === 'json') {
        try {
          JSON.parse(item.content);
        } catch {
          fail(400, 'JSON 文件格式错误');
        }
      }
      if (data.items.some((t) => t.title === item.title && t.format === item.format))
        fail(409, '同名文件已存在，请更换标题');
      data.items.unshift({ ...item, id: randomUUID(), published: false });
      if (data.items.length > 200 || Buffer.byteLength(JSON.stringify(data)) > 2 * 1024 * 1024)
        fail(400, '资源库已达到容量上限，请先清理下架的文件');
      title = item.title;
    } else {
      const item = data.items.find((t) => t.id === input.id);
      if (!item) fail(404, '没有找到资源');
      title = item.title;
      if (input.action === 'remove') {
        if (item.published) fail(409, '请先下架再删除');
        data.items = data.items.filter((t) => t.id !== item.id);
      } else item.published = input.action === 'publish';
    }
    return commit('resources', data, input.revision, actor(req).id, input.action, title);
  });
  app.post('/api/admin/desktop-releases', async (req) => {
    const { revision, action, ...input } = update.parse(req.body);
    const data = releases();
    data.items = data.items.filter((r) => r.target !== input.target);
    if ('version' in input) {
      if (!validReleaseUrl(input.url, input.version))
        fail(400, '请使用对应版本的 LightMao GitHub 正式发布页或安装包地址');
      data.items.push(input);
    }
    return commit(
      'releases',
      data,
      revision,
      actor(req).id,
      action,
      input.target + ('version' in input ? ' ' + input.version : ''),
    );
  });
}
