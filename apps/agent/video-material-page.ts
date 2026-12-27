import { parse } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';
import { z } from 'zod';
import { webAddress } from './computer/browser.ts';
import { readVideoPage, videoText } from './video-material-http.ts';
import { isPeerTubePage, resolvePeerTubeFiles } from './video-material-peertube.ts';

export interface VideoLead {
  title: string;
  provider: string;
  pageUrl: string;
  mediaUrl?: string;
  author?: string;
  license?: string;
  licenseUrl?: string;
  durationSeconds?: number;
  width?: number;
  height?: number;
  thumbnailUrl?: string;
  codec?: string;
}

export function publicVideoUrl(value: string) {
  const url = webAddress(value);
  url.hash = '';
  return url.href;
}

// Keep expiring CDN credentials out of model context, logs and project receipts.
export function videoProvenanceUrl(value: string) {
  const u = webAddress(value);
  for (const key of [...u.searchParams.keys()]) {
    if (!['v', 'p', 'id', 'bvid', 'videoId', 'title', 'file'].includes(key))
      u.searchParams.delete(key);
  }
  u.hash = '';
  return u.href;
}

export function pageVideoLeads(html: string, page: string, max = 30) {
  const found = new Map<string, string>();
  let title = '',
    author = '';
  function add(raw: string, declared = false) {
    if (!raw || raw.length > 8192 || found.size >= max) return;
    try {
      const url = publicVideoUrl(new URL(raw.replaceAll('&amp;', '&'), page).href);
      const path = new URL(url).pathname;
      if (/\.(?:mpd|m3u8|gif|png|jpg|jpeg|webp|js|css|svg)$/i.test(path)) return;
      if (declared || /\.(?:mp4|webm|m4v|mov|ogv|ogg|mkv)$/i.test(path))
        found.set(url, path.split('/').filter(Boolean).slice(-3).join('/').slice(-96));
    } catch {
      /* Ignore malformed embeds and nonpublic links. */
    }
  }
  const root = parse(html);
  const nodes: DefaultTreeAdapterMap['node'][] = [root];
  while (nodes.length) {
    const n = nodes.pop()!;
    if ('childNodes' in n)
      for (let i = n.childNodes.length - 1; i >= 0; i--) nodes.push(n.childNodes[i]);
    if (!('tagName' in n)) continue;
    const a = Object.fromEntries(n.attrs.map((a) => [a.name, a.value]));
    if (n.tagName === 'title' && !title)
      title = n.childNodes
        .map((c) => ('value' in c ? c.value : ''))
        .join('')
        .trim()
        .slice(0, 200);
    if (n.tagName === 'meta') {
      const key = (a.property || a.name || '').toLowerCase();
      if (key === 'og:title' && a.content) title = a.content.slice(0, 200);
      if (key === 'author' && a.content) author = a.content.slice(0, 100);
      if (
        ['og:video', 'og:video:url', 'og:video:secure_url', 'twitter:player:stream'].includes(key)
      )
        add(a.content, true);
    }
    if (
      n.tagName === 'video' ||
      (n.tagName === 'source' &&
        ((n.parentNode && 'tagName' in n.parentNode && n.parentNode.tagName === 'video') ||
          a.type?.startsWith('video/')))
    )
      add(a.src || a['data-src'], true);
    if (n.tagName === 'a') add(a.href);
    if (n.tagName === 'link' && a.as === 'video') add(a.href, true);
  }
  // Serialized first-party article data can contain multiple videos absent
  // from the server-rendered DOM. Inspect plain URLs, never execute scripts.
  const plain = html
    .replace(/\\+\//g, '/')
    .replace(/\\+u002[fF]/g, '/')
    .replace(/\\+u0026/g, '&');
  for (const m of plain.matchAll(
    /https:\/\/[^\s"'<>\\]+?\.(?:mp4|mov|m4v|webm|ogv)(?:\?[^\s"'<>\\]*)?(?=["'\s<>\\]|$)/gi,
  )) {
    if (found.size >= max) break;
    add(m[0]);
  }
  return [...found].map(([mediaUrl, name]) => ({
    provider: 'page',
    pageUrl: page,
    mediaUrl,
    title: [title || new URL(page).hostname, name].filter(Boolean).join(' · '),
    author: author || undefined,
  }));
}

