import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type {
  PlaytestJob,
  PlaytestResourceLoad,
  PlaytestResourceLoads,
} from '../../packages/shared/types.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';

type SnapshotFile = EngineSnapshot['files'][number];
const maxRows = 128;
export const isPlaytestImageResource = (path: string) => /\.(?:png|jpe?g|webp|svg|gif)$/iu.test(path);
export const isPlaytestMediaResource = (path: string) =>
  /\.(?:png|jpe?g|webp|svg|gif|mp4|webm|mp3|ogg|wav)$/i.test(path);
export const playtestResourceHeader = 'x-lightmao-playtest-resource-scope';
export const playtestResourcePath = (path: string) =>
  path.length > 0 &&
  path.length <= 400 &&
  !/[\\\u0000-\u001f\u007f]/u.test(path) &&
  path.split('/').every((segment) => segment && segment !== '.' && segment !== '..');

/** The private renderer scope is valid only while its immutable preview is being tested. */
export class PlaytestResourceObserver {
  readonly key = randomBytes(24).toString('hex');
  private readonly from = new Date().toISOString();
  private readonly rows = new Map<string, PlaytestResourceLoad>();
  private total = 0;
  private pending = 0;
  private omitted = 0;

  track(response: ServerResponse, path: string, file?: SnapshotFile) {
    this.total++;
    if (!playtestResourcePath(path)) {
      this.omitted++;
      return;
    }
    this.pending++;
    response.once('close', () => {
      this.pending--;
      const httpStatus = response.writableFinished ? response.statusCode : null;
      const key = path + '\0' + httpStatus;
      const previous = this.rows.get(key);
      if (previous) previous.requests++;
      else if (this.rows.size >= maxRows) this.omitted++;
      else
        this.rows.set(key, {
          path,
          httpStatus,
          requests: 1,
          ...(httpStatus === 200 && file ? { sha256: file.sha256, bytes: file.bytes } : {}),
        });
    });
  }

  seal(snapshot: EngineSnapshot, entry: string): PlaytestResourceLoads {
    const entries = [...this.rows.values()].map((row) => ({ ...row }));
    const observed = new Set(entries.map((row) => row.path));
    const entryServed = entries.some((row) => row.path === entry && row.sha256);
    const missing = snapshot.files.filter(
      (file) => isPlaytestMediaResource(file.path) && !observed.has(file.path),
    );
    return {
      sourceSha256: snapshot.sha256,
      observedFrom: this.from,
      observedUntil: new Date().toISOString(),
      coverage: !entryServed
        ? 'unavailable'
        : this.pending || this.omitted
          ? 'partial'
          : 'observed',
      totalRequests: this.total,
      pendingRequests: this.pending,
      omittedRequests: this.omitted,
      entries,
      mediaWithoutObservedRequest: {
        count: missing.length,
        examples: missing.slice(0, 8).map((file) => file.path),
      },
    };
  }
}

export function playtestResourceSummary(loads: PlaytestResourceLoads) {
  const { entries, ...summary } = loads;
  const failed = entries.filter((row) => row.httpStatus !== 200);
  return {
    ...summary,
    servedPaths: new Set(entries.filter((row) => row.httpStatus === 200).map((row) => row.path))
      .size,
    failedPaths: new Set(failed.map((row) => row.path)).size,
    failures: failed.slice(0, 6),
    note: 'Local HTTP response evidence. It does not establish decode, visibility or playback. Files without observed requests may be unused or outside the observed window.',
  };
}

/** Report the absence of local media requests within a real, fully observed run. */
export function playtestMediaRequestGap(job: PlaytestJob) {
  const loads = job.resourceLoads;
  if (
    job.rendering !== 'browser-window' ||
    (job.status !== 'passed' && job.status !== 'failed') ||
    !job.endedAt ||
    !Number.isSafeInteger(job.inputActions) ||
    job.inputActions < 1 ||
    loads?.sourceSha256 !== job.sourceSha256 ||
    loads.coverage !== 'observed' ||
    loads.pendingRequests ||
    loads.omittedRequests ||
    !Number.isSafeInteger(loads.mediaWithoutObservedRequest.count) ||
    loads.mediaWithoutObservedRequest.count < 1 ||
    !loads.entries.some((row) => row.httpStatus === 200 && row.sha256 && /\.html?$/iu.test(row.path)) ||
    loads.entries.some((row) => isPlaytestMediaResource(row.path))
  ) return;
  return { unrequestedMediaCount: loads.mediaWithoutObservedRequest.count };
}

/** An observed loading/rendering discrepancy, scoped to the final native 2D
 * sample. Other rendering paths and final pixel visibility remain unknown. */
export function playtestImageDrawGap(job: PlaytestJob) {
  const loads = job.resourceLoads;
  const diagnostic = job.runtimeDiagnostics;
  const capture = job.renderingCaptures?.find((row) => row.captureId === 'final');
  const summary = capture?.summary;
  if (
    job.rendering !== 'browser-window' ||
    loads?.sourceSha256 !== job.sourceSha256 ||
    loads.coverage === 'unavailable' ||
    !job.screenshotSha256 ||
    !summary ||
    summary.sourceSha256 !== job.sourceSha256 ||
    summary.captureId !== 'final' ||
    summary.pixelsSha256 !== job.screenshotSha256 ||
    capture.pixelsSha256 !== job.screenshotSha256 ||
    diagnostic?.captureId !== 'final' ||
    diagnostic.sourceSha256 !== job.sourceSha256 ||
    diagnostic.captureSha256 !== job.screenshotSha256 ||
    diagnostic.observationId !== capture.observationId ||
    !diagnostic.browser.canvases.some((canvas) => canvas.visible && canvas.contextKind === '2d') ||
    !summary.canvasCount ||
    summary.truncated ||
    summary.retainedDrawCalls !== 0 ||
    summary.totalObservedDrawCalls !== 0
  )
    return;
  const paths = [
    ...new Set(
      loads.entries
        .filter(
          (row) =>
            row.httpStatus === 200 &&
            !!row.sha256 &&
            /^[a-f0-9]{64}$/u.test(row.sha256) &&
            typeof row.bytes === 'number' &&
            row.bytes > 0 &&
            playtestResourcePath(row.path) &&
            isPlaytestImageResource(row.path),
        )
        .map((row) => row.path),
    ),
  ];
  if (!paths.length) return;
  return {
    sourceSha256: job.sourceSha256,
    captureId: 'final' as const,
    loadedImageCount: paths.length,
    paths: paths.slice(0, 4),
    evidenceSha256: capture.evidenceSha256,
    scope: 'sampled-browser-canvas-2d' as const,
  };
}
