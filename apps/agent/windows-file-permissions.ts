import { win32 } from 'node:path';

// Called with a host-resolved directory, never a raw tool argument. A volume
// or share root may only be selected by the full-access external file route.
export function windowsWorkerRoot(root: string, external: boolean) {
  const local = /^[a-z]:\\/i.test(root);
  const share = /^\\\\[^\\.:?]+(?:\.[^\\.:?]+)*\\[^\\]+(?:\\|$)/u.test(root);
  if ((!local && !share) || /[\0*?\/]/.test(root) || root.slice(local ? 2 : 0).includes(':')) return false;
  const normalized = win32.normalize(root);
  if (normalized !== root && !(share && normalized === root + '\\')) return false;
  return external || win32.dirname(root) !== root;
}

type Grants = { has(scope: 'fs.read' | 'fs.write' | 'child' | 'worker' | 'addons', reference?: string): boolean };

export function checkWindowsFilePermissions(root: string, writable: boolean, p: Grants | undefined) {
  const parent = win32.dirname(root);
  // At a drive/share root dirname(root) is the grant itself. Always reject
  // unrestricted grants and check the parent separately when one exists.
  if (!p || !p.has('fs.read', root) || p.has('fs.write', root) !== writable ||
      p.has('fs.read') || p.has('fs.write') ||
      (parent !== root && (p.has('fs.read', parent) || p.has('fs.write', parent))) ||
      p.has('child') || p.has('worker') || p.has('addons'))
    throw Object.assign(Error('Windows 文件工具未能确认目录授权范围，尚未执行文件操作。'),
      { code: 'FILE_WORKER_SCOPE' });
}
