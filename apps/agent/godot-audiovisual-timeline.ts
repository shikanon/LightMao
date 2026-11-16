import { createHash } from 'node:crypto';
import { inspectGodotMovieContainer } from './godot-movie.ts';
import { pcm16WavLayout } from '../../packages/shared/wav.ts';
import { godotMovieLimits } from '../../packages/shared/godot-movie.ts';
import type { EngineService } from './engines.ts';
import type { GodotInputEvidence } from './godot-playtest-replay.ts';
import type { NativePlaytestAudioSample, PlaytestJob } from '../../packages/shared/types.ts';
import type { NativePlaytestVideoSample } from '../../packages/shared/playtest-video.ts';
import { perceptionResult, type PerceptionJob } from '../../packages/shared/perception.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
function must(v: unknown, reason: string): asserts v { if (!v) throw Error(reason); }
type Movie = Awaited<ReturnType<EngineService['movie']>>;
export interface NativeAudiovisualEvidence {
  playtest: PlaytestJob;
  movie: Movie;
  video: { bytes: Buffer; metadata: NativePlaytestVideoSample };
  audio: { bytes: Buffer; metadata: NativePlaytestAudioSample }[];
  inputs: GodotInputEvidence;
}

/** Read native AVI stream headers by chunk boundaries, never a byte substring
 * in a JPEG. Godot's strh is 48 bytes, not the more usual 56-byte form. */
function nativeStreamHeaders(bytes: Buffer) {
  const streams: { header: Buffer; format: Buffer }[] = [];
  let main: Buffer | undefined;
  for (let p = 12; p + 12 <= bytes.length;) {
    const size = bytes.readUInt32LE(p + 4), end = p + 8 + size;
    if (bytes.toString('ascii', p, p + 4) === 'LIST' &&
      bytes.toString('ascii', p + 8, p + 12) === 'hdrl') {
      must(!main && streams.length === 0, '原生音画流头重复');
      let q = p + 12;
      for (; q + 8 <= end;) {
        const n = bytes.readUInt32LE(q + 4), next = q + 8 + n;
        must(next <= end, '原生音画流头截断');
        const tag = bytes.toString('ascii', q, q + 4);
        if (tag === 'avih') {
          must(!main && n >= 40, '原生音画主流头无效');
          main = bytes.subarray(q + 8, next);
        } else if (tag === 'LIST' && bytes.toString('ascii', q + 8, q + 12) === 'strl') {
          let header: Buffer | undefined, format: Buffer | undefined, r = q + 12;
          for (; r + 8 <= next;) {
            const length = bytes.readUInt32LE(r + 4), last = r + 8 + length;
            must(last <= next, '原生音画单流头截断');
            const kind = bytes.toString('ascii', r, r + 4);
            if (kind === 'strh') { must(!header && length >= 48, '原生音画单流头重复或过短');
              header = bytes.subarray(r + 8, last); }
            if (kind === 'strf') { must(!format, '原生音画流格式重复'); format = bytes.subarray(r + 8, last); }
            r = last + length % 2;
          }
          must(r === next && header && format, '原生音画流格式不完整');
          streams.push({ header, format });
        }
        q = next + n % 2;
      }
      must(q === end, '原生音画主流头存在未解析字节');
    }
    p = end + size % 2;
  }
  must(main && streams.length === 2, '原生音画需要唯一原始视频与PCM流');
  return { main, video: streams[0], audio: streams[1] };
}

/** The validated terminal AVI index supplies actual byte positions. Native
 * stream scale/rate supplies time; each original audio block is also compared
 * byte-for-byte with the sealed, unresampled mixed PCM. */
