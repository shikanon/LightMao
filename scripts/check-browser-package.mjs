import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { BROWSER_RUNTIME_FILES } from '../packages/shared/browser-runtime-assets.ts';

// The desktop executable is the browser. A package must also include its
// sandbox worker, preload and all fixed RPC handlers, without a checkout.
export async function checkBrowserPackage(appRoot) {
  for (const path of Object.values(BROWSER_RUNTIME_FILES)) {
    const file = await lstat(join(appRoot, path)).catch(() => undefined);
    if (!file?.isFile() || file.size === 0)
      throw Error('Missing bundled browser component: ' + path);
  }
}
