import { readFile } from 'node:fs/promises';
import { Data } from 'resedit';
import sharp from 'sharp';

// Use the same PNG frames as the desktop's black cat shortcut. The original
// silhouette has a white plate and is only an input to the runtime ink mask.
export async function desktopIcon() {
  const icon = Data.IconFile.from(await readFile(new URL('../apps/desktop/icon.ico', import.meta.url)));
  const frames = new Map();
  for (const { data } of icon.icons) {
    if (!data.isRaw()) throw Error('Expected PNG frames in the LightMao icon');
    const png = Buffer.from(data.bin);
    const { data: alpha, info } = await sharp(png).ensureAlpha().extractChannel(3).raw()
      .toBuffer({ resolveWithObject: true });
    const clear = alpha.filter((a) => a === 0).length / alpha.length;
    if (info.width !== info.height || clear < 0.5 || clear > 0.95)
      throw Error(`Invalid background or empty desktop icon at ${info.width}px`);
    frames.set(info.width, png);
  }
  for (const size of [16, 32, 48, 64, 128, 256])
    if (!frames.has(size)) throw Error(`Missing desktop icon at ${size}px`);
  return { icon, frames };
}
