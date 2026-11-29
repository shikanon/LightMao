import { createReadStream, createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  MAX_CANVAS_FILE_BYTES,
  MAX_VIDEO_EXPORT_SECONDS,
} from '../../packages/shared/artifacts.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { detectFfmpeg, runMediaProcess } from './media-runtime.ts';

const fail = (statusCode: number, message: string): never => {
  throw Object.assign(new Error(message), { statusCode });
};
const params = z
  .object({
    start: z.coerce.number().finite().min(0).max(86400),
    end: z.coerce.number().finite().min(0).max(86400),
    muted: z.enum(['true', 'false']),
    sharpen: z.literal('true').optional(),
    subtitles: z.string().max(48).optional(),
  })
  .strict();
const cleanup = (path: string) => rm(path, { recursive: true, force: true }).catch(() => {});

export function registerCanvasMedia(
  app: FastifyInstance,
  options: {
    executor: IsolatedExecutor;
    dataDir: string;
    ffmpegPath?: string;
    access: (request: object, session: string, expectedProjectId?: string) => Promise<string>;
  },
) {
  const imports = new Set<string>();
  const mediaFolder = (owner: string, session: string) =>
    join(
      options.dataDir,
      'canvas-media',
      createHash('sha256').update(owner).digest('hex'),
      session,
    );
  type ImportParams = { id: string; mediaId: string };
  const importScope = async (req: { params: ImportParams; query: unknown }) => {
    const session = z.uuid().parse(req.params.id);
    const { projectId } = z.object({ projectId: z.uuid().optional() }).parse(req.query);
    const owner = await options.access(req, session, projectId);
    return { folder: mediaFolder(owner, session), id: z.uuid().parse(req.params.mediaId) };
  };
  app.post<{ Params: ImportParams }>('/local/sessions/:id/canvas/media/:mediaId', async (req) => {
    const { folder, id } = await importScope(req);
    if (imports.has(folder)) fail(429, '正在上传其他素材，请稍后重试。');
    imports.add(folder);
    let temporary: string | undefined;
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const entries = (await readdir(folder)).filter((entry) => /^[a-f0-9-]{36}$/i.test(entry));
      if (entries.includes(id)) fail(409, '此素材已导入。');
      const sizes = await Promise.all(
        entries.map(async (entry) => (await stat(join(folder, entry, 'content'))).size),
      );
      const available = Math.min(
        MAX_CANVAS_FILE_BYTES,
        1024 ** 3 - sizes.reduce((a, b) => a + b, 0),
      );
      if (entries.length >= 96 || available <= 0) fail(413, '此会话的本机导入空间已满。');
      const file =
        (await req.file({ limits: { fileSize: available } })) || fail(400, '没有收到图片或视频。');
      const mime = file.mimetype.toLowerCase();
      if (!/^(image|video)\/[a-z0-9.+-]+$/.test(mime)) fail(415, '请选择图片或视频文件。');
      temporary = await mkdtemp(join(folder, '.upload-'));
      const data = join(temporary, 'content');
      await pipeline(file.file, createWriteStream(data, { mode: 0o600 }));
      if (file.file.truncated) fail(413, '此文件超出 256 MiB 或此会话的本机导入空间。');
      if (!(await stat(data)).size) fail(400, '文件没有内容。');
      await writeFile(join(temporary, 'mime'), mime, { mode: 0o600 });
      await rename(temporary, join(folder, id));
      temporary = undefined;
      return { id };
    } finally {
      if (temporary) await cleanup(temporary);
      imports.delete(folder);
    }
  });
  app.get<{ Params: ImportParams }>(
    '/local/sessions/:id/canvas/media/:mediaId',
    async (req, reply) => {
      const { folder, id } = await importScope(req);
      const directory = join(folder, id);
      const path = join(directory, 'content');
      const [mime, info] = await Promise.all([
        readFile(join(directory, 'mime'), 'utf8'),
        stat(path),
      ]).catch(() => fail(404, '未在此设备找到导入的素材。'));
      return reply
        .header('Cache-Control', 'no-store')
        .header('Content-Length', info.size)
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', 'attachment')
        .header('Content-Security-Policy', "default-src 'none'; sandbox")
        .type(mime)
        .send(createReadStream(path));
    },
  );
  let joining = false;
  app.post<{ Params: { id: string } }>('/local/sessions/:id/canvas/join-video', async (req, reply) => {
    await options.access(req, z.uuid().parse(req.params.id));
    const binary = await detectFfmpeg(options.ffmpegPath);
    if (!binary) return fail(503, '拼接续片需要本机媒体运行器。');
    if (joining) return fail(429, '正在拼接另一段视频。');
    joining = true;
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once('close', abort);
    let directory: string | undefined;
    let streaming = false;
    try {
      directory = await mkdtemp(join(tmpdir(), 'lightmao-canvas-join-'));
      const inputs = new Set<string>();
      for await (const part of req.files({ limits: { files: 2, fields: 0, parts: 2, fileSize: MAX_CANVAS_FILE_BYTES } })) {
        const name = part.fieldname;
        if (!['original', 'tail'].includes(name) || inputs.has(name)) return fail(400, '无效的视频拼接输入。');
        await pipeline(part.file, createWriteStream(join(directory, name)), { signal: controller.signal });
        if (part.file.truncated) return fail(413, '视频超出 256 MiB。');
        inputs.add(name);
      }
      if (inputs.size !== 2) return fail(400, '需要原片和续片。');
      const input = (file: string) => [
        '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm', '-i', file,
      ];
      const info = await runMediaProcess(options.executor, binary, directory, [
        ...input('original'), '-map', '0:v:0', '-an', '-vf', 'showinfo', '-frames:v', '1', '-f', 'null', '-',
      ], controller.signal, 20_000);
      const dims = info.match(/\bpts:\s*-?\d+.*?\bs:(\d+)x(\d+)/);
      if (!dims) return fail(422, '无法读取原片尺寸。');
      const scale = Math.min(1, 1440 / Math.max(+dims[1], +dims[2]));
      const width = Math.max(2, Math.floor(+dims[1] * scale / 2) * 2);
      const height = Math.max(2, Math.floor(+dims[2] * scale / 2) * 2);
      const fit = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p,setpts=PTS-STARTPTS`;
      await runMediaProcess(options.executor, binary, directory, [
        '-v', 'error', ...input('original'), ...input('tail'),
        '-filter_complex', `[0:v:0]${fit}[a];[1:v:0]${fit}[b];[a][b]concat=n=2:v=1:a=0[out]`,
        '-map', '[out]', '-map', '0:a:0?', '-af', 'apad', '-shortest', '-c:a', 'aac',
        '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-movflags', '+faststart',
        '-map_metadata', '-1', '-map_chapters', '-1', 'joined.mp4',
      ], controller.signal, 180_000).catch(() => fail(422, '未能拼接原片和续片。'));
      const output = join(directory, 'joined.mp4');
      const { size } = await stat(output);
      if (!size || size > MAX_CANVAS_FILE_BYTES) return fail(413, '合并后视频超出本地画布限制。');
      const stream = createReadStream(output);
      const completedDirectory = directory;
      stream.once('close', () => void cleanup(completedDirectory));
      streaming = true;
      return reply.header('Cache-Control', 'no-store').header('Content-Length', size).type('video/mp4').send(stream);
    } finally {
      joining = false;
      reply.raw.off('close', abort);
      if (!streaming && directory) await cleanup(directory);
    }
  });

  let exporting = false;
  app.post<{ Params: { id: string } }>(
    '/local/sessions/:id/canvas/export-video',
    async (req, reply) => {
      await options.access(req, z.uuid().parse(req.params.id));
      const { start, end, muted, sharpen, subtitles } = params.parse(req.query);
      const region = subtitles?.split(',').map(Number);
      if (region && (region.length !== 4 || region.some((n) => !Number.isFinite(n) || n < 0.00999 || n > 0.99) ||
          region[0] + region[2] > 0.99001 || region[1] + region[3] > 0.99001))
        fail(400, '去字幕区域不在视频范围内。');
      const duration = end - start;
      if (duration < 0.0999 || duration > MAX_VIDEO_EXPORT_SECONDS + 0.000001)
        fail(400, '导出的视频片段须为 0.1 秒至 5 分钟。');
      if (exporting) fail(429, '本机正在导出视频，请稍后重试。');
      exporting = true;
      const controller = new AbortController();
      const abort = () => controller.abort();
      reply.raw.on('close', abort);
      let directory: string | undefined;
      let streaming = false;
      try {
        const binary = await detectFfmpeg(options.ffmpegPath);
        if (!binary) return fail(503, '本机未找到媒体运行器 FFmpeg，暂时无法导出视频。');
        const file =
          (await req.file({ limits: { fileSize: MAX_CANVAS_FILE_BYTES } })) ||
          fail(400, '没有收到待导出的视频。');
        directory = await mkdtemp(join(tmpdir(), 'lightmao-canvas-'));
        await pipeline(file.file, createWriteStream(join(directory, 'input')), {
          signal: controller.signal,
        });
        if (file.file.truncated) fail(413, '导出源视频最大为 256 MiB。');
        const input = [
          '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm',
          '-ss', start.toFixed(4), '-i', 'input',
        ];
        const filters: string[] = [];
        if (region) {
          const log = await runMediaProcess(options.executor, binary, directory,
            [...input, '-map', '0:v:0', '-an', '-vf', 'showinfo', '-frames:v', '1', '-f', 'null', '-'],
            controller.signal, 20_000).catch(() => fail(422, '无法读取去字幕区域对应的视频帧。'));
          const dimensions = log.match(/\bpts:\s*-?\d+.*?\bs:(\d+)x(\d+)/);
          if (!dimensions || +dimensions[1] < 16 || +dimensions[2] < 16)
            return fail(422, '此视频尺寸不足，无法去除字幕。');
          const width = Number(dimensions[1]), height = Number(dimensions[2]);
          const x = Math.min(width - 6, Math.max(2, Math.round(width * region[0])));
          const y = Math.min(height - 6, Math.max(2, Math.round(height * region[1])));
          const w = Math.min(width - x - 2, Math.max(4, Math.round(width * region[2])));
          const h = Math.min(height - y - 2, Math.max(4, Math.round(height * region[3])));
          filters.push(`delogo=x=${x}:y=${y}:w=${w}:h=${h}`);
        }
        if (sharpen) filters.push(
          "scale=w='trunc(iw*min(1.5,max(1,1920/max(iw,ih)))/2)*2':h='trunc(ih*min(1.5,max(1,1920/max(iw,ih)))/2)*2':flags=lanczos",
          'unsharp=5:5:0.85:5:5:0',
        );
        filters.push('pad=ceil(iw/2)*2:ceil(ih/2)*2');
        await runMediaProcess(
          options.executor,
          binary,
          directory,
          [
            '-v',
            'error',
            ...input,
            '-t',
            duration.toFixed(4),
            '-map',
            '0:v:0',
            ...(muted === 'true' ? ['-an'] : ['-map', '0:a:0?', '-c:a', 'aac']),
            '-map_metadata',
            '-1',
            '-map_chapters',
            '-1',
            '-vf',
            filters.join(','),
            '-pix_fmt',
            'yuv420p',
            '-c:v',
            'libx264',
            '-preset',
            'fast',
            '-crf',
            sharpen ? '18' : '22',
            '-movflags',
            '+faststart',
            'clip.mp4',
          ],
          controller.signal,
          180_000,
        ).catch(() => fail(422, '视频无法完成转码，请检查源文件格式或缩短片段。'));
        const output = join(directory, 'clip.mp4');
        const { size } = await stat(output);
        if (size < 1024) fail(422, '所选时间段没有可导出的画面。');
        const stream = createReadStream(output);
        const completedDirectory = directory;
        stream.once('close', () => void cleanup(completedDirectory));
        streaming = true;
        return reply
          .header('Cache-Control', 'no-store')
          .header('Content-Length', size)
          .type('video/mp4')
          .send(stream);
      } finally {
        exporting = false;
        reply.raw.off('close', abort);
        if (!streaming && directory) await cleanup(directory);
      }
    },
  );
}
