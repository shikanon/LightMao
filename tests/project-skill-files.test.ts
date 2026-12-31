import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
  link,
  rename,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ProjectSkillFiles } from '../apps/agent/project-skill-files.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { LocalSkills } from '../apps/agent/skills.ts';
import { createSkillReader } from '../apps/agent/skill-tools.ts';
import { marketPackage } from '../packages/skills/marketplace.ts';
import { skillAvailable } from '../packages/shared/expert-teams.ts';
import { Store } from '../packages/shared/store.ts';
import type { Skill } from '../packages/shared/types.ts';
import { skillSummary } from '../packages/skills/format.ts';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-project-skill-files-'));
  const store = new Store(join(dir, 'local.sqlite'));
  const executor = new IsolatedExecutor(dir);
  const projects = new ProjectService(store, dir);
  const local = new LocalSkills(store, dir, executor, projects);
  const owner = randomUUID();
  const project = await projects.create(owner, { name: 'A', description: '', engine: '通用' });
  const other = await projects.create(owner, { name: 'B', description: '', engine: '通用' });
  const scope = { kind: 'project', projectId: project.id } as const;
  const base = join(project.root, '.lightmao', 'skills');
  const mirror = new ProjectSkillFiles(store, local);
  const cloud = (name: string): Skill => ({
    id: randomUUID(),
    scope,
    name,
    description: '测试技能',
    content: '# ' + name + '\n正文',
    category: '自定义',
    updatedAt: new Date().toISOString(),
    enabled: true,
  });
  const loaded: string[] = [];
  const sync = (skills: Skill[], target = project, files = mirror) =>
    files.sync(
      owner,
      target,
      skills.map((s) => skillSummary(s)),
      async (id) => {
        loaded.push(id);
        return skills.find((s) => s.id === id)!;
      },
    );
  async function install(slug = 'demo-skill') {
    const content =
      '---\nname: ' + slug + '\ndescription: Use the example\n---\nRead references/example.md\n';
    const upload = await local.upload(owner, {
      rootName: slug,
      files: [
        { path: 'SKILL.md', base64: Buffer.from(content).toString('base64') },
        { path: 'references/example.md', base64: Buffer.from('reference').toString('base64') },
        {
          path: 'scripts/test.ts',
          base64: Buffer.from('throw Error("never run")').toString('base64'),
        },
        { path: 'assets/image.png', base64: Buffer.from([0, 5, 127, 240]).toString('base64') },
      ],
    });
    return (
      await local.import(owner, {
        grantId: upload.grantId,
        enabled: true,
        scope,
        category: '自定义',
      })
    ).skill;
  }
  t.after(async () => {
    await executor.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { project, other, base, mirror, cloud, sync, loaded, install, owner, local, store, dir };
}
const missing = (path: string) => assert.rejects(lstat(path), { code: 'ENOENT' });

test('selected market script paths require the current enabled package, intact bytes and a full shell', async t => {
  const { local, owner } = await fixture(t);
  const { files, rootName } = marketPackage('music-search', '1.0.0')!;
  const { grantId } = await local.upload(owner, { rootName, files });
  const { skill } = await local.import(owner, {
    grantId, enabled: true, scope: { kind: 'global' }, category: '内容创作',
  });
  const read = async (shell: boolean, path?: string) => {
    const reader = createSkillReader([skillSummary(skill, 'local')], local, owner,
      async () => { throw Error('unexpected cloud read'); }, shell);
    const result = await reader.execute('call', { skillId: skill.id, path });
    const part = result.content[0];
    assert.ok(part.type === 'text');
    return (result.details as {failed?: boolean}).failed ? part.text : JSON.parse(part.text);
  };
  const limited = await read(false);
  assert.equal(limited.scriptPaths, undefined);
  assert.equal(limited.scriptIssue.code, 'SHELL_UNAVAILABLE');
  assert.equal((await read(true, 'references/errors.md')).scriptPaths, undefined);
  const paths = (await read(true)).scriptPaths;
  const key = 'scripts/music_search.py';
  assert.deepEqual(Object.keys(paths), [key]);
  const bytes = Buffer.from(files.find(file => file.path === key)!.base64, 'base64');
  assert.deepEqual(await readFile(paths[key]), bytes);
  await writeFile(paths[key], Buffer.alloc(bytes.length, 49));
  assert.match(await read(true), /技能|校验/);
  await writeFile(paths[key], bytes);
  await local.patch(owner, skill.id, { enabled: false });
  assert.match(await read(true), /停用/);
});

test('project copies only include owned skills and never grant runtime access', async (t) => {
  const { project, other, base, cloud, sync, loaded, install, owner, local, store } =
    await fixture(t);
  const global = { ...cloud('global'), scope: { kind: 'global' } as const };
  const team = {
    ...cloud('team'),
    scope: { kind: 'expert-team', expertTeamId: 'content-creation' } as const,
  };
  await sync([global, team]);
  await missing(join(project.root, '.lightmao'));
  const guide = cloud('排版指南');
  const skill = await install();
  await sync([guide, global, team], other);
  await missing(join(other.root, '.lightmao'));
  await sync([guide, global, team], { ...project, access: 'read' });
  await sync([guide, global, team], { ...project, access: 'revoked' });
  await sync([guide, global, team], { ...project, status: 'archived' });
  await sync([guide, global, team], { ...project, rootIdentity: undefined });
  await missing(join(project.root, '.lightmao'));
  assert.deepEqual(loaded, []);
  await Promise.all([sync([guide, global, team]), sync([guide, global, team])]);
  await sync([guide, global, team], project, new ProjectSkillFiles(store, local));
  assert.deepEqual(loaded, [guide.id]);
  assert.deepEqual((await readdir(base)).sort(), ['demo-skill', '排版指南']);
  assert.equal(await readFile(join(base, '排版指南', 'SKILL.md'), 'utf8'), guide.content);
  for (const file of skill.manifest) {
    const path = join(base, skill.slug!, file.path);
    const { bytes } = await local.file(owner, skill.id, file.path);
    assert.deepEqual(await readFile(path), bytes);
    if (process.platform !== 'win32') assert.equal((await lstat(path)).mode & 0o111, 0);
  }
  for (const entry of [skill, guide]) {
    assert(skillAvailable(entry, project.id, null));
    assert(!skillAvailable(entry, other.id, null));
    assert(!skillAvailable(entry, project.id, null, { skills: [entry.id] }));
  }
  await local.patch(owner, skill.id, { enabled: false });
  guide.enabled = false;
  await sync([guide]);
  assert(!skillAvailable(local.get(owner, skill.id), project.id, null));
  assert(!skillAvailable(guide, project.id, null));
  assert.deepEqual((await readdir(base)).sort(), ['demo-skill', '排版指南']);
  await local.patch(owner, skill.id, { scope: { kind: 'global' } });
  await sync([{ ...guide, scope: { kind: 'project', projectId: other.id } }]);
  assert.deepEqual(await readdir(base), []);
});

test('bootstrap groups skills once, skips unrelated roots and retires old copies by receipt', async (t) => {
  const { base, project, other, local, owner, mirror, cloud, install, dir } = await fixture(t);
  const localSkill = await install();
  const guide = { ...cloud('guide'), scope: { kind: 'project' as const, projectId: other.id } };
  const unrelated = { ...project, id: randomUUID(), root: join(dir, 'nonexistent') };
  const projects = [project, other, unrelated];
  const list = t.mock.method(local, 'list');
  const readCloud = async (id: string) => {
    assert.equal(id, guide.id);
    return guide;
  };
  await mirror.syncAll(owner, projects, [skillSummary(guide)], readCloud);
  assert.equal(list.mock.callCount(), 1);
  const otherBase = join(other.root, '.lightmao', 'skills');
  assert.deepEqual(await readdir(base), [localSkill.slug]);
  assert.deepEqual(await readdir(otherBase), ['guide']);
  await local.remove(owner, localSkill.id);
  await mirror.syncAll(owner, projects, [], readCloud);
  assert.deepEqual(await readdir(base), []);
  assert.deepEqual(await readdir(otherBase), []);
  await missing(unrelated.root);
});

test('updating, renaming, and removing a skill preserves project edits and unrelated files', async (t) => {
  const { base, cloud, sync, install, owner, local } = await fixture(t);
  const guide = cloud('guide');
  const skill = await install();
  const dir = join(base, skill.slug!);
  await sync([guide]);
  await writeFile(join(dir, 'references/example.md'), 'edited');
  await writeFile(join(dir, 'notes.txt'), 'user notes');
  const next = skill.content.replace('Read', 'Consult');
  await local.patch(owner, skill.id, { content: next });
  guide.content = 'revised';
  await sync([guide]);
  assert.equal(await readFile(join(dir, 'SKILL.md'), 'utf8'), next);
  assert.equal(await readFile(join(base, 'guide', 'SKILL.md'), 'utf8'), 'revised');
  guide.name = '新指南';
  await sync([guide]);
  await missing(join(base, 'guide'));
  assert.equal(await readFile(join(base, '新指南', 'SKILL.md'), 'utf8'), 'revised');
  await writeFile(join(base, '新指南', 'SKILL.md'), 'project customizations');
  // Matching new content does not transfer ownership of an edited file.
  guide.content = 'project customizations';
  await sync([guide]);
  await local.remove(owner, skill.id);
  await sync([]);
  assert.equal(await readFile(join(dir, 'references/example.md'), 'utf8'), 'edited');
  assert.equal(await readFile(join(dir, 'notes.txt'), 'utf8'), 'user notes');
  assert.equal(await readFile(join(base, '新指南', 'SKILL.md'), 'utf8'), 'project customizations');
  for (const path of ['SKILL.md', 'scripts', 'assets']) await missing(join(dir, path));
});

test('private receipts do not claim pre-existing folders or follow links into other directories', async (t) => {
  const { base, project, cloud, sync, dir, install, owner, local } = await fixture(t);
  const outside = join(dir, 'outside');
  await mkdir(outside);
  const skill = await install();
  const guide = cloud('guide');
  await symlink(outside, join(project.root, '.lightmao'), 'junction');
  await sync([guide]);
  assert.deepEqual(await readdir(outside), []);
  await rm(join(project.root, '.lightmao'));
  await mkdir(join(base, 'guide'), { recursive: true });
  await writeFile(join(base, 'guide', 'SKILL.md'), 'user');
  await sync([guide]);
  assert.equal(await readFile(join(base, 'guide', 'SKILL.md'), 'utf8'), 'user');
  assert.equal((await readdir(base)).length, 3);
  const folder = join(base, skill.slug!);
  await rename(join(folder, 'references'), join(outside, 'references'));
  await symlink(join(outside, 'references'), join(folder, 'references'), 'junction');
  await link(join(folder, 'SKILL.md'), join(outside, 'main.md'));
  await local.patch(owner, skill.id, { content: skill.content + 'new' });
  await sync([guide]);
  assert.equal(await readFile(join(outside, 'main.md'), 'utf8'), skill.content);
  await local.remove(owner, skill.id);
  await sync([]);
  assert.equal(await readFile(join(outside, 'references', 'example.md'), 'utf8'), 'reference');
  assert.equal(await readFile(join(base, 'guide', 'SKILL.md'), 'utf8'), 'user');
  assert.deepEqual((await readdir(base)).sort(), ['demo-skill', 'guide']);
});

test('a stale cloud response cannot copy another project’s skill', async (t) => {
  const { base, project, other, mirror, owner, cloud } = await fixture(t);
  const guide = cloud('guide');
  await mirror.sync(owner, project, [skillSummary(guide)], async () => ({
    ...guide,
    scope: { kind: 'project', projectId: other.id },
  }));
  assert.deepEqual(await readdir(base), []);
});

test('revocation during a download prevents publishing the skill', async (t) => {
  const { base, project, store, mirror, owner, cloud } = await fixture(t);
  const guide = cloud('guide');
  await assert.rejects(
    mirror.sync(owner, project, [skillSummary(guide)], async () => {
      store.put('project', owner, { ...project, access: 'revoked' });
      return guide;
    }),
    /权限已变化/,
  );
  assert.deepEqual(await readdir(base), []);
});

test('a failed fetch keeps the last valid copy and does not block other skills', async (t) => {
  const { base, project, mirror, owner, cloud, sync } = await fixture(t);
  const guide = cloud('guide');
  const second = cloud('second');
  await sync([guide]);
  const summaries = [skillSummary({ ...guide, content: 'new' }), skillSummary(second)];
  await assert.rejects(
    mirror.sync(owner, project, summaries, async (id) => {
      if (id === guide.id) throw new Error('Unavailable');
      return second;
    }),
    AggregateError,
  );
  assert.equal(await readFile(join(base, 'guide', 'SKILL.md'), 'utf8'), guide.content);
  assert.equal(await readFile(join(base, 'second', 'SKILL.md'), 'utf8'), second.content);
  await sync([{ ...guide, content: 'new' }]);
  assert.equal(await readFile(join(base, 'guide', 'SKILL.md'), 'utf8'), 'new');
  await missing(join(base, 'second'));
});

test('installed directory skills resolve siblings, reject modified blobs and disappear on removal', async (t) => {
  const { local, owner } = await fixture(t);
  const bundled = marketPackage('ui-ux-pro-max', '1.0.0')!;
  const preview = await local.upload(owner, bundled);
  const { skill } = await local.import(owner, {
    grantId: preview.grantId,
    enabled: true,
    category: '程序',
  });
  const read = async (shell = true) => {
    const reader = createSkillReader(
      [skillSummary(skill, 'local')],
      local,
      owner,
      async () => {
        throw Error('unexpected cloud read');
      },
      shell,
    );
    const result = await reader.execute('call', { skillId: skill.id });
    const part = result.content[0];
    assert(part.type === 'text');
    if ((result.details as { failed?: boolean }).failed) throw Error(part.text);
    return JSON.parse(part.text);
  };
  assert.equal((await read(false)).scriptIssue.code, 'SHELL_UNAVAILABLE');
  const key = 'scripts/search.py';
  const first = (await read()).scriptPaths[key];
  const root = join(first, '..', '..');
  const dependency = join(root, 'data/styles.csv');
  const expected = await readFile(dependency);
  assert.deepEqual(
    expected,
    Buffer.from(bundled.files.find((f) => f.path === 'data/styles.csv')!.base64, 'base64'),
  );
  await writeFile(dependency, 'broken');
  await writeFile(join(root, 'scripts/untracked.py'), 'raise Exception()');
  assert.equal((await read()).scriptPaths[key], first);
  await missing(join(root, 'scripts/untracked.py'));
  assert.deepEqual(await readFile(dependency), expected);
  await local.patch(owner, skill.id, { enabled: false });
  await missing(root);
  await assert.rejects(read(), /停用/);
  await local.patch(owner, skill.id, { enabled: true });
  assert.equal((await read()).scriptPaths[key], first);
  const blob = join(root, '..', preview.files.find((f) => f.path === 'data/styles.csv')!.sha256);
  await writeFile(blob, 'broken');
  await assert.rejects(read(), /校验/);
  await writeFile(blob, expected);
  assert.deepEqual(await local.remove(owner, skill.id), { ok: true });
  await assert.rejects(read(), /不存在/);
  await missing(root);
  await missing(blob);
  assert.deepEqual(await readdir(join(root, '..')), []);
});

test('curated scripts run in the installed layout without fetching account data or posting', async (t) => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  if (spawnSync(python, ['-c', 'import sys;sys.exit(sys.version_info < (3, 10))']).status !== 0)
    return t.skip('requires Python 3.10+');
  const { local, owner, dir } = await fixture(t);
  const run = async (id: string, script: string, ...args: string[]) => {
    const bundle = marketPackage(id, '1.0.0')!;
    const { grantId } = await local.upload(owner, bundle);
    const { skill } = await local.import(owner, { grantId, enabled: true, category: '测试' });
    const paths = await local.scriptPaths(owner, skill.id, skill.sha256!);
    const path = paths!['scripts/' + script + '.py'];
    const output = execFileSync(python, ['-B', path, ...args], {
      encoding: 'utf8',
      cwd: dir,
      env: { ...process.env, PYTHONUTF8: '1' },
      timeout: 15000,
    });
    assert.deepEqual(await local.remove(owner, skill.id), { ok: true });
    await missing(path);
    return output;
  };
  const ux = JSON.parse(
    await run('ui-ux-pro-max', 'search', 'accessible modal dialog', '--stack', 'react', '--json'),
  );
  assert(ux.results.some((r: { Guideline: string }) => r.Guideline.includes('focus')));
  const preview = JSON.parse(
    await run(
      'linkedin-skills',
      'linkedin',
      'preview',
      '--kind',
      'comment',
      '--text',
      'Which signal allowed you to expand the rollout?',
      '--target',
      'https://www.linkedin.com/feed/update/urn:li:activity:7320867199693246465/',
    ),
  );
  assert.equal(preview.sent, false);
  assert.equal(preview.post_urn, 'urn:li:activity:7320867199693246465');
  const forge = JSON.parse(
    await run('agent-sprite-forge', 'forge', 'read', 'codeart2d', 'references/pixelspec.md'),
  );
  assert.match(forge.text, /PixelSpec/);
  assert.equal(forge.nextOffset, 4000);
  assert.match(await run('horizon', 'horizon_ops', '--help'), /run_pipeline/);
  assert.deepEqual(local.list(owner), []);
});
