import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';

// Ship only the selected native pair. Never run npm's postinstall / fallback downloader.
export async function buildComputerDriver() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return;
  const out = 'dist/runtime/computer-use';
  await mkdir(out, { recursive: true });
  for (const [name, expected] of Object.entries({
    'agent-desktop': 'be27bc095b059e6214b17eb81f0caac1547ff6a523a805dd6c98117b273696ca',
    'agent-desktop-macos-helper':
      'e140f59473406a56dda02a81921171df4b8b7cd49bb1b983f38e95eeae32d30d',
  })) {
    const bytes = await readFile('node_modules/agent-desktop/bin/' + name + '-darwin-arm64');
    if (createHash('sha256').update(bytes).digest('hex') !== expected)
      throw Error('Unexpected agent-desktop 1.4.1 artifact: ' + name);
    await writeFile(join(out, name), bytes);
    await chmod(join(out, name), 0o755);
  }
}
