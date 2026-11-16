import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  browserRenderingSampleSchema,
  observedBlobBytesSchema,
  playtestRenderScriptSiteSchema,
  type PlaytestRenderingEvidence,
} from '../../packages/shared/system-one.ts';
import type { GenerationJob, PlaytestJob } from '../../packages/shared/types.ts';
import { observePlaytestLayerPlacement } from './playtest-layer-placement.ts';
import { projectDraw } from './playtest-asset-placement.ts';
import { generationLayerLayout } from './generation-layer-layout.ts';
import { actualScoreStage, type ReferenceScoreStage } from './reference-score-stages.ts';
import { finalAssessmentCapturePhase } from './assessment-sampling.ts';

export const RENDERING_PAGE_BYTE_LIMIT = 4000;
export const RENDERING_PAGE_COVERAGE =
  'Recorded last-128 successful drawImage sample only. Unobserved is not unused; calls and geometry do not prove final visibility or acceptance.';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const relativePath = z
  .string()
  .min(1)
  .max(400)
  .refine(
    (path) =>
      !path.startsWith('/') &&
      !/[\\?#\u0000-\u001f\u007f]/u.test(path) &&
      path.split('/').every((part) => !!part && part !== '..' && !part.startsWith('.')),
    '资源筛选必须是证据中的精确项目相对路径',
  );
export const renderingPageOptionsSchema = z
  .object({
    renderingView: z.enum(['assets', 'draws', 'canvases']),
    assetPath: relativePath.optional(),
    offset: z.number().int().min(0).max(128).default(0),
    limit: z.number().int().min(1).max(32).default(8),
    renderingSnapshot: digest.optional(),
  })
  .strict()
  .refine((a) => !a.offset || !!a.renderingSnapshot, '续页必须携带上一页的renderingSnapshot')
  .refine(
    (a) => a.renderingView !== 'canvases' || a.assetPath === undefined,
    'canvas页不接受资源路径筛选；先读资源/绘制页中的canvasId',
  );
export type RenderingPageOptions = z.input<typeof renderingPageOptionsSchema>;
type Available = Extract<PlaytestRenderingEvidence, { status: 'available' }>;
type JobScope = Pick<
  PlaytestJob,
  'id' | 'projectId' | 'sessionId' | 'runId' | 'previewId' | 'sourceSha256'
>;
const kind = z.enum(['image', 'video', 'canvas', 'imagebitmap', 'offscreen', 'unknown']);
const sourceSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('snapshot-bound'),
      kind,
      path: relativePath,
      sha256: digest,
      bytes: z.number().int().nonnegative(),
      sourceReason: z.string().max(160).optional(),
      blobBytes: observedBlobBytesSchema.optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal('unknown'),
      kind,
      reason: z.string().max(160),
      localPath: relativePath.optional(),
      sourceReason: z.string().max(160).optional(),
      blobBytes: observedBlobBytesSchema.optional(),
    })
    .strict(),
]);
const drawSchema = browserRenderingSampleSchema.shape.drawCalls.element
  .omit({ source: true, site: true })
  .extend({ source: sourceSchema, script: playtestRenderScriptSiteSchema.optional() })
  .strict();
type Draw = z.infer<typeof drawSchema>;
const nonUniformScaleSchema = z
  .object({
    sequence: drawSchema.shape.sequence,
    scaleX: z.number().finite().positive(),
    scaleY: z.number().finite().positive(),
    axisRatio: z.number().finite().min(1.25),
  })
  .strict();
const drawPageRowSchema = drawSchema.extend({
  nonUniformScale: nonUniformScaleSchema.optional(),
});
const assetSchema = z
  .object({
    source: sourceSchema,
    grouping: z.enum(['bound-path-and-sha', 'unidentified-source-category']),
    drawCalls: z.number().int().min(1).max(128),
    firstSequence: z.number().int().positive(),
    lastSequence: z.number().int().positive(),
    representative: drawSchema.omit({ source: true }),
    nonUniformScale: nonUniformScaleSchema.optional(),
  })
  .strict();
