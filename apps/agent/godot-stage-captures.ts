import { createHash } from 'node:crypto';
import type { GodotObservation, PlaytestJob } from '../../packages/shared/types.ts';
import type { GodotInputEvidence } from './godot-playtest-replay.ts';
import type { EngineService } from './engines.ts';
import { inspectGodotMovieContainer, readBoundedGodotFile } from './godot-movie.ts';
import { verifiedArtifactBytes } from './engine-files.ts';
import { join } from 'node:path';

type Movie = Awaited<ReturnType<EngineService['movie']>>;
type Capture = NonNullable<PlaytestJob['captures']>[number];
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const must = (v: unknown, reason: string): void => { if (!v) throw Error(reason); };

/** JPEG bytes are copied directly from the authenticated original AVI. All
 * frames were independently decoded during movie sealing; no recapture or
 * thumbnail transformation is substituted for this frame. */
export function nativeMovieJpegs(movie: Movie): Buffer[] {
  inspectGodotMovieContainer(movie.bytes);
  const frames: Buffer[] = [];
  for (let offset = 12; offset + 12 <= movie.bytes.length;) {
    const size = movie.bytes.readUInt32LE(offset + 4), end = offset + 8 + size;
    if (movie.bytes.toString('ascii', offset, offset + 4) === 'LIST' &&
      movie.bytes.toString('ascii', offset + 8, offset + 12) === 'movi') {
      for (let p = offset + 12; p + 8 <= end;) {
        const length = movie.bytes.readUInt32LE(p + 4);
        if (movie.bytes.toString('ascii', p, p + 4) === '00db') {
          const frame = movie.bytes.subarray(p + 8, p + 8 + length);
          must(frame[0] === 0xff && frame[1] === 0xd8 && frame[2] === 0xff &&
            frame.at(-2) === 0xff && frame.at(-1) === 0xd9, '原生影片帧不是完整JPEG');
          frames.push(frame);
        }
        p += 8 + length + length % 2;
      }
    }
    offset = end + size % 2;
  }
  must(frames.length === movie.metadata.video.frameCount, '原生影片帧数与实际解码清单不符');
  return frames;
}

export function nativeStageCapture(
  job: PlaytestJob, movie: Movie, inputs: GodotInputEvidence,
  observation: GodotObservation, index: number, jpeg: Buffer,
  observedAt: string, capturedAt: string,
): Capture {
  const frameIndex = observation.renderedFrame;
  must(Number.isSafeInteger(frameIndex) && frameIndex === observation.engineFrame &&
    frameIndex! >= 0 && frameIndex! < movie.metadata.video.frameCount &&
    observation.id === inputs.observations[index]?.id &&
    inputs.engineJobId === job.engineJobId && inputs.sourceSha256 === job.sourceSha256 &&
    movie.metadata.engineJobId === job.engineJobId && movie.metadata.sourceSha256 === job.sourceSha256 &&
    movie.metadata.projectId === job.projectId &&
    movie.metadata.observationsSha256 === inputs.observationsSha256 &&
    movie.metadata.commandsSha256 === inputs.commandsSha256 &&
    movie.metadata.driverSha256 === inputs.driverSha256,
  '原生绘制帧与实际输入/影片身份不符；旧驱动不能推断阶段截图');
  const phase = observation.state.phase;
  return {
    id: 'capture-' + index, seconds: movie.metadata.video.frameSeconds[frameIndex!],
    ...(typeof phase === 'string' && phase.length <= 80 ? { phase } : {}),
    sha256: sha(jpeg), bytes: jpeg.length, observationId: observation.id,
    sourceSha256: job.sourceSha256, observedAt, capturedAt,
    phaseProvenance: 'game-declared-untrusted',
    nativeFrame: {
      version: 'godot-rendered-frame-v1', engineJobId: inputs.engineJobId,
      movieManifestSha256: movie.metadata.manifestSha256,
      containerSha256: movie.metadata.container.sha256,
      observationsSha256: inputs.observationsSha256, driverSha256: inputs.driverSha256,
      frameIndex: frameIndex!, engineFrame: observation.engineFrame!,
      provenance: 'original-avi-jpeg', clock: 'fixed-engine-time', acceptance: false,
    },
  };
}

export async function readNativeStageCapture(
  directory: string, job: PlaytestJob, capture: Capture, movie: Movie, inputs: GodotInputEvidence,
) {
  must(job.nativeCaptureReceipt?.version === 'godot-stage-captures-v1',
    '原生阶段截图没有封存清单');
  const raw = await verifiedArtifactBytes(join(directory, 'native-captures.json'), job.nativeCaptureReceipt!);
  const saved = JSON.parse(raw.toString());
  must(saved.version === job.nativeCaptureReceipt!.version && saved.playtestId === job.id &&
    saved.projectId === job.projectId && saved.sessionId === job.sessionId && saved.runId === job.runId &&
    saved.sourceSha256 === job.sourceSha256 && saved.engineJobId === job.engineJobId &&
    saved.movieManifestSha256 === movie.metadata.manifestSha256 &&
    JSON.stringify(saved.captures) === JSON.stringify(job.captures),
  '原生阶段截图清单或来源已变化');
  const index = inputs.observations.findIndex(o => o.id === capture.observationId);
  must(index >= 0 && Number.isSafeInteger(capture.nativeFrame?.frameIndex) &&
    Number.isFinite(Date.parse(capture.observedAt || '')) && Number.isFinite(Date.parse(capture.capturedAt || '')),
  '原生阶段截图缺少实际观测');
  const frame = nativeMovieJpegs(movie)[capture.nativeFrame!.frameIndex];
  must(frame, '原生阶段截图的影片帧不存在');
  const expected = nativeStageCapture(job, movie, inputs, inputs.observations[index], index,
    frame, capture.observedAt!, capture.capturedAt!);
  must(JSON.stringify(expected) === JSON.stringify(capture), '原生阶段截图与原始影片/观测不符');
  const bytes = await readBoundedGodotFile(join(directory, capture.id + '.jpg'), 64 * 1024 * 1024);
  must(bytes.equals(frame) && sha(bytes) === capture.sha256 && bytes.length === capture.bytes,
    '原生阶段截图字节与原始影片不符');
  return { bytes, metadata: capture };
}
