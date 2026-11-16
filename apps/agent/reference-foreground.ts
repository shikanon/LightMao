import { validateRgbaImage, type RgbaImage } from '../../packages/shared/rgba-png.ts';

export const referenceForegroundVersion = 'reference-foreground-rgba-v1';
export type ReferenceForegroundProfile = 'minimum-alpha' | 'neutral';

/** Derive a source-over-compatible matte from two aligned, opaque crops.
 * The minimum-alpha solution reproduces the kept source pixels over the
 * provided background. It cannot identify hidden colors or another moving object. */
export function referenceForeground(
  subject: RgbaImage,
  background: RgbaImage,
  noiseThreshold = 10,
  profile: ReferenceForegroundProfile = 'minimum-alpha',
) {
  validateRgbaImage(subject);
  validateRgbaImage(background);
  const { width, height } = subject;
  const pixels = width * height;
  if (width !== background.width || height !== background.height || pixels > 1024 * 1024)
    throw Error('前景和背景必须是同一原生区域，最多1048576像素');
  if (!Number.isInteger(noiseThreshold) || noiseThreshold < 4 || noiseThreshold > 32)
    throw Error('噪声阈值需要4到32之间的整数');
  if (profile !== 'minimum-alpha' && profile !== 'neutral') throw Error('前景重建模式无效');

  const data = new Uint8Array(subject.data.length);
  let left = width,
    top = height,
    right = -1,
    bottom = -1;
  let changedPixels = 0,
    borderChangedPixels = 0,
    peakAlpha = 0,
    compositeMaxError = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      if (subject.data[at + 3] !== 255 || background.data[at + 3] !== 255)
        throw Error('双帧提取需要两张不透明原始裁剪');
      let deltaMax = 0,
        lower = 0,
        backgroundSum = 0,
        subjectSum = 0;
      for (let channel = 0; channel < 3; channel++) {
        const b = background.data[at + channel];
        const visible = subject.data[at + channel];
        const delta = visible - b;
        backgroundSum += b;
        subjectSum += visible;
        deltaMax = Math.max(deltaMax, Math.abs(delta));
        if (delta) lower = Math.max(lower, delta > 0 ? delta / (255 - b) : -delta / b);
      }
      if (deltaMax <= noiseThreshold) continue;
      if (profile === 'neutral') {
        // A neutral overlay scales the background's channel differences by
        // (1 - alpha). Use that fit only when the background has usable chroma.
        let variance = 0,
          covariance = 0;
        for (let channel = 0; channel < 3; channel++) {
          const b = background.data[at + channel] - backgroundSum / 3;
          const visible = subject.data[at + channel] - subjectSum / 3;
          variance += b * b;
          covariance += b * visible;
        }
        if (variance >= 64) lower = Math.max(lower, Math.min(1, 1 - covariance / variance));
      }
      const alpha = Math.ceil(255 * lower);
      data[at + 3] = alpha;
      for (let channel = 0; channel < 3; channel++) {
        const b = background.data[at + channel],
          visible = subject.data[at + channel];
        const rgb = Math.min(
          255,
          Math.max(0, Math.round((255 * visible - (255 - alpha) * b) / alpha)),
        );
        data[at + channel] = rgb;
        compositeMaxError = Math.max(
          compositeMaxError,
          Math.abs(Math.round((alpha * rgb + (255 - alpha) * b) / 255) - visible),
        );
      }
      changedPixels++;
      peakAlpha = Math.max(peakAlpha, alpha);
      if (!x || !y || x === width - 1 || y === height - 1) borderChangedPixels++;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    }
  }

  const backgroundStableFraction = (pixels - changedPixels) / pixels;
  const issues = [
    ...(changedPixels < 16 || peakAlpha < 64 ? ['insufficient-foreground'] : []),
    ...(backgroundStableFraction < 0.55 ? ['background-mismatch'] : []),
    ...(borderChangedPixels ? ['change-touches-crop'] : []),
  ];
  return {
    image: { width, height, data },
    qa: {
      technicalPassed: issues.length === 0,
      issues,
      noiseThreshold,
      profile,
      changedPixels,
      borderChangedPixels,
      peakAlpha,
      compositeMaxError,
      backgroundStableFraction,
      bounds: changedPixels
        ? { x: left, y: top, width: right - left + 1, height: bottom - top + 1 }
        : null,
    },
  };
}