const scopeSchema = z
  .object({
    projectId: z.uuid(),
    sessionId: z.uuid().nullable(),
    runId: z.uuid().nullable(),
    previewId: z.uuid().nullable(),
  })
  .strict();
const samplingSchema = z
  .object({
    hostCaptureStartedAt: z.iso.datetime(),
    hostCaptureEndedAt: z.iso.datetime(),
    fromPageTimeMs: z.number().finite().nonnegative(),
    throughPageTimeMs: z.number().finite().nonnegative(),
    pageTimeBeforeCapture: z.number().finite().nonnegative(),
    callsBeforeCapture: z.number().int().nonnegative(),
    retention: z.literal('last-128-successful-drawImage-calls'),
    presentedFrameIdentity: z.literal('unknown'),
  })
  .strict();
const pageSchema = z
  .object({
    version: z.literal('playtest-rendering-page-v1'),
    status: z.literal('available'),
    playtestId: z.uuid(),
    sourceScope: scopeSchema,
    captureKind: z.literal('rendering'),
    renderingView: z.enum(['assets', 'draws', 'canvases']),
    assetPath: relativePath.nullable(),
    sourceSha256: digest,
    captureId: z.string().regex(/^(final|capture-\d+)$/),
    pixelsSha256: digest,
    evidenceRef: z.string().regex(/^rendering-(final|capture-\d+)-[a-f0-9]{16}\.json$/),
    evidenceSha256: digest,
    capturedAt: z.iso.datetime(),
    samplingWindow: samplingSchema,
    retainedDrawCalls: z.number().int().min(0).max(128),
    totalObservedDrawCalls: z.number().int().nonnegative(),
    sampleTruncated: z.boolean(),
    snapshot: digest,
    offset: z.number().int().min(0).max(128),
    limit: z.number().int().min(1).max(32),
    returned: z.number().int().min(0).max(32),
    total: z.number().int().min(0).max(128),
    nextCursor: z
      .object({ offset: z.number().int().min(1).max(128), renderingSnapshot: digest })
      .strict()
      .nullable(),
    complete: z.boolean(),
    rows: z.array(z.unknown()).max(32),
    coverage: z.literal(RENDERING_PAGE_COVERAGE),
    visibility: z.literal('unknown'),
    acceptance: z.literal(false),
  })
  .strict();
const markerSchema = z
  .object({
    version: z.literal(1),
    snapshot: digest,
    offset: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    bytes: z.number().int().positive().max(RENDERING_PAGE_BYTE_LIMIT),
    sha256: digest,
  })
  .strict();
type Page = z.infer<typeof pageSchema>;
export type PlaytestRenderingPage = Page;
function snapshotOf(
  page: Pick<
    Page,
    | 'playtestId'
    | 'sourceScope'
    | 'sourceSha256'
    | 'captureId'
    | 'pixelsSha256'
    | 'evidenceSha256'
    | 'renderingView'
    | 'assetPath'
  >,
) {
  return hash(
    JSON.stringify([
      'playtest-rendering-page-v1',
      page.playtestId,
      page.sourceScope,
      page.sourceSha256,
      page.captureId,
      page.pixelsSha256,
      page.evidenceSha256,
      page.renderingView,
      page.assetPath,
    ]),
  );
}
function normalizedDraw(call: Available['drawCalls'][number]): Draw {
  const { asset, source, ...geometry } = call;
  return {
    ...geometry,
    source: {
      ...asset,
      kind: source.kind,
      ...(asset.status === 'unknown' && source.localPath ? { localPath: source.localPath } : {}),
      ...(source.unknownReason ? { sourceReason: source.unknownReason } : {}),
      ...(source.blobBytes ? { blobBytes: source.blobBytes } : {}),
    },
  };
}

