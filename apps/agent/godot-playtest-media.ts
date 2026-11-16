import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PlaytestJob, NativePlaytestAudioSample } from '../../packages/shared/types.ts';
import type { NativePlaytestVideoSample } from '../../packages/shared/playtest-video.ts';
import type { EngineService } from './engines.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { runMediaProcess } from './media-runtime.ts';
import { inspectPcm16Wav, selectPcm16Wav } from '../../packages/shared/wav.ts';
import { inspectCapturedWav } from './playtest-audio.ts';
import { godotMovieReceiptSchema } from '../../packages/shared/godot-movie.ts';
import type { Store } from '../../packages/shared/store.ts';
import type { EngineJob } from '../../packages/shared/types.ts';
import { readBoundedGodotFile } from './godot-movie.ts';
const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
function must(v: unknown, reason: string): asserts v { if (!v) throw Error(reason); }
type Movie = Awaited<ReturnType<EngineService['movie']>>;
export function nativePlaytestAudioParentMatches(
  store: Pick<Store, 'get'>, owner: string, play: PlaytestJob, sample: NativePlaytestAudioSample,
) {
  try {
    const engine = store.get<EngineJob>('engine-job', sample.parent.engineJobId, owner);
    if (engine?.nativeMovie?.status !== 'available' || engine.status !== 'completed' ||
      play.engineJobId !== engine.id || play.nativeMedia?.status !== 'available') return false;
    const movie = godotMovieReceiptSchema.parse(engine.nativeMovie.receipt);
    const { manifestSha256, ...body } = movie;
    return hash(JSON.stringify(body)) === manifestSha256 &&
      movie.engineJobId === engine.id && movie.projectId === play.projectId &&
      movie.sourceSha256 === play.sourceSha256 && engine.snapshot?.sha256 === movie.sourceSha256 &&
      movie.engine.sha256 === engine.executableSha256 && movie.engine.version === engine.version &&
      JSON.stringify(play.nativeMedia.movie) === JSON.stringify(movie) &&
      sample.parent.movieManifestSha256 === manifestSha256 &&
      JSON.stringify(sample.parent.container) === JSON.stringify(movie.container) &&
      JSON.stringify(sample.parent.exactPcm) === JSON.stringify({
        sha256: movie.pcm.sha256, bytes: movie.pcm.bytes,
        sampleRate: movie.pcm.sampleRate, channels: movie.pcm.channels,
      });
  } catch { return false; }
}
/** Only derivatives are written in the playtest directory. The original
 * container, full PCM and complete decoding evidence stay in the engine job. */
