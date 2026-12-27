import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

interface LocalVideo {
  inputPath: string;
  ffmpegPath: string;
  signal?: AbortSignal;
}
interface Selection extends LocalVideo {
  outputDir: string;
  aspect?: 'source' | '9:16';
  zoom?: number;
  focusX?: number;
  focusY?: number;
  startSeconds?: number;
  endSeconds?: number;
}

const execute = promisify(execFile);

// Only the trusted caller picks the executable, the authorized regular file and
// the private staging folder. A downloaded playlist must never open other URLs.
async function decode(
  o: LocalVideo,
  stage: string,
  output: string[],
  seek: string[] = [],
  timeout = 20_000,
) {
  o.signal?.throwIfAborted();
  const args = [
    '-nostdin',
    '-hide_banner',
    '-nostats',
    '-n',
    '-filter_threads',
    '2',
    ...seek,
    '-protocol_whitelist',
    'file',
    '-format_whitelist',
    'mov,matroska,webm,avi,mpeg,mpegts,ogg,flv,asf',
    '-threads',
    '2',
    '-i',
    resolve(o.inputPath),
    '-map',
    '0:V:0',
    '-an',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    ...output,
  ];
  try {
    const { stdout, stderr } = await execute(o.ffmpegPath, args, {
      encoding: 'buffer',
      signal: o.signal,
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    return { bytes: stdout, log: stderr.toString() };
  } catch (error) {
    o.signal?.throwIfAborted();
    const e = error as { code?: number | string; killed?: boolean; stderr?: Buffer };
    const details = e.stderr
      ?.toString()
      .replaceAll(resolve(o.inputPath), '原片')
      .trim()
      .slice(-900);
    const reason = e.killed ? '超时或输出过大' : '失败';
    throw Error(
      `FFmpeg ${stage}${reason}（${e.code ?? '未知'}）${details || '，请检查媒体运行器'}`,
    );
  }
}

/** Material files can be long silent interviews. Verify a decoded video frame,
 * excluding album art, and respect display rotation before computing crops. */
export async function probeVideoMaterial(o: LocalVideo) {
  return (await inspect(o)).source;
}

async function inspect(o: LocalVideo) {
  o.signal?.throwIfAborted();
  const file = await stat(o.inputPath);
  if (!file.isFile() || !file.size) throw Error('原片须是非空本地文件');
  const { log } = await decode(o, '探测原片', [
    '-frames:v',
    '1',
    '-vf',
    'showinfo=checksum=0',
    '-f',
    'null',
    '-',
  ]);
  const duration = /^\s*Duration:\s*(\d+):(\d+):([\d.]+)/m.exec(log);
  const frame = /^\[Parsed_showinfo_.*?\bn:\s*0\s+pts:.*?\bs:(\d+)x(\d+)/m.exec(log);
  const durationSeconds = duration
    ? Number((+duration[1] * 3600 + +duration[2] * 60 + +duration[3]).toFixed(6))
    : 0;
  if (
    !frame ||
    +frame[1] < 2 ||
    +frame[2] < 2 ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0
  )
    throw Error('无法确认视频尺寸、可解码帧或原片时长，请换用有时长信息的完整原片');
  const source = {
    width: +frame[1],
    height: +frame[2],
    durationSeconds,
    hasAudio: /^\s*Stream #0:.*?Audio:/m.test(log),
  };
  const sar = /\bsar:(\d+)\/(\d+)/.exec(frame[0]);
  const pixelAspect = sar && +sar[1] && +sar[2] ? +sar[1] / +sar[2] : 1;
  // Seeking directly to an inter-frame packet in an unindexed transport
  // stream can discard the entire first GOP. Decode a short preroll for these.
  const preroll = /^Input #0, mpeg(ts)?,/m.test(log) ? 4 : 0;
  return { source, pixelAspect, preroll };
}

const even = (x: number) => 2 * Math.floor(x / 2);

async function selection(o: Selection) {
  const { source, pixelAspect, preroll } = await inspect(o);
  const {
    startSeconds = 0,
    endSeconds = source.durationSeconds,
    aspect = 'source',
    focusX = 0.5,
    focusY = 0.5,
    zoom = 1,
  } = o;
  if (
    !Number.isFinite(startSeconds) ||
    !Number.isFinite(endSeconds) ||
    startSeconds < 0 ||
    startSeconds >= endSeconds ||
    endSeconds > source.durationSeconds
  )
    throw Error(`请在原片 0–${source.durationSeconds} 秒内选择入点与出点，出点须晚于入点`);
  if (
    !['source', '9:16'].includes(aspect) ||
    ![focusX, focusY].every((x) => Number.isFinite(x) && x >= 0 && x <= 1)
  )
    throw Error('画幅须为 source 或 9:16，横纵焦点须在 0–1 之间');
  if (!Number.isFinite(zoom) || zoom < 1 || zoom > 4) throw Error('取景缩放倍率须在 1–4 之间');
  const portrait = aspect === '9:16';
  const ratio = 9 / 16 / pixelAspect;
  const width = even(
    (portrait ? Math.min(source.width, source.height * ratio) : source.width) / zoom,
  );
  const height = even(
    (portrait ? Math.min(source.height, source.width / ratio) : source.height) / zoom,
  );
  if (width < 2 || height < 2) throw Error('原片尺寸不足以裁切该画幅');
  const x = even(Math.max(0, Math.min(source.width - width, source.width * focusX - width / 2)));
  const y = even(
    Math.max(0, Math.min(source.height - height, source.height * focusY - height / 2)),
  );
  const info = {
    source,
    startSeconds,
    endSeconds,
    aspect,
    focusX,
    focusY,
    zoom,
    crop: { x, y, width, height },
  };
  const displayWidth = even(width * Math.min(1, pixelAspect));
  const displayHeight = even(height * Math.min(1, 1 / pixelAspect));
  if (displayWidth < 2 || displayHeight < 2) throw Error('无法按原片像素比例输出有效画幅');
  // Use even dimensions for 4:2:0, and an exact 9:16 coded frame for portrait.
  const unit = Math.max(2, 2 * Math.round(displayHeight / 32));
  await mkdir(o.outputDir, { recursive: true, mode: 0o700 });
  return {
    info,
    preroll,
    width: portrait ? unit * 9 : displayWidth,
    height: portrait ? unit * 16 : displayHeight,
  };
}

function filters(
  { crop }: Awaited<ReturnType<typeof selection>>['info'],
  width: number,
  height: number,
) {
  return `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y},scale=${width}:${height},setsar=1`;
}

function timestamp(seconds: number) {
  const ms = Math.round(seconds * 1000);
  return (
    [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]
      .map((n) => String(n).padStart(2, '0'))
      .join(':') +
    '.' +
    String(ms % 1000).padStart(3, '0')
  );
}

export async function videoMaterialContactSheet(o: Selection & { count?: number }) {
  const count = o.count ?? 9;
  if (!Number.isInteger(count) || count < 1 || count > 16) throw Error('每张联系表可取 1–16 帧');
  const { info, preroll, width: frameWidth, height: frameHeight } = await selection(o);
  const { startSeconds, endSeconds } = info;
  const scale = (count === 1 ? 640 : 320) / Math.max(frameWidth, frameHeight);
  const w = Math.max(2, even(frameWidth * scale));
  const h = Math.max(2, even(frameHeight * scale));
  const samples: { index: number; seconds: number; requestedSeconds: number }[] = [];
  const frames: Buffer[] = [];
  // Seek near each sample independently so an overview of an hour-long source
  // does not need a full decode. Read actual PTS, not rounded pts_time strings.
  for (let i = 0; i < count; i++) {
    const requestedSeconds = Number(
      (startSeconds + ((endSeconds - startSeconds) * (i + 0.5)) / count).toFixed(6),
    );
    const seek = Math.max(0, requestedSeconds - preroll);
    const { bytes, log } = await decode(
      o,
      '选段抽帧',
      [
        '-frames:v',
        '1',
        '-vf',
        `trim=start=${requestedSeconds.toFixed(6)},` +
          filters(info, w, h) +
          ',format=rgb24,settb=1/1000000,showinfo=checksum=0',
        '-fps_mode',
        'passthrough',
        '-c:v',
        'rawvideo',
        '-threads',
        '1',
        '-f',
        'rawvideo',
        'pipe:1',
      ],
      ['-copyts', '-start_at_zero', ...(seek > 0 ? ['-ss', seek.toFixed(6)] : [])],
    );
    const pts = /^\[Parsed_showinfo_.*?\bn:\s*0\s+pts:\s*(-?\d+)\s/m.exec(log);
    if (!pts || bytes.length !== w * h * 3) continue;
    const seconds = Number(pts[1]) / 1_000_000;
    if (
      seconds < startSeconds ||
      seconds >= endSeconds ||
      seconds <= (samples.at(-1)?.seconds ?? -1)
    )
      continue;
    samples.push({ index: samples.length + 1, seconds, requestedSeconds });
    frames.push(bytes);
  }
  if (!samples.length) throw Error('所选区间没有可确认时间的画面，请扩大窗口或提前入点');
  const { default: sharp } = await import('sharp');
  const columns = Math.ceil(Math.sqrt(samples.length)),
    rows = Math.ceil(samples.length / columns);
  const cellWidth = Math.max(w, 170),
    cellHeight = h + 28;
  const width = columns * cellWidth,
    height = rows * cellHeight;
  const tiles = samples.flatMap(({ index, seconds }, i) => {
    const left = (i % columns) * cellWidth,
      top = Math.floor(i / columns) * cellHeight;
    const label = Buffer.from(
      `<svg width="${cellWidth}" height="28" xmlns="http://www.w3.org/2000/svg">` +
        `<text x="7" y="19" font-size="14" font-family="monospace" fill="white">${index}  ${timestamp(seconds)}</text></svg>`,
    );
    return [
      {
        input: frames[i],
        raw: { width: w, height: h, channels: 3 as const },
        left: left + (cellWidth - w) / 2,
        top,
      },
      { input: label, left, top: top + h },
    ];
  });
  o.signal?.throwIfAborted();
  const data = await sharp({ create: { width, height, channels: 3, background: '#11191e' } })
    .composite(tiles)
    .jpeg({ quality: 84 })
    .toBuffer();
  const path = join(resolve(o.outputDir), randomUUID() + '.jpg');
  o.signal?.throwIfAborted();
  try {
    await writeFile(path, data, { flag: 'wx', mode: 0o600, signal: o.signal });
    return { ...info, path, bytes: data.length, width, height, columns, rows, samples };
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
}

export async function videoMaterialClip(
  o: Selection & {
    startSeconds: number;
    endSeconds: number;
    maxOutputBytes?: number;
  },
) {
  const duration = o.endSeconds - o.startSeconds;
  if (!Number.isFinite(duration) || duration < 0.1 - 1e-8 || duration > 300)
    throw Error('选段长度须为 0.1–300 秒');
  const limit = Math.min(o.maxOutputBytes ?? Infinity, 20 * 1024 * 1024);
  if (!Number.isSafeInteger(limit) || limit < 1) throw Error('选段输出字节预算无效');
  const { info, width, height, preroll } = await selection(o);
  const seek = Math.max(0, o.startSeconds - preroll);
  const path = join(resolve(o.outputDir), randomUUID() + '.mp4');
  try {
    await decode(
      o,
      '导出静音片段',
      [
        '-v',
        'error',
        ...(preroll ? ['-ss', (o.startSeconds - seek).toFixed(6)] : []),
        '-t',
        duration.toFixed(6),
        '-vf',
        filters(info, width, height),
        '-c:v',
        'libx264',
        '-preset',
        'fast',
        '-crf',
        '18',
        '-pix_fmt',
        'yuv420p',
        '-fps_mode',
        'vfr',
        '-threads',
        '4',
        '-movflags',
        '+faststart',
        '-fs',
        String(limit),
        path,
      ],
      seek > 0 ? ['-ss', seek.toFixed(6)] : [],
      180_000,
    );
    const bytes = (await stat(path)).size;
    if (bytes > limit)
      throw Error(`选段超出 ${(limit / 1048576).toFixed(2)} MiB 大小预算，请缩短片段再导出`);
    const out = await probeVideoMaterial({ ...o, inputPath: path });
    if (
      out.hasAudio ||
      out.width !== width ||
      out.height !== height ||
      Math.abs(out.durationSeconds - duration) > 0.1
    )
      throw Error(
        `导出片段校验失败，所选 ${duration.toFixed(3)} 秒，实际 ${out.durationSeconds} 秒，请核对原片或缩短片段`,
      );
    return {
      ...info,
      path,
      bytes,
      width,
      height,
      durationSeconds: out.durationSeconds,
      muted: true as const,
    };
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
}
