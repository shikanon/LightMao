import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { Skill } from '../packages/shared/types.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';
import { seedGameArtProductionSkill } from '../apps/api/game-art-skill-migration.ts';
import { createApi } from '../apps/api/server.ts';
import { skillSummary } from '../packages/skills/format.ts';

const stock = gameDevelopmentSkills.find((s) => s.slug === 'game-art-production')!;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const previous = [
  ['game-art-production-v1.md', 'bd74ce757507ae5697cffd8721320e1985aebdcd585697d33eb125b05877a277'],
  [
    'game-art-production-rendering-v1.md',
    'e70e875e6bf03960bb80d0945e6c288172bfaa148010a771ecd80e54200ca129',
  ],
  [
    'game-art-production-asset-v2.md',
    'ddda76c8ee50bb2875559da2d55962476b432fd66c40da9d595d7ee377751d48',
  ],
  [
    'game-art-production-asset-v3.md',
    'd503874b8365245e1106f8da2ba68e1cbe960d748de9dce669854e32dd3d8298',
  ],
  ['game-art-production-v4.md', '535e062f36be7a34f515742a56e27afc6141c1674c3557a055ee375b2f2ec012'],
  ['game-art-production-v5.md', 'f2e2c900b85dfac9d02e4dee65d8e8fdeca2c00d14e447c5c026d2717aec380f'],
  ['game-art-production-v6.md', '2c8a7a99876beadf6abffada90d3138256ae7db155349fd2944a79be2a76f38f'],
  ['game-art-production-v15.md', '39b12e14ccec9ce53bd74b00f0aaa9ec80573ba99434f21f91ed74b43c892170'],
  ['game-art-production-v17.md', 'fefd8e926f58267b9b6915663b057cdc4467fdd6c99f560a83cf69ed6c92cbf9'],
] as const;
const body = (filename: string) =>
  readFileSync(new URL('./fixtures/' + filename, import.meta.url), 'utf8');
