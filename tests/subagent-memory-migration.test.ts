import { gameRule } from './helpers/game-scope.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApi } from '../apps/api/server.ts';
import { createSkillReader } from '../apps/agent/skill-tools.ts';
import { activateGameSkill } from '../apps/agent/game-skill-context.ts';
import type { LocalSkills } from '../apps/agent/skills.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';
import { parseSkill } from '../packages/skills/format.ts';
import type { CloudBootstrap, Plugin, Skill } from '../packages/shared/types.ts';
import { implementationBeforeEvidence as legacy } from './fixtures/game-implementation-before-evidence.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const latest = gameDevelopmentSkills.find((skill) => skill.id === 'game-implementation')!;
type StoredPlugin = Plugin & { catalogId: string; revision?: number; custom?: unknown };
type StoredSkill = Skill & { custom?: unknown };

async function fixture(
  fn: (f: {
    api: Awaited<ReturnType<typeof createApi>>;
    owner: string;
    headers: { authorization: string };
    bootstrap: () => Promise<CloudBootstrap>;
    pluginId: string;
    pluginMarker: string;
    skillMarker: string;
    implementation: Skill;
  }) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-subagent-memory-migration-'));
  const api = await createApi({
    dataDir: dir,
    demo: true,
    storage: 'local',
    permissionMode: 'custom',
  });
  try {
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const owner: string = login.user.id,
      headers = { authorization: 'Bearer ' + login.token };
    const bootstrap = async () => {
      const response = await api.app.inject({ url: '/api/bootstrap', headers });
      assert.equal(response.statusCode, 200, response.body);
      return response.json<CloudBootstrap>();
    };
    await bootstrap();
    const implementation = api.store
      .list<Skill>('skill', owner)
      .find((s) => s.slug === latest.slug)!;
    assert(implementation);
    await fn({
      api,
      owner,
      headers,
      bootstrap,
      implementation,
      pluginId: owner + ':collaboration',
      pluginMarker: owner + ':collaboration-memory-v1',
      skillMarker: owner + ':game-role-evidence-v1',
    });
    assert.equal(
      api.store.list('usage', 'system').length,
      0,
      'bootstrap and resource reads submit no model request',
    );
  } finally {
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('the checked-in migration fixture is the exact prior built-in body, not a rewritten or user-provided variant', () => {
  assert.equal(sha(legacy.content), legacy.bodySha256);
  assert.equal(parseSkill(legacy.content, 'game-implementation').name, 'game-implementation');
  assert.equal(legacy.name, latest.name);
  assert.notEqual(legacy.content, latest.content);
});

for (const installed of [true, false])
  test(`HTTP migration appends only missing memory tools to an installed=${installed} disabled custom collaboration row once`, async () =>
    fixture(async (f) => {
      const original: StoredPlugin = {
        ...f.api.store.get<StoredPlugin>('plugin', f.pluginId, f.owner)!,
        name: '我的协作配置',
        installed,
        enabled: false,
        revision: 17,
        tools: [
          'custom_reader',
          'delegate_subagent',
          ...(installed ? [] : ['read_subagent_memory']),
          'custom_history',
        ],
        custom: { keep: 'USER_TOOL_CONFIGURATION' },
      };
      f.api.store.put('plugin', f.owner, original);
      f.api.store.remove('plugin-upgrade', f.pluginMarker, f.owner);
      const otherPlugins = f.api.store
          .list<Plugin>('plugin', f.owner)
          .filter((p) => p.id !== f.pluginId),
        permissions = f.api.store.list('permissions', f.owner),
        skills = f.api.store.list('skill', f.owner);
      const foreignOwner = randomUUID(),
        foreign = { ...original, id: foreignOwner + ':collaboration' };
      f.api.store.put('plugin', foreignOwner, foreign);
      const [first, second] = await Promise.all([f.bootstrap(), f.bootstrap()]);
      const expected = {
        ...original,
        tools: [
          ...original.tools,
          ...(installed ? ['read_subagent_memory'] : []),
          'resume_subagent',
        ],
      };
      assert.deepEqual(f.api.store.get('plugin', f.pluginId, f.owner), expected);
      for (const response of [first, second]) {
        const view = response.plugins.find((p) => p.id === 'collaboration')!;
        assert(view);
        assert.equal(view.enabled, false);
        assert.equal(view.installed, installed);
      }
      const marker = f.api.store.get('plugin-upgrade', f.pluginMarker, f.owner);
      assert(marker);
      assert.deepEqual(f.api.store.get('plugin', foreign.id, foreignOwner), foreign);
      assert.deepEqual(
        f.api.store.list<Plugin>('plugin', f.owner).filter((p) => p.id !== f.pluginId),
        otherPlugins,
      );
      assert.deepEqual(f.api.store.list('permissions', f.owner), permissions);
      assert.deepEqual(f.api.store.list('skill', f.owner), skills);
      const removed = {
        ...expected,
        tools: original.tools.filter((name) => name !== 'read_subagent_memory'),
      };
      f.api.store.put('plugin', f.owner, removed);
      await f.bootstrap();
      assert.deepEqual(
        f.api.store.get('plugin', f.pluginId, f.owner),
        removed,
        'a marker preserves a later user removal of both new tools',
      );
      assert.deepEqual(f.api.store.get('plugin-upgrade', f.pluginMarker, f.owner), marker);
      f.api.store.remove('plugin', f.pluginId, f.owner);
      await f.bootstrap();
      assert.equal(f.api.store.get('plugin', f.pluginId, f.owner), undefined);
    }));

test('a deleted collaboration row is not resurrected before its memory migration, and an unrelated catalog row is not adopted', async () =>
  fixture(async (f) => {
    const original = f.api.store.get<StoredPlugin>('plugin', f.pluginId, f.owner)!;
    f.api.store.remove('plugin-upgrade', f.pluginMarker, f.owner);
    f.api.store.remove('plugin', f.pluginId, f.owner);
    await f.bootstrap();
    await f.bootstrap();
    assert.equal(f.api.store.get('plugin', f.pluginId, f.owner), undefined);
    assert.equal(f.api.store.get('plugin-upgrade', f.pluginMarker, f.owner), undefined);
    const custom = {
      ...original,
      catalogId: 'my-collaboration-provider',
      enabled: false,
      tools: ['my_own_tool'],
    };
    f.api.store.put('plugin', f.owner, custom);
    await f.bootstrap();
    assert.deepEqual(f.api.store.get('plugin', f.pluginId, f.owner), custom);
    assert.equal(f.api.store.get('plugin-upgrade', f.pluginMarker, f.owner), undefined);
  }));

test('exact stock skill migration preserves identity, disabled/category/custom fields and records one revision with original/new SHA receipts', async () =>
  fixture(async (f) => {
    const original: StoredSkill = {
      ...f.implementation,
      name: legacy.name,
      format: legacy.format,
      content: legacy.content,
      enabled: false,
      category: '我保留的程序分类',
      revision: 7,
      updatedAt: '2020-01-01T00:00:00.000Z',
      custom: { keep: 'USER_SKILL_CONFIGURATION', ordered: [3, 1, 2] },
    };
    assert.equal(sha(original.content), legacy.bodySha256);
    f.api.store.put('skill', f.owner, original);
    f.api.store.remove('skill-upgrade', f.skillMarker, f.owner);
    const otherSkills = f.api.store
        .list<Skill>('skill', f.owner)
        .filter((s) => s.id !== original.id),
      plugins = f.api.store.list('plugin', f.owner),
      permissions = f.api.store.list('permissions', f.owner);
    const foreignOwner = randomUUID(),
      foreign = { ...original, id: randomUUID() };
    f.api.store.put('skill', foreignOwner, foreign);
    const [response] = await Promise.all([f.bootstrap(), f.bootstrap()]);
    const upgraded = f.api.store.get<StoredSkill>('skill', original.id, f.owner)!;
    assert.equal(upgraded.content, latest.content);
    assert.equal(upgraded.revision, 8);
    assert.notEqual(upgraded.updatedAt, original.updatedAt);
    assert(Number.isFinite(Date.parse(upgraded.updatedAt)));
    assert.deepEqual(
      {
        ...upgraded,
        content: original.content,
        revision: original.revision,
        updatedAt: original.updatedAt,
      },
      original,
    );
    const view = response.skills.find((s) => s.id === original.id)!;
    assert(view);
    assert.equal(view.enabled, false);
    assert.equal(view.category, original.category);
    assert.equal(view.revision, 8);
    assert.equal(Object.hasOwn(view, 'content'), false);
    const marker = f.api.store.get<{ policy: string; changed: unknown[]; at: string }>(
      'skill-upgrade',
      f.skillMarker,
      f.owner,
    )!;
    assert.equal(marker.policy, 'exact-stock-body-only');
    assert.deepEqual(marker.changed, [
      { id: original.id, before: legacy.bodySha256, after: sha(latest.content), revision: 8 },
    ]);
    assert(Number.isFinite(Date.parse(marker.at)));
    assert.deepEqual(f.api.store.get('skill', foreign.id, foreignOwner), foreign);
    assert.deepEqual(
      f.api.store.list<Skill>('skill', f.owner).filter((s) => s.id !== original.id),
      otherSkills,
    );
    assert.deepEqual(f.api.store.list('plugin', f.owner), plugins);
    assert.deepEqual(f.api.store.list('permissions', f.owner), permissions);
    await f.bootstrap();
    assert.deepEqual(f.api.store.get('skill', original.id, f.owner), upgraded);
    assert.deepEqual(f.api.store.get('skill-upgrade', f.skillMarker, f.owner), marker);
    const userEdited = {
      ...upgraded,
      content: upgraded.content + '\n我的后续修改保留。',
      revision: 9,
    };
    f.api.store.put('skill', f.owner, userEdited);
    await f.bootstrap();
    assert.deepEqual(f.api.store.get('skill', original.id, f.owner), userEdited);
    f.api.store.remove('skill', original.id, f.owner);
    await f.bootstrap();
    assert.equal(f.api.store.get('skill', original.id, f.owner), undefined);
    assert.equal(
      f.api.store.list<Skill>('skill', f.owner).some((s) => s.name === legacy.name),
      false,
    );
  }));

for (const variant of ['edited-body', 'wrong-format', 'renamed-copy'] as const)
  test(`stock evidence migration does not overwrite ${variant}`, async () =>
    fixture(async (f) => {
      const original: StoredSkill = {
        ...f.implementation,
        format: legacy.format,
        content: legacy.content,
        enabled: false,
        revision: 19,
        custom: { keep: variant },
      };
      if (variant === 'edited-body') original.content += '\n这是用户自己维护的说明。';
      if (variant === 'wrong-format') original.format = 'markdown';
      if (variant === 'renamed-copy') original.name = '我的独立模块技能';
      f.api.store.put('skill', f.owner, original);
      f.api.store.remove('skill-upgrade', f.skillMarker, f.owner);
      const before = f.api.store.list('skill', f.owner);
      await f.bootstrap();
      await f.bootstrap();
      assert.deepEqual(f.api.store.list('skill', f.owner), before);
      const marker = f.api.store.get<{ changed: unknown[]; policy: string }>(
        'skill-upgrade',
        f.skillMarker,
        f.owner,
      )!;
      assert.equal(marker.policy, 'exact-stock-body-only');
      assert.deepEqual(marker.changed, []);
    }));

for (const [version, previousSha256] of [
  ['v2', 'ce6410158bb4beb90caf56cfc9aa93084aba4c5805dc4386a084c635c649b3e5'],
  ['v3', 'a7d86d161efa651bb04917cf1b49ffade6ed0cda3ef194e35f6d53dd042c00c8'],
]) {
  test(
    `stock player skill ${version} upgrades guarded tests while preserving custom copies and disabled state`,
    async () =>
      fixture(async (f) => {
        const installed = f.api.store
          .list<Skill>('skill', f.owner)
          .find((s) => s.slug === 'game-player-testing')!;
        const prior = await readFile(
          new URL('./fixtures/game-player-testing-v2.md', import.meta.url),
          'utf8',
        );
        const oldBody = version === 'v2' ? prior.replace(/^浏览器复测已知操作时[^\n]*\n/m, '') : prior;
        assert.equal(sha(oldBody), previousSha256);
        const original = { ...installed, content: oldBody, enabled: false, revision: 9 };
        const custom = { ...original, id: randomUUID(), content: oldBody + '\n我的试玩约束' };
        const marker = f.owner + ':game-player-testing-' + version;
        f.api.store.put('skill', f.owner, original);
        f.api.store.put('skill', f.owner, custom);
        f.api.store.remove('skill-upgrade', marker, f.owner);
        await f.bootstrap();
        await f.bootstrap();
        const upgraded = f.api.store.get<Skill>('skill', original.id, f.owner)!;
        assert.equal(upgraded.content, installed.content);
        assert.match(upgraded.content, /stageRuleGap/u);
        assert.match(upgraded.content, /referenceAudio/u);
        assert.equal(upgraded.enabled, false);
        assert.equal(upgraded.revision, 10);
        assert.deepEqual(f.api.store.get('skill', custom.id, f.owner), custom);
        const receipt = f.api.store.get<{ changed: unknown[] }>('skill-upgrade', marker, f.owner)!;
        assert.deepEqual(receipt.changed, [
          { id: installed.id, before: sha(oldBody), after: sha(upgraded.content), revision: 10 },
        ]);
      }),
  );
}

test('a previously deleted role skill is not recreated by the new evidence migration', async () =>
  fixture(async (f) => {
    f.api.store.remove('skill', f.implementation.id, f.owner);
    f.api.store.remove('skill-upgrade', f.skillMarker, f.owner);
    const before = f.api.store.list('skill', f.owner);
    await f.bootstrap();
    await f.bootstrap();
    assert.deepEqual(f.api.store.list('skill', f.owner), before);
    assert.equal(f.api.store.get('skill', f.implementation.id, f.owner), undefined);
    assert.equal(
      f.api.store.list<Skill>('skill', f.owner).some((s) => s.name === legacy.name),
      false,
    );
    assert.deepEqual(
      f.api.store.get<{ changed: unknown[] }>('skill-upgrade', f.skillMarker, f.owner)!.changed,
      [],
    );
  }));

test('fresh bootstrap exposes metadata without role bodies and the current implementation is still loaded once through the authenticated native reader', async () =>
  fixture(async (f) => {
    const metadata = (await f.bootstrap()).skills;
    assert(metadata.every((s) => !Object.hasOwn(s, 'content')));
    const current = f.api.store.get<Skill>('skill', f.implementation.id, f.owner)!;
    assert.equal(current.content, latest.content);
    const plugins = f.api.store.list('plugin', f.owner),
      permissions = f.api.store.list('permissions', f.owner),
      skills = f.api.store.list('skill', f.owner),
      reads: string[] = [];
    const reader = createSkillReader(
      metadata.filter((s) => s.enabled),
      {} as LocalSkills,
      f.owner,
      async (id) => {
        reads.push(id);
        const result = await f.api.app.inject({ url: '/api/skills/' + id, headers: f.headers });
        assert.equal(result.statusCode, 200, result.body);
        return result.json();
      },
    );
    assert.equal(reads.length, 0);
    const active = await activateGameSkill({
      objective: '复刻完整可玩的参考游戏。', constraints: [gameRule('playtest', '复刻完整可玩的参考游戏。')],
      goal: true,
      planning: false,
      phase: 'implementation',
      skills: metadata,
      reader,
    });
    assert(active);
    assert.equal(active.skillId, current.id);
    assert.equal(active.text, latest.content);
    assert.equal(active.nextOffset, null);
    assert.deepEqual(reads, [current.id]);
    for (const other of gameDevelopmentSkills.filter((s) => s.id !== latest.id))
      assert(!JSON.stringify(active).includes(other.content));
    assert.deepEqual(f.api.store.list('plugin', f.owner), plugins);
    assert.deepEqual(f.api.store.list('permissions', f.owner), permissions);
    assert.deepEqual(f.api.store.list('skill', f.owner), skills);
  }));