export function nativeAudiovisualBlocks(movie: Movie) {
  const entries = inspectGodotMovieContainer(movie.bytes);
  const { main, video, audio } = nativeStreamHeaders(movie.bytes), receipt = movie.metadata;
  const pcm = pcm16WavLayout(movie.pcm, godotMovieLimits.pcmBytes, 60);
  const v = video.header, a = audio.header, vf = video.format, af = audio.format;
  must(v.toString('ascii', 0, 8) === 'vidsMJPG' && v.readUInt32LE(20) === 1 &&
    v.readUInt32LE(24) === 60 && v.readUInt32LE(28) === 0 &&
    v.readUInt32LE(32) === receipt.video.frameCount &&
    vf.length >= 40 && vf.readInt32LE(4) === receipt.viewport.width &&
    vf.readInt32LE(8) === receipt.viewport.height && vf.toString('ascii', 16, 20) === 'MJPG' &&
    // Installed Godot writes avih.dwStreams=1 while writing two complete strl
    // headers and indexed 00db/01wb pairs. The actual headers/blocks establish
    // stream cardinality; this legacy field cannot replace them.
    main.readUInt32LE(16) === receipt.video.frameCount && [1, 2].includes(main.readUInt32LE(24)) &&
    main.readUInt32LE(32) === receipt.viewport.width && main.readUInt32LE(36) === receipt.viewport.height,
  '原生音画实际视频流的帧数、尺寸或固定时钟不符');
  must(a.toString('ascii', 0, 4) === 'auds' && af.length >= 16 &&
    af.readUInt16LE(0) === 1 && af.readUInt16LE(2) === pcm.channels &&
    af.readUInt32LE(4) === pcm.sampleRate && af.readUInt32LE(8) === pcm.sampleRate * pcm.blockBytes &&
    af.readUInt16LE(12) === pcm.blockBytes && af.readUInt16LE(14) === 16 &&
    a.readUInt32LE(20) === pcm.blockBytes && a.readUInt32LE(24) === pcm.sampleRate * pcm.blockBytes &&
    a.readUInt32LE(28) === 0 && a.readUInt32LE(32) === pcm.frameCount &&
    a.readUInt32LE(44) === pcm.blockBytes &&
    pcm.channels === receipt.pcm.channels && pcm.sampleRate === receipt.pcm.sampleRate &&
    pcm.frameCount === receipt.pcm.frameCount && entries.length === receipt.video.frameCount * 2,
  '原生音画实际PCM流格式、长度或采样时钟不符');
  let firstSample = 0;
  const frames = receipt.video.frameSeconds.map((seconds, frameIndex) => {
    const picture = entries[frameIndex * 2], sound = entries[frameIndex * 2 + 1];
    must(picture.tag === '00db' && sound.tag === '01wb' && sound.size % pcm.blockBytes === 0,
      '原生音画块顺序或采样布局不符');
    const jpeg = movie.bytes.subarray(picture.dataOffset, picture.dataOffset + picture.size);
    must(jpeg[0] === 255 && jpeg[1] === 216 && jpeg[2] === 255 &&
      jpeg.at(-2) === 255 && jpeg.at(-1) === 217, '原生音画原视频块不是完整JPEG');
    const frameCount = sound.size / pcm.blockBytes, endSample = firstSample + frameCount;
    must(Number.isSafeInteger(frameCount) && frameCount > 0 && endSample <= pcm.frameCount &&
      firstSample * 60 === frameIndex * pcm.sampleRate &&
      endSample * 60 === (frameIndex + 1) * pcm.sampleRate &&
      seconds === frameIndex / 60 &&
      movie.bytes.subarray(sound.dataOffset, sound.dataOffset + sound.size)
        .equals(pcm.data.subarray(firstSample * pcm.blockBytes, endSample * pcm.blockBytes)),
    '原生音画原始块与全部混音PCM采样/固定时钟不符');
    const row = {
      frameIndex, seconds,
      video: { dataOffset: picture.dataOffset, bytes: picture.size, sha256: sha(jpeg) },
      audio: { dataOffset: sound.dataOffset, bytes: sound.size,
        sha256: sha(movie.bytes.subarray(sound.dataOffset, sound.dataOffset + sound.size)),
        pcmDataOffset: pcm.dataOffset + firstSample * pcm.blockBytes,
        ptsSamples: firstSample, firstSample, frameCount, endSample },
    };
    firstSample = endSample; return row;
  });
  must(firstSample === pcm.frameCount, '原生音画漏映射原始混音采样');
  return { frames, sha256: sha(JSON.stringify(frames)), pcmDataOffset: pcm.dataOffset };
}

