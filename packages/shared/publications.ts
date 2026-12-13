import type { Topic } from './official-resources.ts';

export const targets = {
  'win32-x64': 'Windows x64',
  'win32-arm64': 'Windows ARM64',
  'darwin-arm64': 'macOS Apple 芯片',
  'darwin-x64': 'macOS Intel',
  'linux-x64': 'Linux x64',
  'linux-arm64': 'Linux ARM64',
} as const;
export type Target = keyof typeof targets;
export type Release = { target: Target; version: string; notes: string; url: string };
export type Publication = Topic & { published: boolean };
export type Catalog = { revision: number; items: Publication[] };
export type Releases = { revision: number; items: Release[] };
export const formats = ['md', 'txt', 'json', 'csv', 'ts'] as const;
export const maxResourceBytes = 128 * 1024;
export const stableVersion = /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/;

export function newerVersion(next: string, current: string) {
  if (!stableVersion.test(next) || !stableVersion.test(current)) return false;
  const a = next.split('.').map(Number),
    b = current.split('.').map(Number);
  const i = a.findIndex((part, index) => part !== b[index]);
  return i >= 0 && a[i] > b[i];
}

// Links must point to the LightMao release for this exact version.
export function validReleaseUrl(url: string, version: string) {
  if (!stableVersion.test(version) || typeof url !== 'string') return false;
  const base = 'https://github.com/shikanon/LightMao/releases/';
  const prefix = base + 'download/v' + version + '/';
  return (
    url === base + 'tag/v' + version ||
    (url.startsWith(prefix) &&
      /^[\w][\w.+-]{0,180}\.(exe|msi|dmg|pkg|AppImage|deb|rpm|zip)$/.test(url.slice(prefix.length)))
  );
}
