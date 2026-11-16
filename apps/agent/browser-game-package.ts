import { open } from 'node:fs/promises';
import { Zip, ZipPassThrough } from 'fflate';
import type { EngineSnapshot } from './engine-snapshot.ts';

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

/** Create the ZIP before sending headers so a missing or changed snapshot file
 * fails the download. Keep only one file's bytes in memory at a time. */
export async function writeBrowserGamePackage(
  path: string,
  files: EngineSnapshot['files'],
  readBytes: (file: EngineSnapshot['files'][number]) => Promise<Buffer>,
  signal: AbortSignal,
) {
  const output = await open(path, 'wx', 0o600);
  try {
    const chunks: Uint8Array[] = [];
    const zip = new Zip((error, chunk) => {
      if (error) throw error;
      chunks.push(chunk);
    });
    const flush = async () => {
      for (const chunk of chunks.splice(0)) await output.writeFile(chunk);
    };
    for (const file of files) {
      signal.throwIfAborted();
      const bytes = await readBytes(file);
      signal.throwIfAborted();
      const entry = new ZipPassThrough(file.path);
      zip.add(entry);
      entry.push(bytes, true);
      await flush();
    }
    zip.end();
    await flush();
    return (await output.stat()).size;
  } finally {
    await output.close();
  }
}
