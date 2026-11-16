import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApi } from '../apps/api/server.ts';
import { seedReferenceImageProductionSkill } from '../apps/api/reference-image-skill-migration.ts';
import { createSkillReader } from '../apps/agent/skill-tools.ts';
import type { LocalSkills } from '../apps/agent/skills.ts';
import { Store } from '../packages/shared/store.ts';
import { upgradeSkills } from '../packages/shared/catalog.ts';
import { gameReferenceImageProductionGuide } from '../packages/shared/reference-image-production-guidance.ts';
import { skillSummary } from '../packages/skills/format.ts';
import type { Skill } from '../packages/shared/types.ts';

const stock = upgradeSkills.find(skill => skill.id === 'reference-game-replication')!;
const oldBody = stock.content.replace('\n' + gameReferenceImageProductionGuide, '');
const oldHash = '48d2e9f0f726520b0f48c44a22b3d3e3985e5947e284336bb95fe63374fde9a0';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

test('actual bootstrap upgrades exact legacy stock once, preserves custom identities and revokes stale resource discovery', async () => {
  assert.equal(digest(oldBody), oldHash, 'fixture is bound to measured pre-change stock bytes');
  const dir = await mkdtemp(join(tmpdir(), 'lm-reference-image-skill-'));
  const api = await createApi({ dataDir: dir, demo: true });
  try {
    const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = auth.user.id, headers = { authorization: 'Bearer ' + auth.token };
    await api.app.inject({ url: '/api/bootstrap', headers });
    const original = api.store.list<Skill>('skill', owner).find(skill => skill.name === stock.name)!;
    const old: Skill = { ...original, content: oldBody, enabled: true, revision: 9 };
    const disabled = { ...old, id: randomUUID(), enabled: false };
    const preserved: Skill[] = [
      { ...old, id: randomUUID(), content: oldBody + '\n用户自己的制作边界', enabled: false },
      { ...old, id: randomUUID(), slug: 'my-reference-workflow' },
      { ...old, id: randomUUID(), format: 'agent-skill' },
      { ...old, id: randomUUID(), name: '自定义同内容技能' },
    ];
    const foreign = { ...old, id: randomUUID() };
    api.store.put('skill', 'other-owner', foreign);
    for (const skill of [old, disabled, ...preserved]) api.store.put('skill', owner, skill);
    const migration = owner + ':reference-image-production-v1';
    api.store.remove('skill-upgrade', migration, owner);
    const priorMarkers = api.store.list('skill-upgrade', owner);
    const plugins = api.store.list('plugin', owner);
    const permissions = api.store.list('permission', owner);
    const stale = createSkillReader([skillSummary(old)], {} as LocalSkills, owner,
      async id => api.store.get<Skill>('skill', id, owner)!);

    const response = await api.app.inject({ url: '/api/bootstrap', headers });
    assert.equal(response.statusCode, 200, response.body);
    for (const previous of [old, disabled]) {
      const actual = api.store.get<Skill>('skill', previous.id, owner)!;
      assert.equal(actual.content, stock.content);
      assert.equal(actual.revision, 10);
      assert.deepEqual(
        { ...actual, content: previous.content, revision: previous.revision, updatedAt: previous.updatedAt },
        previous,
      );
    }
    for (const skill of preserved) assert.deepEqual(api.store.get('skill', skill.id, owner), skill);
    assert.deepEqual(api.store.get('skill', foreign.id, 'other-owner'), foreign);
    assert.deepEqual(api.store.list('plugin', owner), plugins);
    assert.deepEqual(api.store.list('permission', owner), permissions);
    for (const marker of priorMarkers)
      assert.deepEqual(api.store.get('skill-upgrade', (marker as { id: string }).id, owner), marker);
    const receipt = api.store.get<{ changed: { id: string; before: string; after: string; revision: number }[] }>(
      'skill-upgrade', migration, owner)!;
    assert.deepEqual(receipt.changed, [old, disabled].map(skill => ({
      id: skill.id, before: oldHash, after: digest(stock.content), revision: 10,
    })));
    const staleRead = await stale.execute('old-discovery', { skillId: old.id });
    assert.equal((staleRead.details as { failed: boolean }).failed, true);
    const current = api.store.get<Skill>('skill', old.id, owner)!;
    const reader = createSkillReader([skillSummary(current)], {} as LocalSkills, owner,
      async id => {
        const reply = await api.app.inject({ url: '/api/skills/' + id, headers });
        assert.equal(reply.statusCode, 200);
        return reply.json();
      });
    const read = await reader.execute('new-discovery', { skillId: current.id, offset: 0, limit: 4000 });
    assert.equal((read.details as { failed?: boolean }).failed, undefined);
    const block = read.content.find(part => part.type === 'text')!;
    assert.equal(block.type, 'text');
    const page = JSON.parse(block.text).data;
    assert.equal(page.text, current.content);
    assert.equal(page.nextOffset, null);
    assert(page.text.includes(gameReferenceImageProductionGuide));

    const rows = api.store.list('skill', owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.list('skill', owner), rows);
    api.store.remove('skill', old.id, owner);
    api.store.remove('skill', disabled.id, owner);
    api.store.remove('skill-upgrade', migration, owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.equal(api.store.get('skill', old.id, owner), undefined);
    assert.equal(api.store.get('skill', disabled.id, owner), undefined);
    assert.deepEqual(api.store.get<{ changed: unknown[] }>('skill-upgrade', migration, owner)!.changed, []);
  } finally {
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a migration receipt failure rolls back both the legacy skill and its revision', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-reference-image-rollback-'));
  const store = new Store(join(dir, 'local.sqlite'));
  try {
    const owner = 'owner', old = { ...stock, id: randomUUID(), content: oldBody, revision: 4 };
    store.put('skill', owner, old);
    const put = store.put.bind(store);
    store.put = (kind, account, row) => {
      if (kind === 'skill-upgrade') throw Error('receipt unavailable');
      return put(kind, account, row);
    };
    assert.throws(() => seedReferenceImageProductionSkill(store, owner), /receipt unavailable/);
    assert.deepEqual(store.get('skill', old.id, owner), old);
    assert.equal(store.get('skill-upgrade', owner + ':reference-image-production-v1', owner), undefined);
    store.put = put;
    seedReferenceImageProductionSkill(store, owner);
    assert.equal(store.get<Skill>('skill', old.id, owner)?.revision, 5);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
