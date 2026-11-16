import { validateRgbaImage, type RgbaImage } from '../../packages/shared/rgba-png.ts';
import {
  diagnoseMatteBoundary,
  matteDiagnosticHint,
  sampleGreenKey,
  type MatteDiagnostics,
} from './matte-diagnostics.ts';
export { encodePng, decodePng, fitFrameToLimit, type RgbaImage } from '../../packages/shared/rgba-png.ts';

export type NormalizedAnchor = { x: number; y: number };

export interface PrepareFrameOptions {
  background: 'auto' | 'alpha' | 'chroma';
  keyColor?: string;
  keyMetric?: 'rgb' | 'chroma';
  keyConnectivity?: 'boundary';
  matteSpeckMaxPixels?: number;
  similarity?: number;
  blend?: number;
  feather?: number;
  alphaFloor?: number;
  anchor?: NormalizedAnchor;
  targetAnchor?: NormalizedAnchor;
}
export interface FrameAlphaObservation {
  alphaMin: number;
  alphaMax: number;
  transparentRatio: number;
  foregroundRatio: number;
  edgeTouchPixels: number;
  edgeAlphaMax: number;
  empty: boolean;
  visiblePixels: number;
  strongVisiblePixels: number;
  transparentPixels: number;
  partialAlphaPixels: number;
  hiddenRgbPixels: number;
  alphaWeightedCoverage: number;
  visibleBounds: { x: number; y: number; width: number; height: number } | null;
}
export interface FrameQa extends FrameAlphaObservation {
  matteDiagnostics?: MatteDiagnostics;
  alphaCleanup?: {
    floor: number;
    removedPixels: number;
    removedEdgePixels: number;
    maxRemovedAlpha: number;
    edgeTouchPixelsBefore: number;
    stage: 'after-matte-and-translation';
  };
  clippedPixels: number;
  translation: { x: number; y: number };
  warnings: string[];
}
/** Raw Alpha facts. Hidden nonzero RGB is preserved and never counted as visible content. */
export function inspectFrameAlpha(image: RgbaImage): FrameAlphaObservation {
  validateRgbaImage(image);
  let alphaMin = 255,
    alphaMax = 0,
    transparentPixels = 0,
    partialAlphaPixels = 0,
    hiddenRgbPixels = 0,
    edgeTouchPixels = 0,
    edgeAlphaMax = 0,
    strongVisiblePixels = 0,
    alphaSum = 0,
    left = image.width,
    top = image.height,
    right = 0,
    bottom = 0;
  for (let y = 0; y < image.height; y++)
    for (let x = 0; x < image.width; x++) {
      const at = (y * image.width + x) * 4,
        a = image.data[at + 3];
      alphaMin = Math.min(alphaMin, a);
      alphaMax = Math.max(alphaMax, a);
      alphaSum += a;
      if (!a) {
        transparentPixels++;
        if (image.data[at] || image.data[at + 1] || image.data[at + 2]) hiddenRgbPixels++;
      } else {
        if (a < 255) partialAlphaPixels++;
        if (a >= 128) strongVisiblePixels++;
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x + 1);
        bottom = Math.max(bottom, y + 1);
        if (x === 0 || y === 0 || x === image.width - 1 || y === image.height - 1) {
          edgeTouchPixels++;
          edgeAlphaMax = Math.max(edgeAlphaMax, a);
        }
      }
    }
  const pixels = image.width * image.height,
    visiblePixels = pixels - transparentPixels;
  return {
    alphaMin,
    alphaMax,
    transparentRatio: transparentPixels / pixels,
    foregroundRatio: visiblePixels / pixels,
    edgeTouchPixels,
    edgeAlphaMax,
    empty: !visiblePixels,
    visiblePixels,
    strongVisiblePixels,
    transparentPixels,
    partialAlphaPixels,
    hiddenRgbPixels,
    alphaWeightedCoverage: alphaSum / (pixels * 255),
    visibleBounds: visiblePixels
      ? { x: left, y: top, width: right - left, height: bottom - top }
      : null,
  };
}
function bounded(value: number, label: string, min: number, max: number) {
  if (!Number.isFinite(value) || value < min || value > max)
    throw Error(`${label}必须在${min}..${max}范围内`);
  return value;
}
function anchor(value: NormalizedAnchor | undefined, label: string) {
  if (value === undefined) return;
  if (!value || typeof value !== 'object') throw Error(label + '必须是归一化坐标');
  bounded(value.x, label + '.x', 0, 1);
  bounded(value.y, label + '.y', 0, 1);
}
const smooth = (v: number) => {
  const t = Math.max(0, Math.min(1, v));
  return t * t * (3 - 2 * t);
};
// Chromaticity near zero is unstable, and neutral clothing must not become key
// material merely because its brightness differs from the screen's brightness.
function protectedChroma(r: number, g: number, b: number) {
  const maximum = Math.max(r, g, b);
  return maximum < 16 || maximum - Math.min(r, g, b) <= maximum * 0.12;
}
/** Blur only a newly generated matte, never RGB or an input alpha channel. */
function featherMatte(matte: Uint8Array, width: number, height: number, feather: number) {
  if (!feather) return;
  const radius = Math.ceil(feather),
    weights = radius === 1 ? [1, 2, 1] : [1, 4, 6, 4, 1],
    divisor = radius === 1 ? 4 : 16,
    strength = feather / radius,
    horizontal = new Uint16Array(matte.length);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++)
        sum += weights[k + radius] * matte[y * width + Math.max(0, Math.min(width - 1, x + k))];
      horizontal[y * width + x] = sum;
    }
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = y * width + x,
        original = matte[at];
      if (!original) continue; // Never add a visible halo to an exact-key background.
      let sum = 0;
      for (let k = -radius; k <= radius; k++)
        sum +=
          weights[k + radius] * horizontal[Math.max(0, Math.min(height - 1, y + k)) * width + x];
      matte[at] = Math.min(
        original,
        Math.round(original * (1 - strength) + (sum / (divisor * divisor)) * strength),
      );
    }
}
/** Preserve key-like pixels enclosed by foreground, away from the image edge. */
function protectEnclosedMatte(matte: Uint8Array, width: number, height: number) {
  const connected = new Uint8Array(matte.length);
  const queue = new Uint32Array(matte.length);
  let end = 0;
  const offer = (pixel: number) => {
    if (matte[pixel] === 255 || connected[pixel]) return;
    connected[pixel] = 1;
    queue[end++] = pixel;
  };
  for (let x = 0; x < width; x++) {
    offer(x);
    offer((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    offer(y * width);
    offer(y * width + width - 1);
  }
  for (let at = 0; at < end; at++) {
    const pixel = queue[at],
      x = pixel % width;
    if (x > 0) offer(pixel - 1);
    if (x < width - 1) offer(pixel + 1);
    if (pixel >= width) offer(pixel - width);
    if (pixel < matte.length - width) offer(pixel + width);
  }
  let protectedInteriorPixels = 0;
  for (let pixel = 0; pixel < matte.length; pixel++) {
    if (connected[pixel] || matte[pixel] === 255) continue;
    matte[pixel] = 255;
    protectedInteriorPixels++;
  }
  return protectedInteriorPixels;
}

/** A tiny isolated component made entirely of partial matte can be screen
 * residue. Keep any component connected to fully opaque pixels. */
function removeMatteSpecks(matte: Uint8Array, width: number, height: number, maxPixels: number) {
  const seen = new Uint8Array(matte.length);
  const pending = new Uint32Array(matte.length);
  let removedComponents = 0, removedPixels = 0;
  for (let start = 0; start < matte.length; start++) {
    if (!matte[start] || seen[start]) continue;
    seen[start] = 1;
    pending[0] = start;
    let length = 1, opaque = false;
    for (let i = 0; i < length; i++) {
      const p = pending[i], x = p % width, y = Math.floor(p / width);
      opaque ||= matte[p] === 255;
      for (let row = Math.max(0, y - 1); row <= Math.min(height - 1, y + 1); row++)
        for (let col = Math.max(0, x - 1); col <= Math.min(width - 1, x + 1); col++) {
          const neighbor = row * width + col;
          if (matte[neighbor] && !seen[neighbor]) {
            seen[neighbor] = 1;
            pending[length++] = neighbor;
          }
        }
    }
    if (opaque || length > maxPixels) continue;
    for (let i = 0; i < length; i++) matte[pending[i]] = 0;
    removedComponents++;
    removedPixels += length;
  }
  return { maxPixels, removedComponents, removedPixels };
}

/** Same-canvas matte cleanup and explicit anchor translation. Does not recenter, scale or rotate. */
export function prepareFrame(
  source: RgbaImage,
  options: PrepareFrameOptions,
): { image: RgbaImage; qa: FrameQa } {
  validateRgbaImage(source);
  if (!options || !['auto', 'alpha', 'chroma'].includes(options.background))
    throw Error('background必须为auto、alpha或chroma');
  const similarity = bounded(
      options.similarity === undefined ? 0.18 : options.similarity,
      'similarity',
      0,
      1,
    ),
    blend = bounded(options.blend === undefined ? 0.12 : options.blend, 'blend', 0, 1),
    feather = bounded(options.feather === undefined ? 0.5 : options.feather, 'feather', 0, 2),
    alphaFloor = options.alphaFloor ?? 0,
    requestedKey = options.keyColor === undefined ? '#00ff00' : options.keyColor,
    sampleGreen = requestedKey === 'sample-green',
    keyMetric =
      options.keyMetric === undefined ? (sampleGreen ? 'chroma' : 'rgb') : options.keyMetric;
  if (sampleGreen && options.background !== 'chroma')
    throw Error('sample-green仅用于明确声明background:chroma的绿幕素材');
  if (options.keyConnectivity !== undefined &&
      (options.keyConnectivity !== 'boundary' || options.background !== 'chroma'))
    throw Error('keyConnectivity:boundary需要明确声明background:chroma');
  const speckLimit = options.matteSpeckMaxPixels;
  if (speckLimit !== undefined &&
      (!Number.isInteger(speckLimit) || speckLimit < 1 || speckLimit > 16 || options.background !== 'chroma'))
    throw Error('matteSpeckMaxPixels需要明确声明background:chroma，范围为1..16个像素');
  if (!sampleGreen && (typeof requestedKey !== 'string' || !/^#[\da-f]{6}$/i.test(requestedKey)))
    throw Error('keyColor必须为#RRGGBB或sample-green');
  if (!['rgb', 'chroma'].includes(keyMetric)) throw Error('keyMetric必须为rgb或chroma');
  if (!Number.isInteger(alphaFloor) || alphaFloor < 0 || alphaFloor > 16)
    throw Error('alphaFloor必须是0..16的整数，默认0保留原透明度');
  anchor(options.anchor, 'anchor');
  anchor(options.targetAnchor, 'targetAnchor');
  const { width, height } = source,
    pixels = width * height,
    warnings: string[] = [];
  let data = new Uint8Array(source.data),
    hasAlpha = false;
  let matteDiagnostics: MatteDiagnostics | undefined;
  for (let at = 3; at < data.length; at += 4)
    if (data[at] < 255) {
      hasAlpha = true;
      break;
    }
  if (hasAlpha || options.background === 'alpha') {
    if (!hasAlpha) warnings.push('alpha模式输入完全不透明，未执行抠色。');
    if (hasAlpha && options.background === 'chroma')
      warnings.push(
        alphaFloor
          ? '输入已有真实透明度，跳过二次抠色或羽化；仅应用显式alphaFloor清理。'
          : '输入已有真实透明度，保留原RGBA；未进行二次抠色或羽化。',
      );
  } else {
    const calibration = sampleGreen ? sampleGreenKey(source) : undefined;
    const keyColor = calibration?.keyColor ?? requestedKey;
    const key = [1, 3, 5].map((at) => Number.parseInt(keyColor.slice(at, at + 2), 16)),
      keyTotal = key[0] + key[1] + key[2],
      keyChroma = key.map((v) => v / keyTotal),
      matte = new Uint8Array(pixels);
    if (keyMetric === 'chroma' && protectedChroma(key[0], key[1], key[2]))
      throw Error('chroma度量需要非近黑、非中性的keyColor，不能对灰阶色幕归一化抠色');
    let nearKey = 0,
      boundaryNearKey = 0;
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const p = y * width + x,
          at = p * 4,
          r = data[at],
          g = data[at + 1],
          b = data[at + 2],
          total = r + g + b,
          distance =
            keyMetric === 'rgb'
              ? Math.hypot(r - key[0], g - key[1], b - key[2]) / (255 * Math.sqrt(3))
              : protectedChroma(r, g, b)
                ? Number.POSITIVE_INFINITY
                : Math.hypot(
                    r / total - keyChroma[0],
                    g / total - keyChroma[1],
                    b / total - keyChroma[2],
                  ) / Math.SQRT2;
        if (distance <= similarity) {
          nearKey++;
          if (x === 0 || y === 0 || x === width - 1 || y === height - 1) boundaryNearKey++;
        }
        matte[p] = Math.round(
          255 * (blend ? smooth((distance - similarity) / blend) : distance > similarity ? 1 : 0),
        );
      }
    const boundaryOnly = sampleGreen || options.keyConnectivity === 'boundary';
    const protectedInteriorPixels = boundaryOnly ? protectEnclosedMatte(matte, width, height) : 0;
    matteDiagnostics = diagnoseMatteBoundary(source, matte, key);
    if (calibration) matteDiagnostics.calibration = { ...calibration, protectedInteriorPixels };
    else if (boundaryOnly) matteDiagnostics.boundaryProtection = { protectedInteriorPixels };
    const diagnosticHint = matteDiagnosticHint(matteDiagnostics);
    if (diagnosticHint) warnings.push(diagnosticHint);
    if (!nearKey || (options.background === 'auto' && !boundaryNearKey))
      throw Error(
        (options.background === 'auto'
          ? '不透明图像边界没有接近keyColor的背景，不能自动抠图；请提供真实alpha或明确的色幕。'
          : '不透明图像没有可确认的keyColor背景，未生成伪透明素材。') + diagnosticHint,
      );
    if (speckLimit !== undefined)
      matteDiagnostics.speckCleanup = removeMatteSpecks(matte, width, height, speckLimit);
    featherMatte(matte, width, height, feather);
    const dominant = key.indexOf(Math.max(...key)),
      other = [0, 1, 2].filter((v) => v !== dominant),
      distinctKey = key[dominant] > Math.max(key[other[0]], key[other[1]]);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const p = y * width + x,
          at = p * 4,
          alpha = matte[p];
        data[at + 3] = alpha;
        if (!alpha) {
          data[at] = data[at + 1] = data[at + 2] = 0;
          continue;
        }
        const edge =
          alpha < 255 ||
          (x > 0 && matte[p - 1] < 255) ||
          (x + 1 < width && matte[p + 1] < 255) ||
          (y > 0 && matte[p - width] < 255) ||
          (y + 1 < height && matte[p + width] < 255);
        if (
          distinctKey &&
          edge &&
          !(keyMetric === 'chroma' && protectedChroma(data[at], data[at + 1], data[at + 2]))
        ) {
          const spill = data[at + dominant] - Math.max(data[at + other[0]], data[at + other[1]]);
          if (spill > 0) data[at + dominant] -= spill;
        }
      }
  }
  const translation =
    options.anchor && options.targetAnchor
      ? {
          x: Math.round((options.targetAnchor.x - options.anchor.x) * width) || 0,
          y: Math.round((options.targetAnchor.y - options.anchor.y) * height) || 0,
        }
      : { x: 0, y: 0 };
  let clippedPixels = 0;
  if (translation.x || translation.y) {
    const translated = new Uint8Array(data.length);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const at = (y * width + x) * 4,
          tx = x + translation.x,
          ty = y + translation.y;
        if (tx < 0 || tx >= width || ty < 0 || ty >= height) {
          if (data[at + 3]) clippedPixels++;
          continue;
        }
        translated.set(data.subarray(at, at + 4), (ty * width + tx) * 4);
      }
    data = translated;
  }
  let alphaCleanup: FrameQa['alphaCleanup'];
  if (alphaFloor) {
    alphaCleanup = {
      floor: alphaFloor,
      removedPixels: 0,
      removedEdgePixels: 0,
      maxRemovedAlpha: 0,
      edgeTouchPixelsBefore: 0,
      stage: 'after-matte-and-translation',
    };
    for (let p = 0; p < pixels; p++) {
      const at = p * 4,
        a = data[at + 3];
      if (!a) continue;
      const x = p % width,
        y = Math.floor(p / width),
        edge = x === 0 || y === 0 || x === width - 1 || y === height - 1;
      if (edge) alphaCleanup.edgeTouchPixelsBefore++;
      if (a > alphaFloor) continue;
      alphaCleanup.removedPixels++;
      if (edge) alphaCleanup.removedEdgePixels++;
      alphaCleanup.maxRemovedAlpha = Math.max(alphaCleanup.maxRemovedAlpha, a);
      data.fill(0, at, at + 4);
    }
    warnings.push(
      `显式alphaFloor=${alphaFloor}移除了${alphaCleanup.removedPixels}个低透明度像素（触边${alphaCleanup.removedEdgePixels}个）；可能改变微弱辉光，需与保留的原图对照。未缩放或裁边，也不能修复原有裁切。`,
    );
  }
  const observation = inspectFrameAlpha({ width, height, data });
  if (observation.empty) warnings.push('图像没有可见前景。');
  if (clippedPixels) warnings.push(`锚点位移裁掉了${clippedPixels}个非透明源像素。`);
  if (observation.edgeTouchPixels)
    warnings.push(`有${observation.edgeTouchPixels}个前景像素接触画布边界，请检查是否裁边。`);
  return {
    image: { width, height, data },
    qa: {
      ...observation,
      ...(matteDiagnostics ? { matteDiagnostics } : {}),
      ...(alphaCleanup ? { alphaCleanup } : {}),
      clippedPixels,
      translation,
      warnings,
    },
  };
}
export interface GridOptions {
  columns: number;
  rows: number;
  count?: number;
  margin?: number;
  spacing?: number;
  sourceCrop?: { x: number; y: number; width: number; height: number };
}
export interface GridLayout {
  sourceSize: { width: number; height: number };
  sourceCrop?: GridOptions['sourceCrop'];
  effectiveSize: { width: number; height: number };
  frameSize: { width: number; height: number };
  columns: number;
  rows: number;
  count: number;
  margin: number;
  spacing: number;
  trimRight: number;
  trimBottom: number;
  trimPolicy: 'zero-alpha-inner-right-bottom';
}
/** The source rectangle always refers to the original decoded image. */
export function gridSourceRect(layout: GridLayout, index: number) {
  return {
    x:
      (layout.sourceCrop?.x ?? 0) +
      layout.margin +
      (index % layout.columns) * (layout.frameSize.width + layout.spacing),
    y:
      (layout.sourceCrop?.y ?? 0) +
      layout.margin +
      Math.floor(index / layout.columns) * (layout.frameSize.height + layout.spacing),
    ...layout.frameSize,
  };
}
/**
 * Divide an integer grid without resampling. A remainder may only be discarded
 * from the right/bottom inner edge, immediately before the declared margin,
 * when every pixel in those strips has exactly zero source alpha.
 */
export function cropGridWithLayout(
  source: RgbaImage,
  options: GridOptions,
): { frames: RgbaImage[]; layout: GridLayout } {
  validateRgbaImage(source);
  if (!options) throw Error('网格参数缺失');
  const { columns, rows } = options,
    margin = options.margin === undefined ? 0 : options.margin,
    spacing = options.spacing === undefined ? 0 : options.spacing;
  for (const [label, value, min] of [
    ['columns', columns, 1],
    ['rows', rows, 1],
    ['margin', margin, 0],
    ['spacing', spacing, 0],
  ] as const)
    if (!Number.isInteger(value) || value < min || value > 4096)
      throw Error(`${label}必须为${min}..4096的整数`);
  const count = options.count === undefined ? columns * rows : options.count;
  if (!Number.isInteger(count) || count < 1 || count > columns * rows || count > 4096)
    throw Error('网格count必须为1..网格数，且单次最多输出4096帧');
  const crop = options.sourceCrop ?? { x: 0, y: 0, width: source.width, height: source.height };
  if (
    ![crop.x, crop.y, crop.width, crop.height].every(Number.isInteger) ||
    crop.x < 0 ||
    crop.y < 0 ||
    crop.width < 1 ||
    crop.height < 1 ||
    crop.x + crop.width > source.width ||
    crop.y + crop.height > source.height
  )
    throw Error('sourceCrop必须是原图边界内的整数像素矩形');
  const usableWidth = crop.width - 2 * margin - (columns - 1) * spacing,
    usableHeight = crop.height - 2 * margin - (rows - 1) * spacing;
  const invalidGrid = '网格去除margin/spacing后的宽高必须严格整除columns/rows，且每格至少1像素';
  if (usableWidth < columns || usableHeight < rows) throw Error(invalidGrid);
  const trimRight = usableWidth % columns,
    trimBottom = usableHeight % rows,
    right = crop.x + crop.width - margin,
    bottom = crop.y + crop.height - margin;
  const requireTransparent = (left: number, top: number, endX: number, endY: number) => {
    for (let y = top; y < endY; y++)
      for (let x = left; x < endX; x++)
        if (source.data[(y * source.width + x) * 4 + 3] !== 0)
          throw Error(invalidGrid + '；仅允许裁去Alpha严格为0的右/底余数条带');
  };
  if (trimRight) requireTransparent(right - trimRight, crop.y + margin, right, bottom);
  if (trimBottom) requireTransparent(crop.x + margin, bottom - trimBottom, right, bottom);
  const width = (usableWidth - trimRight) / columns,
    height = (usableHeight - trimBottom) / rows,
    frames: RgbaImage[] = [];
  const layout: GridLayout = {
    sourceSize: { width: source.width, height: source.height },
    ...(options.sourceCrop ? { sourceCrop: { ...crop } } : {}),
    effectiveSize: { width: crop.width - trimRight, height: crop.height - trimBottom },
    frameSize: { width, height },
    columns,
    rows,
    count,
    margin,
    spacing,
    trimRight,
    trimBottom,
    trimPolicy: 'zero-alpha-inner-right-bottom',
  };
  for (let i = 0; i < count; i++) {
    const { x: left, y: top } = gridSourceRect(layout, i);
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      const start = ((top + y) * source.width + left) * 4;
      data.set(source.data.subarray(start, start + width * 4), y * width * 4);
    }
    frames.push({ width, height, data });
  }
  return { frames, layout };
}
export function cropGrid(source: RgbaImage, options: GridOptions): RgbaImage[] {
  return cropGridWithLayout(source, options).frames;
}
export type EmptyAnimationFrame = { index: number; reason: string };
export function allowedEmptyFrameMap(
  count: number,
  usage: 'tiles' | 'animation',
  frames: EmptyAnimationFrame[] = [],
) {
  if (frames.length && usage !== 'animation')
    throw Error('只有明确的animation用途中可以声明允许空白相位');
  const allowed = new Map<number, string>();
  for (const frame of frames) {
    if (
      !Number.isInteger(frame.index) ||
      frame.index < 0 ||
      frame.index >= count ||
      typeof frame.reason !== 'string' ||
      !frame.reason.trim() ||
      frame.reason.length > 240 ||
      allowed.has(frame.index)
    )
      throw Error('允许空白的动画帧需要唯一有效index和非空reason');
    allowed.set(frame.index, frame.reason.trim());
  }
  return allowed;
}
/** Independent per-declared-tile inspection. No matte editing, recentering, import or generation. */
export function inspectGridAlpha(
  source: RgbaImage,
  options: GridOptions & {
    names?: string[];
    usage?: 'tiles' | 'animation';
    allowedEmptyFrames?: EmptyAnimationFrame[];
  },
) {
  const { frames, layout } = cropGridWithLayout(source, options),
    usage = options.usage || 'tiles';
  if (!['tiles', 'animation'].includes(usage)) throw Error('usage必须为tiles或animation');
  if (
    options.names &&
    (options.names.length !== frames.length ||
      new Set(options.names).size !== frames.length ||
      options.names.some((name) => typeof name !== 'string' || !name || name.length > 60))
  )
    throw Error('names必须与实际使用帧数一致、唯一且不超过60字符');
  const allowed = allowedEmptyFrameMap(frames.length, usage, options.allowedEmptyFrames);
  const tiles = frames.map((frame, index) => ({
    index,
    cell: index + 1,
    name: options.names?.[index] || `tile-${index}`,
    row: Math.floor(index / layout.columns),
    column: index % layout.columns,
    sourceRect: gridSourceRect(layout, index),
    ...inspectFrameAlpha(frame),
    emptyAllowed: allowed.has(index),
    ...(allowed.has(index) ? { emptyReason: allowed.get(index) } : {}),
  }));
  const unexpectedEmptyTiles = tiles.filter((tile) => tile.empty && !tile.emptyAllowed),
    allowedEmptyTiles = tiles.filter((tile) => tile.empty && tile.emptyAllowed),
    hasAnyVisibleFrame = tiles.some((tile) => !tile.empty),
    fullyOpaqueTiles = tiles
      .filter((tile) => tile.alphaMin === 255)
      .map((tile) => ({ index: tile.index, name: tile.name }));
  return {
    version: 'per-tile-alpha-qa-v1',
    scope: 'raw-png-alpha-visibility-only',
    usage,
    layout,
    tiles,
    ignoredTrailingIndices: Array.from(
      { length: layout.columns * layout.rows - layout.count },
      (_, index) => layout.count + index,
    ),
    visibilityPassed: hasAnyVisibleFrame && !unexpectedEmptyTiles.length,
    hasAnyVisibleFrame,
    unexpectedEmptyTiles: unexpectedEmptyTiles.map((tile) => ({
      index: tile.index,
      cell: tile.cell,
      name: tile.name,
      sourceRect: tile.sourceRect,
      hiddenRgbPixels: tile.hiddenRgbPixels,
    })),
    allowedEmptyTiles: allowedEmptyTiles.map((tile) => ({
      index: tile.index,
      name: tile.name,
      reason: tile.emptyReason,
    })),
    fullyOpaqueTiles,
    warnings: [
      ...(!hasAnyVisibleFrame ? ['所有已声明帧都完全透明，不能把整段空动画视为通过。'] : []),
      ...unexpectedEmptyTiles.map(
        (tile) => `第${tile.cell}格(${tile.name})没有任何Alpha>0像素，隐藏RGB颜色不构成可见内容。`,
      ),
      ...(fullyOpaqueTiles.length
        ? ['部分格完全不透明；本检查仅验证可见性，不证明透明背景或边缘合格。']
        : []),
    ],
    visualAcceptance: 'not_assessed',
    engineAcceptance: 'not_run',
    note: '原始Alpha逐格事实；可见不等于角色相似、特效正确、动作完整或游戏内验收。允许空相位是显式声明，不由工具猜测。',
  };
}