function nonUniformScale(draw: Draw): z.infer<typeof nonUniformScaleSchema> | undefined {
  if (draw.source.status !== 'snapshot-bound' || draw.source.kind !== 'image' || !draw.globalAlpha)
    return;
  const { sourceRect, destRect } = draw;
  const [a, b, c, d] = draw.transform;
  const axisX = Math.hypot(a, b);
  const axisY = Math.hypot(c, d);
  // Rotation and reflection preserve orthogonal axes. Sheared or degenerate
  // geometry is outside this diagnostic rather than guessed from its bounds.
  if (
    !axisX ||
    !axisY ||
    Math.abs((a / axisX) * (c / axisY) + (b / axisX) * (d / axisY)) > 1e-6
  )
    return;
  const scaleX = Math.abs(destRect.width / sourceRect.width) * axisX;
  const scaleY = Math.abs(destRect.height / sourceRect.height) * axisY;
  const axisRatio = Math.max(scaleX, scaleY) / Math.min(scaleX, scaleY);
  if (!Number.isFinite(axisRatio) || axisRatio < 1.25) return;
  return { sequence: draw.sequence, scaleX, scaleY, axisRatio };
}

/** Reuse existing runtime evidence after a Goal resumes. Each drawing claim
 * comes from a verified archive, and each capture remains a bounded sample. */
export const PLAYTEST_REUSE_IMAGE_LIMIT = 12;

/** A broad blend is a visual diagnostic, not proof of a leaked save or of
 * intent. Look for repeated full-buffer draws and multiple distinct images
 * all using the same brightening mode before the saved screenshot. */
function observedWideComposite(evidence: Available) {
  for (const canvas of evidence.canvases) {
    if (canvas.contextKind !== '2d') continue;
    const draws = evidence.drawCalls.filter((draw) =>
      draw.canvasId === canvas.canvasId && draw.asset.status === 'snapshot-bound' &&
      draw.source.kind === 'image' && draw.globalAlpha > 0 &&
      draw.sequence <= evidence.samplingWindow.callsBeforeCapture &&
      draw.pageTimeMs <= evidence.samplingWindow.pageTimeBeforeCapture,
    );
    const mode = draws[0]?.composite;
    if ((mode !== 'screen' && mode !== 'lighter') || draws.some((draw) => draw.composite !== mode))
      continue;
    const images = new Set<string>();
    const full = new Map<string, { path: string; sha256: string; calls: number }>();
    for (const draw of draws) {
      if (draw.asset.status !== 'snapshot-bound') continue;
      const { path, sha256 } = draw.asset;
      images.add(path);
      const [, skewY, skewX] = draw.transform;
      if (skewY !== 0 || skewX !== 0) continue;
      const bounds = projectDraw(draw, canvas, { x: 0, y: 0 })?.bounds;
      if (!bounds) continue;
      const [x, y, width, height] = bounds;
      if (x > 0.025 || y > 0.025 || x + width < 0.975 || y + height < 0.975) continue;
      const entry = full.get(path) ?? { path, sha256, calls: 0 };
      entry.calls++;
      full.set(path, entry);
    }
    const backdrop = [...full.values()].find((entry) => entry.calls >= 2);
    if (backdrop && images.size >= 3) {
      const origin = evidence.compositeOrigins?.find((item) =>
        item.canvasId === canvas.canvasId && item.mode === mode && item.drawCalls >= draws.length,
      );
      return {
        canvasId: canvas.canvasId, mode, backdrop, drawCalls: draws.length,
        distinctImages: images.size, examples: [...images].filter((path) => path !== backdrop.path).slice(0, 3),
        evidenceSha256: evidence.evidenceSha256,
        ...(origin ? { setter: origin.script } : {}),
      };
    }
  }
}