const v17 = body('game-art-production-v17.md').split('\n');
const preMediaInbox = body('game-art-production-pre-reference-pixels.md').trimEnd()
  .split('\n').filter(line => !line.startsWith('跨会话先用list_references的savedStillFrames')).join('\n').replace(
  '音频按原jobId/SHA导入消费者路径再生成缺项。unknown不重提，同名不推用途。analyze_attachment读WAV，试玩验阶段及保真。',
  '音频用analyze_attachment读实际WAV，可传referenceAssetId对照授权WAV。读原jobId，以试玩音轨确认播放与阶段。',
);
const prePixels = preMediaInbox.split('\n').flatMap((line) => {
  if (line.startsWith('可看图时analyze_attachment')) return [];
  if (line.startsWith('触边用prepare_game_asset'))
    return [v17.find((value) => value.startsWith('遇到触边优先'))!];
  if (line.startsWith('抠图失败看matteDiagnostics'))
    return [v17.find((value) => value.startsWith('抠图失败先看matteDiagnostics'))!];
  if (line === '遮挡保持未知，不重复截取。') return ['密采仍遮挡就标未知，不重复截取不可见部位。'];
  return [line];
}).join('\n');
async function usingStore(action: (store: Store) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-art-skill-upgrade-')),
    store = new Store(join(dir, 'db.sqlite'));
  try {
    action(store);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('actual pre-pixel v18 stock upgrades despite its existing receipt and preserves custom/disabled bodies', async () =>
  usingStore((store) => {
    const owner = 'owner', before = 'd5cb808e22d3fdb088c02679c1f3798be7feb77305d0efcbc87796f4bf683b99';
    assert.equal(digest(prePixels), before, 'reconstructed body must match independently measured pre-change bytes');
    const old: Skill = { ...stock, id: randomUUID(), content: prePixels, enabled: false, revision: 18 };
    const custom = { ...old, id: randomUUID(), content: prePixels + '\nUser instructions' };
    const marker = { id: owner + ':game-art-production-v18', changed: ['original v18 receipt'] };
    store.put('skill', owner, old); store.put('skill', owner, custom); store.put('skill-upgrade', owner, marker);
    seedGameArtProductionSkill(store, owner);
    const current = store.get<Skill>('skill', old.id, owner)!;
    assert.equal(current.content, stock.content); assert.equal(current.enabled, false); assert.equal(current.revision, 19);
    assert.deepEqual(store.get('skill', custom.id, owner), custom);
    assert.deepEqual(store.get('skill-upgrade', marker.id, owner), marker);
    seedGameArtProductionSkill(store, owner);
    assert.deepEqual(store.get('skill', old.id, owner), current);
  }));

test('actual v19 stock gets media consumption guidance while its receipt and custom policies survive', async () =>
  usingStore(store => {
    const owner = 'owner';
    const previousBody = preMediaInbox;
    const before = '26a960b322ec0de80be2805e82d9ebdda154d6971a62e64df3ca3395fd93cd28';
    assert.equal(digest(previousBody), before);
    const old = { ...stock, id: randomUUID(), content: previousBody, revision: 19, enabled: false };
    const custom = { ...old, id: randomUUID(), content: previousBody + '\nMy audio policy' };
    const original = { id: owner + ':game-art-production-v19', changed: ['original receipt'] };
    store.put('skill', owner, old); store.put('skill', owner, custom);
    store.put('skill-upgrade', owner, original);
    seedGameArtProductionSkill(store, owner);
    const actual = store.get<Skill>('skill', old.id, owner)!;
    assert.equal(actual.content, stock.content);
    assert.equal(actual.revision, 20); assert.equal(actual.enabled, false);
    assert.deepEqual(store.get('skill', custom.id, owner), custom);
    assert.deepEqual(store.get('skill-upgrade', original.id, owner), original);
    assert.deepEqual(store.get<{ changed: unknown[] }>(
      'skill-upgrade', owner + ':game-art-production-v20', owner,
    )!.changed, [{ id: old.id, before, after: digest(stock.content), revision: 20 }]);
    seedGameArtProductionSkill(store, owner);
    assert.deepEqual(store.get('skill', old.id, owner), actual);
  }));

test('all actual published artist bodies upgrade once despite previous markers and keep identity, disabled state and other records', async (t) => {
  for (const [file, before] of previous)
    await t.test(file, async () =>
      usingStore((store) => {
        assert.equal(
          digest(body(file)),
          before,
          'fixture must be the independently identified historical body',
        );
        const owner = 'owner',
          id = randomUUID(),
          old: Skill = {
            ...stock,
            id,
            content: body(file),
            enabled: false,
            revision: 17,
            updatedAt: '2026-11-04T05:17:38.113Z',
          };
        const oldMarker = { id: owner + ':game-role-evidence-v1', at: 'old', changed: ['retain'] };
        store.put('skill', owner, old);
        store.put('skill-upgrade', owner, oldMarker);
        const previousMarker = { id: owner + ':game-art-production-v15', changed: ['preserve'] };
        store.put('skill-upgrade', owner, previousMarker);
        const immediateMarker = { id: owner + ':game-art-production-v17', changed: ['preserve v17'] };
        store.put('skill-upgrade', owner, immediateMarker);
        store.put('plugin', owner, { id: 'image-provider', enabled: false });
        store.put('permission', owner, { id: 'media', mode: 'deny' });
        store.put('skill', 'other', { ...old, id: 'foreign' });
        const plugins = store.list('plugin'),
          permissions = store.list('permission');
        seedGameArtProductionSkill(store, owner);
        const current = store.get<Skill>('skill', id, owner)!;
        assert.deepEqual(
          { ...current, content: old.content, revision: old.revision, updatedAt: old.updatedAt },
          old,
        );
        assert.equal(current.content, stock.content);
        assert.equal(current.revision, 18);
        assert.equal(current.enabled, false);
        assert.deepEqual(store.get('skill-upgrade', oldMarker.id, owner), oldMarker);
        assert.deepEqual(store.get('skill-upgrade', previousMarker.id, owner), previousMarker);
        assert.deepEqual(store.get('skill-upgrade', immediateMarker.id, owner), immediateMarker);
        assert.equal(store.get<Skill>('skill', 'foreign', 'other')?.content, old.content);
        assert.deepEqual(store.list('plugin'), plugins);
        assert.deepEqual(store.list('permission'), permissions);
        const receipt = store.get<{ changed: unknown[] }>(
          'skill-upgrade',
          owner + ':game-art-production-v20',
          owner,
        )!;
        assert.deepEqual(receipt.changed, [
          { id, before, after: digest(stock.content), revision: 18 },
        ]);
        const once = store.list('skill');
        seedGameArtProductionSkill(store, owner);
        assert.deepEqual(store.list('skill'), once);
      }),
    );
});

test('the independently hashed pre-static-guidance stock upgrades despite a v16 receipt', async () =>
  usingStore((store) => {
    const owner = 'owner';
    const oldBody = body('game-art-production-v17.md').split('\n')
      .filter((line) => !line.startsWith('静态角色用sprite_sheet、tiles、1×1；'))
      .join('\n');
    const before = '0375a48f932b9fb768f48dfd9bf1aae5d93fe9aa993f76930dd24edb5352e7d4';
    assert.equal(digest(oldBody), before, 'must match the actual pre-change stock bytes');
    const old: Skill = { ...stock, id: randomUUID(), content: oldBody, revision: 16, enabled: false };
    const marker = { id: owner + ':game-art-production-v16', changed: ['original receipt'] };
    store.put('skill', owner, old);
    store.put('skill-upgrade', owner, marker);
    seedGameArtProductionSkill(store, owner);
    const current = store.get<Skill>('skill', old.id, owner)!;
    assert.equal(current.content, stock.content);
    assert.equal(current.revision, 17);
    assert.equal(current.enabled, false);
    assert.deepEqual(store.get('skill-upgrade', marker.id, owner), marker);
    assert.deepEqual(store.get<{ changed: unknown[] }>(
      'skill-upgrade', owner + ':game-art-production-v20', owner,
    )?.changed, [{ id: old.id, before, after: digest(stock.content), revision: 17 }]);
    seedGameArtProductionSkill(store, owner);
    assert.deepEqual(store.get<Skill>('skill', old.id, owner), current);
  }));

test('custom bodies, changed identities, unrelated formats and deletions are preserved; current stock is not rewritten', async () =>
  usingStore((store) => {
    const owner = 'owner',
      old = body(previous[0][0]);
    for (const [id, fields] of [
      ['edited', { content: old + '\nMy custom production policy.' }],
      ['other-slug', { slug: 'my-game-art' }],
      ['renamed', { name: '我的美术' }],
      ['markdown', { format: 'markdown' }],
      ['already-current', { content: stock.content }],
    ] as const)
      store.put(
        'skill',
        owner,
        Object.assign({ ...stock, content: old, revision: 31, id }, fields),
      );
    const before = store.list('skill', owner);
    seedGameArtProductionSkill(store, owner);
    assert.deepEqual(store.list('skill', owner), before);
    assert.equal(
      store.get<{ changed: unknown[] }>('skill-upgrade', owner + ':game-art-production-v20', owner)
        ?.changed.length,
      0,
    );
    store.remove('skill', 'already-current', owner);
    seedGameArtProductionSkill(store, owner);
    assert.equal(store.get('skill', 'already-current', owner), undefined);
  }));

test('failure saving the stock-upgrade receipt rolls back the body and revision atomically', async () =>
  usingStore((store) => {
    const owner = 'owner',
      old: Skill = { ...stock, id: randomUUID(), content: body(previous[0][0]), revision: 8 };
    store.put('skill', owner, old);
    const put = store.put.bind(store);
    store.put = ((kind, actor, value) => {
      if (kind === 'skill-upgrade') throw Error('receipt unavailable');
      return put(kind, actor, value);
    }) as typeof store.put;
    assert.throws(() => seedGameArtProductionSkill(store, owner), /receipt unavailable/);
    assert.deepEqual(store.get('skill', old.id, owner), old);
    assert.equal(store.get('skill-upgrade', owner + ':game-art-production-v20', owner), undefined);
    store.put = put;
    seedGameArtProductionSkill(store, owner);
    assert.equal(store.get<Skill>('skill', old.id, owner)?.content, stock.content);
  }));

test('normal authenticated bootstrap upgrades the previous stock body and advertises the new resource version', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-art-skill-bootstrap-')),
    api = await createApi({ dataDir: dir, demo: true });
  try {
    const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json(),
      owner = login.user.id;
    const installed = api.store.list<Skill>('skill', owner).find((s) => s.slug === stock.slug)!;
    const previousStock = body('game-art-production-v15.md');
    assert.equal(digest(previousStock), '39b12e14ccec9ce53bd74b00f0aaa9ec80573ba99434f21f91ed74b43c892170');
    api.store.put('skill', owner, {
      ...installed,
      content: previousStock,
      revision: 23,
    });
    api.store.remove('skill-upgrade', owner + ':game-art-production-v20', owner);
    const oldMarker = { id: owner + ':game-art-production-v15', changed: ['preserve'] };
    api.store.put('skill-upgrade', owner, oldMarker);
    const response = await api.app.inject({
      method: 'GET',
      url: '/api/bootstrap',
      headers: { authorization: 'Bearer ' + login.token },
    });
    assert.equal(response.statusCode, 200, response.body);
    const current = api.store.get<Skill>('skill', installed.id, owner)!;
    assert.equal(current.content, stock.content);
    assert.equal(current.revision, 24);
    assert.ok(response.json().plugins.find((plugin: { id: string }) => plugin.id === 'perception').tools.includes('export_reference_foreground'));
    assert.deepEqual(api.store.get('skill-upgrade', oldMarker.id, owner), oldMarker);
    const metadata = response.json().skills.find((s: { id: string }) => s.id === installed.id);
    assert.equal(metadata.sha256, skillSummary(current).sha256);
    assert(!Object.hasOwn(metadata, 'content'));
    assert.equal(api.store.list('generation', owner).length, 0);
  } finally {
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