export function nativeAudiovisualTimeline(evidence: NativeAudiovisualEvidence) {
  const { movie, inputs, playtest, audio } = evidence, receipt = movie.metadata;
  must(playtest.engineJobId === receipt.engineJobId && playtest.projectId === receipt.projectId &&
    playtest.sourceSha256 === receipt.sourceSha256 && inputs.engineJobId === receipt.engineJobId &&
    inputs.sourceSha256 === receipt.sourceSha256 && inputs.commandsSha256 === receipt.commandsSha256 &&
    inputs.observationsSha256 === receipt.observationsSha256 && inputs.driverSha256 === receipt.driverSha256,
  '原生音画与真实完成输入父谱系不符');
  const blocks = nativeAudiovisualBlocks(movie);
  const modelFrameCount = Math.round(receipt.pcm.frameCount * 24000 / receipt.pcm.sampleRate);
  let position = 0;
  const audioClips = audio.map(({ metadata: clip }, index) => {
    must(clip.id === 'audio-' + index && index < 2 && clip.sampleRate === 24000 && clip.channels === 1 &&
      clip.playtestId === playtest.id && clip.projectId === playtest.projectId &&
      clip.sessionId === playtest.sessionId && clip.sourceSha256 === receipt.sourceSha256 &&
      clip.parent.engineJobId === receipt.engineJobId && clip.parent.movieManifestSha256 === receipt.manifestSha256 &&
      JSON.stringify(clip.parent.container) === JSON.stringify(receipt.container) &&
      JSON.stringify(clip.parent.exactPcm) === JSON.stringify({
        sha256: receipt.pcm.sha256, bytes: receipt.pcm.bytes,
        sampleRate: receipt.pcm.sampleRate, channels: receipt.pcm.channels,
      }) && clip.offsetSeconds === position / 24000 &&
      clip.frameCount === Math.min(720000, modelFrameCount - position),
    '原生音画24kHz衍生父采样位置不符');
    const row = { id: clip.id, manifestSha256: clip.manifestSha256, sha256: clip.sha256, bytes: clip.bytes,
      offsetSeconds: clip.offsetSeconds, firstSample: position, endSample: position + clip.frameCount,
      frameCount: clip.frameCount };
    position = row.endSample; return row;
  });
  must(position === modelFrameCount && audioClips.length > 0, '原生音画未保留完整模型衍生采样');
  for (const observation of inputs.observations) {
    must(Number.isSafeInteger(observation.engineFrame) && observation.engineFrame! < blocks.frames.length,
      '原生音画输入观测帧超出原容器');
    if (observation.renderedFrame !== undefined)
      must(observation.renderedFrame === observation.engineFrame &&
        observation.renderedFrame < blocks.frames.length, '原生音画完成绘制帧不符');
  }
  return {
    blocks, audioClips, modelFrameCount,
    parent: { engineJobId: receipt.engineJobId, movieManifestSha256: receipt.manifestSha256,
      container: receipt.container, exactPcm: receipt.pcm, blocksSha256: blocks.sha256,
      commandsSha256: inputs.commandsSha256, observationsSha256: inputs.observationsSha256,
      driverSha256: inputs.driverSha256 },
  };
}

