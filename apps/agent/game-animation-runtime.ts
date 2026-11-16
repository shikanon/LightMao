import { createHash } from 'node:crypto';
import { basename, dirname, relative } from 'node:path/posix';
import { z } from 'zod';
import { motionAtlasPages } from './playtest-asset-placement.ts';
import { resourcePath } from './resource-leases.ts';
import { maxPagedProjectTextBytes, projectFileDigest, readProjectFile, writeProjectFile } from './sandbox.ts';

export const canvasAnimationInput = z.object({
  mode: z.literal('canvas-runtime'),
  sourcePath: z.string().min(1).max(400),
  expectedSourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  outputDir: z.string().min(1).max(300),
}).strict();
export type CanvasAnimationInput = z.infer<typeof canvasAnimationInput>;

export function canvasAnimationOutput(manifestSha256: string) {
  const outputDir = 'assets/lightmao-runtime/motion-' + manifestSha256.slice(0, 20);
  return { outputDir, path: outputDir + '/canvas-animation.mjs' };
}

const timing = z.object({
  fps: z.number().min(1).max(30),
  config: z.object({ usage: z.enum(['tiles', 'animation']).optional() }).optional(),
  frames: z.array(z.object({
    index: z.number().int().min(0).max(127),
    durationMs: z.number().positive().max(10_000).optional(),
  })).min(2).max(128),
});
type CanvasCell = {
  page: number;
  rect: { x: number; y: number; width: number; height: number };
  pivot: { x: number; y: number };
};

const runtimeSource = String.raw`
// Await once before play. Call draw each frame with elapsed event time in ms.
// x/y is the common pivot in game coordinates. width/height size the whole frame.
export async function loadCanvasAnimation() {
  const images = await Promise.all(pages.map(async ({ url, width, height }) => {
    const image = new Image();
    image.src = new URL(url, import.meta.url).href;
    await image.decode();
    if (image.naturalWidth !== width || image.naturalHeight !== height)
      throw Error('Animation atlas dimensions changed: ' + url);
    return image;
  }));
  return {
    durationMs: sourceDurationMs,
    draw(ctx, elapsedMs, { x, y, width, height, durationMs = sourceDurationMs, loop = false }) {
      if (!Number.isFinite(elapsedMs) || elapsedMs < 0 ||
          ![x, y, width, height, durationMs].every(Number.isFinite) ||
          width <= 0 || height <= 0 || durationMs <= 0)
        throw Error('Invalid animation elapsed time, placement, or duration');
      if (!loop && elapsedMs >= durationMs) return null;
      const phase = (loop ? elapsedMs % durationMs : elapsedMs) / durationMs * sourceDurationMs;
      let first = 0, last = frames.length - 1;
      while (first < last) {
        const middle = Math.floor((first + last) / 2);
        if (phase < frames[middle].endMs) last = middle;
        else first = middle + 1;
      }
      const { page, rect, pivot } = frames[first];
      ctx.drawImage(images[page], rect.x, rect.y, rect.width, rect.height,
        x - width * pivot.x / rect.width, y - height * pivot.y / rect.height, width, height);
      return first;
    },
  };
}
`;

export async function installCanvasAnimation(root: string, raw: unknown) {
  const { sourcePath, expectedSourceSha256, outputDir } = canvasAnimationInput.parse(raw);
  const path = resourcePath(outputDir + '/canvas-animation.mjs');
  if (resourcePath(sourcePath).endsWith('/') || basename(sourcePath) !== 'manifest.json')
    throw Error('Canvas动画接入需要已处理素材包的manifest.json');
  const source = await readProjectFile(root, sourcePath, undefined, maxPagedProjectTextBytes);
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  if (hash(source) !== expectedSourceSha256) throw Error('动画清单SHA不匹配，未写入运行模块');
  const manifest: unknown = JSON.parse(source);
  const parsed = timing.parse(manifest);
  if (parsed.config?.usage === 'tiles') throw Error('静态格素材不能作为动画接入');
  const atlases = motionAtlasPages(manifest, sourcePath, expectedSourceSha256);
  const totalPixels = [...atlases.values()].reduce((sum, { page }) => sum + page.width * page.height, 0);
  if (totalPixels > 64 * 1024 * 1024) throw Error('图集解码超过64M像素，请按动作拆包');

  const pages = [];
  const cells = new Map<number, CanvasCell>();
  let atlasBytes = 0;
  for (const [atlasPath, { page, cells: atlasCells }] of atlases) {
    const digest = await projectFileDigest(root, atlasPath);
    if (digest.sha256 !== page.sha256) throw Error('动画图集SHA不匹配：' + atlasPath);
    atlasBytes += digest.bytes;
    if (atlasBytes > 64 * 1024 * 1024) throw Error('图集文件超过64MiB，请按动作拆包');
    for (const frame of atlasCells.values())
      cells.set(frame.index, { page: pages.length, rect: frame.rect, pivot: frame.pivot });
    const url = relative(dirname(path), atlasPath).split('/').map(encodeURIComponent).join('/');
    pages.push({ url, width: page.width, height: page.height });
  }
  let sourceDurationMs = 0;
  const frames = parsed.frames.sort((a, b) => a.index - b.index).map(({ index, durationMs }, order) => {
    const cell = cells.get(index);
    if (index !== order || !cell) throw Error('动画帧号不连续');
    sourceDurationMs += durationMs ?? 1000 / parsed.fps;
    return { ...cell, endMs: sourceDurationMs };
  });
  const content = '// LightMao Canvas atlas animation · manifest SHA ' + expectedSourceSha256 + '\n' +
    'const pages = ' + JSON.stringify(pages) + ';\n' +
    'const frames = ' + JSON.stringify(frames) + ';\n' +
    'const sourceDurationMs = ' + sourceDurationMs + ';\n' + runtimeSource;
  const sha256 = hash(content);
  try {
    await writeProjectFile(root, path, content, undefined, null);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if ((await projectFileDigest(root, path)).sha256 !== sha256)
      throw Error('运行模块已有不同内容，请使用新目录；未覆盖');
  }
  return {
    protocol: 'lightmao-canvas-animation-v1',
    path, sha256, manifestPath: sourcePath, manifestSha256: expectedSourceSha256,
    atlasPages: pages.length, frameCount: frames.length, sourceDurationMs,
    load: 'const animation = await loadCanvasAnimation(); // import from runtime path',
    draw: 'animation.draw(ctx, elapsedMs, {x, y, width, height, durationMs, loop: false})',
    placement: 'x/y为帧pivot的画布坐标；width/height是整个帧的尺寸。durationMs默认素材时长，一次性动画超时返回null。',
  };
}
