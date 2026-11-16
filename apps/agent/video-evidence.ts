import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { continuousVideoWindowSchema, inspectEvidenceMp4 } from '../../packages/shared/video-evidence.ts';
import type { ContinuousVideoWindow } from '../../packages/shared/video-evidence.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { runMediaProcess } from './media-runtime.ts';

const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
async function videoProcess(
  executor: IsolatedExecutor, binary: { path: string; sha256: string }, folder: string,
  args: string[], signal: AbortSignal | undefined, timeout: number,
) {
  const lines: string[] = [];
  // Thirty seconds at native 30fps exceeds the small generic stderr tail.
  // Consume every timestamp under a fixed 1MiB raw-output budget, retaining
  // only bounded frame and stream lines. This does not change media/RPC caps.
  await runMediaProcess(executor, binary, folder, args, signal, timeout, {
    maxOutputBytes: 1024 * 1024,
    stderrLine: (line) => {
      if (/\bn:\s*\d+\s+pts:/.test(line) || /config in time_base:/.test(line) ||
        /Stream #.*(?:Video:|Audio:)/.test(line)) {
        if (lines.length >= 1808) throw Error('视频帧观测超出预算');
        lines.push(line);
      }
    },
  });
  return lines.join('\n');
}
/** All retained source-frame PTS; these are decoded observations, not the
 * configured 30fps rate or a promise that the capture dropped no frames. */