export function nativeAudiovisualTimelinePage(evidence: NativeAudiovisualEvidence,
  view: 'video' | 'audio', offset: number, limit: number) {
  must(['video', 'audio'].includes(view) && Number.isInteger(offset) && offset >= 0 &&
    offset <= godotMovieLimits.frames && Number.isInteger(limit) && limit >= 1 && limit <= 32,
  '原生音画时间轴分页参数无效');
  const timeline = nativeAudiovisualTimeline(evidence), { inputs, movie } = evidence;
  const rate = movie.metadata.pcm.sampleRate;
  const rows = timeline.blocks.frames.slice(offset, offset + limit).map((frame, i) => {
    const observed = inputs.observations.filter(o => o.renderedFrame === frame.frameIndex).map(o => ({
      observationId: o.id, engineFrame: o.engineFrame, renderedFrame: o.renderedFrame,
      stateSha256: sha(JSON.stringify(o.state)), stateProvenance: 'game-declared-untrusted',
    }));
    const commands = inputs.commands.flatMap((command, commandIndex) => {
      const after = inputs.observations.find(o => o.id === command.afterObservationId);
      return after?.renderedFrame === frame.frameIndex ? [{ commandIndex, ...command,
        completionObservationId: after.id, completionRenderedFrame: after.renderedFrame }] : [];
    });
    const modelStartSample = Math.round(frame.audio.firstSample * 24000 / rate);
    const modelEndSample = Math.min(timeline.modelFrameCount, Math.round(frame.audio.endSample * 24000 / rate));
    const modelRanges = timeline.audioClips.flatMap(clip => {
      const start = Math.max(clip.firstSample, modelStartSample), end = Math.min(clip.endSample, modelEndSample);
      return end > start ? [{ audioClipId: clip.id, startSample: start - clip.firstSample,
        endSample: end - clip.firstSample }] : [];
    });
    return {
      index: offset + i, frameIndex: frame.frameIndex, seconds: frame.seconds,
      endSeconds: (frame.frameIndex + 1) / 60,
      ...(view === 'video' ? { video: frame.video } : {
        ...frame.audio, modelStartSample, modelEndSample, modelRanges,
      }),
      renderedObservations: observed, completedCommands: commands,
    };
  });
  return {
    version: 'godot-audiovisual-timeline-page-v1', playtestId: evidence.playtest.id,
    sourceSha256: movie.metadata.sourceSha256, videoClipId: 'native-video',
    parent: timeline.parent, audioClips: timeline.audioClips,
    rawSampleRate: rate, rawChannels: movie.metadata.pcm.channels,
    rawFrameCount: movie.metadata.pcm.frameCount, modelSampleRate: 24000,
    modelFrameCount: timeline.modelFrameCount, view, offset, total: timeline.blocks.frames.length, rows,
    nextOffset: offset + rows.length < timeline.blocks.frames.length ? offset + rows.length : null,
    clock: 'fixed-engine-time', mapping: 'original-avi-blocks-and-frame-order-resample-quantized',
    maximumModelSampleRoundingSeconds: 1 / 24000,
    semanticSynchronization: 'unverified', acceptance: false,
    limitation: '原AVI块和混音PCM逐字核对；24kHz音轨经过降混/重采样。完成输入对应完成绘制观测，不能推断所有中间状态、可辨事件同一性或音画同步。旧驱动无renderedFrame时不推断画面。',
  };
}

