// node --env-file=.env --import tsx scripts/publish-music.mts
// Private, content-addressed storage. Never read user files or fetch external tracks.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { OssObjectStorage } from '../apps/api/object-storage.ts';
import { musicFormats, type MusicTrack } from '../packages/shared/music.ts';

const env = process.env;
if (env.LIGHTMAO_STORAGE !== 'oss') throw Error('需要配置 LightMao OSS');
const storage = new OssObjectStorage({
  region: env.OSS_REGION!,
  bucket: env.OSS_BUCKET!,
  accessKeyId: env.OSS_ACCESS_KEY_ID!,
  accessKeySecret: env.OSS_ACCESS_KEY_SECRET!,
  prefix: env.OSS_PREFIX,
});
const root = new URL('../apps/api/music/', import.meta.url);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function publish(key: string, bytes: Buffer, mime: string) {
  const read = async () =>
    storage.get(key).catch((e) => {
      if (e.code !== 'NoSuchKey') throw e;
      return null;
    });
  const existing = await read();
  if (!existing) await storage.put(key, bytes, mime);
  if (!(existing ?? (await read()))?.equals(bytes)) throw Error('回读校验失败');
  console.log(
    JSON.stringify({
      key,
      bytes: bytes.length,
      sha256: digest(bytes),
      status: existing ? 'verified' : 'uploaded_verified',
    }),
  );
}
async function run() {
  const manifest = await readFile(new URL('catalog.json', root));
  const items: MusicTrack[] = JSON.parse(manifest.toString());
  for (const t of items) {
    if (!t.available) continue;
    if (
      !/^[a-z0-9-]+$/.test(t.id) ||
      t.format !== 'mp3' ||
      !t.usage ||
      !t.description ||
      t.artist !== 'LightMao'
    )
      throw Error('首发音频信息有误');
    const bytes = await readFile(new URL(t.id + '.mp3', root));
    if (t.sha256 !== digest(bytes) || t.size !== bytes.length) throw Error('曲目摘要不一致');
    await publish('official-music/v1/' + t.sha256, bytes, musicFormats[t.format]);
  }
  await publish('official-music/catalog/' + digest(manifest), manifest, 'application/json');
}
run().catch((e) => {
  console.error(
    '发布失败，请核对存储配置和已完成回执',
    e.status,
    e.code || (e instanceof Error && e.message.slice(0, 40)),
  );
  process.exitCode = 1;
});
