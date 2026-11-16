import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EngineJob } from '../../packages/shared/types.ts';
import {
  godotMovieLimits, godotMovieReceiptSchema,
  type GodotMovieCapture, type GodotMovieReceipt,
} from '../../packages/shared/godot-movie.ts';
import { inspectPcm16Wav } from '../../packages/shared/wav.ts';
import { decodedVideoFrames } from './video-evidence.ts';
import { runMediaProcess } from './media-runtime.ts';
import type { IsolatedExecutor } from './isolation.ts';

const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
function must(value: unknown, reason: string): asserts value { if (!value) throw Error(reason); }
export async function readBoundedGodotFile(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    must(stat.isFile() && stat.nlink === 1 && stat.size <= limit,
      '原生录像文件类型或尺寸超过预算');
    const bytes = Buffer.alloc(stat.size);
    let position = 0;
    while (position < bytes.length) {
      const next = await file.read(bytes, position, bytes.length - position, position);
      if (!next.bytesRead) break;
      position += next.bytesRead;
    }
    const after = await file.stat();
    must(position === stat.size && stat.size === after.size &&
      stat.mtimeMs === after.mtimeMs && stat.ctimeMs === after.ctimeMs,
      '原生录像文件在读取期间变化');
    return bytes;
  } finally { await file.close(); }
}
const regular = readBoundedGodotFile;
/** Validate actual chunks and every terminal index entry. The installed Godot
 * writes a RIFF size 70 bytes short, even after graceful finalization, so that
 * field cannot establish completeness. No permissive FFmpeg recovery is used. */
export function inspectGodotMovieContainer(bytes: Buffer) {
  must(bytes.length >= 12 && bytes.length <= godotMovieLimits.bytes &&
    bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'AVI ' &&
    bytes.readUInt32LE(4) + 8 <= bytes.length, '原生录像不是完整有界RIFF/AVI');
  let offset = 12, index = false, movie = false;
  const entries: { tag: string; offset: number; size: number; dataOffset: number }[] = [];
  while (offset + 8 <= bytes.length) {
    const size = bytes.readUInt32LE(offset + 4), end = offset + 8 + size;
    must(end <= bytes.length, '原生录像数据块被截断');
    if (bytes.toString('ascii', offset, offset + 4) === 'idx1') {
      must(movie && !index && size === entries.length * 16 && end === bytes.length,
        '原生录像末尾索引缺失或不完整');
      index = true;
      for (let i = 0; i < entries.length; i++) {
        const p = offset + 8 + i * 16, item = entries[i];
        must(bytes.toString('ascii', p, p + 4) === item.tag &&
          bytes.readUInt32LE(p + 8) === item.offset &&
          bytes.readUInt32LE(p + 12) === item.size + item.size % 2,
          '原生录像索引与实际帧数据不符');
      }
    }
    if (bytes.toString('ascii', offset, offset + 4) === 'LIST' &&
      bytes.toString('ascii', offset + 8, offset + 12) === 'movi') {
      must(!movie && !index, '原生录像画面数据重复');
      movie = true;
      let p = offset + 12;
      for (; p + 8 <= end;) {
        const length = bytes.readUInt32LE(p + 4), tag = bytes.toString('ascii', p, p + 4);
        must((tag === '00db' || tag === '01wb') && length > 0 && p + 8 + length <= end &&
          entries.length < godotMovieLimits.frames * 2, '原生录像音画数据块无效或超过帧预算');
        if (length % 2) must(bytes[p + 8 + length] === 0, '原生录像奇数字节填充不符');
        entries.push({ tag, offset: p - offset - 8, size: length, dataOffset: p + 8 });
        p += 8 + length + length % 2;
      }
      must(p === end && entries.length >= 4 &&
        entries.filter(e => e.tag === '00db').length === entries.filter(e => e.tag === '01wb').length,
        '原生录像音画数据不完整');
    }
    offset = end + size % 2;
  }
  must(offset === bytes.length && index && movie, '原生录像缺少完整索引或画面数据');
  return entries;
}