export async function sealNativePlaytestMedia(options: {
  directory: string; job: PlaytestJob; movie: Movie; executor: IsolatedExecutor;
  binary: { path: string; sha256: string };
}) {
  const { job, movie } = options, receipt = movie.metadata;
  must(receipt.engineJobId === job.engineJobId && receipt.projectId === job.projectId &&
    receipt.sourceSha256 === job.sourceSha256, '原生试玩与实际录像源身份不符');
  await writeFile(join(options.directory, 'native-parent.wav'), movie.pcm, { flag: 'wx', mode: 0o600 });
  await runMediaProcess(options.executor, options.binary, options.directory, [
    '-xerror', '-i', 'native-parent.wav', '-map', '0:a:0', '-vn',
    '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', '-fs', String(60 * 48000 + 4096), 'native-model.wav',
  ], undefined, 30000);
  const model = await readBoundedGodotFile(join(options.directory, 'native-model.wav'), 60 * 48000 + 4096);
  const full = inspectPcm16Wav(model, 60 * 48000 + 4096, 60,
    { channels: 1, sampleRate: 24000, mismatch: '原生模型音轨转换格式不符' });
  must(Math.abs(full.durationSeconds - receipt.pcm.durationSeconds) <= 1 / 24000,
    '原生模型音轨转换长度不符');
  const samples: NativePlaytestAudioSample[] = [];
  // Two 30-second parents cover the entire existing 60-second engine budget.
  // Exact sample selection within each derivative uses the existing 12s limit.
  for (let start = 0; start < full.frameCount; start += 30 * 24000) {
    const end = Math.min(full.frameCount, start + 30 * 24000);
    const bytes = selectPcm16Wav(model, { bytes: 60 * 48000 + 4096, seconds: 60 },
      { startSample: start, endSample: end });
    const body: Omit<NativePlaytestAudioSample, 'manifestSha256'> = {
      id: 'audio-' + samples.length, playtestId: job.id, projectId: job.projectId,
      sessionId: job.sessionId, sourceSha256: job.sourceSha256, startedAt: job.startedAt,
      endedAt: job.endedAt || new Date().toISOString(), offsetSeconds: start / 24000,
      ...inspectCapturedWav(bytes), mime: 'audio/wav', sha256: hash(bytes), bytes: bytes.length,
      provenance: 'godot-movie-writer-audio', clock: 'fixed-engine-time',
      parent: { engineJobId: receipt.engineJobId, movieManifestSha256: receipt.manifestSha256,
        container: receipt.container, exactPcm: { sha256: receipt.pcm.sha256, bytes: receipt.pcm.bytes,
          sampleRate: receipt.pcm.sampleRate, channels: receipt.pcm.channels } },
      conversion: 'ffmpeg-mono-24000-pcm16', playbackMuted: true, acceptance: false,
    };
    const sample = { ...body, manifestSha256: hash(JSON.stringify(body)) };
    await writeFile(join(options.directory, 'native-' + sample.id + '.wav'), bytes, { flag: 'wx', mode: 0o600 });
    samples.push(sample);
  }
  const state: NonNullable<PlaytestJob['nativeMedia']> = {
    status: 'available', engineJobId: receipt.engineJobId, movie: receipt, audioSamples: samples,
    provenance: 'godot-movie-writer', clock: 'fixed-engine-time', acceptance: false,
  };
  await writeFile(join(options.directory, 'native-media.json'), JSON.stringify(state), { flag: 'wx', mode: 0o600 });
  return state;
}
export async function readNativePlaytestMedia(
  directory: string, job: PlaytestJob, movie: Movie,
) {
  must(job.nativeMedia?.status === 'available' && job.nativeMedia.engineJobId === job.engineJobId &&
    job.nativeMedia.engineJobId === movie.metadata.engineJobId &&
    job.sourceSha256 === movie.metadata.sourceSha256 &&
    job.projectId === movie.metadata.projectId &&
    JSON.stringify(job.nativeMedia.movie) === JSON.stringify(movie.metadata), '原生试玩音画封存归属不符');
  const manifest = await readBoundedGodotFile(join(directory, 'native-media.json'), 256000);
  must(JSON.stringify(JSON.parse(manifest.toString())) === JSON.stringify(job.nativeMedia),
    '原生试玩音画封存清单变化');
  return job.nativeMedia;
}
export async function readNativePlaytestAudio(directory: string, job: PlaytestJob, movie: Movie, clipId?: string) {
  const state = await readNativePlaytestMedia(directory, job, movie);
  const sample = clipId ? state.audioSamples.find(s => s.id === clipId) : state.audioSamples.at(-1);
  must(sample && /^audio-[0-1]$/.test(sample.id), '该原生试玩音轨片段不存在');
  const { manifestSha256, ...body } = sample;
  must(hash(JSON.stringify(body)) === manifestSha256 && sample.sourceSha256 === job.sourceSha256 &&
    sample.playtestId === job.id && sample.sessionId === job.sessionId &&
    sample.projectId === job.projectId && sample.parent.movieManifestSha256 === movie.metadata.manifestSha256,
    '原生试玩音轨父谱系不符');
  const bytes = await readBoundedGodotFile(join(directory, 'native-' + sample.id + '.wav'), 1_800_000);
  const measured = inspectCapturedWav(bytes);
  must(bytes.length === sample.bytes && hash(bytes) === sample.sha256 && Object.entries(measured).every(([k, v]) =>
    sample[k as keyof NativePlaytestAudioSample] === v), '原生试玩音轨字节或计量变化');
  return { bytes, metadata: sample };
}
export async function readNativePlaytestVideo(directory: string, job: PlaytestJob, movie: Movie, clipId?: string) {
  await readNativePlaytestMedia(directory, job, movie);
  must(clipId === undefined || clipId === 'native-video', '该原生试玩录像片段不存在');
  const body: Omit<NativePlaytestVideoSample, 'manifestSha256'> = {
    id: 'native-video', playtestId: job.id, projectId: job.projectId, sessionId: job.sessionId,
    sourceSha256: job.sourceSha256, engineJobId: movie.metadata.engineJobId,
    movieManifestSha256: movie.metadata.manifestSha256, container: movie.metadata.container,
    timeline: { ...movie.metadata.video, firstSeconds: movie.metadata.video.frameSeconds[0],
      lastSeconds: movie.metadata.video.frameSeconds.at(-1)! },
    provenance: 'godot-movie-writer', clock: 'fixed-engine-time',
    audioCaptured: true, acceptance: false,
  };
  return { bytes: movie.bytes, metadata: { ...body, manifestSha256: hash(JSON.stringify(body)) } };
}
