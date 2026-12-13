import { z } from 'zod';
import {
  newerVersion,
  stableVersion,
  type Releases,
  type Release,
} from '../../packages/shared/publications.ts';

const base = 'https://github.com/shikanon/LightMao/releases/download/';
const metadata = z.object({
  tag_name: z.string(),
  draft: z.literal(false),
  prerelease: z.literal(false),
  assets: z.array(
    z.object({
      name: z.string(),
      state: z.string(),
      browser_download_url: z.string(),
      size: z.number(),
      digest: z.string().nullable(),
    }),
  ),
});

export type FeedState = Releases & { lastAutomaticVersion?: string };

export function nextDesktopRelease(current: FeedState, raw: unknown): FeedState | undefined {
  const result = metadata.safeParse(raw);
  if (!result.success) return;
  const { tag_name: tag, assets } = result.data;
  const version = tag.slice(1);
  if (
    !tag.startsWith('v') ||
    !stableVersion.test(version) ||
    !newerVersion(version, current.lastAutomaticVersion ?? '0.0.0')
  )
    return;
  const items = [...current.items];
  for (const [target, suffix] of [
    ['win32-x64', 'win32-x64.zip'],
    ['darwin-arm64', 'macos-arm64.dmg'],
  ] as const) {
    const name = 'LightMao-' + version + '-' + suffix;
    const url = base + tag + '/' + name;
    const files = assets.filter((asset) => asset.name === name);
    const file = files[0];
    if (
      files.length !== 1 ||
      file.state !== 'uploaded' ||
      file.browser_download_url !== url ||
      !Number.isSafeInteger(file.size) ||
      file.size <= 0 ||
      file.size > 2 ** 31 ||
      !file.digest ||
      !/^sha256:[a-f0-9]{64}$/.test(file.digest)
    )
      return;
    const index = items.findIndex((r) => r.target === target);
    const entry: Release = { target, version, url, notes: '轻喵桌面版更新' };
    if (index < 0) items.push(entry);
    else if (newerVersion(version, items[index].version)) items[index] = entry;
  }
  // Persist the cursor with the announcement. An admin withdrawal must survive refreshes and restarts.
  return { ...current, items, lastAutomaticVersion: version };
}

export function watchDesktopReleases(publish: (raw: unknown) => void) {
  const controller = new AbortController();
  async function poll() {
    try {
      const response = await fetch(
        'https://api.github.com/repos/shikanon/LightMao/releases/latest',
        {
          redirect: 'error',
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'LightMao-release-feed' },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        },
      );
      if (response.status === 404) return;
      if (!response.ok) throw Error();
      const raw = await response.json();
      if (!controller.signal.aborted) publish(raw);
    } catch {
      if (!controller.signal.aborted)
        console.warn('Desktop release check failed, retrying in five minutes');
    }
  }
  void poll();
  const timer = setInterval(poll, 300000);
  timer.unref();
  return () => {
    clearInterval(timer);
    controller.abort();
  };
}