export function decodedVideoFrames(log: string, minFrames: number, maxFrames = 1800) {
  const bases = [...log.matchAll(/config in time_base:\s*(\d+)\/(\d+)/g)];
  if (!bases.length || new Set(bases.map((match) => match[1] + '/' + match[2])).size !== 1)
    throw Error('视频缺少唯一可确认的原始时间基准');
  const numerator = Number(bases[0][1]), denominator = Number(bases[0][2]);
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) ||
    numerator <= 0 || denominator <= 0) throw Error('视频时间基准无效');
  const frames = [...log.matchAll(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:[\d.e+-]+\s+duration:\s*(-?\d+)/g)];
  if (frames.length < minFrames || frames.length > maxFrames) throw Error('视频缺少有界连续解码帧');
  // pts_time is a rounded diagnostic string. Use native integer PTS and its
  // rational time base, including at large absolute timestamps.
  const times = frames.map((match) => Number(match[2]) * numerator / denominator);
  if (frames.some((match, i) => Number(match[1]) !== i || !Number.isSafeInteger(Number(match[2])) ||
    !Number.isSafeInteger(Number(match[3])) || !Number.isFinite(times[i]) ||
    times[i] < 0 || (i > 0 && times[i] <= times[i - 1])))
    throw Error('视频实际帧时间缺失、重叠或倒置');
  return frames.map((match, i) => ({ seconds: times[i], durationSeconds: Number(match[3]) * numerator / denominator }));
}
export function decodedVideoTimes(log: string, maxFrames = 1800) {
  return decodedVideoFrames(log, 2, maxFrames).map((frame) => frame.seconds);
}
export function videoTimeline(frameSeconds: number[]) {
  return {
    frameSeconds, frameCount: frameSeconds.length,
    firstSeconds: frameSeconds[0], lastSeconds: frameSeconds.at(-1)!,
    maximumObservedGapSeconds: Math.max(...frameSeconds.slice(1).map((t, i) => t - frameSeconds[i])),
    coverage: 'all-decoded-frames' as const, droppedFrames: 'unknown' as const,
  };
}
export async function decodeCapturedVideo(options: {
  executor: IsolatedExecutor; binary: { path: string; sha256: string };
  folder: string; filename: string; signal?: AbortSignal;
}) {
  const log = await videoProcess(options.executor, options.binary, options.folder, [
    '-copyts', '-i', options.filename, '-map', '0:v:0', '-vf', 'showinfo',
    '-vsync', '0', '-an', '-f', 'null', '-',
  ], options.signal, 30000);
  if (/Stream #.*Audio:/.test(log)) throw Error('原生画面录像意外包含音轨');
  const times = decodedVideoTimes(log);
  if (times.at(-1)! - times[0] > 30.25) throw Error('原生视频实际解码时长超出预算');
  const size = log.match(/Video:.*?\b(\d{2,5})x(\d{2,5})\b/);
  if (!size) throw Error('原生视频缺少可确认尺寸');
  return { ...videoTimeline(times), width: Number(size[1]), height: Number(size[2]) };
}
export interface VideoWindowReceipt {
  version: 'continuous-video-window-v2'; id: string; sourceSha256: string; decoderSha256: string;
  window: ContinuousVideoWindow; sourceFrameSeconds: number[];
  seekFrameSeconds: number;
  sourceTimeline: ReturnType<typeof videoTimeline>;
  terminalSourceDurationSeconds: number; terminalDeliveredDurationSeconds: number;
  mp4: ReturnType<typeof inspectEvidenceMp4> & { sha256: string; bytes: number };
  offsetSeconds: number; modelSamplingFps: number; audioAnalyzed: false; acceptance: false;
  limitation: string; manifestSha256: string;
}
export type PreparedVideoWindow = { bytes: Buffer; sample: VideoWindowReceipt };
/** Encode every decoded frame inside the selected source PTS window. No
 * fps filter or frame duplication. Verify the delivered MP4 by decoding it
 * again and matching every original frame time before sealing its lineage. */
export async function prepareVideoWindow(options: {
  executor: IsolatedExecutor; binary: { path: string; sha256: string };
  folder: string; source: Buffer; window: ContinuousVideoWindow; signal?: AbortSignal; readOnly?: boolean;
}): Promise<PreparedVideoWindow> {
  const window = continuousVideoWindowSchema.parse(options.window);
  const id = hash(JSON.stringify({
    version: 'continuous-video-window-v2', sourceSha256: hash(options.source),
    decoderSha256: options.binary.sha256, window,
  }));
  if (!options.readOnly) await mkdir(options.folder, { recursive: true, mode: 0o700 });
  const receiptPath = join(options.folder, id + '.json');
  const prior = await lstat(receiptPath).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (prior) {
    if (!prior.isFile() || prior.isSymbolicLink() || prior.size > 128000) throw Error('视频窗口清单类型无效');
    const sample = JSON.parse(await readFile(receiptPath, 'utf8')) as PreparedVideoWindow['sample'];
    const { manifestSha256, ...body } = sample;
    if (hash(JSON.stringify(body)) !== manifestSha256 || sample.id !== id ||
      sample.version !== 'continuous-video-window-v2' || sample.sourceSha256 !== hash(options.source) ||
      sample.decoderSha256 !== options.binary.sha256 || JSON.stringify(sample.window) !== JSON.stringify(window) ||
      !Number.isFinite(sample.seekFrameSeconds) || sample.seekFrameSeconds < 0 ||
      sample.seekFrameSeconds > sample.sourceFrameSeconds?.[0])
      throw Error('已保存视频窗口清单或原片身份变化');
    const mp4Path = join(options.folder, id + '.mp4'), stat = await lstat(mp4Path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== sample.mp4.bytes || stat.size > 4 * 1024 * 1024)
      throw Error('已保存视频窗口文件变化');
    const bytes = await readFile(mp4Path), measured = inspectEvidenceMp4(bytes);
    if (hash(bytes) !== sample.mp4.sha256 || JSON.stringify(measured) !== JSON.stringify({
      codec: sample.mp4.codec, width: sample.mp4.width, height: sample.mp4.height,
      frameCount: sample.mp4.frameCount, durationSeconds: sample.mp4.durationSeconds,
      frameSeconds: sample.mp4.frameSeconds, audioCaptured: sample.mp4.audioCaptured,
    }) || sample.sourceFrameSeconds.length !== measured.frameCount ||
      sample.sourceFrameSeconds.some((pts, i) => Math.abs(pts - sample.offsetSeconds - measured.frameSeconds[i]) > 0.00002))
      throw Error('已保存视频窗口字节或逐帧谱系变化');
    return { bytes, sample };
  }
  if (options.readOnly) throw Error('原视频窗口封存文件缺失，未重新生成或提交');
  const staging = join(options.folder, 'decode-' + randomUUID());
  await mkdir(staging, { mode: 0o700 });
  let sealed = false;
  try {
    await writeFile(join(staging, 'original'), options.source, { flag: 'wx', mode: 0o600 });
    const end = (window.startSeconds + window.durationSeconds).toFixed(3);
    // A relative seek/zero-start combination erases nonzero original PTS.
    // Seek to a native keyframe by absolute timestamp and trim decoded frames.
    // Measure the real preroll before bounding packet reads; input -t alone
    // counts from that keyframe and can otherwise truncate the chosen window.
    const seekArgs = ['-copyts', '-seek_timestamp', '1', '-noaccurate_seek',
      '-ss', window.startSeconds.toFixed(3)];
    const seekLog = await videoProcess(options.executor, options.binary, staging, [
      ...seekArgs, '-i', 'original', '-map', '0:v:0', '-an', '-vf', 'showinfo',
      '-frames:v', '1', '-vsync', '0', '-f', 'null', '-',
    ], options.signal, 30000);
    await writeFile(join(staging, 'seek-decode.log'), seekLog, { flag: 'wx', mode: 0o600 });
    const seekFrameSeconds = decodedVideoFrames(seekLog, 1)[0].seconds;
    const readSeconds = Number(end) - seekFrameSeconds;
    if (!Number.isFinite(seekFrameSeconds) || seekFrameSeconds < 0 ||
      readSeconds <= 0 || readSeconds > window.durationSeconds + 30)
      throw Error('原片选定窗口缺少可确认的有界原始关键帧时间');
    const inputArgs = [...seekArgs, '-t', readSeconds.toFixed(6), '-i', 'original'];
    const trim = `trim=start=${window.startSeconds.toFixed(3)}:end=${end},showinfo`;
    const sourceLog = await videoProcess(options.executor, options.binary, staging, [
      ...inputArgs, '-map', '0:v:0', '-an', '-vf', trim, '-vsync', '0', '-f', 'null', '-',
    ], options.signal, 30000);
    await writeFile(join(staging, 'source-inspection.log'), sourceLog, { flag: 'wx', mode: 0o600 });
    const sourceTimes = decodedVideoTimes(sourceLog);
    const lastDuration = decodedVideoFrames(sourceLog, 2).at(-1)!.durationSeconds;
    const terminalDuration = Math.min(lastDuration, Number(end) - sourceTimes.at(-1)!);
    if (!Number.isFinite(terminalDuration) || terminalDuration <= 0)
      throw Error('原始视频末帧时长不可确认，未推造视频时长');
    const log = await videoProcess(options.executor, options.binary, staging, [
      ...inputArgs,
      '-map', '0:v:0', '-an', '-sn', '-dn',
      '-vf', `${trim},setpts=PTS-STARTPTS,scale=w='min(1024,iw)':h='min(1024,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`,
      '-vsync', '0', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
      '-maxrate', '1800k', '-bufsize', '3600k', '-bf', '0', '-pix_fmt', 'yuv420p',
      '-enc_time_base', '1:1000000', '-video_track_timescale', '1000000',
      // FFmpeg passthrough encoding can lose packet duration at the final frame.
      // Preserve every PTS and explicitly bound the terminal display interval
      // by its actual decoded duration and the requested window end.
      '-bsf:v', `setts=duration=${terminalDuration.toFixed(6)}/TB`,
      '-use_editlist', '0', '-movflags', '+faststart', 'window.mp4',
    ], options.signal, 45000);
    await writeFile(join(staging, 'source-decode.log'), log, { flag: 'wx', mode: 0o600 });
    const sourceFrameSeconds = decodedVideoTimes(log);
    if (JSON.stringify(sourceFrameSeconds) !== JSON.stringify(sourceTimes))
      throw Error('原片解码与转码的帧次序变化');
    if (sourceFrameSeconds[0] < window.startSeconds - 1e-6 ||
      sourceFrameSeconds.at(-1)! >= Number(end) + 1e-6)
      throw Error('实际视频帧超出选定原始时间窗口');
    const bytes = await readFile(join(staging, 'window.mp4'));
    const measured = inspectEvidenceMp4(bytes);
    const checked = await videoProcess(options.executor, options.binary, staging, [
      '-i', 'window.mp4', '-map', '0:v:0', '-an', '-vf', 'showinfo', '-vsync', '0', '-f', 'null', '-',
    ], options.signal, 30000);
    const delivered = decodedVideoTimes(checked);
    if (delivered.length !== sourceFrameSeconds.length || measured.frameCount !== delivered.length ||
      delivered.some((seconds, i) => Math.abs(seconds - measured.frameSeconds[i]) > 0.00001 ||
        Math.abs(seconds - (sourceFrameSeconds[i] - sourceFrameSeconds[0])) > 0.00002))
      throw Error('传输视频与原始逐帧PTS不匹配，未提交模型');
    const sample = {
      version: 'continuous-video-window-v2' as const, id,
      sourceSha256: hash(options.source), decoderSha256: options.binary.sha256, window,
      sourceFrameSeconds, seekFrameSeconds, sourceTimeline: videoTimeline(sourceFrameSeconds),
      terminalSourceDurationSeconds: lastDuration, terminalDeliveredDurationSeconds: terminalDuration,
      mp4: { sha256: hash(bytes), bytes: bytes.length, ...measured },
      offsetSeconds: sourceFrameSeconds[0],
      modelSamplingFps: window.fps,
      audioAnalyzed: false as const, acceptance: false as const,
      limitation: '模型最多5fps抽帧；逐帧解码证明传输谱系，不能证明模型看过全部帧或音频同步。',
    };
    const receipt = { ...sample, manifestSha256: hash(JSON.stringify(sample)) };
    // An existing saved window must remain unchanged; no-clobber prevents
    // overwriting evidence on regeneration. Readers recheck every byte.
    const save = async (name: string, value: Buffer | string) => {
      const path = join(options.folder, id + name);
      try { await writeFile(path, value, { flag: 'wx', mode: 0o600 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (!Buffer.from(value).equals(await readFile(path))) throw Error('已保存视频窗口已变化');
      }
    };
    await save('.mp4', bytes);
    await save('.json', JSON.stringify(receipt));
    sealed = true;
    return { bytes, sample: receipt };
  } catch (error) {
    await writeFile(join(staging, 'failure.json'), JSON.stringify({
      id, window, error: error instanceof Error ? error.message : '视频窗口处理失败',
      sourceSha256: hash(options.source), providerCalls: 0, acceptance: false,
    }), { flag: 'wx', mode: 0o600 }).catch(() => {});
    throw error;
  } finally {
    if (sealed) await rm(staging, { recursive: true, force: true });
  }
}
