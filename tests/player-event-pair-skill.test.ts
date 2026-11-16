import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../apps/api/server.ts';
import { createSkillReader } from '../apps/agent/skill-tools.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';
import { parseSkill, skillSummary } from '../packages/skills/format.ts';
import type { Skill } from '../packages/shared/types.ts';
import type { LocalSkills } from '../apps/agent/skills.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
test('event pair guidance upgrades only original player stock and is readable under its original allowance', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-player-event-pair-'));
  let api = await createApi({ dataDir: directory, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === 'game-player-testing')!;
    const prior = (await readFile(new URL('./fixtures/game-player-testing-pre-event-pair.md', import.meta.url), 'utf8')).trimEnd();
    assert.equal(sha(prior), '232d1db51d64470019ed3083aff89eeb6114dca75a56b3c6fec93f627d3d3061');
    assert.equal(prior.length, 4000);
    const old = { ...stock, content: prior, enabled: false, installed: false, category: '用户时序策略', revision: 63 };
    api.store.put('skill', owner, old);
    const untouched = [
      { ...old, id: randomUUID(), content: prior + '\n用户自己的修复策略' },
      { ...old, id: randomUUID(), slug: 'custom-player' },
      { ...old, id: randomUUID(), name: '用户自定义试玩' },
      { ...old, id: randomUUID(), format: 'markdown' as const },
    ];
    for (const v of untouched) api.store.put('skill', owner, v);
    const marker = owner + ':game-player-event-pair-v1';
    api.store.remove('skill-upgrade', marker, owner);
    const priorReceipts = api.store.list<any>('skill-upgrade', owner).filter(r => r.id !== marker);
    const permissions = api.store.list('permissions', owner), plugins = api.store.list('plugin', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    const current = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.equal(current.content, stock.content);
    assert.deepEqual(current, { ...old, content: stock.content, revision: 64, updatedAt: current.updatedAt });
    assert(current.content.length <= 4000);
    assert.equal(parseSkill(current.content).name, 'game-player-testing');
    assert.match(current.content, /eventPair:\{video:\{jobId,observationIndex\},audio:\{jobId,observationIndex\},audioClipId\}/);
    assert.match(current.content, /mappedDeltaRangeSeconds/);
    assert.match(current.content, /起点.*延迟.*同步/);
    assert.match(current.content, /mappingPages/);
    assert.match(current.content, /replayOf/);
    assert.equal(gameDevelopmentSkills.length, 8);
    const receipt = api.store.get<any>('skill-upgrade', marker, owner); assert(receipt);
    assert.deepEqual(receipt.changed, [{ id: current.id, before: sha(prior), after: sha(current.content), revision: 64 }]);
    for (const v of untouched) assert.deepEqual(api.store.get('skill', v.id, owner), v);
    for (const r of priorReceipts) assert.deepEqual(api.store.get('skill-upgrade', r.id, owner), r);
    await api.app.close(); api = await createApi({ dataDir: directory, demo: true });
    for (let i = 0; i < 2; i++) {
      assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
      assert.deepEqual(api.store.get('skill', stock.id, owner), current);
      assert.deepEqual(api.store.get('skill-upgrade', marker, owner), receipt);
      for (const v of untouched) assert.deepEqual(api.store.get('skill', v.id, owner), v);
      for (const r of priorReceipts) assert.deepEqual(api.store.get('skill-upgrade', r.id, owner), r);
    }
    assert.deepEqual(api.store.list('permissions', owner), permissions);
    assert.deepEqual(api.store.list('plugin', owner), plugins);
    assert.equal(api.store.list('usage', 'system').length, 0);
    const enabled = { ...current, enabled: true };
    const reader = createSkillReader([skillSummary(enabled)], {} as LocalSkills, owner, async () => enabled);
    const response = await reader.execute('read-current-event-guidance', { skillId: current.id, path: 'SKILL.md', limit: 4000 });
    const page = JSON.parse((response.content[0] as { text: string }).text);
    assert.equal(page.data.text, current.content); assert.equal(page.data.nextOffset, null);
    assert.equal(page.data.totalChars, current.content.length);
    assert.equal(page.version, skillSummary(enabled).sha256);
    assert.equal((response.details as { failed?: boolean }).failed, undefined);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});
