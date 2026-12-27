import { z } from 'zod';
import { webAddress } from './computer/browser.ts';
import { videoText } from './video-material-http.ts';
import type { VideoLead } from './video-material-page.ts';

function peerTubePage(raw: string) {
  try {
    const { origin, pathname } = webAddress(raw);
    const id = /^\/(?:videos\/(?:watch|embed)|w)\/([A-Za-z0-9-]+)\/?$/.exec(pathname)?.[1];
    if (id && (/^[1-9A-HJ-NP-Za-km-z]{22}$/.test(id) || z.uuid().safeParse(id).success))
      return { origin, id };
  } catch {
    // A malformed or non-public URL is not a PeerTube lead.
  }
}

export function isPeerTubePage(raw: string): boolean {
  return !!peerTubePage(raw);
}

export interface PeerTubeFileLead extends VideoLead {
  mediaUrl: string;
  resolution: number;
  fileId?: number;
  bytes?: number;
  fps?: number;
  estimatedBitrateKbps?: number;
}

const positive = z.number().int().positive();
const label = z.string().trim().max(250).nullish();
const owner = z.object({ displayName: label }).nullish();
const details = z.object({
  uuid: z.uuid(),
  shortUUID: z.string().optional(),
  name: label,
  channel: owner,
  account: owner,
  licence: z.object({ label }).nullish(),
  duration: positive.optional(),
  downloadEnabled: z.literal(true),
  privacy: z.object({ id: z.literal(1) }),
  state: z.object({ id: z.literal(1) }),
  isLocal: z.literal(true).optional(),
  isLive: z.literal(false).optional(),
  nsfw: z.literal(false).optional(),
  blacklisted: z.literal(false).nullish(),
  files: z.array(z.unknown()).default([]),
  streamingPlaylists: z.array(z.object({ files: z.array(z.unknown()).default([]) })).default([]),
});

const file = z.object({
  id: positive.optional(),
  resolution: z.object({ id: positive }), // 0 denotes audio-only on older instances.
  fileDownloadUrl: z.string().max(8192),
  hasVideo: z.literal(true).optional(),
  downloadEnabled: z.literal(true).optional(),
  width: positive.nullish(),
  height: positive.nullish(),
  fps: z.number().positive().nullish(),
  size: positive.optional(),
});

// Some instances add access controls via plugins outside the standard privacy enum.
const restriction =
  /paid|paywall|payment|premium|price|password|subscription|requiresAuth|requiresLogin/i;
function restricted(value: unknown): boolean {
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== 'object') continue;
    for (const [key, flag] of Object.entries(item)) {
      if (flag && restriction.test(key)) return true;
      if ((item !== value || key === 'pluginData') && typeof flag === 'object') pending.push(flag);
    }
  }
  return false;
}

export async function resolvePeerTubeFiles(
  lead: VideoLead,
  signal: AbortSignal,
  read = videoText,
): Promise<PeerTubeFileLead[]> {
  signal.throwIfAborted();
  const page = lead.provider === 'peertube' && peerTubePage(lead.pageUrl);
  if (!page) return [];
  const text = await read(page.origin + '/api/v1/videos/' + page.id, { signal });
  signal.throwIfAborted();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw Error('PeerTube 视频详情未返回有效 JSON，请核对原页。');
  }
  const parsed = details.safeParse(raw);
  if (!parsed.success || restricted(raw)) return [];
  const info = parsed.data;
  if (
    page.id.length === 22
      ? page.id !== info.shortUUID
      : page.id.toLowerCase() !== info.uuid.toLowerCase()
  )
    return [];

  const durationSeconds = info.duration ?? lead.durationSeconds;
  const rows = new Map<string, PeerTubeFileLead>();
  // A playlist may also advertise whole MP4 downloads. Never read a playlist,
  // assemble segments, or substitute the player URL when downloads are disabled.
  for (const item of [...info.files, ...info.streamingPlaylists.flatMap((p) => p.files)]) {
    const match = file.safeParse(item);
    if (!match.success || restricted(item)) continue;
    const variant = match.data;
    let url: URL;
    try {
      url = webAddress(new URL(variant.fileDownloadUrl, page.origin).href);
    } catch {
      continue;
    }
    if (
      url.origin !== page.origin ||
      url.search ||
      !/^\/download\/.+\.(?:mp4|webm|ogv|m4v)$/i.test(url.pathname)
    )
      continue;
    url.hash = '';
    if (rows.has(url.href)) continue;
    rows.set(url.href, {
      ...lead,
      title: info.name || lead.title || info.uuid,
      author: info.channel?.displayName || info.account?.displayName || lead.author,
      license: info.licence?.label || lead.license,
      durationSeconds,
      mediaUrl: url.href,
      width: variant.width ?? undefined,
      height: variant.height ?? undefined,
      resolution: variant.resolution.id,
      fileId: variant.id,
      bytes: variant.size,
      fps: variant.fps ?? undefined,
      estimatedBitrateKbps:
        variant.size && durationSeconds
          ? Math.round((variant.size * 8) / durationSeconds / 1000)
          : undefined,
    });
  }
  return [...rows.values()]
    .sort((a, b) => b.resolution - a.resolution || (b.bytes ?? 0) - (a.bytes ?? 0))
    .slice(0, 30);
}
