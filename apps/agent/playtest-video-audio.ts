import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { IsolatedExecutor } from './isolation.ts';
import { runMediaProcess } from './media-runtime.ts';
import { decodedVideoFrames, videoTimeline } from './video-evidence.ts';
import { inspectPcm16Wav } from '../../packages/shared/wav.ts';
import { browserAudiovisualParentSchema,
  type BrowserAudiovisualAudio, type PlaytestVideoSample } from '../../packages/shared/playtest-video.ts';
import type { PlaytestAudioSample, PlaytestJob } from '../../packages/shared/types.ts';

const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
function must(v: unknown, message: string): asserts v { if (!v) throw Error(message); }
const rawLimit = 6 * 1024 * 1024, modelLimit = 1_800_000;
/** Private native media only; reject symlinks, hard links, growth and truncation. */
async function readBounded(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    must(stat.isFile() && stat.nlink === 1 && stat.size <= limit, '音画父文件类型或预算无效');
    const bytes = Buffer.alloc(stat.size);
    let at = 0;
    while (at < bytes.length) {
      const read = await file.read(bytes, at, bytes.length - at, at);
      if (!read.bytesRead) break;
      at += read.bytesRead;
    }
    const after = await file.stat();
    must(at === stat.size && stat.size === after.size && stat.mtimeMs === after.mtimeMs &&
      stat.ctimeMs === after.ctimeMs, '音画父文件在读取中变化');
    return bytes;
  } finally { await file.close(); }
}

/** Integer audio PTS are explicitly expressed in 1/rate by asettb=1/sr.
 * Do not substitute rounded pts_time or infer continuity from sample count. */
function decodedAudioFrames(log: string, pcm: BrowserAudiovisualAudio['rawPcm']) {
  const rows = [...log.matchAll(/ashowinfo[^\n]*?\bn:(\d+)\s+pts:(-?\d+)[^\n]*?\bchannels:(\d+)[^\n]*?\brate:(\d+)\s+nb_samples:(\d+)/g)];
  must(rows.length > 0 && rows.length <= 1800, '联合音轨缺少有界真实音频帧');
  let firstSample = 0, previous = -1;
  const frames = rows.map((r, i) => {
    const ptsSamples = Number(r[2]), frameCount = Number(r[5]);
    must(Number(r[1]) === i && Number(r[3]) === pcm.channels && Number(r[4]) === pcm.sampleRate &&
      Number.isSafeInteger(ptsSamples) && ptsSamples >= 0 && ptsSamples > previous &&
      Number.isSafeInteger(frameCount) && frameCount > 0 && frameCount <= pcm.sampleRate,
    '联合音频帧来源、格式或时间无效');
    const frame = { ptsSamples, firstSample, frameCount };
    previous = ptsSamples; firstSample += frameCount;
    return frame;
  });
  must(firstSample === pcm.frameCount, '联合音频帧与实际原始PCM采样数不符');
  return frames;
}

