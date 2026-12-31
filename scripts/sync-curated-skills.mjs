// Run from LightMao with: node --import tsx scripts/sync-curated-skills.mjs ../agent-skills
// Only include explicitly reviewed packages. The repository revision is pinned separately.
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { parse } from 'yaml';
import {
  describeSkillResource,
  digest,
  packageDigest,
  parseSkill,
  resourcePath,
  SKILL_LIMITS,
} from '../packages/skills/format.ts';

const selected = [
  ['horizon', 'Horizon 资讯雷达', '内容创作'],
  ['agent-sprite-forge', 'Agent Sprite Forge', '美术'],
  ['ui-ux-pro-max', 'UI/UX Pro Max', '程序'],
  ['linkedin-skills', 'LinkedIn 运营工具箱', '内容创作'],
];
const root = join(process.argv[2], 'lightmao');
const local = 'packages/skills/curated';
const remote = join(root, 'bundles');
const catalog = JSON.parse(await readFile(join(root, 'catalog.json'), 'utf8'));
const publications = [];
const locks = [];
async function list(folder, prefix = '') {
  const files = [];
  for (const item of await readdir(folder, { withFileTypes: true })) {
    const path = prefix + item.name;
    if (item.isDirectory()) files.push(...(await list(join(folder, item.name), path + '/')));
    else {
      assert(item.isFile() && resourcePath(path) === path && !path.includes('__pycache__'), path);
      files.push(path);
    }
  }
  return files.sort();
}
for (const [id, name, category] of selected) {
  const folder = join(root, id);
  const paths = await list(folder);
  assert.equal(paths.length, new Set(paths.map((p) => p.toLowerCase())).size);
  assert(paths.includes('LICENSE') && paths.length <= SKILL_LIMITS.files);
  const source = await readFile(join(folder, 'SKILL.md'), 'utf8');
  const { description, scriptDirectory } = parseSkill(source, id);
  const { version, upstream } = parse(source.replace(/\r\n/g, '\n').split('\n---\n')[0]).metadata;
  assert(
    scriptDirectory && source.length <= SKILL_LIMITS.pageChars && /[a-f0-9]{40}/.test(upstream),
  );
  assert(/^\d+\.\d+\.\d+$/.test(version));
  const scripts = [...source.matchAll(/scriptPaths\["(scripts\/[\w.-]+\.py)"\]/g)];
  assert(scripts.length && scripts.length <= 4 && scripts.every(([, p]) => paths.includes(p)));
  const manifest = [];
  const files = [];
  let totalBytes = 0;
  for (const path of paths) {
    const bytes = await readFile(join(folder, path));
    assert(bytes.length <= SKILL_LIMITS.fileBytes, path);
    totalBytes += bytes.length;
    manifest.push(describeSkillResource(path, bytes));
    files.push({ path, base64: bytes.toString('base64') });
  }
  assert(totalBytes <= SKILL_LIMITS.totalBytes);
  const entry = {
    id,
    name,
    description,
    category,
    version,
    publisher: 'LightMao',
    featured: true,
    sha256: packageDigest(manifest),
    fileCount: files.length,
    totalBytes,
  };
  const archive = gzipSync(JSON.stringify({ rootName: id, files }), { level: 9 });
  const lock = { entry, archiveBytes: archive.length, archiveSha256: digest(archive) };
  locks.push(lock);
  publications.push({ archive, lock, paths, upstream });
}
catalog.skills = catalog.skills.filter((s) => !locks.some((l) => l.entry.id === s.id));
await mkdir(remote, { recursive: true });
await mkdir(local, { recursive: true });
for (const { archive, lock, paths, upstream } of publications) {
  const { entry, archiveBytes, archiveSha256 } = lock;
  const file = entry.id + '.json.gz';
  catalog.skills.push({
    ...entry,
    files: paths,
    upstream,
    archive: 'bundles/' + file,
    archiveBytes,
    archiveSha256,
  });
  for (const dir of [local, remote]) await writeFile(join(dir, file), archive);
  console.log(entry.id, entry.fileCount, entry.totalBytes, archiveBytes, entry.sha256);
}
await writeFile(join(local, 'catalog.json'), JSON.stringify(locks, null, 2) + '\n');
await writeFile(join(root, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n');
