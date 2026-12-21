const { nativeImage } = require('electron');

// Widen the outline before downsampling so small icons retain smooth curves.
function strokeMask(source, radius) {
  const size = 384;
  const pixels = source.resize({ width: size, height: size, quality: 'best' }).toBitmap();
  function brush(r) {
    const offsets = [];
    for (let y = -r; y <= r; y++)
      for (let x = -r; x <= r; x++)
        if (x * x + y * y <= r * r + 1) offsets.push(4 * (y * size + x));
    return offsets;
  }
  const outline = brush(radius);
  const detail = brush(2);
  const mask = Buffer.alloc(pixels.length);
  for (let i = 0; i < pixels.length; i += 4) {
    // Same sRGB ink extraction as LogoFilters, using premultiplied BGRA.
    const alpha = Math.min(pixels[i + 3], Math.round(1.17 * pixels[i + 3] - 1.2 * pixels[i + 2]));
    if (alpha <= 0) continue;
    const x = (i / 4) % size,
      y = Math.floor(i / 4 / size);
    // Leave the sparkle distinct from both the nose and the lower arc.
    const star = x < 102 && y >= 106 && y < 155;
    const center = i + 3 - (star ? 4 * (10 * size + 14) : 0);
    for (const delta of star ? detail : outline) {
      const dest = center + delta;
      mask[dest] = Math.max(mask[dest], alpha);
    }
  }
  return nativeImage.createFromBitmap(mask, { width: size, height: size });
}

function catMark(source, color) {
  const bitmap = source.toBitmap();
  const [red, green, blue] = Buffer.from(color.slice(1), 'hex');
  for (let i = 0; i < bitmap.length; i += 4) {
    const alpha = bitmap[i + 3] < 8 ? 0 : bitmap[i + 3];
    bitmap[i + 3] = alpha;
    bitmap[i] = Math.round((blue * alpha) / 255);
    bitmap[i + 1] = Math.round((green * alpha) / 255);
    bitmap[i + 2] = Math.round((red * alpha) / 255);
  }
  return nativeImage.createFromBitmap(bitmap, source.getSize());
}

module.exports = { strokeMask, catMark };
