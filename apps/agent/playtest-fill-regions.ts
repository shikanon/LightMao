import type { z } from 'zod';
import type {
  browserRenderingSampleSchema,
  PlaytestFillRegion,
} from '../../packages/shared/system-one.ts';

type Sample = z.infer<typeof browserRenderingSampleSchema>;
type Site = NonNullable<NonNullable<Sample['partialFills']>[number]['site']>;

/** Project recent, large fillRects into the canvas buffer. Geometry says where
 * a draw could paint. Later draws, clip paths and the presented frame are unknown. */
export async function playtestFillRegions(
  sample: Sample,
  source: (site: Site) => Promise<PlaytestFillRegion['script']>,
): Promise<PlaytestFillRegion[] | undefined> {
  if (!sample.partialFills) return;
  const canvases = new Map(sample.canvases.map(({ canvasId, buffer }) => [canvasId, buffer]));
  const distinct = new Map<string, { region: PlaytestFillRegion; site?: Site }>();
  for (const fill of sample.partialFills) {
    const buffer = canvases.get(fill.canvasId);
    const ageMs = sample.pageTimeMs - fill.pageTimeMs;
    if (!buffer?.width || !buffer.height || !fill.globalAlpha || ageMs < 0 || ageMs > 500) continue;
    const { x, y, width, height } = fill.destRect;
    const [a, b, c, d, e, f] = fill.transform;
    const corners = [
      [x, y],
      [x + width, y],
      [x, y + height],
      [x + width, y + height],
    ];
    const xs = corners.map(([u, v]) => a * u + c * v + e);
    const ys = corners.map(([u, v]) => b * u + d * v + f);
    const left = Math.max(0, Math.min(...xs));
    const top = Math.max(0, Math.min(...ys));
    const right = Math.min(buffer.width, Math.max(...xs));
    const bottom = Math.min(buffer.height, Math.max(...ys));
    const w = right - left,
      h = bottom - top;
    const coverage = (w * h) / (buffer.width * buffer.height);
    if (w <= 0 || h <= 0 || coverage < 0.025 || coverage >= 0.95) continue;
    const { canvasId, paint, globalAlpha, composite, contextClip, site } = fill;
    const bounds = { x: left, y: top, width: w, height: h };
    const key = JSON.stringify([canvasId, bounds, site?.path, site?.line]);
    const old = distinct.get(key);
    if (old && old.region.ageMs < ageMs) continue;
    distinct.set(key, {
      region: {
        canvasId,
        bounds,
        buffer,
        coverage,
        ageMs,
        paint,
        globalAlpha,
        composite,
        contextClip,
      },
      site,
    });
  }
  const largest = [...distinct.values()]
    .sort((a, b) => b.region.coverage - a.region.coverage || a.region.ageMs - b.region.ageMs)
    .slice(0, 4);
  return Promise.all(
    largest.map(async ({ region, site }) => {
      const script = site && (await source(site));
      return script ? { ...region, script } : region;
    }),
  );
}
