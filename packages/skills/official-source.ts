import { describeSkillResource, packageDigest } from './format.ts';
import { marketPackage, skillMarket } from './marketplace.ts';
import type { SkillMarketPackage } from '../shared/types.ts';

// Advance with the reviewed market metadata. Never execute a moving branch tip.
const revision = '99894fc9f4b9cbe94f67a889cea2e8a3eb8ac428';
const source = 'https://raw.githubusercontent.com/shikanon/agent-skills/' + revision + '/lightmao/';
const downloads = new Map<string, Promise<SkillMarketPackage>>();

export async function downloadOfficialSkill(id: string, version: string, request = fetch) {
  const entry = skillMarket.find((item) => item.id === id && item.version === version);
  const manifest = marketPackage(id, version);
  if (!entry || !manifest) throw Error('未知技能版本');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const files = await Promise.all(
      manifest.files.map(async ({ path, base64 }) => {
        const response = await request(source + id + '/' + path, {
          signal: controller.signal,
          redirect: 'error',
          credentials: 'omit',
        });
        if (!response.ok || !response.body) throw Error(path + ' HTTP ' + response.status);
        const expected = Buffer.byteLength(base64, 'base64');
        const bytes = Buffer.alloc(expected);
        let offset = 0;
        const reader = response.body.getReader();
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          if (offset + part.value.length > expected) throw Error(path + ' 文件过大');
          bytes.set(part.value, offset);
          offset += part.value.length;
        }
        if (offset !== expected) throw Error(path + ' 文件不完整');
        return { path, bytes };
      }),
    );
    if (packageDigest(files.map((f) => describeSkillResource(f.path, f.bytes))) !== entry.sha256)
      throw Error('技能包摘要不匹配');
    return {
      rootName: id,
      files: files.map((f) => ({ path: f.path, base64: f.bytes.toString('base64') })),
    };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function officialPackage(id: string, version: string, warn: (message: string) => void) {
  const fallback = marketPackage(id, version);
  if (!fallback) return undefined;
  const key = id + '@' + version;
  const cached = downloads.get(key);
  if (cached) return cached;
  const pending = downloadOfficialSkill(id, version).catch((error) => {
    downloads.delete(key);
    warn(key + ' 官方仓库下载失败，使用同版本发布副本。' + String(error));
    return fallback;
  });
  downloads.set(key, pending);
  return pending;
}
