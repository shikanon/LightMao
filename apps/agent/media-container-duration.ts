import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { runMediaProcess } from './media-runtime.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import type { IsolatedExecutor } from './isolation.ts';

/** A missing container Duration is common for native MediaRecorder WebM.
 * Decode to EOF, with bounded time/output/frame/PTS budgets. The maximum
 * observed PTS/known exclusive endpoint is a usable source-clock bound, not
 * continuous coverage or the display duration of the last video frame. */
export async function observeContainerDuration(options: {
  executor: IsolatedExecutor; binary: { path: string; sha256: string };
  root: string; filename: string; signal?: AbortSignal;
  hasVideo: boolean; hasAudio: boolean; run: typeof runMediaProcess;
}) {
  const { executor, binary, root, filename, signal, hasVideo, hasAudio } = options;
  if (!hasVideo && !hasAudio) throw Error('参考资料没有可观察的媒体轨道');
  const original = await readFile(join(root, filename), { signal });
  if (!original.length || original.length > 256 * 1024 * 1024) throw Error('参考资料超过原始字节预算');
  const sha = (v: Buffer) => createHash('sha256').update(v).digest('hex');
  const sourceSha256 = sha(original);
  const videoHash = createHash('sha256'), audioHash = createHash('sha256');
  let videoCount = 0, videoStart = Infinity, videoEnd = 0, unknownVideoDurations = 0;
  let audioCount = 0, audioStart = Infinity, audioEnd = 0, samples = 0, sampleRate = 0, channels = 0;
  let observedBytes = 0;
  const observe = {
    maxOutputBytes: 128 * 1024 * 1024,
    stderrLine: line => {
      observedBytes += Buffer.byteLength(line) + 1;
      if (observedBytes > 128 * 1024 * 1024) throw Error('媒体EOF观察超过输出预算');
      if (/\[Parsed_showinfo_/u.test(line) && /\bn:\s*/u.test(line)) {
        const frame = /\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\S+\s+duration:\s*(-?\d+)/u.exec(line);
        if (!frame) throw Error('无声明时长的视频帧缺少实际PTS或排他末端');
        const [n, pts, duration] = frame.slice(1).map(Number);
        if (![n, pts, duration].every(Number.isSafeInteger) || n !== videoCount || pts < 0 ||
            duration < 0 || pts + duration > 1800 * 1_000_000 || videoCount >= 1_000_000)
          throw Error('无声明时长的视频实际PTS、帧计数或30分钟预算不符');
        videoCount++; videoStart = Math.min(videoStart, pts); videoEnd = Math.max(videoEnd, pts + duration);
        if (!duration) unknownVideoDurations++;
        videoHash.update(JSON.stringify({ pts, duration }) + '\n');
      }
      if (/\[Parsed_ashowinfo_/u.test(line) && /\bn:/u.test(line)) {
        const frame = /\bn:(\d+)\s+pts:(-?\d+)\s+pts_time:\S+.*?\bchannels:(\d+)\s+chlayout:\S+\s+rate:(\d+)\s+nb_samples:(\d+)/u.exec(line);
        if (!frame) throw Error('无声明时长的音频帧缺少实际PTS或排他末端');
        const [n, pts, ch, sr, count] = frame.slice(1).map(Number);
        sampleRate ||= sr; channels ||= ch;
        if (![n, pts, ch, sr, count].every(Number.isSafeInteger) || n !== audioCount || pts < 0 ||
            count <= 0 || sr < 8000 || sr > 384000 || ch < 1 || ch > 64 ||
            sr !== sampleRate || ch !== channels || pts + count > sr * 1800 ||
            samples + count > sr * 1800 || audioCount >= 1_000_000)
          throw Error('无声明时长的音频实际PTS、采样计数或30分钟预算不符');
        audioCount++; audioStart = Math.min(audioStart, pts); audioEnd = Math.max(audioEnd, pts + count); samples += count;
        audioHash.update(JSON.stringify({ pts, frameCount: count }) + '\n');
      }
    },
  } satisfies NonNullable<Parameters<typeof runMediaProcess>[6]>;
  // Separate stream processes keep FFmpeg's concurrent filter stderr writers
  // from interleaving two timestamp records into one undecidable line.
  if (hasVideo) await options.run(executor, binary, root, [
    '-xerror', '-err_detect', 'explode', '-copyts', '-i', filename,
    '-map', '0:v:0', '-an', '-vf', 'settb=1/1000000,showinfo', '-vsync', '0', '-f', 'null', '-',
  ], signal, 120000, observe);
  if (hasAudio) await options.run(executor, binary, root, [
    '-xerror', '-err_detect', 'explode', '-copyts', '-i', filename,
    '-map', '0:a:0', '-vn', '-af', 'asettb=1/sr,ashowinfo', '-f', 'null', '-',
  ], signal, 120000, observe);
  if ((hasVideo && !videoCount) || (hasAudio && !audioCount)) throw Error('媒体声明轨道没有完整实际解码帧');
  if (sha(await readFile(join(root, filename), { signal })) !== sourceSha256)
    throw Error('媒体时长观察中原始文件已变化');
  const durationSeconds = Math.max(videoEnd / 1_000_000, sampleRate ? audioEnd / sampleRate : 0);
  if (!(durationSeconds > 0 && durationSeconds <= 1800)) throw Error('参考媒体须具有30分钟以内的可确认时长');
  const durationEvidence: NonNullable<ReferenceMedia['durationEvidence']> = {
    version: 'media-container-duration-v1', sourceSha256, decoderSha256: binary.sha256,
    clock: 'original-container-pts', observation: 'decoded-to-eof', bound: 'maximum-observed-pts-or-known-exclusive-end',
    ...(videoCount ? { video: {
      timeBase: '1/1000000', frameCount: videoCount, firstPts: videoStart, endPts: videoEnd,
      unknownFrameDurations: unknownVideoDurations, framesSha256: videoHash.digest('hex'),
    } } : {}),
    ...(audioCount ? { audio: {
      sampleRate, channels, frameCount: audioCount, sampleCount: samples, firstPts: audioStart, endPts: audioEnd,
      framesSha256: audioHash.digest('hex'),
    } } : {}),
    durationSeconds, containerDuration: 'unknown', continuousCoverage: false, semanticSynchronization: 'unverified',
  };
  return { durationSeconds, durationEvidence };
}
