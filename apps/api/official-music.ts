import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { parseBuffer } from 'music-metadata';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { AssetService } from './assets.ts';
import {
  musicFormats,
  soundKinds,
  trackKind,
  musicPath,
  musicFileName,
  type PublishedMusic,
  type MusicTrack,
  type MusicCatalog,
} from '../../packages/shared/music.ts';
import seed from './music/catalog.json' with { type: 'json' };

declare const __LIGHTMAO_MUSIC__: Record<string, string>;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const presets = (seed as MusicTrack[]).map((item) => ({
  ...item,
  published: true,
  preset: true,
  evidence: item.available
    ? 'LightMao · Sound 生成的' + (item.soundKind === 'sfx' ? '音效' : '器乐配乐')
    : '未附分发许可，仅展示参考资料',
}));
const slug = '/api/admin/official-music';
const revision = z.number().int().nonnegative();
const field = (n: number) => z.string().trim().min(1).max(n);
const upload = z
  .object({
    revision,
    title: field(80),
    artist: field(120),
    version: field(60),
    soundKind: z.enum(soundKinds).default('music'),
    vocal: z.enum(['器乐', '人声', '非音乐']),
    description: field(400).min(10),
    tags: z.array(field(20)).min(1).max(20),
    usage: field(200),
    evidence: field(300),
    confirmed: z.literal(true),
  })
  .strict();
const action = z.object({
  revision,
  id: field(64),
  action: z.enum(['publish', 'withdraw', 'remove']),
});
type Entry = PublishedMusic & { driver?: 'oss' | 'local' };
type Catalog = MusicCatalog<Entry>;
function fail(statusCode: number, message: string): never {
  throw Object.assign(Error(message), { statusCode });
}

