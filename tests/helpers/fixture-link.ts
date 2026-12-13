import { symlink } from 'node:fs/promises';
import { dirname } from 'node:path';

// Unprivileged Windows can still create NTFS directory junctions. Keep testing
// link rejection at the same path even when file symlinks require Developer Mode.
export async function fixtureLink(target: string, path: string, directory = false) {
  try {
    await symlink(target, path, directory ? 'dir' : 'file');
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    await symlink(directory ? target : dirname(target), path, 'junction');
  }
}
