import { cp, mkdir, readFile, writeFile, readdir, lstat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
const source = resolve('node_modules/modern-web-guidance');
const target = resolve('dist/runtime/web-guidance');
const pkg = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
if (pkg.version !== '1.0.0' || pkg.license !== 'Apache-2.0') throw Error('Unexpected guidance package');
await mkdir(target, { recursive: true });
for (const path of ['package.json', 'LICENSE', 'skills/modern-web-guidance/modern-web.mjs',
  'skills/modern-web-guidance/search.mjs', 'skills/modern-web-guidance/gen',
  'skills/modern-web-guidance/guides', 'skills/modern-web-guidance/skill-version.txt',
  'skills/modern-web-guidance/SKILL.md']) {
  await mkdir(resolve(target, path, '..'), { recursive: true });
  await cp(join(source, path), join(target, path), { recursive: true });
}
const files = [];
async function visit(dir, relative = '') {
  for (const name of (await readdir(dir)).sort()) {
    if (!relative && name === 'provenance.json') continue;
    const path = join(dir, name), child = relative ? relative + '/' + name : name;
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw Error('Unexpected guidance symlink');
    if (stat.isDirectory()) await visit(path, child);
    else {
      const bytes = await readFile(path);
      files.push({ path: child, bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex') });
    }
  }
}
await visit(target);
await writeFile(join(target, 'provenance.json'), JSON.stringify({
  protocol: 'lightmao-modern-web-guidance-v1', package: 'modern-web-guidance', version: pkg.version,
  upstream: 'https://github.com/GoogleChrome/modern-web-guidance',
  npmIntegrity: 'sha512-vafIZwC8AS6QjM2yyoflZbnc7n3/TVOMLbEMRdPTwcFy0f9/Tq8s5rJQ8UIqRt2KPl9ixravyaMR4nTGuUrcmg==',
  skillVersion: (await readFile(join(source, 'skills/modern-web-guidance/skill-version.txt'), 'utf8')).trim(),
  license: pkg.license, files,
}, null, 2) + '\n');
