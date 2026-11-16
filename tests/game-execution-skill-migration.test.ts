import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../apps/api/server.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';
import type { Skill } from '../packages/shared/types.ts';

test('execution-cycle skill upgrade preserves customized content and disabled settings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-execution-skills-'));
  const api = await createApi({ dataDir: dir, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    for (const [slug, lead, sha, fixture] of [
      ['game-development-orchestration', '把“获得新信息”与“推进交付”分开：', '4a4c4eb2e72bd0f5b93677d92dc491d87aa36a2132e1a0ad237cb4bbe6909125',
        'game-development-orchestration-pre-motion-inbox.md'],
      ['game-implementation', '已有可玩基线时，不用持续新分页代替交付。', 'e9d50783a7cbf42c4ad95e99bcdafe9843b0a043444f19320627bbc77d3b6ff4',
        'game-implementation-pre-json-selection.md'],
    ]) {
      const stock = api.store.list<Skill>('skill', owner).find((skill) => skill.slug === slug)!;
      // Fixed historical snapshots keep later stock edits out of this migration.
      const snapshot = (await readFile(new URL('./fixtures/' + fixture, import.meta.url), 'utf8')).trimEnd();
      const previous = snapshot.split('\n').filter((line) =>
        !line.startsWith(lead) && !line.startsWith('用list_game_asset_slots({view:"coverage"') &&
        !line.startsWith('当前输入流程通过只证明') &&
        !line.startsWith('JS/TS写入回执中的moduleLinks') &&
        !line.startsWith('Godot独立模块交付前') && !line.startsWith('Godot事件接口取证') &&
        !line.startsWith('Godot实际生产事件取证') &&
        !line.startsWith('Godot状态返回交接取证')).join('\n');
      assert.equal(createHash('sha256').update(previous).digest('hex'), sha, 'migration binds exact prior stock bytes');
      api.store.put('skill', owner, { ...stock, content: previous, enabled: false, revision: 10 });
    }
    const custom = { ...gameDevelopmentSkills[0], id: 'custom', content: 'CUSTOM', revision: 12 };
    api.store.put('skill', owner, custom);
    api.store.remove('skill-upgrade', owner + ':game-execution-cycle-v1', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    const rows = api.store.list<Skill>('skill', owner);
    for (const slug of ['game-development-orchestration', 'game-implementation']) {
      const actual = rows.find((skill) => skill.slug === slug && skill.id !== 'custom')!;
      assert.equal(actual.content, gameDevelopmentSkills.find((skill) => skill.slug === slug)!.content);
      assert.equal(actual.enabled, false);
      assert.equal(actual.revision, 11);
    }
    assert.deepEqual(api.store.get('skill', 'custom', owner), custom);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.list('skill', owner), rows);
  } finally {
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