const biliInfo = z.object({
  data: z.object({
    title: z.string(),
    owner: z.object({ name: z.string() }),
    pages: z.array(
      z.object({
        cid: z.number().int().positive(),
        part: z.string(),
        duration: z.number(),
      }),
    ),
  }),
});
const biliStream = z.object({
  baseUrl: z.string().optional(),
  base_url: z.string().optional(),
  width: z.number(),
  height: z.number(),
  codecs: z.string().optional(),
  mimeType: z.string().optional(),
});
async function bilibiliStreams(
  page: URL,
  bvid: string,
  signal: AbortSignal,
  read: typeof videoText,
) {
  const headers = { Referer: 'https://www.bilibili.com/' };
  const query = async (path: string) => {
    const data = JSON.parse(await read('https://api.bilibili.com/x/' + path, { headers, signal }));
    if (data.code !== 0)
      throw Error('B站未返回公开素材（' + String(data.code) + '），请核对原页或选择其他来源。');
    return data;
  };
  const { data: info } = biliInfo.parse(await query('web-interface/view?bvid=' + bvid));
  const part = Number(page.searchParams.get('p') ?? 1);
  const selected = info.pages[part - 1];
  if (!selected) throw Error('B站分P不存在，请按原页核对 p 参数。');
  // Public video-only representations. No login state, audio, paid streams or cookie import.
  const result = await query('player/playurl?bvid=' + bvid + '&cid=' + selected.cid + '&fnval=16');
  const videos = z.array(biliStream).parse(result.data?.dash?.video ?? []);
  const options: VideoLead[] = [];
  for (const v of videos) {
    const link = v.baseUrl ?? v.base_url;
    if (!link || !link.startsWith('https://') || (v.mimeType && v.mimeType !== 'video/mp4'))
      continue;
    const cdn = webAddress(link);
    if (!cdn.hostname.endsWith('.bilivideo.com') && !cdn.hostname.endsWith('.bilivideo.cn'))
      continue;
    options.push({
      title: info.title + (info.pages.length > 1 ? ' · ' + selected.part : ''),
      provider: 'bilibili',
      author: info.owner.name,
      pageUrl: page.href,
      mediaUrl: cdn.href,
      durationSeconds: selected.duration,
      width: v.width,
      height: v.height,
      codec: v.codecs,
    });
  }
  return options.sort(
    (a, b) =>
      b.height! - a.height! ||
      Number(!!b.codec?.startsWith('avc')) - Number(!!a.codec?.startsWith('avc')),
  );
}

export async function resolveVideoPage(
  raw: string,
  signal: AbortSignal,
  read = videoText,
): Promise<VideoLead[]> {
  const page = webAddress(raw);
  if (isPeerTubePage(page.href))
    return resolvePeerTubeFiles(
      { provider: 'peertube', pageUrl: page.href, title: '' },
      signal,
      read,
    );
  if (/(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/.test(page.hostname)) return [];
  const id = /^\/video\/(BV[a-zA-Z0-9]{10})(?:\/|$)/.exec(page.pathname)?.[1];
  if (id && ['www.bilibili.com', 'bilibili.com', 'm.bilibili.com'].includes(page.hostname))
    return bilibiliStreams(page, id, signal, read);
  if (/\.(?:mov|webm|mp4|m4v|ogv|mkv)$/i.test(page.pathname))
    return [
      {
        provider: 'direct',
        pageUrl: page.href,
        title: page.pathname.split('/').at(-1)!,
        mediaUrl: page.href,
      },
    ];
  const { text, url } = await readVideoPage(page.href, { signal, maxBytes: 8 * 1024 * 1024 });
  return pageVideoLeads(text, url);
}
