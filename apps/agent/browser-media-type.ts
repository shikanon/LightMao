import { extname } from 'node:path';

const types = new Map(
  Object.entries({
    html: 'text/html; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    mjs: 'text/javascript; charset=utf-8',
    css: 'text/css; charset=utf-8',
    json: 'application/json',
    wasm: 'application/wasm',
    pck: 'application/octet-stream',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    gif: 'image/gif',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    ogg: 'audio/ogg',
    wav: 'audio/wav',
    woff: 'font/woff',
    woff2: 'font/woff2',
    ttf: 'font/ttf',
  }),
);

export function browserGameMediaType(path: string) {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return extension && types.get(extension);
}

// Files used by static 3D engines in addition to common browser assets.
const modelAssets = new Map([
  ['.gltf', 'model/gltf+json'],
  ['.glb', 'model/gltf-binary'],
  ['.ktx2', 'image/ktx2'],
  ...['.bin', '.hdr', '.exr', '.drc', '.fbx', '.obj', '.mtl', '.basis'].map(
    (extension) => [extension, 'application/octet-stream'] as const,
  ),
]);

export function projectResourceType(path: string) {
  return path.toLowerCase().endsWith('.htm')
    ? 'text/html; charset=utf-8'
    : browserGameMediaType(path) || modelAssets.get(extname(path).toLowerCase());
}
