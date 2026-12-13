import { open } from 'node:fs/promises';
import { Zip, ZipPassThrough } from 'fflate';
import type { EngineSnapshot } from '../../apps/agent/engine-snapshot.ts';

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
