import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const inventoryPath = 'lightmao://system/inventory';
const filename = 'system-inventory.json';
const day = 86400_000;
const week = 7 * day;
type Software = {
  name: string;
  version?: string;
  modifiedAt?: string;
  installedOn?: string;
  source: string;
};
type Snapshot = {
  schema: 1;
  collectedAt: string;
  system: {
    platform: string;
    release: string;
    version: string;
    arch: string;
    cpu?: string;
    logicalCpus: number;
    memoryBytes: number;
  };
  software: Software[];
  unavailableSources: string[];
};
const run = promisify(execFile);
async function command(file: string, args: string[], signal: AbortSignal) {
  const { stdout } = await run(file, args, {
    signal,
    timeout: 60000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'utf8',
  });
  return stdout.trim();
}

// Query only local installation metadata. Never launch installed programs or inspect user documents.
const registry = `
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ErrorActionPreference = "Stop"
$roots = @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall')
$rows = foreach ($root in $roots) {
  if (Test-Path $root) {
    Get-ItemProperty -Path ($root+'\\*') -ErrorAction SilentlyContinue |
      Where-Object { $_.DisplayName -and $_.SystemComponent -ne 1 } |
      ForEach-Object { [pscustomobject]@{name=[string]$_.DisplayName;version=[string]$_.DisplayVersion;installedOn=[string]$_.InstallDate} }
  }
}
ConvertTo-Json -InputObject @($rows) -Compress
`;
const appx = `
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ErrorActionPreference = "Stop"
$rows = Get-AppxPackage | Where-Object { !$_.IsFramework -and !$_.IsResourcePackage } | ForEach-Object { [pscustomobject]@{name=$_.Name;version=[string]$_.Version} }
ConvertTo-Json -InputObject @($rows) -Compress
`;

export async function collectInventory(
  signal: AbortSignal,
  platform: string = process.platform,
  query = command,
): Promise<Snapshot> {
  const cpus = os.cpus();
  const system = {
    platform,
    release: os.release(),
    version: os.version(),
    arch: os.arch(),
    cpu: cpus[0]?.model,
    logicalCpus: cpus.length,
    memoryBytes: os.totalmem(),
  };
  const rows = new Map<string, Software>();
  const unavailableSources: string[] = [];
  function add(
    source: string,
    name: string,
    version?: string,
    modifiedAt?: string,
    installedOn?: string,
  ) {
    if (!name?.trim()) return;
    const item = {
      source,
      name: name.trim(),
      version: version?.trim() || undefined,
      modifiedAt: modifiedAt || undefined,
      installedOn: installedOn || undefined,
    };
    rows.set(JSON.stringify([source, item.name, item.version]), item);
  }
  async function attempt(source: string, work: () => Promise<void>) {
    try {
      await work();
    } catch {
      signal.throwIfAborted();
      unavailableSources.push(source);
    }
  }
  if (platform === 'darwin') {
    await attempt('sw_vers', async () => {
      system.version = await query('/usr/bin/sw_vers', ['-productVersion'], signal);
    });
    await attempt('system_profiler', async () => {
      const result = await query(
        '/usr/sbin/system_profiler',
        ['SPApplicationsDataType', '-json', '-detailLevel', 'mini'],
        signal,
      );
      for (const row of JSON.parse(result).SPApplicationsDataType)
        add('system_profiler', row._name, row.version, row.lastModified);
    });
  } else if (platform === 'win32') {
    const shell = join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    for (const [source, script] of [
      ['registry', registry],
      ['appx', appx],
    ])
      await attempt(source, async () => {
        const result = await query(
          shell,
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
          signal,
        );
        for (const row of JSON.parse(result))
          if (row)
            add(
              source,
              row.name,
              row.version,
              undefined,
              row.installedOn?.replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3'),
            );
      });
  } else if (platform === 'linux') {
    for (const [source, args] of [
      ['dpkg-query', ['-W', '-f=${db:Status-Status}\\t${binary:Package}\\t${Version}\\n']],
      ['rpm', ['-qa', '--queryformat', 'installed\\t%{NAME}\\t%{VERSION}-%{RELEASE}\\n']],
    ] as const)
      await attempt(source, async () => {
        const result = await query('/usr/bin/' + source, [...args], signal);
        for (const line of result.split('\n')) {
          const [status, name, version] = line.split('\t');
          if (status === 'installed') add(source, name, version);
        }
      });
  } else unavailableSources.push('software');
  return {
    schema: 1,
    collectedAt: new Date().toISOString(),
    system,
    software: [...rows.values()].sort((a, b) => a.name.localeCompare(b.name)),
    unavailableSources,
  };
}

async function load(dir: string): Promise<Snapshot> {
  const value = JSON.parse(await readFile(join(dir, filename), 'utf8'));
  if (
    value.schema !== 1 ||
    !Number.isFinite(Date.parse(value.collectedAt)) ||
    !value.system ||
    !Array.isArray(value.software)
  )
    throw Error('invalid snapshot');
  return value;
}

// Keep device details and unrelated software out of the personal timeline.
export async function installedApplications(dir: string) {
  const { collectedAt, software } = await load(dir);
  return { collectedAt, names: software.map((s) => s.name).filter((n) => typeof n === 'string') };
}

// Only this exact virtual path is exposed to read_file. Never resolve user input under the global directory.
export async function inventoryPage(dir: string, args: Record<string, unknown>) {
  if (Object.keys(args).some((k) => !['path', 'offset', 'limit', 'query'].includes(k)))
    throw Error('软件清单仅支持 query、offset 和 limit');
  const snapshot = await load(dir).catch(() => {
    throw Error('本机清单尚未生成或不可读');
  });
  const query = String(args.query ?? '')
    .trim()
    .toLowerCase();
  const rows = query
    ? snapshot.software.filter((s) => s.name.toLowerCase().includes(query))
    : snapshot.software;
  const offset = Number(args.offset ?? 0);
  const end = Math.min(rows.length, offset + Math.min(30, Number(args.limit ?? 15)));
  return {
    ...snapshot,
    software: rows.slice(offset, end),
    total: rows.length,
    offset,
    nextOffset: end < rows.length ? end : null,
  };
}

export async function refreshInventory(
  dir: string,
  signal: AbortSignal,
  collect = collectInventory,
) {
  const prior = await load(dir).catch(() => undefined);
  const age = prior ? Date.now() - Date.parse(prior.collectedAt) : Infinity;
  const interval = prior && !prior.software.length && prior.unavailableSources?.length ? day : week;
  if (age >= 0 && age < interval) return interval - age;
  const data = await collect(signal);
  signal.throwIfAborted();
  // A temporary failure must not replace an existing inventory with an empty list.
  const failed = !data.software.length && data.unavailableSources.length > 0;
  if (failed && prior?.software.length) return day;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, filename + '.' + randomUUID() + '.tmp');
  try {
    await writeFile(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    signal.throwIfAborted();
    await rename(temp, join(dir, filename));
  } finally {
    await rm(temp, { force: true });
  }
  return failed ? day : week;
}

export function startInventory(dir: string) {
  const controller = new AbortController();
  let timer: NodeJS.Timeout;
  function schedule(ms: number) {
    timer = setTimeout(async () => {
      const delay = await refreshInventory(dir, controller.signal).catch(() => day);
      if (!controller.signal.aborted) schedule(delay);
    }, ms).unref();
  }
  schedule(1500);
  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}
