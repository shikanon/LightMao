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
      'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE',
      'CURL_CA_BUNDLE', 'GIT_SSL_CAINFO', 'PIP_CERT',
    ]) copy(key);
    // Never expose proxy passwords, query tokens or unvalidated settings to
    // arbitrary subprocesses. Preserve the user's bypass list.
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
      const value = get(key);
      if (!value || /[\s@?#\\]/.test(value)) continue;
      try {
        const address = value.includes('://') ? value : 'http://' + value;
        if (!/^[a-z0-9]+:\/\/[^/]+\/?$/i.test(address)) continue;
        const url = new URL(address);
        const supported = ['http:', 'https:'].includes(url.protocol) ||
          (key === 'ALL_PROXY' && ['socks5:', 'socks5h:'].includes(url.protocol));
        if (supported && url.hostname && !url.username && !url.password) env[key] = address;
      } catch { /* Invalid proxy settings must not prevent starting PowerShell. */ }
    }
    if (env.HTTP_PROXY || env.HTTPS_PROXY || env.ALL_PROXY) {
      const bypass = (get('NO_PROXY') ?? '').split(',').map(item => item.trim()).filter(Boolean);
      env.NO_PROXY = [...new Set([...bypass, 'localhost', '127.0.0.1', '::1', '[::1]'])].join(',');
    }
    if (env.HTTP_PROXY || env.HTTPS_PROXY) env.NODE_USE_ENV_PROXY = '1';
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
