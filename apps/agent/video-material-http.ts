import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { publicAddress, webAddress } from './computer/browser.ts';

type ReadOptions = { signal?: AbortSignal; headers?: Record<string, string>; maxBytes?: number };

// Fetch only public, unauthenticated media. Check every redirect and bind the
// validated address to the TLS connection instead of resolving the host twice.
export async function videoResponse(
  raw: string,
  signal: AbortSignal,
  headers: Record<string, string> = {},
) {
  let url = webAddress(raw);
  for (let hop = 0; hop <= 5; hop++) {
    signal.throwIfAborted();
    const ips = await lookup(url.hostname, { family: 4, all: true });
    if (!ips.length || ips.some((ip) => !publicAddress(ip.address)))
      throw Error('视频来源解析到非公开网络，请选公开 HTTPS 来源。');
    const connect = (address: string) =>
      new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(
          url,
          {
            agent: false,
            signal,
            family: 4,
            lookup: (_host, _opts, cb) => cb(null, address, 4),
            headers: {
              'User-Agent': 'LightMao/1.0 (https://github.com/shikanon/LightMao)',
              Accept: '*/*',
              ...headers,
              'Accept-Encoding': 'identity',
            },
          },
          resolve,
        );
        req.on('error', reject);
        req.setTimeout(20_000, () => req.destroy(Error('视频来源长时间未响应')));
        req.end();
      });
    const response = await connect(ips[0].address).catch((error: NodeJS.ErrnoException) => {
      if (
        signal.aborted ||
        !ips[1] ||
        !['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH'].includes(error.code || '')
      )
        throw error;
      return connect(ips[1].address);
    });
    const status = response.statusCode || 0;
    if (status === 200) return { response, url };
    response.destroy();
    if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
      const next = webAddress(new URL(response.headers.location, url).href);
      if (next.origin !== url.origin) headers = {};
      url = next;
      continue;
    }
    throw Object.assign(Error(url.hostname + ' HTTP ' + status), { status });
  }
  throw Error('视频来源重定向次数过多');
}

export async function readVideoPage(raw: string, options: ReadOptions = {}) {
  const signal = AbortSignal.any([
    AbortSignal.timeout(18_000),
    ...(options.signal ? [options.signal] : []),
  ]);
  const { response, url } = await videoResponse(raw, signal, options.headers);
  const max = options.maxBytes ?? 4 * 1024 * 1024;
  const encoding = response.headers['content-encoding'];
  const decoder =
    encoding === 'gzip'
      ? createGunzip()
      : encoding === 'br'
        ? createBrotliDecompress()
        : encoding === 'deflate'
          ? createInflate()
          : undefined;
  const stream = decoder ? response.on('error', (e) => decoder.destroy(e)).pipe(decoder) : response;
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const bytes of stream) {
      size += bytes.length;
      if (size > max) throw Error('视频检索响应过大，请减少条数或换用原始媒体链接。');
      chunks.push(bytes);
    }
    return { text: Buffer.concat(chunks).toString('utf8'), url: url.href };
  } finally {
    response.destroy();
    decoder?.destroy();
  }
}

export async function videoText(raw: string, options: ReadOptions = {}) {
  return (await readVideoPage(raw, options)).text;
}
