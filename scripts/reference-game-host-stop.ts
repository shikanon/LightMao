import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

interface NativeInjector {
  inject(options: {
    method: 'POST';
    url: string;
    headers: Record<string, string>;
    payload: Record<string, never>;
  }): PromiseLike<{ statusCode: number }>;
}

/** A benchmark limit is a host interruption. User pause/stop routes have
 * deliberately different cancellation and recovery semantics. */
export async function stopReferenceGameHost(app: NativeInjector, dataDir: string) {
  const key = await readFile(join(dataDir, 'desktop-control.key'));
  const response = await app.inject({
    method: 'POST',
    url: '/local/native/prepare-shutdown',
    headers: { 'x-lightmao-desktop-key': key.toString('hex') },
    payload: {},
  });
  if (response.statusCode !== 200)
    throw Error(`Reference benchmark native shutdown: HTTP ${response.statusCode}`);
  return { origin: 'host' as const, route: '/local/native/prepare-shutdown' };
}