export async function playtestReuseObservation(
  job: PlaytestJob,
  imports: readonly {
    path: string;
    sha256: string;
    referenceLayer?: { job: GenerationJob; reference: unknown; zIndex: number; stage?: ReferenceScoreStage };
  }[],
  readRendering: (captureId: string) => Promise<PlaytestRenderingEvidence>,
  signal?: AbortSignal,
) {
  if (job.status !== 'passed' || job.rendering !== 'browser-window' || !job.inputActions) return;
  const captures = (job.captures ?? []).filter((frame) => frame.sourceSha256 === job.sourceSha256);
  const byId = new Map(captures.map((frame) => [frame.id, frame]));
  const targetSpecificity = new Map<string, number>();
  const targets = (job.captureTargets ?? []).slice(0, 12).map(({ id, all, evidence }) => {
    const capture = evidence?.captureId && byId.get(evidence.captureId);
    if (
      evidence?.sourceSha256 === job.sourceSha256 &&
      capture &&
      capture.sha256 === evidence.captureSha256 &&
      capture.observationId === evidence.observationId
    ) {
      targetSpecificity.set(capture.id, Math.max(targetSpecificity.get(capture.id) ?? 0, all?.length ?? 0));
      return { target: id, captureId: capture.id, phase: capture.phase };
    }
    return { target: id, status: 'no-bound-capture' as const };
  });
  const audio = (job.audioCapture?.samples ?? [])
    .filter(
      (sample) =>
        sample.sourceSha256 === job.sourceSha256 &&
        sample.playtestId === job.id &&
        sample.projectId === job.projectId &&
        sample.sessionId === job.sessionId,
    )
    .slice(0, 3)
    .map(({ id, durationSeconds, silent, startObservation, endObservation }) => ({
      id,
      durationSeconds,
      silent,
      startPhase: startObservation.phase,
      endPhase: endObservation?.phase,
    }));
  const loads = job.resourceLoads;
  const resourceCoverage =
    loads?.sourceSha256 === job.sourceSha256 ? loads.coverage : 'unavailable';
  const responses = resourceCoverage === 'unavailable' ? [] : loads?.entries ?? [];
  const noResponse = resourceCoverage === 'observed'
    ? 'request-not-observed'
    : 'resource-coverage-incomplete';
  type CaptureLocation = { captureId: string; phase?: string };
  type ReferenceLayer = NonNullable<(typeof imports)[number]['referenceLayer']>;
  const referenceLayers = new Map<string, ReferenceLayer>();
  const assets = new Map<string, {
    path: string;
    sha256: string;
    response: 'snapshot-byte-match' | 'response-without-byte-match' |
      'request-not-observed' | 'resource-coverage-incomplete';
    drawCaptures: number;
    example?: CaptureLocation;
    referenceOrigin?: {
      referenceId: string;
      frameId: string;
      seconds: number;
      stage?: ReferenceScoreStage['stage'];
    };
    drawnStageSamples?: (CaptureLocation & { stage: ReferenceScoreStage['stage']; ageMs: number })[];
    stretch?: { captureId: string } & z.infer<typeof nonUniformScaleSchema>;
    referencePlacement?: CaptureLocation & {
      referenceId: string;
      frameId: string;
      seconds: number;
      referenceStage?: ReferenceScoreStage['stage'];
      expected: number[];
      actual: number[];
      sizeRatio: number[];
      offset: number[];
    };
  }>();
  for (const { path, sha256, referenceLayer } of imports.slice(0, PLAYTEST_REUSE_IMAGE_LIMIT)) {
    const observed = responses.filter((row) => row.path === path && row.requests > 0);
    const matched = observed.some((row) => row.httpStatus === 200 && row.sha256 === sha256);
    const response = matched
      ? 'snapshot-byte-match'
      : observed.length ? 'response-without-byte-match' : noResponse;
    const frame = matched && referenceLayer &&
      generationLayerLayout(referenceLayer.job, undefined, referenceLayer.reference)?.referenceFrame;
    const referenceOrigin = referenceLayer && frame && referenceLayer.job.layers?.some(({ zIndex, asset }) =>
      zIndex === referenceLayer.zIndex && asset.sha256 === sha256,
    ) ? {
      referenceId: frame.referenceId,
      frameId: frame.frameId,
      seconds: frame.seconds,
      ...(referenceLayer.stage?.frameId === frame.frameId ? { stage: referenceLayer.stage.stage } : {}),
    } : undefined;
    assets.set(path, { path, sha256, response, drawCaptures: 0, ...(referenceOrigin ? { referenceOrigin } : {}) });
    if (referenceLayer && matched) referenceLayers.set(path, referenceLayer);
  }
  const recorded = new Set(job.renderingCaptures?.map((receipt) => receipt.captureId));
  const recordedFrames = captures.filter((frame) => recorded.has(frame.id));
  const finalReceipt = job.renderingCaptures?.find((receipt) => receipt.captureId === 'final');
  const finalPhase = finalAssessmentCapturePhase(job);
  const final = finalReceipt && job.screenshotSha256 &&
    finalReceipt.pixelsSha256 === job.screenshotSha256 &&
    finalReceipt.summary.sourceSha256 === job.sourceSha256 &&
    job.lastObservation?.sourceSha256 === job.sourceSha256 &&
    finalReceipt.observationId === job.lastObservation.id
    ? [{ id: 'final', sha256: job.screenshotSha256, observationId: job.lastObservation.id,
        phase: finalPhase?.slice(0, 80) }]
    : [];
  // Keep explicit phase captures outside the rolling tail. Prefer captures
  // with more precise conditions, such as both a phase and a wave number.
  // Final pixels are sealed independently; a same-observation rolling capture
  // may precede them while an animation continues. Reserve one existing slot.
  const frames = [
    ...final,
    ...recordedFrames.filter((frame) => targetSpecificity.has(frame.id))
      .sort((a, b) => targetSpecificity.get(b.id)! - targetSpecificity.get(a.id)!),
    ...recordedFrames.filter((frame) => !targetSpecificity.has(frame.id)).slice(-8),
  ].slice(0, assets.size ? 8 : 2);
  const checked: CaptureLocation[] = [];
  // Actual image identity does not depend on generation/import lineage.
  // Keep this diagnostic separate from the imported assets used by handoff
  // decisions. Full draw geometry remains in the existing paged archive.
  const observedImages = new Set<string>();
  const imageSources: {
    path: string; sha256: string; bytes: number;
    blobBytes?: z.infer<typeof observedBlobBytesSchema>;
    example: CaptureLocation & { evidenceRef: string; evidenceSha256: string; sequence: number;
      script?: z.infer<typeof playtestRenderScriptSiteSchema> };
  }[] = [];
  const wideComposite: (CaptureLocation & NonNullable<ReturnType<typeof observedWideComposite>>)[] = [];
  for (const frame of frames) {
    signal?.throwIfAborted();
    const evidence = await readRendering(frame.id).catch(() => undefined);
    signal?.throwIfAborted();
    if (
      evidence?.status !== 'available' ||
      evidence.sourceSha256 !== job.sourceSha256 ||
      evidence.captureId !== frame.id ||
      evidence.pixelsSha256 !== frame.sha256 ||
      evidence.observationId !== frame.observationId
    ) continue;
    const location = { captureId: frame.id, phase: frame.phase };
    checked.push(location);
    if (wideComposite.length < 2) {
      const composite = observedWideComposite(evidence);
      if (composite) wideComposite.push({ ...location, ...composite });
    }
    const seen = new Set<string>();
    for (const call of evidence.drawCalls) {
      if (
        call.asset.status !== 'snapshot-bound' ||
        call.source.kind !== 'image' ||
        call.globalAlpha <= 0 ||
        call.sequence > evidence.samplingWindow.callsBeforeCapture ||
        call.pageTimeMs > evidence.samplingWindow.pageTimeBeforeCapture
      ) continue;
      const identity = JSON.stringify([call.asset.path, call.asset.sha256, call.asset.bytes]);
      if (!observedImages.has(identity)) {
        observedImages.add(identity);
        if (imageSources.length < PLAYTEST_REUSE_IMAGE_LIMIT)
          imageSources.push({
            path: call.asset.path, sha256: call.asset.sha256, bytes: call.asset.bytes,
            ...(call.source.blobBytes ? { blobBytes: call.source.blobBytes } : {}),
            example: { ...location, evidenceRef: evidence.evidenceRef,
              evidenceSha256: evidence.evidenceSha256, sequence: call.sequence,
              ...(call.script ? { script: call.script } : {}) },
          });
      } else if (call.script) {
        const { path, sha256, bytes } = call.asset;
        const image = imageSources.find(source => source.path === path &&
          source.sha256 === sha256 && source.bytes === bytes);
        if (image && !image.example.script) image.example = {
          ...location, evidenceRef: evidence.evidenceRef, evidenceSha256: evidence.evidenceSha256,
          sequence: call.sequence, script: call.script,
        };
      }
      const asset = assets.get(call.asset.path);
      if (asset?.sha256 !== call.asset.sha256) continue;
      const stage = asset.referenceOrigin && actualScoreStage(frame.phase);
      const ageMs = Math.ceil(evidence.samplingWindow.pageTimeBeforeCapture - call.pageTimeMs);
      if (stage && ageMs <= 100 && !asset.drawnStageSamples?.some((sample) => sample.stage === stage))
        (asset.drawnStageSamples ??= []).push({ ...location, stage, ageMs });
      if (!seen.has(asset.path)) {
        seen.add(asset.path);
        asset.drawCaptures++;
        asset.example = location;
        const layer = referenceLayers.get(asset.path);
        if (layer && !asset.referencePlacement &&
            (!layer.stage || actualScoreStage(frame.phase) === layer.stage.stage)) {
          const compared = observePlaytestLayerPlacement(job.id, evidence, layer.job, layer.reference, layer.zIndex);
          if (compared.status === 'available' &&
              (!layer.stage || layer.stage.frameId === compared.referenceFrame.frameId)) {
            const match = compared.matches.find((row) => row.path === asset.path && row.sha256 === asset.sha256);
            if (match) {
              const { referenceId, frameId, seconds } = compared.referenceFrame;
              const { expected, actual, sizeRatio, offset } = match;
              asset.referencePlacement = {
                ...location, referenceId, frameId, seconds, expected, actual, sizeRatio, offset,
                ...(layer.stage ? { referenceStage: layer.stage.stage } : {}),
              };
            }
          }
        }
      }
      const scale = nonUniformScale(normalizedDraw(call));
      if (scale && scale.axisRatio > (asset.stretch?.axisRatio ?? 0))
        asset.stretch = { captureId: frame.id, ...scale };
    }
  }
  const runtimeImages = {
    checked, unavailableSamples: frames.length - checked.length,
    sources: [] as typeof imageSources,
    omittedSources: observedImages.size,
    coverage: RENDERING_PAGE_COVERAGE,
    visibility: 'unknown' as const,
  };
  for (const source of imageSources) {
    const candidate = { ...runtimeImages, sources: [...runtimeImages.sources, source],
      omittedSources: observedImages.size - runtimeImages.sources.length - 1 };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > RENDERING_PAGE_BYTE_LIMIT) break;
    runtimeImages.sources.push(source);
    runtimeImages.omittedSources--;
  }
  return {
    protocol: 'LIGHTMAO_SAME_SOURCE_PLAYTEST_REUSE_V1',
    playtestId: job.id,
    sourceSha256: job.sourceSha256,
    targets,
    audio,
    ...(checked.length ? { runtimeImages } : {}),
    ...(wideComposite.length ? { wideComposite } : {}),
    ...(assets.size ? {
      drawings: {
        resourceCoverage,
        checked,
        unavailableSamples: frames.length - checked.length,
        assets: [...assets.values()],
        coverage: RENDERING_PAGE_COVERAGE,
      },
    } : {}),
    phaseProvenance: 'game-declared-untrusted',
    acceptance: false,
  };
}

