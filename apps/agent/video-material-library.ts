import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  lstat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { videoResponse } from './video-material-http.ts';
import { probeVideoMaterial } from './video-material-clips.ts';
import { videoProvenanceUrl, type VideoLead } from './video-material-page.ts';
import { captureMediaFile } from './media-runtime.ts';
import { resolveFileTarget } from './full-disk-files.ts';
import type { IsolatedExecutor } from './isolation.ts';

export const videoDigest = (data: string | Buffer) =>
  createHash('sha256').update(data).digest('hex');
const maxDownload = 1024 * 1024 * 1024;
export async function downloadVideo(lead: VideoLead, path: string, abort: AbortSignal) {
  if (!lead.mediaUrl) throw Error('当前仅有网页线索，请先按 pageUrl 查找实际视频文件。');
  const signal = AbortSignal.any([abort, AbortSignal.timeout(240_000)]);
  const { response } = await videoResponse(
    lead.mediaUrl,
    signal,
    lead.provider === 'bilibili' ? { Referer: 'https://www.bilibili.com/' } : {},
  );
  const digest = createHash('sha256');
  let bytes = 0;
  const length = Number(response.headers['content-length']);
  try {
    if (
      /^text\/|^application\/(?:json|xml|.*mpegurl)/i.test(response.headers['content-type'] || '')
    )
      throw Error('返回了网页、清单或错误信息，请改用可下载的视频文件。');
    if (length > maxDownload) throw Error('原片超过单次 1 GiB 下载预算，请选较低分辨率。');
    await pipeline(
      response,
      async function* (stream) {
        for await (const chunk of stream) {
          bytes += chunk.length;
          if (bytes > maxDownload) throw Error('原片超过单次 1 GiB 下载预算。');
          digest.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(path, { flags: 'wx', mode: 0o600 }),
      { signal },
    );
    if (!bytes || (Number.isFinite(length) && length !== bytes))
      throw Error('原片不完整，请更换来源或稍后重试。');
    return { bytes, sha256: digest.digest('hex') };
  } finally {
    response.destroy();
  }
}

export const videoSourceId = z.string().regex(/^[0-9a-f]{64}$/);
// Only prune inactive private cache folders, never the source or exported project files.
export async function pruneVideoMaterialCache(root: string, now = Date.now()) {
  const cutoff = now - 7 * 24 * 60 * 60 * 1000;
  if (!(await lstat(root).catch(() => undefined))?.isDirectory()) return;
  for (const dir of await readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || !videoSourceId.safeParse(dir.name).success) continue;
    const folder = join(root, dir.name);
    const stat = await lstat(folder).catch(() => undefined);
    if (stat?.isDirectory() && stat.mtimeMs < cutoff)
      await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}
const recordSchema = z.object({
  sourceId: videoSourceId,
  sha256: videoSourceId,
  bytes: z.number().int().positive(),
  obtainedAt: z.string(),
  source: z.object({
    width: z.number().positive(),
    height: z.number().positive(),
    durationSeconds: z.number().positive(),
    hasAudio: z.boolean(),
  }),
  title: z.string(),
  provider: z.string(),
  pageUrl: z.string().optional(),
  author: z.string().optional(),
  license: z.string().optional(),
  licenseUrl: z.string().optional(),
  rights: z.literal('unverified'),
});
type Source = z.infer<typeof recordSchema>;
function sourceKey(r: Omit<Source, 'sourceId' | 'obtainedAt'>) {
  return videoDigest(
    JSON.stringify([
      r.sha256,
      r.bytes,
      r.provider,
      r.pageUrl,
      r.title,
      r.author,
      r.license,
      r.licenseUrl,
      r.source.width,
      r.source.height,
      r.source.durationSeconds,
      r.source.hasAudio,
    ]),
  );
}
export type MaterialScope = {
  root: string;
  cacheDir: string;
  executor: IsolatedExecutor;
  fullAccess: boolean;
};
async function cached(dir: string, id: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const folder = join(dir, videoSourceId.parse(id));
  const file = join(folder, 'content');
  const receipt = join(folder, 'receipt.json');
  if (!(await lstat(folder)).isDirectory() || !(await lstat(receipt)).isFile())
    throw Error('原片缓存目录或来源记录已变化。');
  const record = recordSchema.parse(JSON.parse(await readFile(receipt, 'utf8')));
  const stat = await lstat(file);
  if (
    record.sourceId !== id ||
    sourceKey(record) !== id ||
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.size !== record.bytes
  )
    throw Error('原片缓存已变化，需重新取得。');
  const sha = createHash('sha256');
  for await (const part of createReadStream(file, { signal })) sha.update(part);
  if (sha.digest('hex') !== record.sha256) throw Error('原片校验失败，未读入。请重新获取。');
  const now = new Date();
  await utimes(dir, now, now).catch(() => {});
  return { record, file };
}

export async function loadVideoSource(dir: string, id: string, signal: AbortSignal) {
  try {
    return await cached(dir, id, signal);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
      throw Error('该原片不在本会话的缓存中，请重新调用 prepare_video_source。');
    throw e;
  }
}

// All transient downloads and previews stay under the local session cache. Only
// an explicit export can enter the project via its normal file worker.
export async function prepareVideoSource(
  scope: MaterialScope,
  origin: { lead: VideoLead } | { localPath: string },
  ffmpegPath: string,
  signal: AbortSignal,
  validate: () => Promise<void>,
  download = downloadVideo,
) {
  signal.throwIfAborted();
  const { cacheDir } = scope;
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const tmp = await mkdtemp(join(cacheDir, 'stage-'));
  const stage = join(tmp, 'source');
  try {
    let identity: { sha256: string; bytes: number };
    let meta: Pick<Source, 'provider' | 'pageUrl' | 'title' | 'author' | 'license' | 'licenseUrl'>;
    if ('lead' in origin) {
      const { lead } = origin;
      meta = {
        title: lead.title,
        provider: lead.provider,
        pageUrl: videoProvenanceUrl(lead.pageUrl),
        author: lead.author,
        license: lead.license,
        licenseUrl: lead.licenseUrl && videoProvenanceUrl(lead.licenseUrl),
      };
      await mkdir(stage, { mode: 0o700 });
      identity = await download(lead, join(stage, 'content'), signal);
    } else {
      const target = scope.fullAccess
        ? await resolveFileTarget(scope.root, 'read_file', origin.localPath)
        : undefined;
      const root = typeof target === 'object' ? target.root : scope.root;
      const path = typeof target === 'object' ? target.path : (target ?? origin.localPath);
      if (!/\.(?:mp4|m4v|mov|webm|mkv|ogv|ogg|avi|flv|ts)$/i.test(path))
        throw Error('请选择本地视频文件。');
      identity = await captureMediaFile(scope.executor, root, path, stage, signal);
      meta = { title: origin.localPath, provider: 'local' };
    }
    const source = await probeVideoMaterial({
      inputPath: join(stage, 'content'),
      ffmpegPath,
      signal,
    });
    const content = { ...identity, ...meta, source, rights: 'unverified' as const };
    const sourceId = sourceKey(content);
    const record: Source = { ...content, sourceId, obtainedAt: new Date().toISOString() };
    await writeFile(join(stage, 'receipt.json'), JSON.stringify(record), {
      flag: 'wx',
      mode: 0o600,
    });
    await validate();
    signal.throwIfAborted();
    try {
      await rename(stage, join(cacheDir, sourceId));
      return { ...record, reused: false };
    } catch (e) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? ''))
        throw e;
      return { ...(await cached(cacheDir, sourceId, signal)).record, reused: true };
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