export async function decodeCapturedAudiovisual(options: {
  executor: IsolatedExecutor; binary: { path: string; sha256: string };
  folder: string; filename: string; id: string;
}) {
  const sourcePath = join(options.folder, options.filename);
  const source = await readBounded(sourcePath, 4 * 1024 * 1024);
  let retainedLines = 0, outputBytes = 0;
  const deadline = Date.now() + 30000;
  const inspect = async (args: string[], suffix: string) => {
    const lines: string[] = [];
    must(deadline > Date.now(), '联合媒体解码超时');
    await runMediaProcess(options.executor, options.binary, options.folder, args,
      undefined, deadline - Date.now(), {
        maxOutputBytes: 1024 * 1024,
        stderrLine: line => {
          outputBytes += Buffer.byteLength(line) + 1;
          must(outputBytes <= 1024 * 1024, '联合媒体解码日志超出预算');
          if (/Stream #0:|Stream mapping:|config in time_base:|\bn:\s*\d+\s+pts:/.test(line)) {
            must(retainedLines++ < 3610, '联合媒体解码日志超出预算');
            lines.push(line);
          }
        },
      });
    const log = lines.join('\n');
    await writeFile(join(options.folder, options.id + suffix), log, { flag: 'wx', mode: 0o600 });
    return log;
  };
  // Concurrent showinfo/ashowinfo filters can interleave individual stderr
  // writes and lose a numbered record even when the PCM is complete. Inspect
  // each stream separately from the same sealed container, keeping the shared
  // output, line and inspection-time budgets and all strict frame checks.
  const videoLog = await inspect([
    '-xerror', '-copyts', '-i', options.filename,
    '-map', '0:v:0', '-vf', 'showinfo', '-vsync', '0', '-an', '-f', 'null', '-',
  ], '.video-decode.log');
  const audioLog = await inspect([
    '-xerror', '-copyts', '-i', options.filename,
    '-map', '0:a:0', '-vn', '-af', 'asettb=1/sr,ashowinfo',
    '-c:a', 'pcm_s16le', '-fs', String(rawLimit), options.id + '.audio-source.wav',
  ], '.audio-decode.log');
  // Only input stream headers count, excluding "Stream mapping" and outputs.
  for (const log of [videoLog, audioLog]) {
    must(log.includes('Stream mapping:'), '联合媒体缺少输入流边界');
    const inputLog = log.split('Stream mapping:')[0];
    must([...inputLog.matchAll(/Stream #0:\d+[^\n]*Video:/g)].length === 1 &&
      [...inputLog.matchAll(/Stream #0:\d+[^\n]*Audio:/g)].length === 1, '联合媒体需要唯一画面与音轨');
  }
  const video = decodedVideoFrames(videoLog, 2);
  const size = videoLog.match(/Video:.*?\b(\d{2,5})x(\d{2,5})\b/);
  must(size, '联合媒体缺少可确认尺寸');
  const raw = await readBounded(join(options.folder, options.id + '.audio-source.wav'), rawLimit);
  const rawPcm = { sha256: hash(raw), bytes: raw.length, ...inspectPcm16Wav(raw, rawLimit, 30.5) };
  const frames = decodedAudioFrames(audioLog, rawPcm);
  const firstSeconds = frames[0].ptsSamples / rawPcm.sampleRate;
  const last = frames.at(-1)!;
  const lastEndSeconds = (last.ptsSamples + last.frameCount) / rawPcm.sampleRate;
  must(lastEndSeconds - firstSeconds <= 30.5, '联合音轨原始PTS超出时长预算');
  // Decode the sealed raw PCM rather than a second live capture. Audio packet
  // timestamps stay in frames; the WAV contains decoded frame-order samples.
  await runMediaProcess(options.executor, options.binary, options.folder, [
    '-xerror', '-i', options.id + '.audio-source.wav', '-map', '0:a:0', '-vn',
    '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', '-fs', String(modelLimit),
    options.id + '.audio-model.wav',
  ], undefined, 30000);
  const model = await readBounded(join(options.folder, options.id + '.audio-model.wav'), modelLimit);
  const modelWav = { sha256: hash(model), bytes: model.length,
    ...inspectPcm16Wav(model, modelLimit, 30.5,
      { channels: 1, sampleRate: 24000, mismatch: '联合模型音轨需要24kHz单声道PCM16' }) };
  must(Math.abs(modelWav.durationSeconds - rawPcm.durationSeconds) <= 1 / 24000,
    '联合模型音轨转换采样时长不符');
  await runMediaProcess(options.executor, options.binary, options.folder, [
    '-xerror', '-copyts', '-i', options.filename, '-map', '0:a:0', '-vn', '-c:a', 'copy',
    '-fs', String(modelLimit), options.id + '.audio.webm',
  ], undefined, 30000);
  const webm = await readBounded(join(options.folder, options.id + '.audio.webm'), modelLimit);
  must(webm.subarray(0, 4).toString('hex') === '1a45dfa3' && webm.length + model.length <= modelLimit,
    '联合音轨衍生文件超过已有媒体预算');
  const audio: BrowserAudiovisualAudio = {
    clipId: 'audio-' + options.id.slice('video-'.length), rawPcm, frames,
    timelineSha256: hash(JSON.stringify(frames)), firstSeconds, lastEndSeconds,
    modelWav, audioWebm: { bytes: webm.length, sha256: hash(webm) },
    conversion: 'ffmpeg-mono-24000-pcm16', semanticSynchronization: 'unverified',
  };
  const current = await readBounded(sourcePath, 4 * 1024 * 1024);
  must(current.equals(source), '联合父容器在解码中变化');
  return { ...videoTimeline(video.map(v => v.seconds)), width: Number(size[1]), height: Number(size[2]), audio };
}

export function audiovisualAudioParent(video: PlaytestVideoSample) {
  must(video.audioCaptured === true && video.audio, '联合音画没有封存音轨');
  return browserAudiovisualParentSchema.parse({
    videoClipId: video.id, videoManifestSha256: video.manifestSha256,
    containerSha256: video.webm.sha256, containerBytes: video.webm.bytes,
    rawPcmSha256: video.audio.rawPcm.sha256, rawPcmBytes: video.audio.rawPcm.bytes,
    rawSampleRate: video.audio.rawPcm.sampleRate, rawChannels: video.audio.rawPcm.channels,
    rawTimelineSha256: video.audio.timelineSha256, conversion: video.audio.conversion,
  });
}

/** Read-only record matching; the file reader below separately rechecks bytes. */
export function audiovisualAudioParentMatches(job: PlaytestJob, sample: PlaytestAudioSample) {
  try {
    if (!sample.audiovisualParent) return job.videoSample?.includeAudio !== true;
    const video = job.videoCapture?.samples.find(v => v.id === sample.audiovisualParent!.videoClipId);
    if (!video?.audio || video.audioCaptured !== true) return false;
    const { manifestSha256, ...body } = video;
    return hash(JSON.stringify(body)) === manifestSha256 &&
      video.playtestId === job.id && video.projectId === job.projectId && video.sessionId === job.sessionId &&
      video.sourceSha256 === job.sourceSha256 &&
      sample.playtestId === job.id && sample.projectId === job.projectId && sample.sessionId === job.sessionId &&
      sample.sourceSha256 === job.sourceSha256 &&
      JSON.stringify(audiovisualAudioParent(video)) === JSON.stringify(sample.audiovisualParent) &&
      sample.id === video.audio.clipId && sample.captureSessionId === video.source.captureId &&
      sample.sourceWebContentsId === video.source.sourceWebContentsId && sample.sourceURL === video.source.sourceURL &&
      sample.startedAt === video.source.startedAt && sample.endedAt === video.endedAt &&
      sample.captureReadyAt === video.source.captureReadyAt &&
      sample.offsetSeconds === video.offsetSeconds + video.audio.firstSeconds &&
      sample.sha256 === video.audio.modelWav.sha256 && sample.bytes === video.audio.modelWav.bytes &&
      ['sampleRate', 'channels', 'frameCount', 'durationSeconds', 'rms', 'peak', 'silent'].every(k =>
        sample[k as keyof typeof video.audio.modelWav] === video.audio!.modelWav[k as keyof typeof video.audio.modelWav]) &&
      JSON.stringify(sample.webm) === JSON.stringify({ mime: 'audio/webm', ...video.audio.audioWebm });
  } catch { return false; }
}

export async function readAudiovisualAudioParent(directory: string, job: PlaytestJob, sample: PlaytestAudioSample) {
  must(audiovisualAudioParentMatches(job, sample), '音轨与联合音画父清单不符');
  if (!sample.audiovisualParent) return;
  const video = job.videoCapture!.samples.find(v => v.id === sample.audiovisualParent!.videoClipId)!;
  const manifest = await readBounded(join(directory, video.id + '.json'), 256000);
  must(JSON.stringify(JSON.parse(manifest.toString())) === JSON.stringify(video), '联合父录像原清单已变化');
  const original = await readBounded(join(directory, video.id + '.webm'), 4 * 1024 * 1024);
  must(original.length === video.webm.bytes && hash(original) === video.webm.sha256, '联合父容器实际字节已变化');
  const raw = await readBounded(join(directory, video.id + '.audio-source.wav'), rawLimit);
  must(raw.length === video.audio!.rawPcm.bytes && hash(raw) === video.audio!.rawPcm.sha256 &&
    hash(JSON.stringify(video.audio!.frames)) === video.audio!.timelineSha256,
  '联合父音轨实际PCM或PTS已变化');
  const pcm = inspectPcm16Wav(raw, rawLimit, 30.5);
  must(Object.entries(pcm).every(([k, v]) => video.audio!.rawPcm[k as keyof typeof pcm] === v),
    '联合父PCM采样计量已变化');
  return { video, bytes: raw, frames: video.audio!.frames };
}

export async function sealAudiovisualAudio(directory: string, job: PlaytestJob, video: PlaytestVideoSample) {
  must(video.audio, '没有联合捕获音轨');
  const model = await readBounded(join(directory, video.id + '.audio-model.wav'), modelLimit);
  const webm = await readBounded(join(directory, video.id + '.audio.webm'), modelLimit);
  must(hash(model) === video.audio.modelWav.sha256 && hash(webm) === video.audio.audioWebm.sha256,
    '联合捕获模型音轨在封存前变化');
  const body: Omit<PlaytestAudioSample, 'manifestSha256'> = {
    id: video.audio.clipId, playtestId: job.id, projectId: job.projectId, sessionId: job.sessionId,
    sourceSha256: job.sourceSha256, captureSessionId: video.source.captureId,
    sourceWebContentsId: video.source.sourceWebContentsId, sourceURL: video.source.sourceURL,
    startedAt: video.source.startedAt, endedAt: video.endedAt, captureReadyAt: video.source.captureReadyAt,
    observationTiming: 'request-and-collection', offsetSeconds: video.offsetSeconds + video.audio.firstSeconds,
    ...inspectPcm16Wav(model, modelLimit, 30.5,
      { channels: 1, sampleRate: 24000, mismatch: '联合模型PCM格式变化' }),
    mime: 'audio/wav', sha256: hash(model), bytes: model.length,
    webm: { mime: 'audio/webm', ...video.audio.audioWebm },
    startObservation: video.startObservation, ...(video.endObservation ? { endObservation: video.endObservation } : {}),
    provenance: 'host-webcontents-audio-capture', audiovisualParent: audiovisualAudioParent(video),
    playbackMuted: true, acceptance: false,
  };
  const sample = { ...body, manifestSha256: hash(JSON.stringify(body)) };
  await writeFile(join(directory, sample.id + '.wav'), model, { flag: 'wx', mode: 0o600 });
  await writeFile(join(directory, sample.id + '.webm'), webm, { flag: 'wx', mode: 0o600 });
  await writeFile(join(directory, sample.id + '.json'), JSON.stringify(sample), { flag: 'wx', mode: 0o600 });
  return sample;
}

export function audiovisualTimelinePage(video: PlaytestVideoSample, audio: PlaytestAudioSample,
  view: 'video' | 'audio', offset: number, limit: number) {
  must(video.audio && video.audioCaptured && audio.audiovisualParent &&
    Number.isInteger(offset) && offset >= 0 && offset <= 1800 &&
    Number.isInteger(limit) && limit >= 1 && limit <= 32, '联合音画时间轴参数无效');
  const total = view === 'video' ? video.timeline.frameCount : video.audio.frames.length;
  const rows = view === 'video'
    ? video.timeline.frameSeconds.slice(offset, offset + limit).map((seconds, i) => ({
      index: offset + i, seconds,
    }))
    : video.audio.frames.slice(offset, offset + limit).map((frame, i) => ({
      index: offset + i, ...frame, seconds: frame.ptsSamples / video.audio!.rawPcm.sampleRate,
      endSeconds: (frame.ptsSamples + frame.frameCount) / video.audio!.rawPcm.sampleRate,
      modelStartSample: Math.round(frame.firstSample * 24000 / video.audio!.rawPcm.sampleRate),
      modelEndSample: Math.min(audio.frameCount,
        Math.round((frame.firstSample + frame.frameCount) * 24000 / video.audio!.rawPcm.sampleRate)),
    }));
  return {
    version: 'browser-audiovisual-timeline-page-v1', playtestId: video.playtestId,
    sourceSha256: video.sourceSha256, videoClipId: video.id, audioClipId: audio.id,
    parent: audio.audiovisualParent,
    videoFirstSeconds: video.timeline.firstSeconds, videoLastSeconds: video.timeline.lastSeconds,
    rawAudioFirstSeconds: video.audio.firstSeconds, rawAudioLastEndSeconds: video.audio.lastEndSeconds,
    rawSampleRate: video.audio.rawPcm.sampleRate, rawChannels: video.audio.rawPcm.channels,
    modelSampleRate: audio.sampleRate, modelFrameCount: audio.frameCount,
    view, offset, total, rows, nextOffset: offset + rows.length < total ? offset + rows.length : null,
    clock: 'original-container-pts', mapping: 'decoded-frame-order-resample-quantized',
    maximumModelSampleRoundingSeconds: 1 / 24000,
    semanticSynchronization: 'unverified', acceptance: false,
    limitation: '原始音频帧PTS可能有间隙或重叠，WAV为解码帧序；用逐帧映射核对像素与可辨声音事件，不能由同容器或相同时长推定同步。',
  };
}
