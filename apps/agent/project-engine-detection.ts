import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';

/** Read only bounded declarations; imported package scripts are never run. */
export async function detectProjectEngine(root: string, files: string[], dirs: string[]) {
  if (files.includes('project.godot')) return 'Godot';
  if (dirs.includes('Assets') && dirs.includes('ProjectSettings')) return 'Unity';
  if (files.some(file => file.endsWith('.uproject'))) return 'Unreal';
  for (const name of ['lightmao-engine.json', 'package.json']) {
    if (!files.includes(name)) continue;
    let handle;
    try {
      handle = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > 65536) continue;
      const data = JSON.parse(await handle.readFile('utf8'));
      if (name === 'lightmao-engine.json'
        ? data?.engine === 'Three.js'
        : [data?.dependencies?.three, data?.devDependencies?.three].some(value => typeof value === 'string' && value.length < 200))
        return 'Three.js';
    } catch { /* Missing or invalid metadata is not an engine declaration. */ }
    finally { await handle?.close(); }
  }
  return files.includes('index.html') ? 'Web' : '通用';
}
