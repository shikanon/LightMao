import { shellNetworkEnvironment } from './shell-network.ts';
import { win32 } from 'node:path';

// The GUI process also holds credentials and Electron launch flags. Inherit
// only the Windows settings that native tools need, case-insensitively.
export function windowsShellEnvironment(
  source: NodeJS.ProcessEnv, home: string, fullDisk: boolean, bundledSearch: string,
) {
  const entries = new Map(Object.entries(source).map(([key, value]) => [key.toUpperCase(), value]));
  const get = (key: string) => entries.get(key.toUpperCase());
  const system = get('SystemRoot') || get('WINDIR') || 'C:\\Windows';
  const env: NodeJS.ProcessEnv = {
    USERPROFILE: home, SystemRoot: system, WINDIR: system,
    COMSPEC: get('COMSPEC') || win32.join(system, 'System32', 'cmd.exe'),
    PATHEXT: get('PATHEXT') || '.COM;.EXE;.BAT;.CMD',
  };
  const copy = (key: string) => {
    const value = get(key);
    if (value) env[key] = value;
  };
  for (const key of [
    'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'PUBLIC',
    'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432',
    'PROCESSOR_ARCHITECTURE', 'PROCESSOR_ARCHITEW6432', 'NUMBER_OF_PROCESSORS',
  ]) copy(key);
  if (fullDisk) {
    for (const key of [
      'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USERDOMAIN',
      'PSModulePath', 'OneDrive', 'OneDriveConsumer', 'OneDriveCommercial',
    ]) copy(key);
    Object.assign(env, shellNetworkEnvironment(get));
  }
  const path: string[] = [];
  const seen = new Set<string>();
  const expanded = new Map(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]));
  const add = (entry: string) => {
    const dir = entry.trim().replace(/^"([^"]+)"$/, '$1')
      .replace(/%([^%]+)%/g, (original, name: string) => expanded.get(name.toUpperCase()) || original);
    if (!win32.isAbsolute(dir) || /;|%[^%]+%/.test(dir)) return;
    const key = win32.normalize(dir).toLowerCase();
    if (!seen.has(key)) { seen.add(key); path.push(dir); }
  };
  for (const entry of (get('PATH') || '').split(';')) add(entry);
  add(win32.join(system, 'System32'));
  add(system);
  add(win32.join(system, 'System32', 'WindowsPowerShell', 'v1.0'));
  add(bundledSearch);
  if (fullDisk) {
    add(win32.join(home, '.local', 'bin'));
    if (env.APPDATA) add(win32.join(env.APPDATA, 'npm'));
  }
  env.PATH = path.join(';');
  return env;
}
