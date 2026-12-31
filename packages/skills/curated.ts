import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import releases from './curated/catalog.json' with { type: 'json' };
import type { SkillMarketEntry, SkillMarketPackage } from '../shared/types.ts';
import { describeSkillResource, digest, packageDigest, SKILL_LIMITS } from './format.ts';

declare const __LIGHTMAO_CURATED__: Record<string, string>;
export const curated = releases as {
  entry: SkillMarketEntry;
  archiveBytes: number;
  archiveSha256: string;
}[];

export function unpackRelease(release: (typeof curated)[number], bytes: Buffer) {
  const { entry, archiveBytes, archiveSha256 } = release;
  // Check the entire wire representation before parsing or decompressing it.
  if (bytes.length !== archiveBytes || digest(bytes) !== archiveSha256)
    throw Error('技能归档摘要不匹配');
  const bundle: SkillMarketPackage = JSON.parse(
    gunzipSync(bytes, {
      maxOutputLength: SKILL_LIMITS.totalBytes * 1.5,
    }).toString('utf8'),
  );
  const manifest = bundle.files.map((f) =>
    describeSkillResource(f.path, Buffer.from(f.base64, 'base64')),
  );
  if (
    bundle.rootName !== entry.id ||
    entry.fileCount !== manifest.length ||
    packageDigest(manifest) !== entry.sha256
  )
    throw Error('技能包摘要不匹配');
  return bundle;
}

const copies = new Map<string, SkillMarketPackage>();
export function curatedPackage(id: string, version: string) {
  const release = curated.find((r) => r.entry.id === id && r.entry.version === version);
  if (!release) return undefined;
  const saved = copies.get(id);
  if (saved) return saved;
  const bytes =
    typeof __LIGHTMAO_CURATED__ === 'object'
      ? Buffer.from(__LIGHTMAO_CURATED__[id], 'base64')
      : readFileSync(new URL('./curated/' + id + '.json.gz', import.meta.url));
  const bundle = unpackRelease(release, bytes);
  copies.set(id, bundle);
  return bundle;
}
