import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../apps/api/server.ts';
import { seedReferenceFrameSkills } from '../apps/api/reference-frame-skill-migration.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';
import { skillSummary } from '../packages/skills/format.ts';
import type { Skill } from '../packages/shared/types.ts';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
for (const [slug, prefix, fullSha, pageSha] of [
  ['game-art-production', '跨会话先用list_references的savedStillFrames',
    '71b1517b8da7800320e44c1a2b5bbe97ab697719e6828f50a45abeed23f9a87a',
    'c24a1e558d6881be9493a7d582b347601fa6c709bb38fff40bd5d56334d8e7a1'],
  ['game-player-testing', '新会话list_references的savedAudioWindows',
    '49fa43b6d78718d5debf3b0904c13204daea802ef8b3798affa0152c098a7f9e',
    'b652f95eb4a75694baf426395f1e271fc6232ea626f733ffae1bfe88ee5d1354'],
] as const) test('authenticated saved-pixel skill migration: ' + slug, async () => {
  const full = (await readFile(new URL('./fixtures/' + slug + '-pre-reference-pixels.md',
    import.meta.url), 'utf8')).trimEnd();
  const page = full.split('\n').filter(line => !line.startsWith(prefix)).join('\n');
  assert.equal(digest(full), fullSha); assert.equal(digest(page), pageSha);
  const root = await mkdtemp(join(tmpdir(), 'lm-frame-skill-migration-'));
  const api = await createApi({ dataDir: root, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const stock = gameDevelopmentSkills.find(s => s.slug === slug)!;
    const installed = api.store.list<Skill>('skill', owner).find(s => s.slug === slug)!;
    const id = owner + ':game-reference-frame-pixels-v1';
    api.store.remove('skill-upgrade', id, owner);
    const originals: Skill[] = [full, page].map((content, i) => ({
      ...installed, id: installed.id + '-' + i, content, enabled: false, revision: 27,
    }));
    const custom = { ...originals[0], id: 'custom', content: full + '\n用户规则' };
    const renamed = { ...originals[0], id: 'renamed', name: '我的美术' };
    const receipts = api.store.list<{ id: string }>('skill-upgrade', owner);
    const plugins = api.store.list('plugin', owner), permissions = api.store.list('permission', owner);
    for (const skill of [...originals, custom, renamed]) api.store.put('skill', owner, skill);
    const response = await api.app.inject({ url: '/api/bootstrap', headers });
    assert.equal(response.statusCode, 200, response.body);
    for (const original of originals) {
      const actual = api.store.get<Skill>('skill', original.id, owner)!;
      assert.equal(actual.content, stock.content); assert(actual.content.length <= 4000);
      assert.equal(actual.revision, 28); assert.equal(actual.enabled, false);
      assert.match(actual.content, /inspect_reference_frame/);
      assert.equal(response.json().skills.find((s: any) => s.id === actual.id).sha256,
        skillSummary(actual).sha256);
    }
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    assert.deepEqual(api.store.get('skill', renamed.id, owner), renamed);
    for (const receipt of receipts) assert.deepEqual(api.store.get('skill-upgrade', receipt.id, owner), receipt);
    assert.deepEqual(api.store.list('plugin', owner), plugins);
    assert.deepEqual(api.store.list('permission', owner), permissions);
    assert(response.json().plugins.find((p: any) => p.id === 'perception').tools.includes('inspect_reference_frame'));
    const once = api.store.list('skill', owner);
    seedReferenceFrameSkills(api.store, owner);
    assert.deepEqual(api.store.list('skill', owner), once);
    api.store.remove('skill', originals[0].id, owner);
    seedReferenceFrameSkills(api.store, owner);
    assert.equal(api.store.get('skill', originals[0].id, owner), undefined);
  } finally { await api.app.close(); await rm(root, { recursive: true, force: true }); }
});