/** Only consumes PlaytestService.renderingEvidence's already verified result.
 * This is a projection, never a second evidence/quality verification pathway. */
export function playtestRenderingPage(
  job: JobScope,
  evidence: Available,
  raw: RenderingPageOptions,
) {
  if (job.sourceSha256 !== evidence.sourceSha256)
    throw Error('渲染页与当前owned试玩的source SHA不一致');
  const options = renderingPageOptionsSchema.parse(raw),
    draws = evidence.drawCalls
      .map(normalizedDraw)
      .filter(
        (draw) =>
          !options.assetPath ||
          (draw.source.status === 'snapshot-bound' ? draw.source.path : draw.source.localPath) ===
            options.assetPath,
      );
  let rows: unknown[];
  if (options.renderingView === 'canvases') rows = evidence.canvases;
  else if (options.renderingView === 'draws')
    rows = draws.map((draw) => {
      const scale = nonUniformScale(draw);
      return scale ? { ...draw, nonUniformScale: scale } : draw;
    });
  else {
    const groups = new Map<string, z.infer<typeof assetSchema>>();
    for (const draw of draws) {
      const key = JSON.stringify(draw.source),
        previous = groups.get(key),
        { source, ...representative } = draw;
      const measured = nonUniformScale(draw);
      const stretch =
        measured && measured.axisRatio >= (previous?.nonUniformScale?.axisRatio ?? 0)
          ? measured
          : previous?.nonUniformScale;
      groups.set(key, {
        source,
        grouping:
          source.status === 'snapshot-bound'
            ? 'bound-path-and-sha'
            : 'unidentified-source-category',
        drawCalls: (previous?.drawCalls || 0) + 1,
        firstSequence: previous?.firstSequence ?? draw.sequence,
        lastSequence: draw.sequence,
        representative,
        ...(stretch ? { nonUniformScale: stretch } : {}),
      });
    }
    rows = [...groups.values()];
  }
  if (options.offset > rows.length)
    throw Error('渲染页offset超过当前筛选结果，请从offset:0重新读取');
  const common = {
    version: 'playtest-rendering-page-v1' as const,
    status: 'available' as const,
    playtestId: job.id,
    sourceScope: {
      projectId: job.projectId,
      sessionId: job.sessionId ?? null,
      runId: job.runId ?? null,
      previewId: job.previewId ?? null,
    },
    captureKind: 'rendering' as const,
    renderingView: options.renderingView,
    assetPath: options.assetPath ?? null,
    sourceSha256: evidence.sourceSha256,
    captureId: evidence.captureId,
    pixelsSha256: evidence.pixelsSha256,
    evidenceRef: evidence.evidenceRef,
    evidenceSha256: evidence.evidenceSha256,
    capturedAt: evidence.capturedAt,
    samplingWindow: evidence.samplingWindow,
    retainedDrawCalls: evidence.drawCalls.length,
    totalObservedDrawCalls: evidence.summary.totalObservedDrawCalls,
    sampleTruncated: evidence.summary.truncated,
    coverage: RENDERING_PAGE_COVERAGE as typeof RENDERING_PAGE_COVERAGE,
    visibility: 'unknown' as const,
    acceptance: false as const,
  };
  const snapshot = snapshotOf(common);
  if (options.renderingSnapshot && options.renderingSnapshot !== snapshot)
    throw Error('渲染页snapshot不匹配；不能跨帧、源码、筛选或view拼接旧页');
  const body = (selected: unknown[]): Page => {
    const end = options.offset + selected.length;
    return {
      ...common,
      snapshot,
      offset: options.offset,
      limit: options.limit,
      returned: selected.length,
      total: rows.length,
      complete: end === rows.length,
      nextCursor: end < rows.length ? { offset: end, renderingSnapshot: snapshot } : null,
      rows: selected,
    };
  };
  const selected: unknown[] = [];
  for (const row of rows.slice(options.offset, options.offset + options.limit)) {
    if (
      Buffer.byteLength(JSON.stringify(body([...selected, row])), 'utf8') >
      RENDERING_PAGE_BYTE_LIMIT
    )
      break;
    selected.push(row);
  }
  if (
    (!selected.length && options.offset < rows.length) ||
    Buffer.byteLength(JSON.stringify(body(selected)), 'utf8') > RENDERING_PAGE_BYTE_LIMIT
  )
    return {
      text: JSON.stringify({
        status: 'unavailable',
        reason: 'RENDERING_ROW_EXCEEDS_PAGE_BYTE_BUDGET',
        playtestId: job.id,
        renderingView: options.renderingView,
        offset: options.offset,
        sourceSha256: evidence.sourceSha256,
        captureId: evidence.captureId,
        evidenceRef: evidence.evidenceRef,
        evidenceSha256: evidence.evidenceSha256,
        byteBudget: RENDERING_PAGE_BYTE_LIMIT,
        nextCursor: null,
        complete: false,
        coverage: RENDERING_PAGE_COVERAGE,
        acceptance: false,
      }),
      details: {},
    };
  const value = body(selected),
    text = JSON.stringify(value);
  const details = {
    renderingPage: {
      version: 1 as const,
      snapshot,
      offset: value.offset,
      end: value.offset + value.returned,
      total: value.total,
      bytes: Buffer.byteLength(text, 'utf8'),
      sha256: hash(text),
    },
  };
  if (!preserveRenderingPageText(text, details))
    throw Error('宿主渲染页投影校验失败，原证据未改变');
  return { text, details };
}