export function registerMusic(
  app: FastifyInstance,
  store: Store,
  assets: AssetService,
  actor: (req: object) => { id: string },
  audit: (user: string, action: string, detail: string) => void,
) {
  const get = () => store.get<Catalog>('publication', 'music', 'system')!;
  const existing = get();
  if (!existing) store.put('publication', 'system', { id: 'music', revision: 1, items: presets });
  else {
    // Preserve administrative withdrawals and uploads on catalog upgrades.
    const additions = presets.filter(
      (p) => !existing.items.some((t) => t.id === p.id || t.sha256 === p.sha256),
    );
    if (additions.length || existing.items.some((t) => !t.soundKind)) {
      const items = [
        ...existing.items.map((t) => ({ ...t, soundKind: trackKind(t) })),
        ...additions,
      ];
      store.db.exec('BEGIN IMMEDIATE');
      try {
        const backfill = store.db.prepare(`UPDATE records SET data=json_set(data,'$.soundKind',?)
          WHERE kind='asset' AND json_extract(data,'$.sha256')=? AND json_extract(data,'$.soundKind') IS NULL`);
        for (const t of items)
          if (t.available && t.soundKind !== 'music') backfill.run(trackKind(t), t.sha256);
        store.put('publication', 'system', {
          id: 'music',
          revision: existing.revision + 1,
          items,
        });
        store.db.exec('COMMIT');
      } catch (error) {
        store.db.exec('ROLLBACK');
        throw error;
      }
    }
  }
  const storage = (item: Entry) => (item.driver === 'local' ? assets.local : assets.primary);
  const key = (item: Entry) =>
    item.preset ? 'official-music/v1/' + item.sha256 : 'official-music/uploads/' + item.id;
  const admin = ({ revision, items }: Catalog) => ({
    revision,
    items: items.map(({ driver, ...item }) => ({ ...item, soundKind: trackKind(item) })),
  });
  function commit(next: Catalog, who: string, operation: string, item: Entry) {
    store.db.exec('BEGIN IMMEDIATE');
    try {
      if (get().revision !== next.revision) fail(409, '曲库已更新，请刷新后重试');
      const saved = store.put('publication', 'system', {
        id: 'music',
        revision: next.revision + 1,
        items: next.items,
      });
      audit(who, 'music.' + operation, item.id + ' ' + item.title);
      store.db.exec('COMMIT');
      return admin(saved);
    } catch (e) {
      store.db.exec('ROLLBACK');
      throw e;
    }
  }
  function visible() {
    const { revision, items } = get();
    const tracks = items.filter((t) => t.published);
    const downloadable = new Set(tracks.filter((t) => t.available).map((t) => t.sha256));
    return {
      revision,
      items: tracks
        .filter((t) => t.available || !downloadable.has(t.sha256))
        .map(({ published, driver, evidence, preset, ...t }) => ({
          ...t,
          soundKind: trackKind(t),
        })),
    };
  }
  app.get<{ Querystring: { since?: string } }>(musicPath, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const data = visible();
    return String(data.revision) === req.query.since ? { revision: data.revision } : data;
  });
  async function load(id: string) {
    const item = get().items.find((t) => t.id === id && t.available && t.published);
    if (!item) return fail(404, '曲目未发布或仅供选曲参考');
    const local = async () =>
      typeof __LIGHTMAO_MUSIC__ === 'undefined'
        ? readFile(new URL('./music/' + item.id + '.mp3', import.meta.url))
        : Buffer.from(__LIGHTMAO_MUSIC__[item.id], 'base64');
    let bytes: Buffer;
    if (item.preset && assets.primary.driver === 'local') bytes = await local();
    else {
      if (item.driver && storage(item).driver !== item.driver) fail(503, '曲目存储暂不可用');
      try {
        bytes = await storage(item).get(key(item));
      } catch (e) {
        if (!item.preset) return fail(503, '音频读取失败，请稍后重试');
        app.log.warn({ track: item.id }, '官方配乐对象暂不可用，使用发布副本');
        bytes = await local();
      }
    }
    if (hash(bytes) !== item.sha256 || bytes.length !== item.size) fail(502, '音乐文件校验失败');
    if (!get().items.some((t) => t.id === id && t.published && t.sha256 === item.sha256))
      fail(404, '音乐已下架');
    return { item, bytes };
  }
  app.get<{ Params: { id: string } }>(musicPath + '/:id/audio', async (req, reply) => {
    const { item, bytes } = await load(req.params.id);
    return reply
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .type(musicFormats[item.format])
      .send(bytes);
  });
  app.post<{ Params: { id: string } }>(musicPath + '/:id/save', async (req) => {
    const { item, bytes } = await load(req.params.id);
    const user = actor(req).id;
    const saved = await assets.upload(
      user,
      musicFileName(item),
      musicFormats[item.format],
      bytes,
      undefined,
      undefined,
      { soundKind: trackKind(item), reuseExisting: true },
    );
    audit(user, 'music.save', item.id + ' ' + saved.id);
    return saved;
  });
  app.get(slug, async () => admin(get()));
  app.post(slug, async (req) => {
    const input = action.parse(req.body);
    const data = get();
    if (data.revision !== input.revision) fail(409, '曲库已更新，请刷新后重试');
    const item = data.items.find((t) => t.id === input.id);
    if (!item) return fail(404, '找不到此曲目');
    if (input.action === 'remove') {
      if (item.preset || item.published) fail(409, '仅可删除未发布的上传曲目');
      if (storage(item).driver !== item.driver) fail(503, '曲目存储暂不可用');
      data.items = data.items.filter((t) => t.id !== item.id);
    } else item.published = input.action === 'publish';
    const saved = commit(data, actor(req).id, input.action, item);
    if (input.action === 'remove')
      await storage(item)
        .remove(key(item))
        .catch(() => app.log.warn({ key: key(item) }, '音乐对象待清理'));
    return saved;
  });
  app.post(slug + '/upload', async (req) => {
    let meta: string | undefined, bytes: Buffer | undefined;
    let ext = '';
    for await (const part of req.parts()) {
      if (part.type === 'file' && part.fieldname === 'file') {
        ext = part.filename.split('.').at(-1)?.toLowerCase() || '';
        bytes = await part.toBuffer();
      } else if (
        part.type === 'field' &&
        part.fieldname === 'metadata' &&
        typeof part.value === 'string'
      )
        meta = part.value;
      else fail(400, '无效的上传字段');
    }
    if (!bytes?.length || !meta || !['mp3', 'wav', 'm4a'].includes(ext))
      return fail(400, '请提供音乐信息及 MP3、M4A 或 WAV 音频');
    let payload: unknown;
    try {
      payload = JSON.parse(meta);
    } catch {
      return fail(400, '音乐信息格式不正确');
    }
    const { revision, confirmed, ...info } = upload.parse(payload);
    const data = get();
    if (data.revision !== revision) fail(409, '曲库已更新，请刷新后重试');
    const sha256 = hash(bytes);
    if (data.items.some((t) => t.available && t.sha256 === sha256))
      fail(409, '音频已收录，请检查曲库或草稿');
    if (data.items.length >= 1000) fail(409, '曲库已满');
    const format = ext as MusicTrack['format'];
    const media = await parseBuffer(bytes, undefined, { duration: true, skipCovers: true }).catch(
      () => null,
    );
    const f = media?.format;
    if (
      !f?.duration ||
      !Number.isFinite(f.duration) ||
      f.duration < (info.soundKind === 'sfx' ? 0.01 : 1) ||
      !f.sampleRate ||
      !f.numberOfChannels ||
      !(format === 'mp3'
        ? f.codec === 'MPEG 1 Layer 3' || f.codec === 'MPEG 2 Layer 3'
        : format === 'wav'
          ? f.container === 'WAVE'
          : bytes.toString('ascii', 4, 8) === 'ftyp' && !f.trackInfo?.some((t) => t.video))
    )
      return fail(400, '无法识别音频，或文件内容与格式不一致');
    const item: Entry = {
      ...info,
      vocal: info.soundKind === 'sfx' ? '非音乐' : info.vocal,
      id: randomUUID(),
      sha256,
      format,
      size: bytes.length,
      seconds: Math.round(f.duration * 100) / 100,
      driver: assets.primary.driver,
      published: false,
      available: true,
    };
    await assets.primary.put(key(item), bytes, musicFormats[format]);
    try {
      data.items.unshift(item);
      return commit(data, actor(req).id, 'upload', item);
    } catch (e) {
      await assets.primary
        .remove(key(item))
        .catch(() => app.log.warn({ key: key(item) }, '音乐草稿待清理'));
      throw e;
    }
  });
}