export async function sealGodotMovie(options: {
  sourcePath: string; directory: string; job: EngineJob; driverSha256: string;
  commands: unknown[]; observationsSha256: string;
  viewport: { width: number; height: number }; completed: boolean;
  executor: IsolatedExecutor; binary?: { path: string; sha256: string }; signal?: AbortSignal;
}): Promise<GodotMovieCapture> {
  let original: { bytes: number; sha256: string } | undefined;
  try {
    const bytes = await regular(options.sourcePath, godotMovieLimits.bytes);
    original = { bytes: bytes.length, sha256: hash(bytes) };
    await mkdir(options.directory, { recursive: true, mode: 0o700 });
    await writeFile(join(options.directory, 'original.avi'), bytes, { flag: 'wx', mode: 0o600 });
    must(options.completed, '引擎未正常结束；原始文件仅作为部分输出保存');
    must(options.binary, '连续原生录像的独立解码器不可用');
    must(options.job.snapshot && options.job.action === 'playtest', '原生录像缺少实际工程和驱动身份');
    inspectGodotMovieContainer(bytes);
    const commands = JSON.stringify(options.commands);
    await writeFile(join(options.directory, 'commands.json'), commands, { flag: 'wx', mode: 0o600 });
    const lines: string[] = [];
    await runMediaProcess(options.executor, options.binary, options.directory, [
      '-xerror', '-copyts', '-max_pixels', String(godotMovieLimits.pixels), '-i', 'original.avi',
      '-map', '0:v:0', '-vf', 'showinfo', '-frames:v', String(godotMovieLimits.frames + 1),
      '-vsync', '0', '-an', '-f', 'null', '-',
    ], options.signal, godotMovieLimits.decodeMs, {
      maxOutputBytes: 4 * 1024 * 1024,
      stderrLine: line => {
        if (/config in time_base:|\bn:\s*\d+\s+pts:|Stream #.*(?:Video:|Audio:)/.test(line)) {
          must(lines.length < godotMovieLimits.frames + 10, '原生录像解码帧超出预算');
          lines.push(line);
        }
      },
    });
    const decodedLog = lines.join('\n');
    await writeFile(join(options.directory, 'frames.log'), decodedLog, { flag: 'wx', mode: 0o600 });
    const frames = decodedVideoFrames(decodedLog, 2, godotMovieLimits.frames);
    const sizes = [...decodedLog.matchAll(/\bs:(\d+)x(\d+)\b/g)];
    must(sizes.length === frames.length && sizes.every(s =>
      Number(s[1]) === options.viewport.width && Number(s[2]) === options.viewport.height),
      '原生录像实际逐帧尺寸与宿主视口不符');
    must(/config in time_base:\s*1\/60\b/.test(decodedLog) &&
      frames.every((f, i) => Math.abs(f.seconds - i / 60) < 1e-9 &&
        Math.abs(f.durationSeconds - 1 / 60) < 1e-9), '原生录像实际逐帧时间不符');
    // Preserve the exact original PCM samples, channels and rate. The separate
    // model derivative may downmix/resample; that conversion is never called exact.
    await runMediaProcess(options.executor, options.binary, options.directory, [
      '-xerror', '-i', 'original.avi', '-map', '0:a:0', '-vn', '-c:a', 'copy',
      '-fs', String(godotMovieLimits.pcmBytes), 'mix.wav',
    ], options.signal, godotMovieLimits.decodeMs);
    const pcmBytes = await regular(join(options.directory, 'mix.wav'), godotMovieLimits.pcmBytes);
    const pcm = inspectPcm16Wav(pcmBytes, godotMovieLimits.pcmBytes, 60);
    must(Math.abs(pcm.durationSeconds - frames.length / 60) <= 1 / pcm.sampleRate,
      '原生录像真实PCM长度与逐帧时间不符');
    const body = {
      version: 'godot-movie-v1' as const, engineJobId: options.job.id, projectId: options.job.projectId,
      sourceSha256: options.job.snapshot.sha256,
      engine: { version: options.job.version, sha256: options.job.executableSha256 },
      driverSha256: options.driverSha256, commandsSha256: hash(commands),
      observationsSha256: options.observationsSha256, decoderSha256: options.binary.sha256,
      viewport: options.viewport, container: { ...original, mime: 'video/x-msvideo' as const },
      video: {
        timeBase: '1/60' as const, frameCount: frames.length,
        frameSeconds: frames.map(f => f.seconds), durationSeconds: frames.length / 60,
        decodedFramesSha256: hash(decodedLog), coverage: 'all-decoded-frames' as const,
      },
      pcm: { ...pcm, sha256: hash(pcmBytes), bytes: pcmBytes.length, mime: 'audio/wav' as const,
        conversion: 'pcm-stream-copy' as const },
      provenance: 'godot-movie-writer' as const, clock: 'fixed-engine-time' as const,
      audioVideoContainer: 'same-original-container' as const,
      semanticSynchronization: 'unverified' as const, acceptance: false as const,
    };
    const parsed = godotMovieReceiptSchema.parse({ ...body, manifestSha256: '0'.repeat(64) });
    const { manifestSha256: _, ...canonical } = parsed;
    const receipt: GodotMovieReceipt = { ...canonical, manifestSha256: hash(JSON.stringify(canonical)) };
    await writeFile(join(options.directory, 'receipt.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
    return { status: 'available', receipt, acceptance: false };
  } catch (error) {
    return { status: original ? 'partial' : 'unavailable', ...(original ? { original } : {}),
      reason: (error instanceof Error ? error.message : '原生录像未完成').slice(0, 600), acceptance: false };
  }
}

export async function readGodotMovie(directory: string, job: EngineJob) {
  must(job.status === 'completed' && job.nativeMovie?.status === 'available', '该引擎运行没有完整封存的连续音画');
  const receipt = godotMovieReceiptSchema.parse(job.nativeMovie.receipt);
  const { manifestSha256, ...body } = receipt;
  must(hash(JSON.stringify(body)) === manifestSha256 && receipt.engineJobId === job.id &&
    receipt.projectId === job.projectId && receipt.sourceSha256 === job.snapshot?.sha256 &&
    receipt.engine.version === job.version && receipt.engine.sha256 === job.executableSha256,
    '原生录像工程、引擎或清单身份不符');
  const saved = await regular(join(directory, 'receipt.json'), 256000);
  must(JSON.stringify(JSON.parse(saved.toString())) === JSON.stringify(receipt), '原生录像封存清单变化');
  const bytes = await regular(join(directory, 'original.avi'), godotMovieLimits.bytes);
  const pcm = await regular(join(directory, 'mix.wav'), godotMovieLimits.pcmBytes);
  const log = await regular(join(directory, 'frames.log'), 4 * 1024 * 1024);
  const commands = await regular(join(directory, 'commands.json'), 256000);
  must(hash(bytes) === receipt.container.sha256 && bytes.length === receipt.container.bytes &&
    hash(pcm) === receipt.pcm.sha256 && pcm.length === receipt.pcm.bytes &&
    hash(log) === receipt.video.decodedFramesSha256 && hash(commands) === receipt.commandsSha256,
    '原生录像原始容器、PCM或驱动证据字节变化');
  inspectGodotMovieContainer(bytes);
  const frames = decodedVideoFrames(log.toString(), 2, godotMovieLimits.frames);
  must(JSON.stringify(frames.map(f => f.seconds)) === JSON.stringify(receipt.video.frameSeconds),
    '原生录像逐帧解码谱系不符');
  const actual = inspectPcm16Wav(pcm, godotMovieLimits.pcmBytes, 60);
  must(Object.entries(actual).every(([key, value]) => receipt.pcm[key as keyof typeof receipt.pcm] === value),
    '原生录像实际混音计量变化');
  return { bytes, pcm, metadata: receipt };
}