/** Exact ToolContext seam. The caller must additionally require the actual
 * builtin inspect_playtest_capture tool name; a model field grants nothing. */
export function preserveRenderingPageText(text: string, details: unknown): string | undefined {
  try {
    const marker = markerSchema.parse((details as { renderingPage?: unknown })?.renderingPage);
    if (Buffer.byteLength(text, 'utf8') !== marker.bytes || hash(text) !== marker.sha256) return;
    const page = pageSchema.parse(JSON.parse(text)),
      end = page.offset + page.returned;
    if (
      page.snapshot !== marker.snapshot ||
      snapshotOf(page) !== page.snapshot ||
      page.offset !== marker.offset ||
      end !== marker.end ||
      page.total !== marker.total ||
      page.retainedDrawCalls > page.totalObservedDrawCalls ||
      page.total > (page.renderingView === 'canvases' ? 8 : page.retainedDrawCalls) ||
      end > page.total ||
      page.rows.length !== page.returned ||
      page.returned > page.limit ||
      page.complete !== (end === page.total) ||
      (page.nextCursor
        ? page.complete ||
          !page.returned ||
          page.nextCursor.offset !== end ||
          page.nextCursor.renderingSnapshot !== page.snapshot
        : !page.complete) ||
      (page.renderingView === 'canvases' && page.assetPath !== null)
    )
      return;
    const schema =
      page.renderingView === 'assets'
        ? assetSchema
        : page.renderingView === 'draws'
          ? drawPageRowSchema
          : browserRenderingSampleSchema.shape.canvases.element;
    for (const row of page.rows) {
      const parsed = schema.parse(row);
      if ('nonUniformScale' in parsed && parsed.nonUniformScale) {
        const scale = parsed.nonUniformScale;
        if ('representative' in parsed) {
          const { source, firstSequence, lastSequence } = parsed;
          if (
            source.status !== 'snapshot-bound' ||
            source.kind !== 'image' ||
            scale.sequence < firstSequence ||
            scale.sequence > lastSequence ||
            scale.axisRatio !== Math.max(scale.scaleX, scale.scaleY) / Math.min(scale.scaleX, scale.scaleY)
          )
            return;
        } else if (JSON.stringify(scale) !== JSON.stringify(nonUniformScale(parsed)))
          return;
      }
      if (page.assetPath && 'source' in parsed) {
        const source = parsed.source;
        if (
          (source.status === 'snapshot-bound' ? source.path : source.localPath) !== page.assetPath
        )
          return;
      }
    }
    return text;
  } catch {
    return;
  }
}

/** Metadata consumers may use this typed view after the exact same checks;
 * keep the original text for archive/hash preservation. */
export function parseRenderingPageText(
  text: string,
  details: unknown,
): PlaytestRenderingPage | undefined {
  return preserveRenderingPageText(text, details)
    ? (JSON.parse(text) as PlaytestRenderingPage)
    : undefined;
}
