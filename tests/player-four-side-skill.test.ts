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
test('four-side workflow upgrades exact stock only and fits the unchanged player skill page', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-player-four-side-'));
  let api = await createApi({ dataDir: directory, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === 'game-player-testing')!;
    const prior = (await readFile(new URL('./fixtures/game-player-testing-pre-four-side.md', import.meta.url), 'utf8')).trimEnd();
    assert.equal(prior.length, 3999);
    assert.equal(sha(prior), '7f7c4133f540e4f8f2e72ed7fbcbaf03afeb688b54048a9552f5f0f4af2e1419');
    const old = { ...stock, content: prior, enabled: false, installed: false, category: '用户事件策略', revision: 71 };
    api.store.put('skill', owner, old);
    const untouched = [
      { ...old, id: randomUUID(), content: prior + '\n用户事件对应规则' },
      { ...old, id: randomUUID(), slug: 'custom-player' },
      { ...old, id: randomUUID(), name: '用户自定义试玩' },
      { ...old, id: randomUUID(), format: 'markdown' as const },
    ];
    for (const s of untouched) api.store.put('skill', owner, s);
    const marker = owner + ':game-player-four-side-v1';
    api.store.remove('skill-upgrade', marker, owner);
    const priorReceipts = api.store.list<any>('skill-upgrade', owner).filter(r => r.id !== marker);
    const permissions = api.store.list('permissions', owner), plugins = api.store.list('plugin', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    const current = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.match(current.content, /eventEvidence/);
    assert.match(current.content, /actualObservationIndex,referenceObservationIndex/);
    assert.match(current.content, /expectedRecipeSha256/);
    assert.match(current.content, /四侧.*原描述/);
    assert.match(current.content, /独立时钟.*不能直接相减/);
    assert.match(current.content, /起点.*延迟.*同步/);
    assert.match(current.content, /mappingPages/);
    assert.match(current.content, /unknown\/省略不代表未提交/);
    assert.match(current.content, /frameOrderCoverage/);
    assert.match(current.content, /sampled-visible-phases-only/);
    assert(current.content.length <= 4000);
    assert.equal(parseSkill(current.content).name, 'game-player-testing');
    assert.equal(gameDevelopmentSkills.length, 8);
    assert.deepEqual(current, { ...old, content: stock.content, revision: 72, updatedAt: current.updatedAt });
    const receipt = api.store.get<any>('skill-upgrade', marker, owner);
    assert.deepEqual(receipt.changed, [{ id: stock.id, before: sha(prior), after: sha(current.content), revision: 72 }]);
    const unchanged = () => {
      for (const s of untouched) assert.deepEqual(api.store.get('skill', s.id, owner), s);
      for (const r of priorReceipts) assert.deepEqual(api.store.get('skill-upgrade', r.id, owner), r);
      assert.deepEqual(api.store.list('permissions', owner), permissions);
      assert.deepEqual(api.store.list('plugin', owner), plugins);
      assert.equal(api.store.list('usage', 'system').length, 0);
    };
    unchanged();
    await api.app.close(); api = await createApi({ dataDir: directory, demo: true });
    for (let i = 0; i < 2; i++) {
      assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
      assert.deepEqual(api.store.get('skill', stock.id, owner), current);
      assert.deepEqual(api.store.get('skill-upgrade', marker, owner), receipt);
      unchanged();
    }
    const enabled = { ...current, enabled: true };
    const reader = createSkillReader([skillSummary(enabled)], {} as LocalSkills, owner, async () => enabled);
    const response = await reader.execute('read-four-side-guidance', { skillId: current.id, path: 'SKILL.md', limit: 4000 });
    const page = JSON.parse((response.content[0] as { text: string }).text);
    assert.equal(page.data.text, current.content); assert.equal(page.data.nextOffset, null);
    assert.equal(page.data.totalChars, current.content.length);
    assert.equal(page.version, skillSummary(enabled).sha256);
    assert.equal((response.details as { failed?: boolean }).failed, undefined);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});
