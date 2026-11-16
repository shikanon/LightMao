import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { PlaytestJob, EngineJob } from '../../packages/shared/types.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import { videoObservationIntentSchema } from './video-observation.ts';
import { godotMovieReceiptSchema } from '../../packages/shared/godot-movie.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** Bind an automatically discovered observation to its selected original and
 * immutable native playtest metadata. No recapture, media decoding or POST. */
export function videoInboxBinding(options: {
  store: Pick<Store, 'get'>; owner: string; project: string; session: string;
  selectedReferences: readonly string[]; raw: unknown;
  boundRun: (runId: string) => unknown;
}) {
  const parsed = videoObservationIntentSchema.safeParse(options.raw);
  if (!parsed.success) return;
  const intent = parsed.data;
  if (intent.ownerId !== options.owner || intent.projectId !== options.project ||
    intent.sessionId !== options.session) return;
  const reference = intent.referenceId
    ? options.store.get<ReferenceMedia>('reference-media', intent.referenceId, options.owner) : undefined;
  if (intent.referenceId && (!options.selectedReferences.includes(intent.referenceId) ||
    !reference || reference.id !== intent.referenceId || reference.projectId !== options.project ||
    reference.status !== 'ready' || !reference.mime.startsWith('video/') ||
    reference.sha256 !== (intent.mode === 'reference' ? intent.originalSha256 : intent.referenceVersion))) return;
  if (intent.mode === 'reference') {
    if (intent.sourceVersion !== intent.originalSha256) return;
    return { intent, reference: { id: reference!.id, sha256: reference!.sha256 } };
  }
  const playtest = options.store.get<PlaytestJob>('playtest', intent.playtestId!, options.owner);
  if (!playtest || playtest.id !== intent.playtestId || playtest.projectId !== options.project ||
    playtest.sessionId !== options.session || playtest.status === 'running' ||
    !playtest.runId || !options.boundRun(playtest.runId) ||
    playtest.sourceSha256 !== intent.sourceVersion) return;
  if (intent.clipId === 'native-video') {
    const engine = playtest.engineJobId
      ? options.store.get<EngineJob>('engine-job', playtest.engineJobId, options.owner) : undefined;
    if (engine?.status !== 'completed' || engine.nativeMovie?.status !== 'available' ||
      playtest.nativeMedia?.status !== 'available' || !playtest.endedAt ||
      !['passed', 'failed'].includes(playtest.status) || engine.projectId !== playtest.projectId ||
      engine.runId !== playtest.runId || engine.requestId !== 'playtest:' + playtest.id ||
      playtest.nativeMedia.engineJobId !== engine.id ||
      playtest.nativeMedia.provenance !== 'godot-movie-writer' ||
      playtest.nativeMedia.clock !== 'fixed-engine-time' || playtest.nativeMedia.acceptance !== false) return;
    const parsed = godotMovieReceiptSchema.safeParse(engine.nativeMovie.receipt);
    if (!parsed.success) return;
    const movie = parsed.data, { manifestSha256, ...movieBody } = movie;
    if (hash(movieBody) !== manifestSha256 || movie.engineJobId !== engine.id ||
      movie.projectId !== playtest.projectId || movie.sourceSha256 !== playtest.sourceSha256 ||
      engine.snapshot?.sha256 !== movie.sourceSha256 || movie.engine.sha256 !== engine.executableSha256 ||
      movie.engine.version !== engine.version ||
      JSON.stringify(playtest.nativeMedia.movie) !== JSON.stringify(movie)) return;
    // This is the exact sealed derivative identity used by the native reader.
    // It binds records only; byte decoding remains the original media service's job.
    const parent = {
      id: 'native-video', playtestId: playtest.id, projectId: playtest.projectId, sessionId: playtest.sessionId,
      sourceSha256: playtest.sourceSha256, engineJobId: movie.engineJobId,
      movieManifestSha256: movie.manifestSha256, container: movie.container,
      timeline: { ...movie.video, firstSeconds: movie.video.frameSeconds[0], lastSeconds: movie.video.frameSeconds.at(-1)! },
      provenance: 'godot-movie-writer', clock: 'fixed-engine-time', audioCaptured: true, acceptance: false,
    };
    const parentManifestSha256 = hash(parent);
    if (parentManifestSha256 !== intent.parentManifestSha256 || movie.container.sha256 !== intent.originalSha256)
      return;
    return { intent, parentManifestSha256,
      ...(reference ? { reference: { id: reference.id, sha256: reference.sha256 } } : {}) };
  }
  const sample = playtest?.videoCapture?.samples.find((sample) => sample.id === intent.clipId);
  if (!sample ||
    sample.playtestId !== playtest.id || sample.projectId !== options.project ||
    sample.sessionId !== options.session || sample.sourceSha256 !== intent.sourceVersion ||
    sample.provenance !== 'host-webcontents-video-capture' ||
    sample.manifestSha256 !== intent.parentManifestSha256 ||
    sample.webm.sha256 !== intent.originalSha256) return;
  const { manifestSha256, ...body } = sample;
  if (hash(body) !== manifestSha256) return;
  return { intent, parentManifestSha256: manifestSha256,
    ...(reference ? { reference: { id: reference.id, sha256: reference.sha256 } } : {}) };
}
