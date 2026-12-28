import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Called only after the project binding and write grant have been checked.
 * Give new private notes a local Git ignore rule without changing an existing
 * directory's sharing policy or the project's top-level .gitignore. */
export function createProjectContextDirectory(root: string) {
  const directory = join(root, '.lightmao');
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return;
  }
  if (!lstatSync(directory).isDirectory() || realpathSync.native(directory) !== directory)
    throw Error('项目资料目录已变化');
  writeFileSync(join(directory, '.gitignore'),
    '/.gitignore\n/MEMORY.md\n/DESIGN.md\n/reports/\n/skills/\n/.*.tmp\n', { flag: 'wx', mode: 0o600 });
}
