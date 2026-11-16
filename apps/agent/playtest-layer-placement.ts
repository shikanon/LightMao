import type { GenerationJob } from '../../packages/shared/types.ts';
import type { PlaytestRenderingEvidence } from '../../packages/shared/system-one.ts';
import { generationLayerLayout } from './generation-layer-layout.ts';

/** Compare recorded draw rectangles of the same full bitmap in the reference frame's
 * coordinate space. The caller supplies the scoped job and the host-verified capture. */
export function observePlaytestLayerPlacement(
  playtestId: string,
  evidence: PlaytestRenderingEvidence,
  job: GenerationJob,
  reference: unknown,
  layerZIndex?: number,
) {
  const scope = {
    protocol: 'playtest-layer-placement-v1',
    playtestId,
    captureId: evidence.captureId,
    sourceSha256: evidence.sourceSha256,
    layerJobId: job.id,
    ...(layerZIndex === undefined ? {} : { layerZIndex }),
    acceptance: false,
  } as const;
  const unavailable = (reason: string) => ({ ...scope, status: 'unavailable' as const, reason });
  if (evidence.status !== 'available') return unavailable(evidence.reason);
  const layout = generationLayerLayout(job, undefined, reference);
  if (layout?.space !== 'native-reference-frame' || !layout.referenceFrame)
    return unavailable('NATIVE_REFERENCE_LAYOUT_UNAVAILABLE');
  const draws = evidence.drawCalls.filter(
    ({ sequence, pageTimeMs }) =>
      sequence <= evidence.samplingWindow.callsBeforeCapture &&
      pageTimeMs <= evidence.samplingWindow.pageTimeBeforeCapture,
  );
  if (evidence.drawCalls.length && !draws.length)
    return unavailable('PRE_CAPTURE_DRAW_SAMPLE_NOT_RETAINED');

  const expected = new Map(layout.rows.map(({ zIndex, drawRect }) => [zIndex, drawRect] as const));
  if (layerZIndex !== undefined && !expected.has(layerZIndex))
    return unavailable('LAYER_INDEX_NOT_IN_JOB');
  const layers = new Map<string, NonNullable<GenerationJob['layers']>[number] | undefined>();
  for (const layer of job.layers!) {
    const digest = layer.asset.sha256;
    layers.set(digest, layers.has(digest) ? undefined : layer);
  }
  const { width, height } = layout.viewport;
  const canvases = new Map(
    evidence.canvases
      .filter(
        ({ contextKind, buffer }) =>
          contextKind === '2d' &&
          buffer.width > 0 &&
          buffer.height > 0 &&
          Math.abs((buffer.width * height) / (buffer.height * width) - 1) <= 0.02,
      )
      .map(({ canvasId, buffer }) => [canvasId, buffer] as const),
  );
  const round = (n: number) => Math.round(n * 100) / 100;
  const matches = draws.flatMap((draw) => {
    const { asset, intrinsic, sourceRect, destRect, transform, canvasId } = draw;
    if (asset.status !== 'snapshot-bound' || draw.source.kind !== 'image') return [];
    const layer = layers.get(asset.sha256),
      buffer = canvases.get(canvasId);
    const [a, b, c, d, x, y] = transform;
    if (
      !layer ||
      !buffer ||
      (layerZIndex !== undefined && layer.zIndex !== layerZIndex) ||
      !draw.globalAlpha ||
      b ||
      c ||
      a <= 0 ||
      d <= 0 ||
      sourceRect.x ||
      sourceRect.y ||
      sourceRect.width !== intrinsic.width ||
      sourceRect.height !== intrinsic.height ||
      intrinsic.width <= 0 ||
      intrinsic.height <= 0 ||
      destRect.width <= 0 ||
      destRect.height <= 0
    )
      return [];
    const expectedRect = expected.get(layer.zIndex)!;
    const scaleX = width / buffer.width,
      scaleY = height / buffer.height;
    const actual = [
      (destRect.x * a + x) * scaleX,
      (destRect.y * d + y) * scaleY,
      destRect.width * a * scaleX,
      destRect.height * d * scaleY,
    ];
    return [
      {
        zIndex: layer.zIndex,
        path: asset.path,
        sha256: asset.sha256,
        canvasId,
        sequence: draw.sequence,
        expected: expectedRect,
        actual: actual.map(round),
        sizeRatio: [round(actual[2] / expectedRect[2]), round(actual[3] / expectedRect[3])],
        offset: [round(actual[0] - expectedRect[0]), round(actual[1] - expectedRect[1])],
      },
    ];
  });
  // Keep the closest eligible draw before the screenshot per layer. The window
  // can span rendered frames, so a sampled call is never proof of final pixels.
  const unique = [...new Map(matches.map((row) => [row.zIndex, row])).values()].sort(
    (a, b) => b.sequence - a.sequence,
  );
  const common = {
    ...scope,
    pixelsSha256: evidence.pixelsSha256,
    evidenceSha256: evidence.evidenceSha256,
    referenceFrame: layout.referenceFrame,
    geometry: 'pre-capture-full-bitmap-draw-in-reference-frame-coordinates',
    visibility: 'unknown',
  };
  if (!unique.length)
    return { ...common, status: 'unavailable' as const, reason: 'NO_COMPARABLE_LAYER_DRAW' };
  return { ...common, status: 'available' as const, matchingLayers: unique.map((row) => row.zIndex), matches: unique };
}

export function comparePlaytestLayerPlacement(
  ...args: Parameters<typeof observePlaytestLayerPlacement>
) {
  const observed = observePlaytestLayerPlacement(...args);
  if (observed.status === 'unavailable') return JSON.stringify(observed);
  const { matches, ...common } = observed;
  const shown: typeof matches = [];
  const format = (rows: typeof matches) =>
    JSON.stringify({
      ...common,
      omitted: matches.length - rows.length,
      matches: rows,
    });
  for (const row of matches) {
    if (format([...shown, row]).length > 1550) break;
    shown.push(row);
  }
  if (shown.length) return format(shown);
  const { protocol, playtestId, captureId, sourceSha256, layerJobId, layerZIndex, acceptance } = common;
  return JSON.stringify({
    protocol, playtestId, captureId, sourceSha256, layerJobId, layerZIndex, acceptance,
    status: 'unavailable', reason: 'PLACEMENT_ROW_EXCEEDS_CONTEXT_BUDGET',
  });
}
