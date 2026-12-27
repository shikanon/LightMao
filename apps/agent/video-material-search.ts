import { parseFragment } from 'parse5';
import { webAddress } from './computer/browser.ts';
import { videoText } from './video-material-http.ts';

export const videoProviders = ['commons', 'bilibili', 'nasa', 'youtube', 'peertube'] as const;
type Provider = (typeof videoProviders)[number];

export type VideoCandidate = {
  provider: Provider;
  title: string;
  pageUrl: string;
  mediaUrl?: string;
  thumbnailUrl?: string;
  author?: string;
  durationSeconds?: number;
  width?: number;
  height?: number;
  bytes?: number;
  license?: string;
  licenseUrl?: string;
  publishedAt?: string;
  description?: string;
  mediaError?: string;
};

type Source = {
  provider: Provider;
  searchUrl: string;
  status: 'ok' | 'empty' | 'error';
  count: number;
  returned: number;
  hasMore?: boolean;
  error?: string;
  warning?: string;
};

type Input = { query: string; providers?: Provider[]; page?: number; limit?: number };
type Page = { rows: VideoCandidate[]; hasMore?: boolean; warning?: string };
type Read = (url: string) => Promise<string>;
type Fields = Record<string, unknown>;

function obj(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
}
const list = (v: unknown): Fields[] => (Array.isArray(v) ? v.map(obj) : []);
function items(v: unknown) {
  if (!Array.isArray(v)) throw Error('未识别搜索结果结构，请打开来源页核对。');
  return list(v);
}
function json(body: string) {
  try {
    return obj(JSON.parse(body));
  } catch {
    throw Error('来源没有返回有效 JSON，请核对网络和访问状态。');
  }
}
function text(value: unknown, max = 180) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .trim()
    .slice(0, max);
}
// Search highlights and author credits are often HTML. Keep their text, never markup or scripts.
function html(value: unknown) {
  const source = text(value, 2048);
  if (!/[<&]/.test(source)) return text(source);
  const stack = parseFragment(source).childNodes.slice().reverse();
  let result = '';
  while (stack.length) {
    const node = stack.pop()!;
    if ('value' in node) result += node.value;
    else if ('childNodes' in node && !['script', 'style'].includes(node.nodeName))
      stack.push(...node.childNodes.slice().reverse());
  }
  return text(result);
}
function link(value: unknown, host?: string) {
  if (typeof value !== 'string' || value.length > 2048) return;
  try {
    const url = webAddress(value.replace(/^\/\//, 'https://').replace(/^http:/, 'https:'));
    if (host && url.hostname !== host) return;
    url.hash = '';
    for (const name of [...url.searchParams.keys()]) {
      if (/^utm_/i.test(name)) url.searchParams.delete(name);
      if (/token|signature|credential|^sig$|^key$/i.test(name)) return;
    }
    return url.href;
  } catch {
    return;
  }
}
const positive = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
function duration(v: unknown) {
  return typeof v === 'string' && /^(?:\d{1,5}:){1,2}[0-5]\d$/.test(v)
    ? positive(v.split(':').reduce((a, s) => a * 60 + Number(s), 0))
    : undefined;
}
function diagnostic(e: unknown) {
  const { status, code, name } = obj(e);
  if (typeof status === 'number') return 'HTTP ' + status + '，请查看来源页或换源。';
  if (name === 'TimeoutError' || name === 'AbortError') return '访问超时，可稍后重试或换源。';
  const prefix = typeof code === 'string' && /^[A-Z_0-9]+$/.test(code) ? code + ' ' : '';
  return (
    prefix +
    (e instanceof Error ? text(e.message.replace(/https?:\/\/\S+/gi, '[URL]')) : '来源请求失败')
  );
}

async function commons(query: string, page: number, limit: number, read: Read): Promise<Page> {
  const api = (params: Fields) =>
    'https://commons.wikimedia.org/w/api.php?' +
    new URLSearchParams({
      action: 'query',
      format: 'json',
      formatversion: '2',
      prop: 'imageinfo',
      iiprop: 'url|size|mime|extmetadata',
      iiurlwidth: '320',
      iiextmetadatafilter: 'Artist|LicenseShortName|LicenseUrl|ImageDescription',
      ...params,
    });
  const search = query + ' filetype:video';
  let data = json(
    await read(
      api({
        generator: 'search',
        gsrnamespace: '6',
        gsrsearch: search,
        gsrlimit: String(limit),
        gsroffset: String((page - 1) * limit),
      }),
    ),
  );
  let warning: string | undefined, order: number[] | undefined;
  // Commons can report a busy search generator with HTTP 200. Resolve a short
  // REST search page against the same imageinfo API without guessing media URLs.
  if (obj(data.error).code === 'cirrussearch-too-busy-error' && page === 1) {
    warning = 'cirrussearch-too-busy-error，已改用 Commons REST 首屏检索。';
    const rest = json(
      await read(
        'https://commons.wikimedia.org/w/rest.php/v1/search/page?' +
          new URLSearchParams({ q: search, limit: String(limit) }),
      ),
    );
    order = items(rest.pages)
      .map((p) => Number(p.id))
      .filter((id) => Number.isSafeInteger(id) && id > 0);
    if (!order.length) return { rows: [], hasMore: false, warning };
    data = json(await read(api({ pageids: order.join('|') })));
  }
  if (data.error)
    throw Error('Commons ' + text(obj(data.error).code) + ' ' + text(obj(data.error).info));
  if (data.batchcomplete === true && !data.query) return { rows: [], hasMore: false, warning };
  const rank = (p: Fields) => (order ? order.indexOf(Number(p.pageid)) : Number(p.index) || 0);
  const rows: VideoCandidate[] = [];
  for (const page of items(obj(data.query).pages).sort((a, b) => rank(a) - rank(b))) {
    const info = list(page.imageinfo)[0];
    if (!info || !text(info.mime).startsWith('video/')) continue;
    const pageUrl = link(info.descriptionurl, 'commons.wikimedia.org');
    if (!pageUrl) continue;
    const meta = obj(info.extmetadata);
    rows.push({
      provider: 'commons',
      title: text(page.title).replace(/^File:/, ''),
      pageUrl,
      mediaUrl: link(info.url, 'upload.wikimedia.org'),
      thumbnailUrl: link(info.thumburl),
      width: positive(info.width),
      height: positive(info.height),
      bytes: positive(info.size),
      durationSeconds: positive(info.duration),
      author: html(obj(meta.Artist).value) || undefined,
      license: html(obj(meta.LicenseShortName).value) || undefined,
      licenseUrl: link(obj(meta.LicenseUrl).value),
      description: html(obj(meta.ImageDescription).value) || undefined,
    });
  }
  return { rows, hasMore: order ? undefined : Boolean(data.continue), warning };
}

async function bilibili(query: string, page: number, limit: number, read: Read): Promise<Page> {
  const params = new URLSearchParams({
    search_type: 'video',
    keyword: query,
    page: String(page),
    page_size: String(limit),
  });
  const raw = json(await read('https://api.bilibili.com/x/web-interface/search/type?' + params));
  if (raw.code !== 0)
    throw Error(
      'B站检索 ' + String(raw.code) + ' ' + text(raw.message) + '。请从公开页面核对或换源。',
    );
  const data = obj(raw.data),
    rows: VideoCandidate[] = [];
  for (const entry of items(data.result ?? (data.numResults === 0 ? [] : undefined))) {
    const id = text(entry.bvid);
    if (entry.type !== 'video' || !/^BV[\da-zA-Z]{10}$/.test(id)) continue;
    const date = positive(entry.pubdate);
    rows.push({
      provider: 'bilibili',
      title: html(entry.title),
      pageUrl: 'https://www.bilibili.com/video/' + id + '/',
      author: text(entry.author) || undefined,
      durationSeconds: duration(entry.duration),
      publishedAt: date && date < 9e10 ? new Date(date * 1000).toISOString() : undefined,
      thumbnailUrl: link(entry.pic),
      description: html(entry.description) || undefined,
    });
  }
  return { rows, hasMore: typeof data.numPages === 'number' ? page < data.numPages : undefined };
}

async function peertube(query: string, page: number, limit: number, read: Read): Promise<Page> {
  const data = json(
    await read(
      'https://sepiasearch.org/api/v1/search/videos?' +
        new URLSearchParams({
          search: query,
          start: String((page - 1) * limit),
          count: String(limit),
          nsfw: 'false',
        }),
    ),
  );
  const rows: VideoCandidate[] = [];
  for (const entry of items(data.data)) {
    const pageUrl = link(entry.url);
    if (!pageUrl || entry.isLive || entry.nsfw) continue;
    rows.push({
      provider: 'peertube',
      pageUrl,
      title: text(entry.name),
      description: text(entry.description) || undefined,
      durationSeconds: positive(entry.duration),
      thumbnailUrl: link(entry.thumbnailUrl),
      author: text(obj(entry.channel).displayName) || undefined,
      license: text(obj(entry.licence).label) || undefined,
      publishedAt: text(entry.publishedAt) || undefined,
    });
  }
  return { rows, hasMore: typeof data.total === 'number' ? page * limit < data.total : undefined };
}

async function nasa(query: string, page: number, limit: number, read: Read): Promise<Page> {
  const data = obj(
    json(
      await read(
        'https://images-api.nasa.gov/search?' +
          new URLSearchParams({
            q: query,
            media_type: 'video',
            page: String(page),
            page_size: String(limit),
          }),
      ),
    ).collection,
  );
  const rows: VideoCandidate[] = [];
  for (const entry of items(data.items)) {
    const info = list(entry.data)[0];
    if (!info || info.media_type !== 'video') continue;
    const id = text(info.nasa_id, 512);
    if (!id || id === '.' || id === '..' || /[\\/]/.test(id)) continue;
    const image = list(entry.links).find((l) => l.rel === 'preview' && l.render === 'image');
    rows.push({
      provider: 'nasa',
      pageUrl: 'https://images.nasa.gov/details/' + encodeURIComponent(id),
      title: text(info.title),
      author:
        text(info.photographer) ||
        text(info.secondary_creator) ||
        ('NASA ' + text(info.center)).trim(),
      publishedAt: text(info.date_created) || undefined,
      thumbnailUrl: link(image?.href, 'images-assets.nasa.gov'),
      licenseUrl: 'https://www.nasa.gov/nasa-brand-center/images-and-media/',
      description: text(info.description) || undefined,
    });
  }
  return { rows, hasMore: list(data.links).some((l) => l.rel === 'next') };
}

// Resolve only shortlisted hits. NASA search returns poster images, not video links.
async function nasaFile(row: VideoCandidate, read: Read) {
  try {
    const id = new URL(row.pageUrl).pathname.split('/').pop();
    const data = json(await read('https://images-api.nasa.gov/asset/' + id));
    const files = items(obj(data.collection).items)
      .map((i) => link(i.href, 'images-assets.nasa.gov'))
      .filter((u): u is string => !!u && /\.mp4$/i.test(new URL(u).pathname));
    row.mediaUrl =
      files.find((f) => /~large\.mp4$/i.test(f)) ??
      files.find((f) => /~medium\.mp4$/i.test(f)) ??
      files[0];
    if (!row.mediaUrl) row.mediaError = 'NASA 资产清单未提供 MP4 文件。';
  } catch (e) {
    row.mediaError = 'NASA 资产清单：' + diagnostic(e);
  }
}

function ytText(v: unknown) {
  return (
    text(obj(v).simpleText) ||
    text(
      list(obj(v).runs)
        .map((r) => (typeof r.text === 'string' ? r.text : ''))
        .join(''),
    )
  );
}
async function youtube(url: string, page: number, limit: number, read: Read): Promise<Page> {
  const body = await read(url);
  // Public search-page metadata only. Do not run page code or follow private continuation APIs.
  const match = /\bvar\s+ytInitialData\s*=\s*/.exec(body);
  const start = match ? match.index + match[0].length : -1,
    end = body.indexOf('</script>', start);
  if (start < 0 || end < 0) throw Error('YouTube 公开搜索页未提供可识别的结果，请用浏览器核对。');
  const raw = json(body.slice(start, end).trim().replace(/;$/, ''));
  const primary = obj(obj(obj(raw.contents).twoColumnSearchResultsRenderer).primaryContents);
  const sections = items(obj(primary.sectionListRenderer).contents);
  const rows: VideoCandidate[] = [];
  for (const section of sections) {
    for (const item of list(obj(section.itemSectionRenderer).contents)) {
      const r = obj(item.videoRenderer);
      if (typeof r.videoId !== 'string' || !/^[-_A-Za-z0-9]{11}$/.test(r.videoId)) continue;
      rows.push({
        provider: 'youtube',
        title: ytText(r.title),
        pageUrl: 'https://www.youtube.com/watch?v=' + r.videoId,
        author: ytText(r.longBylineText) || undefined,
        durationSeconds: duration(ytText(r.lengthText)),
        thumbnailUrl: link(list(obj(r.thumbnail).thumbnails)[0]?.url, 'i.ytimg.com'),
      });
    }
  }
  return {
    rows: rows.slice((page - 1) * limit, page * limit),
    hasMore: rows.length > page * limit,
    warning: '仅检索公开首屏内的普通视频，分页范围限该首屏。',
  };
}

function searchUrl(provider: Provider, query: string) {
  const q = encodeURIComponent(query);
  return {
    commons: 'https://commons.wikimedia.org/wiki/Special:MediaSearch?type=video&search=' + q,
    nasa: 'https://images.nasa.gov/search?q=' + q + '&media=video',
    bilibili: 'https://search.bilibili.com/video?keyword=' + q,
    youtube: 'https://www.youtube.com/results?search_query=' + q,
    peertube: 'https://sepiasearch.org/search?search=' + q,
  }[provider];
}

export async function searchVideoMaterials(input: Input, signal?: AbortSignal, read = videoText) {
  const query = input.query.trim(),
    page = input.page ?? 1,
    limit = input.limit ?? 10;
  const providers = [...new Set(input.providers ?? videoProviders)];
  if (!query || query.length > 240) throw Error('视频关键词须为 1–240 个字符。');
  if (
    !Number.isInteger(page) ||
    page < 1 ||
    page > 50 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 30
  )
    throw Error('检索页码须为 1–50，每页条数为 1–30。');
  if (!providers.length || providers.some((p) => !videoProviders.includes(p)))
    throw Error('请选择可用的视频检索来源。');
  signal?.throwIfAborted();
  // A slow catalogue must not exhaust the time budget for resolving other catalogues' files.
  const phaseReader = (ms: number): Read => {
    const deadline = AbortSignal.timeout(ms);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    return (url) => {
      combined.throwIfAborted();
      return read(url, { signal: combined });
    };
  };
  const get = phaseReader(10_000);
  const batches = await Promise.all(
    providers.map(async (provider) => {
      const source: Source = {
        provider,
        searchUrl: searchUrl(provider, query),
        status: 'error',
        count: 0,
        returned: 0,
      };
      try {
        const result =
          provider === 'youtube'
            ? await youtube(source.searchUrl, page, limit, get)
            : await { commons, bilibili, nasa, peertube }[provider](query, page, limit, get);
        const rows = result.rows.filter((r) => r.title).slice(0, limit);
        source.count = rows.length;
        source.status = source.count ? 'ok' : 'empty';
        source.warning = result.warning;
        source.hasMore = result.hasMore;
        return { source, rows };
      } catch (e) {
        signal?.throwIfAborted();
        source.error = diagnostic(e);
        return { source, rows: [] };
      }
    }),
  );
  // Some catalogues match only a single character of a Chinese query. Prefer exact
  // terms in visible metadata; interleave catalogue ranks on ties. Keep semantic hits
  // with different wording as fallback and retain model/version punctuation.
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
  const terms = [...new Set(normalize(query).match(/[\p{L}\p{N}]+(?:[.\-][\p{L}\p{N}]+)*/gu))];
  const ranked = batches
    .flatMap(({ source, rows }) =>
      rows.map((row, index) => {
        const metadata = normalize([row.title, row.description, row.author].join(' '));
        return {
          row,
          source,
          index,
          matches: terms.filter((term) => metadata.includes(term)).length,
        };
      }),
    )
    .sort((a, b) => b.matches - a.matches || a.index - b.index);
  const candidates: VideoCandidate[] = [],
    seen = new Set<string>();
  for (const { source, row } of ranked) {
    if (candidates.length >= limit) break;
    if (seen.has(row.pageUrl) || (row.mediaUrl && seen.has(row.mediaUrl))) continue;
    seen.add(row.pageUrl);
    if (row.mediaUrl) seen.add(row.mediaUrl);
    candidates.push(row);
    source.returned++;
  }
  const queue = candidates.filter((r) => r.provider === 'nasa');
  const getFile = phaseReader(8_000);
  await Promise.all(
    Array.from({ length: Math.min(3, queue.length) }, async () => {
      for (let row = queue.shift(); row; row = queue.shift()) {
        signal?.throwIfAborted();
        await nasaFile(row, getFile);
      }
    }),
  );
  signal?.throwIfAborted();
  return { query, page, limit, sources: batches.map((b) => b.source), candidates };
}
