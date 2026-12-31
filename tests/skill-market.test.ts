import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { defaultSkills, upgradeSkills } from '../packages/shared/catalog.ts';
import { skillScope } from '../packages/shared/expert-teams.ts';
import { skillCategories } from '../packages/shared/types.ts';
import {
  describeSkillResource,
  packageDigest,
  parseSkill,
  SKILL_LIMITS,
} from '../packages/skills/format.ts';
import { marketPackage, skillMarket } from '../packages/skills/marketplace.ts';

test('content creation skills are opt-in market publications for ordinary conversations', () => {
  for (const [id, name] of [
    ['natural-writing', '去AI味'],
    ['short-video-storyboard', '短视频脚本与分镜'],
    ['music-search', 'Music Search'],
    ['horizon', 'Horizon 资讯雷达'],
    ['linkedin-skills', 'LinkedIn 运营工具箱'],
  ]) {
    const entry = skillMarket.find((item) => item.id === id);
    assert.ok(entry);
    assert.equal(entry.name, name);
    assert.equal(entry.category, '内容创作');
    assert.ok(skillCategories.includes(entry.category));
    assert.equal(skillScope({ id: 'local:example', origin: 'local', slug: id }).kind, 'global');
    assert.ok(
      ![...defaultSkills, ...upgradeSkills].some(
        (skill) => skill.id === id || skill.slug === id || skill.name === name,
      ),
    );
    assert.ok(entry.fileCount > 2);
    assert.ok(!('files' in entry) && !('instructions' in entry));
  }
});

test('market bundles match their manifests and all reference paths resolve on demand', () => {
  assert.equal(new Set(skillMarket.map((entry) => entry.id)).size, skillMarket.length);
  for (const entry of skillMarket) {
    const bundle = marketPackage(entry.id, entry.version);
    assert.ok(bundle);
    assert.equal(marketPackage(entry.id, 'missing-version'), undefined);
    assert.equal(bundle.rootName, entry.id);
    const files = bundle.files.map(({ path, base64 }) => ({
      path,
      bytes: Buffer.from(base64, 'base64'),
    }));
    assert.equal(files.length, entry.fileCount);
    assert.equal(new Set(files.map(({ path }) => path.toLowerCase())).size, files.length);
    assert.equal(
      files.reduce((total, file) => total + file.bytes.length, 0),
      entry.totalBytes,
    );
    assert.equal(
      packageDigest(files.map(({ path, bytes }) => describeSkillResource(path, bytes))),
      entry.sha256,
    );
    const main = files.find(({ path }) => path === 'SKILL.md')!;
    const { description, content } = parseSkill(main.bytes.toString(), entry.id);
    assert.equal(description, entry.description);
    if (parseSkill(content, entry.id).scriptDirectory) {
      // Multi-file runtimes have transitive modules and data, not just prose references.
      assert(content.length <= SKILL_LIMITS.pageChars);
      const paths = new Set(files.map((f) => f.path));
      assert(paths.has('LICENSE'));
      const scripts = [...content.matchAll(/scriptPaths\["(scripts\/[\w.-]+\.py)"\]/g)];
      assert(scripts.length && scripts.length <= 4);
      for (const [, script] of scripts) assert(paths.has(script), script);
      for (const path of content.match(/(?:skills|references)\/[\w.-]+(?:\/[\w.-]+)*\.md/g) ?? [])
        assert(paths.has(path), path);
      continue;
    }
    const routed = new Set(content.match(/(?:references|scripts)\/[\w.-]+/g));
    assert.deepEqual(routed, new Set(files.filter((f) => f !== main).map((f) => f.path)));
    if (entry.category === '内容创作') {
      for (const { path, bytes } of files) {
        if (entry.id === 'music-search' && path === 'scripts/music_search.py') {
          assert.match(bytes.toString(), /def catalog\(/);
          assert.doesNotMatch(bytes.toString(), /\/Users\/|\.codex\/|\.doubaowork\//);
          continue;
        }
        assert.ok(path.endsWith('.md'));
        assert.ok(bytes.toString().length <= SKILL_LIMITS.pageChars, path);
      }
    }
  }
});

test('official downloads are pinned, verified, and recover after a corrupt response', async (t) => {
  const { officialPackage } = await import('../packages/skills/official-source.ts');
  const id = 'music-search';
  const version = '1.0.0';
  const bundle = marketPackage(id, version)!;
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  let corrupt = true;
  const request = t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.match(
      url,
      /^https:\/\/raw\.githubusercontent\.com\/shikanon\/agent-skills\/[a-f0-9]{40}\/lightmao\/music-search\//,
    );
    const file = bundle.files.find((f) => url.endsWith('/' + f.path))!;
    const bytes = Buffer.from(file.base64, 'base64');
    if (corrupt) bytes[0] ^= 1;
    return new Response(bytes);
  });
  assert.equal(officialPackage('../unknown', version, warn), undefined);
  assert.equal(request.mock.callCount(), 0);
  assert.equal(await officialPackage(id, version, warn), bundle);
  assert.match(warnings[0], /摘要不匹配/);
  corrupt = false;
  const verified = await officialPackage(id, version, warn);
  assert.notEqual(verified, bundle);
  assert.deepEqual(verified, bundle);
  assert.equal(await officialPackage(id, version, warn), verified);
  assert.equal(request.mock.callCount(), bundle.files.length * 2);
  assert.equal(warnings.length, 1);
});

test('curated tools are opt-in, use one pinned download and reject bad archives', async () => {
  const { downloadOfficialSkill } = await import('../packages/skills/official-source.ts');
  for (const id of ['horizon', 'agent-sprite-forge', 'ui-ux-pro-max', 'linkedin-skills']) {
    const entry = skillMarket.find((item) => item.id === id)!;
    assert.equal(entry.featured, true);
    assert.equal(skillScope(entry).kind, id === 'agent-sprite-forge' ? 'expert-team' : 'global');
    assert(![...defaultSkills, ...upgradeSkills].some((s) => s.slug === id || s.id === id));
    const blob = await readFile(
      new URL('../packages/skills/curated/' + id + '.json.gz', import.meta.url),
    );
    const fetchArchive = (bytes: Uint8Array<ArrayBuffer>) =>
      downloadOfficialSkill(id, entry.version, async (url, init) => {
        assert.match(
          String(url),
          /^https:\/\/raw\.githubusercontent\.com\/shikanon\/agent-skills\/[a-f0-9]{40}\/lightmao\/bundles\//,
        );
        assert(String(url).endsWith('/' + id + '.json.gz'));
        assert.equal(init?.credentials, 'omit');
        assert.equal(init?.redirect, 'error');
        return new Response(bytes);
      });
    assert.deepEqual(await fetchArchive(blob), marketPackage(id, entry.version));
    await assert.rejects(fetchArchive(blob.subarray(1)), /不完整/);
    await assert.rejects(fetchArchive(Buffer.concat([blob, Buffer.alloc(1)])), /过大/);
    blob[0] ^= 1;
    await assert.rejects(fetchArchive(blob), /摘要不匹配/);
  }
});
