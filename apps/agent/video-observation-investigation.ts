import type { Store } from '../../packages/shared/store.ts';
import { savedReferenceVideoObservation, savedVideoObservation, videoObservationTimesPageSchema } from './video-observation-times.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import { summarizeToolOutput } from './tool-context.ts';
import { videoFrameReadSchema } from './video-frame-coverage.ts';

/** Only called on an actual builtin result. Count the rows the ordinary
 * bounded summary displays; hidden full-page rows are not Main reading. */
export function videoObservationInvestigation(name: string, args: unknown, raw: unknown, scope: {
  store: Pick<Store, 'list'> & Partial<Pick<Store, 'get'>>; owner: string; backend: string; project: string; session: string;
  runs: ReadonlySet<string>; referenceIds: ReadonlySet<string>;
}) {
  if (!['list_references', 'inspect_playtest_capture'].includes(name)) return;
  const parsed = videoObservationTimesPageSchema.safeParse(raw);
  if (!parsed.success || parsed.data.status !== 'mapped') return;
  const p = parsed.data, a = args as {
    view?: string; referenceId?: string; playtestId?: string; captureKind?: string; timelineView?: string;
    videoObservation?: { jobId?: string; observationIndex?: number }; offset?: number; limit?: number;
  } | undefined;
  if (!a || a.videoObservation?.jobId !== p.jobId || a.videoObservation.observationIndex !== p.observationIndex ||
    (a.offset ?? 0) !== p.offset || p.rows.length > (a.limit ?? 16)) return;
  try {
    const reference = a.referenceId && scope.referenceIds.has(a.referenceId)
      ? scope.store.get?.<ReferenceMedia>('reference-media', a.referenceId, scope.owner) : undefined;
    const intent = name === 'list_references' && reference
      ? savedReferenceVideoObservation(scope.store, { ...scope, jobId: p.jobId, reference })
      : savedVideoObservation(scope.store, { ...scope, jobId: p.jobId });
    const clip = intent.expectedManifest.find(c => c.id === p.evidenceId);
    if (!clip || intent.id !== p.intentId || intent.inputSha256 !== p.inputSha256 || clip.sha256 !== p.mp4Sha256 ||
      (p.evidenceId === 'actual-video' || intent.mode === 'reference'
        ? intent.originalSha256 : intent.referenceVersion) !== p.sourceSha256 ||
      (p.evidenceId === 'actual-video' || intent.mode === 'reference'
        ? intent.windowManifestSha256 : intent.referenceWindowManifestSha256) !== p.windowManifestSha256) return;
    if (name === 'list_references' ? a.view !== 'video_observation' || intent.mode !== 'reference' ||
      a.referenceId !== intent.referenceId || !scope.referenceIds.has(a.referenceId!)
      : a.captureKind !== 'audiovisual' || (a.timelineView ?? 'video') !== 'video' ||
        intent.mode !== 'playtest' || a.playtestId !== intent.playtestId ||
        (!!intent.referenceId && !scope.referenceIds.has(intent.referenceId))) return;
    const displayed = JSON.parse(summarizeToolOutput(name, JSON.stringify(p), false));
    if (!displayed.rows?.length) return;
    return videoFrameReadSchema.parse({ kind: 'video-observation-read', jobId: p.jobId,
      sourceSha256: p.sourceSha256, frameSeconds: displayed.rows.map((r: { sourceSeconds: number }) => r.sourceSeconds) });
  } catch { return; }
}