// Only remove floating-point arithmetic noise at exact integer samples.
const integerNoise = (v: number) => Math.abs(v - Math.round(v)) < 1e-7 ? Math.round(v) : v;
export function nativeAudioObservationPage(evidence: NativeAudiovisualEvidence,
  audio: NativePlaytestAudioSample, job: PerceptionJob,
  window: { startSample: number; endSample: number; offsetSeconds: number },
  observationIndex: number, offset: number, limit: number) {
  const timeline = nativeAudiovisualTimeline(evidence);
  const clip = timeline.audioClips.find(c => c.id === audio.id);
  must(clip && Number.isInteger(observationIndex) && observationIndex >= 0 && observationIndex < 32 &&
    Number.isInteger(offset) && offset >= 0 && offset <= godotMovieLimits.frames &&
    Number.isInteger(limit) && limit >= 1 && limit <= 32 &&
    Number.isSafeInteger(window.startSample) && Number.isSafeInteger(window.endSample) &&
    window.startSample >= 0 && window.endSample <= audio.frameCount &&
    window.endSample > window.startSample &&
    window.offsetSeconds === audio.offsetSeconds + window.startSample / audio.sampleRate,
  '原生音频观测采样窗口或分页参数无效');
  const result = job.status === 'completed' && job.result ? perceptionResult.parse(job.result) : undefined;
  const observation = result?.observations[observationIndex];
  const base = {
    version: 'godot-audiovisual-observation-times-v1', playtestId: evidence.playtest.id,
    sourceSha256: evidence.playtest.sourceSha256, videoClipId: 'native-video', audioClipId: audio.id,
    parent: timeline.parent,
    perception: { id: job.id, status: job.status, inputSha256: job.inputSha256,
      ...(job.outputSha256 ? { outputSha256: job.outputSha256 } : {}) },
    observationIndex, ...(observation ? { observation, observationSha256: sha(JSON.stringify(observation)) } : {}),
    unknowns: result?.unknowns ?? [], normalizationNotes: job.normalizationNotes ?? [],
    observationTimeSource: 'canonical-perception-result', modelWindow: window, modelParentFirstSample: clip.firstSample,
    rawSampleRate: evidence.movie.metadata.pcm.sampleRate, rawChannels: evidence.movie.metadata.pcm.channels,
    modelSampleRate: audio.sampleRate,
    clock: 'fixed-engine-time', mapping: 'original-avi-blocks-and-frame-order-resample-quantized',
    maximumModelSampleRoundingSeconds: 1 / audio.sampleRate,
    modelTimingAccuracy: 'unknown', semanticSynchronization: 'unverified', acceptance: false,
  };
  const unavailable = (reason: string) => ({
    ...base, status: 'unmapped' as const, reason, offset, total: 0, rows: [], nextOffset: null,
  });
  if (!result) return unavailable('job-not-completed');
  if (!observation) return unavailable('observation-not-present');
  if (observation.evidenceId !== 'actual-audio') return unavailable('different-evidence');
  const { startSeconds: start, endSeconds: end } = observation;
  if (start === undefined && end === undefined) return unavailable('observation-without-time');
  const kind = start === undefined || end === undefined || start === end ? 'point' : 'interval';
  const first = integerNoise(((start ?? end!) - window.offsetSeconds) * audio.sampleRate);
  const last = integerNoise(((end ?? start!) - window.offsetSeconds) * audio.sampleRate);
  const length = window.endSample - window.startSample;
  if (!Number.isFinite(first) || !Number.isFinite(last) || first < 0 || last < first || last > length)
    return unavailable('observation-outside-model-window');
  if (kind === 'point' && first === length) return unavailable('point-at-exclusive-window-end');
  const localStart = window.startSample + (kind === 'point' ? Math.round(first) : Math.floor(first));
  const localEnd = kind === 'point' ? localStart : window.startSample + Math.ceil(last);
  if (kind === 'point' && localStart >= window.endSample) return unavailable('point-rounds-to-exclusive-window-end');
  const globalStart = clip.firstSample + localStart, globalEnd = clip.firstSample + localEnd;
  const rate = evidence.movie.metadata.pcm.sampleRate, blockBytes = evidence.movie.metadata.pcm.channels * 2;
  const segments = timeline.blocks.frames.flatMap(frame => {
    const a = Math.round(frame.audio.firstSample * audio.sampleRate / rate);
    const b = Math.min(timeline.modelFrameCount, Math.round(frame.audio.endSample * audio.sampleRate / rate));
    if (kind === 'point' ? globalStart < a || globalStart >= b : globalStart >= b || globalEnd <= a) return [];
    const modelStart = Math.max(a, globalStart), modelEnd = kind === 'point' ? modelStart : Math.min(b, globalEnd);
    const rawStart = kind === 'point' ? Math.round(modelStart * rate / audio.sampleRate)
      : Math.floor(modelStart * rate / audio.sampleRate);
    const rawEnd = kind === 'point' ? rawStart : Math.ceil(modelEnd * rate / audio.sampleRate);
    // A rounded point in the next raw block is not evidence for the previous
    // block. Never clamp to a neighbouring sample to manufacture coverage.
    if (rawStart < frame.audio.firstSample || rawStart >= frame.audio.endSample ||
      rawEnd > frame.audio.endSample) return [];
    return [{
      frameIndex: frame.frameIndex, modelStartSample: modelStart - clip.firstSample,
      modelEndSample: modelEnd - clip.firstSample, globalModelStartSample: modelStart, globalModelEndSample: modelEnd,
      ptsStartSample: rawStart, ptsEndSample: rawEnd, seconds: rawStart / rate, endSeconds: rawEnd / rate,
      containerDataOffset: frame.audio.dataOffset + (rawStart - frame.audio.firstSample) * blockBytes,
      pcmDataOffset: timeline.blocks.pcmDataOffset + rawStart * blockBytes,
      sampleBytes: (kind === 'point' ? 1 : rawEnd - rawStart) * blockBytes,
      originalAudioBlockSha256: frame.audio.sha256,
    }];
  });
  if (!segments.length) return unavailable('no-covered-audio-frame');
  const rows = segments.slice(offset, offset + limit).map((row, i) => ({ index: offset + i, ...row }));
  return {
    ...base, status: 'mapped' as const, timing: { kind, startSample: localStart, endSample: localEnd,
      globalStartSample: globalStart, globalEndSample: globalEnd },
    offset, total: segments.length, rows, nextOffset: offset + rows.length < segments.length ? offset + rows.length : null,
    limitation: '原始混音PCM与原AVI块逐字一致；模型WAV为24kHz降混/重采样，采样量化不证明模型事件精度或音画对应。点为单采样，区间末端不包含。',
  };
}
