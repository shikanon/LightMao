import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../apps/api/server.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';
import { motionSha } from './video-motion-review-fixture.ts';
import type { Skill } from '../packages/shared/types.ts';

test('motion guidance upgrades exact prior player body once and preserves customized and disabled skills', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-motion-skill-'));
  const api = await createApi({ dataDir: root, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const prior = (await readFile(new URL('./fixtures/game-player-testing-pre-motion-review.md', import.meta.url), 'utf8')).trimEnd();
    assert.equal(motionSha(prior), 'eba02c8c5f55fc942f604c24c666d79353b84cf488a6a2a4df483cdaaa549749');
    const next = gameDevelopmentSkills.find(s => s.id === 'game-player-testing')!;
    assert(next.content.includes('videoReview:"motion"'));
    assert(next.content.includes('correction')); assert(next.content.includes('遮挡/漏采/无时间/同步未知'));
    assert(next.content.length <= 4000);
    const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === next.slug)!;
    const old = { ...stock, content: prior, enabled: false, installed: false, category: 'custom', revision: 51 };
    const custom = { ...old, id: 'custom-motion-player', content: prior + '\nUser motion review policy' };
    api.store.put('skill', owner, old); api.store.put('skill', owner, custom);
    api.store.remove('skill-upgrade', owner + ':game-player-video-motion-review-v1', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    const actual = api.store.get<Skill & { installed: boolean }>('skill', stock.id, owner)!;
    assert.equal(actual.content, next.content); assert.equal(actual.revision, 52);
    assert.equal(actual.enabled, false); assert.equal(actual.installed, false); assert.equal(actual.category, 'custom');
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('skill', stock.id, owner), actual);
  } finally { await api.app.close(); await rm(root, { recursive: true, force: true }); }
});
