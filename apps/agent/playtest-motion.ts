import { z } from 'zod';
import { dirname, join } from 'node:path/posix';
import type { AgentPlan, PlaytestJob, PlaytestMotionProbe } from '../../packages/shared/types.ts';
import { browserRenderingSampleSchema } from '../../packages/shared/system-one.ts';
import { motionAtlasPages, projectDraw } from './playtest-asset-placement.ts';
import { playtestResourcePath } from './playtest-resources.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';

export const motionProbeInput = z.object({
  manifestPath: z.string().min(1).max(400).refine((path) =>
    playtestResourcePath(path) && path.endsWith('.json') && !/[?#]/u.test(path)),
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();
const draw = browserRenderingSampleSchema.shape.drawCalls.element.extend({
  buffer: z.object({
    width: z.number().int().min(0).max(1e9),
    height: z.number().int().min(0).max(1e9),
  }).strict(),
}).strict();
const motionSample = z.object({
  version: z.literal('canvas2d-motion-observation-v1'),
  documentId: z.uuid(),
  throughPageTimeMs: z.number().finite().min(0).max(1e15),
  totalCalls: z.number().int().min(0).max(1e15),
  draws: z.array(draw).max(128),
}).strict();
const frameFileManifest = z.object({
  frames: z.array(z.object({
    index: z.number().int().min(0).max(127),
    file: z.string().optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  })).min(2).max(128),
});
type MotionSample = z.infer<typeof motionSample>;
type MotionAtlas = ReturnType<typeof motionAtlasPages> extends Map<string, infer T> ? T : never;
type MotionSource = Pick<MotionAtlas, 'page' | 'cells'> & { kind: 'atlas' | 'frame-file' };
export const preparedMotionProtocol = 'playtest-prepared-motion-v2';
const motionPathBudget = 64 * 1024;
export const motionArchiveLimit = 128 * 1024;
export const motionPageSize = 8;

/** An atlas-only zero result is incomplete when the current evidence step
 * explicitly refers to that playthrough. Refresh only that proven recipe. */
export function preparedMotionReplayBaseline(
  step: AgentPlan['steps'][number] | undefined,
  probe: PlaytestMotionProbe,
  jobs: PlaytestJob[],
  sourceSha256: string,
) {
  if (step?.status !== 'in_progress' || step.editTarget) return;
  const matching = jobs.filter((job) => job.sourceSha256 === sourceSha256 && job.status === 'passed' &&
    job.rendering === 'browser-window' && !!job.actionRules?.length && job.inputActions > 0 &&
    job.motionProbe?.manifestPath === probe.manifestPath && job.motionProbe.manifestSha256 === probe.manifestSha256);
  if (matching.some((job) => job.motionTimeline?.status === 'recorded' &&
    job.motionTimeline.bindingProtocol === preparedMotionProtocol)) return;
  const references = step.text.match(/\b(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|[a-f0-9]{8})\b/giu) ?? [];
  const pinned = matching.filter((job) =>
    references.some((ref) => ref === job.id || ref === job.id.slice(0, 8)) &&
    job.motionTimeline?.status === 'recorded' && job.motionTimeline.bindingProtocol === undefined &&
    job.motionTimeline.observedCalls === 0);
  if (pinned.length === 1) return pinned[0];
}

export function bindPlaytestMotion(
  manifest: unknown, probe: PlaytestMotionProbe, files: EngineSnapshot['files'], includeFrameFiles = true,
) {
  const atlases = motionAtlasPages(manifest, probe.manifestPath, probe.manifestSha256);
  const byPath = new Map(files.map((file) => [file.path, file.sha256]));
  let encodedPaths = encodeURIComponent(JSON.stringify([...atlases.keys()])).length;
  if ([...atlases].some(([path, { page }]) => !playtestResourcePath(path) || byPath.get(path) !== page.sha256) ||
    encodedPaths > motionPathBudget)
    throw Error('试玩快照缺少清单绑定的动画图集，或图集路径超出探针预算。');
  const sources = new Map<string, MotionSource>(
    [...atlases].map(([path, { page, cells }]) => [path, { kind: 'atlas', page, cells }]),
  );
  const parsed = includeFrameFiles ? frameFileManifest.safeParse(manifest) : undefined;
  const declared = parsed?.data?.frames.filter(({ file, sha256 }) => file !== undefined || sha256 !== undefined);
  if (declared?.length) {
    const counts = new Map<string, number>();
    for (const { file } of declared)
      if (file !== undefined) counts.set(file, (counts.get(file) ?? 0) + 1);
    const cells = new Map([...atlases.values()].flatMap(({ cells }) =>
      [...cells.values()].map((frame) => [frame.index, frame] as const)));
    for (const { index, file, sha256 } of declared) {
      const frame = cells.get(index);
      if (!frame || !file || !sha256 || counts.get(file) !== 1 || !/^[\w-]+\.png$/iu.test(file)) continue;
      const path = join(dirname(probe.manifestPath), file);
      if (sources.has(path) || !playtestResourcePath(path) || byPath.get(path) !== sha256) continue;
      const pathBytes = encodeURIComponent(JSON.stringify(path)).length + 3; // encoded comma
      if (encodedPaths + pathBytes > motionPathBudget) continue;
      const { width, height } = frame.rect;
      sources.set(path, {
        kind: 'frame-file', page: { file, sha256, width, height },
        cells: new Map([[[0, 0, width, height].join(','), frame]]),
      });
      encodedPaths += pathBytes;
    }
  }
  return { sources, declaredFrameFiles: declared?.length ?? null, includeFrameFiles };
}

type MotionBinding = ReturnType<typeof bindPlaytestMotion>;

export function parseMotionSample(raw: unknown, { sources }: MotionBinding) {
  const value = motionSample.parse(raw);
  if (value.draws.length !== Math.min(value.totalCalls, 128))
    throw Error('动画取证调用数量不符。');
  let sequence = 0;
  let time = 0;
  for (const call of value.draws) {
    if (!call.source.localPath || !sources.has(call.source.localPath) ||
      call.source.kind !== 'image' || call.globalAlpha <= 0 ||
      call.sequence <= sequence || call.pageTimeMs < time || call.pageTimeMs > value.throughPageTimeMs)
      throw Error('动画取证与当前素材或时间顺序不符。');
    sequence = call.sequence;
    time = call.pageTimeMs;
  }
  return value;
}

/** Source-cell selection and placement are independent of the final composited pixels. */
export function playtestMotionPage(
  job: PlaytestJob,
  sample: MotionSample,
  binding: MotionBinding,
  evidenceSha256: string,
  offset: number,
) {
  const { sources, declaredFrameFiles, includeFrameFiles } = binding;
  const loads = job.resourceLoads;
  const served = new Map(loads?.sourceSha256 === job.sourceSha256
    ? loads.entries.filter(({ httpStatus }) => httpStatus === 200).map(({ path, sha256 }) => [path, sha256])
    : []);
  const rows = sample.draws.flatMap((call) => {
    const path = call.source.localPath!;
    const { kind, cells, page } = sources.get(path)!;
    const { x, y, width, height } = call.sourceRect;
    const frame = cells.get([x, y, width, height].join(','));
    if (!frame || page.width !== call.intrinsic.width || page.height !== call.intrinsic.height) return [];
    const placement = projectDraw(call, call, { x: frame.pivot.x / width, y: frame.pivot.y / height }, frame.visibleBounds);
    return placement ? [{
      ...(kind === 'atlas' ? { atlasPath: path } : { framePath: path }),
      ...(includeFrameFiles ? { sourceKind: kind } : {}),
      frameIndex: frame.index, response: served.get(path) === page.sha256 ? 'byte-matched' : 'not-observed',
      canvasId: placement.canvasId, sequence: placement.sequence, pageTimeMs: placement.pageTimeMs,
      anchor: placement.anchor, bounds: placement.bounds, alphaBounds: placement.alphaBounds,
    }] : [];
  });
  const start = Math.min(offset, rows.length);
  const first = rows[0]?.pageTimeMs;
  const last = rows.at(-1)?.pageTimeMs;
  const entries = rows.slice(start, start + motionPageSize);
  const coverage = { atlas: { tracked: 0, byteMatched: 0 }, frameFiles: {
    declared: declaredFrameFiles, tracked: 0, byteMatched: 0,
  }, http: loads && loads.sourceSha256 === job.sourceSha256 ? loads.coverage : 'unavailable' };
  for (const [path, source] of sources) {
    const counters = source.kind === 'atlas' ? coverage.atlas : coverage.frameFiles;
    counters.tracked++;
    if (served.get(path) === source.page.sha256) counters.byteMatched++;
  }
  return {
    view: 'asset-motion', protocol: includeFrameFiles ? preparedMotionProtocol : 'playtest-atlas-motion-v1', playtestId: job.id,
    sourceSha256: job.sourceSha256, probe: job.motionProbe, evidenceSha256,
    status: rows.length ? 'observed' : sample.totalCalls ? 'no-mapped-frame' : 'draw-unobserved',
    observedCalls: sample.totalCalls, retainedCalls: sample.draws.length,
    omittedCalls: sample.totalCalls - sample.draws.length, unmappedCalls: sample.draws.length - rows.length,
    distinctFrames: new Set(rows.map(({ frameIndex }) => frameIndex)).size,
    ...(first !== undefined && last !== undefined ? {
      window: { firstPageTimeMs: first, lastPageTimeMs: last, spanMs: Math.round((last - first) * 1000) / 1000 },
    } : {}),
    offset: start, nextOffset: start + entries.length < rows.length ? start + entries.length : null, entries,
    ...(includeFrameFiles ? { sourceCoverage: coverage } : {}),
    coordinateSpace: 'normalized-canvas-buffer', alphaBoundsProvenance: 'manifest-frame-qa',
    visibility: 'unknown', acceptance: false,
    coverage: 'First and last retained matching Canvas 2D calls from one document. Span includes any gaps; it is not uninterrupted playback, entity identity or final pixels.',
  };
}
