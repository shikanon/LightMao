import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createApi } from '../apps/api/server.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';
import type { Skill } from '../packages/shared/types.ts';

for (const original of [
  { migration: 'game-player-action-pages-v1', fixture: 'game-player-testing-pre-action-pages.md',
    sha256: 'c09d1dae62eda1411eb72fc6b16ec06ea9c743e5304608759f02de28c904fd0e' },
  { migration: 'game-player-original-state-v1', fixture: 'game-player-testing-pre-original-state.md',
    sha256: '7b11b6f1e11fbf450e315a2151e4e316de4db405805bb3d8e4850ee54ea186d4' },
]) test(original.migration + ' upgrades exact prior stock once, preserving user edits and disabled settings', async () => {
  const root = await mkdtemp('/tmp/lm-action-skill-'), api = await createApi({ dataDir: root, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const next = gameDevelopmentSkills.find(s => s.slug === 'game-player-testing')!;
    // Exact historical body: original Main HTTP read for action pages, or the
    // actual 4380-character stock captured before the original-state edit.
    const previous = (await readFile(new URL('./fixtures/' + original.fixture, import.meta.url), 'utf8')).trimEnd();
    assert.equal(createHash('sha256').update(previous).digest('hex'), original.sha256);
    assert(next.content.length <= 4000);
    assert.match(next.content, /view:"actions"/u); assert.match(next.content, /view:"state"/u);
    assert.match(next.content, /snapshot\/nextOffset/u); assert.match(next.content, /失败\/缺档unknown/u);
    const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === next.slug)!;
    const old = { ...stock, content: previous, enabled: false, category: 'user-category', revision: 7 };
    const custom = { ...old, id: 'custom-action-skill', content: previous + '\nUser instructions' };
    api.store.put('skill', owner, old); api.store.put('skill', owner, custom);
    api.store.remove('skill-upgrade', owner + ':' + original.migration, owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    const actual = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.equal(actual.content, next.content); assert.equal(actual.enabled, false);
    assert.equal(actual.category, 'user-category'); assert.equal(actual.revision, 8);
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('skill', stock.id, owner), actual);
  } finally { await api.app.close(); await rm(root, { recursive: true, force: true }); }
});
