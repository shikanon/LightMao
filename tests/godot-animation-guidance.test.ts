import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApi } from '../apps/api/server.ts';
import type { Skill } from '../packages/shared/types.ts';
import { upgradeSkills } from '../packages/shared/catalog.ts';
import { skillSummary, SKILL_LIMITS } from '../packages/skills/format.ts';

test('Godot consumption guidance reaches bootstrap without rewriting customized, disabled or deleted skills', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-godot-animation-guidance-'));
  const api = await createApi({ dataDir: root, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const stock = upgradeSkills.find(s => s.id === 'godot-game-loop')!;
    assert(stock.content.length <= SKILL_LIMITS.pageChars);
    assert(stock.content.includes('update_animation'));
    assert.equal(skillSummary(stock).sha256, createHash('sha256')
      .update(JSON.stringify([stock.name, stock.description, stock.category, stock.content])).digest('hex'));
    const installed = api.store.list<Skill>('skill', owner).find(s => s.name === stock.name)!;
    assert(installed);
    const snapshot = (await readFile(new URL('./fixtures/godot-game-loop-pre-workbench-practice.md', import.meta.url), 'utf8')).trimEnd();
    const prior = snapshot.split('\n').filter(line => !line.startsWith('已加工动作读prepare_game_asset')).join('\n');
    const before = createHash('sha256').update(prior).digest('hex');
    assert.equal(before, 'b328b6c07a85e1bfd091663aa1ce7ec50d48b2cf6349d0f076e00b48a115aa46');
    const old = { ...installed, content: prior, enabled: false, revision: 11 };
    const custom = { ...old, id: randomUUID(), content: prior + '\nMy gameplay clock' };
    const renamed = { ...old, id: randomUUID(), name: 'My Godot workflow' };
    const otherFormat = { ...old, id: randomUUID(), format: 'agent-skill' as const };
    api.store.put('skill', owner, old);
    for (const s of [custom, renamed, otherFormat]) api.store.put('skill', owner, s);
    const plugins = api.store.list('plugin', owner), permissions = api.store.list('permission', owner);
    const marker = owner + ':godot-animation-consumption-v1';
    api.store.remove('skill-upgrade', marker, owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    const current = api.store.get<Skill>('skill', old.id, owner)!;
    assert.equal(current.content, stock.content); assert.equal(current.enabled, false);
    assert.equal(current.revision, 12);
    for (const s of [custom, renamed, otherFormat]) assert.deepEqual(api.store.get('skill', s.id, owner), s);
    assert.deepEqual(api.store.list('plugin', owner), plugins);
    assert.deepEqual(api.store.list('permission', owner), permissions);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('skill', current.id, owner), current);
    api.store.remove('skill', current.id, owner);
    api.store.remove('skill-upgrade', marker, owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.equal(api.store.get('skill', current.id, owner), undefined);
    assert.equal(api.store.list('generation', owner).length, 0);
  } finally { await api.app.close(); await rm(root, { recursive: true, force: true }); }
});
