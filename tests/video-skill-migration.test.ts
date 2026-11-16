import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../apps/api/server.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';
import type { Skill } from '../packages/shared/types.ts';

test('video evidence skill upgrades only the exact stock body and preserves disabled or customized skills', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-video-skill-migration-'));
  const api = await createApi({ dataDir: directory, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const next = gameDevelopmentSkills.find((skill) => skill.id === 'game-player-testing')!;
    const prior = (await readFile(new URL('./fixtures/game-player-testing-pre-continuous-video.md', import.meta.url), 'utf8')).trimEnd();
    assert.equal(createHash('sha256').update(prior).digest('hex'),
      'c5dbd408f908bb1fa271a06c8eb55c725fe049a641e36752fccaf9626db11096');
    const stock = api.store.list<Skill>('skill', owner).find((skill) => skill.slug === next.slug)!;
    api.store.put('skill', owner, { ...stock, content: prior, enabled: false, revision: 10 });
    const custom = { ...stock, id: 'custom-video-testing', content: prior + '\nCustomer instructions', revision: 20 };
    api.store.put('skill', owner, custom);
    api.store.remove('skill-upgrade', owner + ':game-player-continuous-video-v1', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    const updated = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.equal(updated.content, next.content); assert.equal(updated.enabled, false); assert.equal(updated.revision, 11);
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    const before = api.store.list('skill', owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.list('skill', owner), before);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});
