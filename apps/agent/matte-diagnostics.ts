import type { RgbaImage } from '../../packages/shared/rgba-png.ts';

export interface MatteDiagnostics {
  version: 'boundary-matte-v1';
  requestedKeyColor: string;
  observedBoundaryColor: string;
  sampledBoundaryPixels: number;
  coherentBoundaryFraction: number;
  residualKeyLikeBoundaryPixels: number;
  outcome: 'possible_key_mismatch' | 'inconclusive' | 'no_key_residual';
  suggestedKeyColor?: string;
  calibration?: GreenKeyCalibration & { protectedInteriorPixels: number };
  boundaryProtection?: { protectedInteriorPixels: number };
  speckCleanup?: { maxPixels: number; removedComponents: number; removedPixels: number };
  semanticAcceptance: 'not_assessed';
}
interface GreenKeyCalibration {
  mode: 'sample-green';
  keyColor: string;
  sampledBoundaryPixels: number;
  coherentBoundaryFraction: number;
}
const rgb = (v: number[]) => '#' + v.map((n) => n.toString(16).padStart(2, '0')).join('');
const distance = (a: number[], b: number[]) => Math.hypot(...a.map((v, i) => v - b[i]));
const dominant = (v: number[]) => {
  const max = Math.max(...v),
    index = v.indexOf(max);
  return max >= 32 && max - Math.max(...v.filter((_, i) => i !== index)) >= 32 ? index : -1;
};

function sampleBoundary(source: RgbaImage) {
  const { width, height, data } = source;
  const perimeter = height === 1 ? width : width === 1 ? height : 2 * width + 2 * height - 4;
  const samples: { color: number[]; pixel: number }[] = [];
  const count = Math.min(1024, perimeter);
  for (let i = 0; i < count; i++) {
    const n = Math.floor((i * perimeter) / count);
    let x = 0,
      y = 0;
    if (height === 1) x = n;
    else if (width === 1) y = n;
    else if (n < width) x = n;
    else if (n < width + height - 1) {
      x = width - 1;
      y = n - width + 1;
    } else if (n < 2 * width + height - 2) {
      x = 2 * width + height - 3 - n;
      y = height - 1;
    } else y = perimeter - n;
    const pixel = y * width + x;
    samples.push({
      color: Array.from(data.subarray(pixel * 4, pixel * 4 + 3)),
      pixel,
    });
  }
  const median = [0, 1, 2].map(
    (channel) => samples.map((s) => s.color[channel]).sort((a, b) => a - b)[Math.floor(count / 2)],
  );
  // Choose an actually observed color, not a synthetic median of two backgrounds.
  const representative = samples.reduce((best, s) =>
    distance(s.color, median) < distance(best.color, median) ? s : best,
  ).color;
  const coherent = samples.filter((s) => distance(s.color, representative) <= 24);
  return { count, representative, coherent };
}

/** Opt-in calibration for an explicitly declared green screen. Corners and
 * most perimeter samples must agree before using an observed key. */
export function sampleGreenKey(source: RgbaImage): GreenKeyCalibration {
  const { count, representative, coherent } = sampleBoundary(source);
  const { data, width, height } = source;
  const corners = [0, width - 1, width * (height - 1), width * height - 1];
  if (
    count < 8 ||
    coherent.length / count < 0.85 ||
    dominant(representative) !== 1 ||
    corners.some((pixel) => {
      const color = Array.from(data.subarray(pixel * 4, pixel * 4 + 3));
      return dominant(color) !== 1 || distance(color, representative) > 48;
    })
  )
    throw Error('画面边界未确认一致绿幕，sample-green无法校色。确认幕色后可用实测keyColor和keyConnectivity:boundary复检。');
  return {
    mode: 'sample-green',
    keyColor: rgb(representative),
    sampledBoundaryPixels: count,
    coherentBoundaryFraction: coherent.length / count,
  };
}

/** Advisory, pre-translation evidence only. Never changes pixels or decides that
 * a boundary pixel is background: a green subject can touch the edge too. */
export function diagnoseMatteBoundary(
  source: RgbaImage,
  matte: Uint8Array,
  key: number[],
): MatteDiagnostics {
  const { count, representative, coherent } = sampleBoundary(source);
  const residual = coherent.filter((s) => matte[s.pixel] > 0).length;
  const possibleMismatch =
    count >= 8 &&
    coherent.length / count >= 0.9 &&
    dominant(representative) >= 0 &&
    dominant(representative) === dominant(key) &&
    distance(representative, key) > 24 &&
    residual / count >= 0.5;
  return {
    version: 'boundary-matte-v1',
    requestedKeyColor: rgb(key),
    observedBoundaryColor: rgb(representative),
    sampledBoundaryPixels: count,
    coherentBoundaryFraction: coherent.length / count,
    residualKeyLikeBoundaryPixels: residual,
    outcome: possibleMismatch
      ? 'possible_key_mismatch'
      : residual
        ? 'inconclusive'
        : 'no_key_residual',
    ...(possibleMismatch ? { suggestedKeyColor: rgb(representative) } : {}),
    semanticAcceptance: 'not_assessed',
  };
}

export function matteDiagnosticHint(diagnostic: MatteDiagnostics) {
  return diagnostic.suggestedKeyColor
    ? `边界采样主色${diagnostic.observedBoundaryColor}与请求抠色${diagnostic.requestedKeyColor}不同，存在同色残留；可能是抠色参数不匹配，不等于主体裁边。可先在新outputDir用keyColor:${diagnostic.suggestedKeyColor}复检，核对衣物/特效未被误删，再决定是否重新生成。margin会裁去源图边缘，不是增加留白。`
    : '';
}
