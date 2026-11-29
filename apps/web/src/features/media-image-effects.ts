import type { ImageEdit, MediaRegion } from './media-canvas-state';

function pixels(canvas: HTMLCanvasElement, edit: ImageEdit) {
  const ctx = canvas.getContext('2d')!;
  const { width: w, height: h } = canvas;
  const data = ctx.getImageData(0, 0, w, h);
  const rgba = data.data;
  if (edit.erase) fillRegion(rgba, w, h, edit.erase);
  if (edit.background) segmentBackground(rgba, w, h, edit.background);
  if (edit.sharpen) sharpen(rgba, w, h);
  ctx.putImageData(data, 0, 0);
}

/** Find the most frequent boundary color and flood only matching pixels connected to an edge. */
function segmentBackground(
  rgba: Uint8ClampedArray, w: number, h: number,
  { tolerance, layer }: NonNullable<ImageEdit['background']>,
) {
  const bins = new Map<number, { count: number; rgb: number[] }>();
  const sample = (pixel: number) => {
    const p = pixel * 4;
    if (rgba[p + 3] < 16) return;
    const rgb = [rgba[p], rgba[p + 1], rgba[p + 2]];
    const key = ((rgb[0] >> 5) << 6) | ((rgb[1] >> 5) << 3) | (rgb[2] >> 5);
    const bin = bins.get(key);
    if (bin) {
      bin.count++;
      for (let c = 0; c < 3; c++) bin.rgb[c] += rgb[c];
    } else bins.set(key, { count: 1, rgb });
  };
  const edge = (visit: (i: number) => void) => {
    for (let x = 0; x < w; x++) { visit(x); visit((h - 1) * w + x); }
    for (let y = 1; y < h - 1; y++) { visit(y * w); visit(y * w + w - 1); }
  };
  edge(sample);
  const dominant = [...bins.values()].sort((a, b) => b.count - a.count)[0];
  const [r, g, b] = dominant?.rgb.map((value) => value / dominant.count) ?? [0, 0, 0];
  const matching = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0, tail = 0;
  const limit = tolerance * tolerance * 3;
  const visit = (i: number) => {
    if (matching[i]) return;
    const p = i * 4;
    if (rgba[p + 3] < 16 || (dominant &&
      (rgba[p] - r) ** 2 + (rgba[p + 1] - g) ** 2 + (rgba[p + 2] - b) ** 2 <= limit)) {
      matching[i] = 1;
      queue[tail++] = i;
    }
  };
  edge(visit);
  while (head < tail) {
    const i = queue[head++], x = i % w;
    if (x > 0) visit(i - 1);
    if (x < w - 1) visit(i + 1);
    if (i >= w) visit(i - w);
    if (i + w < matching.length) visit(i + w);
  }
  for (let i = 0; i < matching.length; i++)
    if (Boolean(matching[i]) === (layer === 'subject')) rgba[i * 4 + 3] = 0;
}

/** Fill the marked rectangle from its surrounding pixels. */
function fillRegion(rgba: Uint8ClampedArray, w: number, h: number, region: MediaRegion) {
  if (w < 3 || h < 3) return;
  const x0 = Math.min(w - 2, Math.max(1, Math.round(region.x * w)));
  const y0 = Math.min(h - 2, Math.max(1, Math.round(region.y * h)));
  const x1 = Math.max(x0 + 1, Math.min(w - 1, Math.round((region.x + region.w) * w)));
  const y1 = Math.max(y0 + 1, Math.min(h - 1, Math.round((region.y + region.h) * h)));
  const px = (x: number, y: number) => (y * w + x) * 4;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const left = 1 / (x - x0 + 1), right = 1 / (x1 - x);
    const above = 1 / (y - y0 + 1), below = 1 / (y1 - y);
    for (let c = 0; c < 4; c++) rgba[px(x, y) + c] =
      (rgba[px(x0 - 1, y) + c] * left + rgba[px(x1, y) + c] * right +
        rgba[px(x, y0 - 1) + c] * above + rgba[px(x, y1) + c] * below) /
      (left + right + above + below);
  }
}

function sharpen(rgba: Uint8ClampedArray, w: number, h: number) {
  const source = rgba.slice();
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = (y * w + x) * 4;
    if (!source[i + 3]) continue;
    for (let c = 0; c < 3; c++) {
      const p = i + c, center = source[p];
      const delta = (offset: number) => source[p + offset + 3 - c] ? center - source[p + offset] : 0;
      rgba[p] = center + 0.25 * (delta(-4) + delta(4) + delta(-w * 4) + delta(w * 4));
    }
  }
}

export function applyImageEffects(canvas: HTMLCanvasElement, edit: ImageEdit, limit: number) {
  if (edit.erase || edit.background || edit.sharpen) pixels(canvas, edit);
  if (!edit.expand && !edit.sharpen) return;
  const scratch = document.createElement('canvas');
  const { width: w, height: h } = canvas;
  scratch.width = w;
  scratch.height = h;
  scratch.getContext('2d')!.drawImage(canvas, 0, 0);
  const padding = edit.expand || 0;
  const larger = Math.min(edit.sharpen ? 2 : 1, limit / (Math.max(w, h) * (1 + padding * 2)));
  const width = Math.max(1, Math.round(w * larger)), height = Math.max(1, Math.round(h * larger));
  const x = Math.round(width * padding), y = Math.round(height * padding);
  canvas.width = width + x * 2;
  canvas.height = height + y * 2;
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  for (let row = y ? -1 : 0; row <= (y ? 1 : 0); row++)
    for (let col = x ? -1 : 0; col <= (x ? 1 : 0); col++) {
      ctx.save();
      ctx.translate(x + (col === 1 ? width * 2 : 0), y + (row === 1 ? height * 2 : 0));
      ctx.scale(col === 0 ? 1 : -1, row === 0 ? 1 : -1);
      ctx.drawImage(scratch, 0, 0, width, height);
      ctx.restore();
    }
}
