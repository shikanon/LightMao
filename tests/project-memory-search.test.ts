import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import {
  PROJECT_MEMORY_RECALL_LIMIT,
  memoryMatchWindow,
  projectMemoryStartupOrder,
  rankProjectMemory,
  type ProjectMemorySearchNote,
} from '../apps/agent/project-memory-search.ts';

test('relevance benchmark preserves exact terms and finds old decisions after nine newer notebook entries', (t) => {
  const old = {
    id: 'core',
    path: 'architecture/cache.md',
    title: '首帧缓存 4.2',
    category: 'architecture',
    body: '使用 RenderCacheV2 预热渲染。',
    tags: ['WarmStart', 'RenderCacheV2'],
    links: [],
    updatedAt: '2026-11-01',
  };
  const notes: ProjectMemorySearchNote[] = [
    ...Array.from({ length: 9 }, (_, i) => ({
      id: 'routine-' + i,
      path: 'pitfalls/' + i + '.md',
      title: '排查记录 ' + i,
      body: '遇到首帧缓存，需要确认 RenderCacheV2 是否启用。旧版本为 4.20。',
      updatedAt: '2026-12-' + (11 + i),
      category: 'pitfalls',
      tags: [],
      links: [],
    })),
    old,
  ];
  const queries = [
    '首帧缓存',
    '缓存 首帧',
    'ＲＥＮＤＥＲＣＡＣＨＥＶ２ 首帧',
    'warmstart',
    '4.2',
    'architecture',
    '帧',
    'RenderCacheV2',
  ];
  const compare = (search: (q: string) => ProjectMemorySearchNote[]) => {
    const before = performance.now();
    const results = queries.map(search);
    return {
      hitAt8: results.filter((items) =>
        items.slice(0, PROJECT_MEMORY_RECALL_LIMIT).some((n) => n === old),
      ).length,
      empty: results.filter((items) => !items.length).length,
      ms: Number((performance.now() - before).toFixed(2)),
    };
  };
  const baseline = compare((q) =>
    notes
      .filter((n) => `${n.title}\n${n.body}`.toLowerCase().includes(q.toLowerCase()))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  );
  const ranked = compare((q) => rankProjectMemory(notes, q));
  t.diagnostic(JSON.stringify({ queries: queries.length, baseline, ranked }));
  assert.equal(baseline.hitAt8, 0);
  assert.equal(ranked.hitAt8, queries.length);
  assert.equal(ranked.empty, 0);
  assert.equal(rankProjectMemory(notes, '4.2')[0], old);
  const startup = projectMemoryStartupOrder(notes, '核对首帧缓存的版本和渲染');
  assert.equal(startup[0], old);
  assert.equal(new Set(startup.slice(0, 4).map((n) => n.category)).size, 2);
  const bytes = (rows: ProjectMemorySearchNote[], includeCategory: boolean) =>
    Buffer.byteLength(
      rows
        .slice(0, 4)
        .map(
          (n) =>
            '- ' +
            (includeCategory ? '[' + n.category + '] ' : '') +
            n.title +
            '（memory/' +
            n.path +
            '）\n',
        )
        .join(''),
    );
  t.diagnostic(
    JSON.stringify({
      latestStartupBytes: bytes(notes, false),
      relevantStartupBytes: bytes(startup, true),
    }),
  );
  assert.ok(bytes(startup, true) <= 640);
});

test('search tolerates filler, uses multilingual symptom tags, and ranks causes above broad shared symptoms', () => {
  const note = (id: string, title: string, tags: string[], category = '构建') =>
    ({ id, path: id + '.md', title, tags, category, body: title, links: [], updatedAt: '2026-12-12' });
  const hydration = note('ssr', 'SSR 水合报错', ['首屏渲染', 'hydration', '白屏']);
  const auth = note('auth', '登录鉴权失败', ['登录', '鉴权', '白屏']);
  const build = note('build', 'SSR 构建命令', ['SSR']);
  const notes = [hydration, auth, build, note('other', '音效回退', [], '声音')];
  assert.equal(rankProjectMemory(notes, '首屏渲染异常')[0], hydration);
  assert.ok(rankProjectMemory(notes, 'SSR 排查').includes(hydration));
  assert.equal(rankProjectMemory(notes, '登录白屏，鉴权失败')[0], auth);
  assert.ok(rankProjectMemory(notes, 'SSR 排查').includes(build));
  assert.deepEqual(new Set(projectMemoryStartupOrder(notes, 'SSR 排查').slice(0, 2)), new Set([build, hydration]));
  assert.deepEqual(rankProjectMemory(notes, '未注册的镍钛合金'), []);
  assert.deepEqual(rankProjectMemory([note('v', '4.20', [])], '4.2'), []);
});

test('literal error and version affinity beats generic titles', () => {
  const make = (id: string, title: string, body: string) =>
    ({ id, path: id + '.md', title, tags: [], category: 'decisions', body, links: [], updatedAt: '2026-12-12' });
  const wrong = make('a', '缓存版本', '缓存版本 4.20');
  const exact = make('b', '渲染', '修复后适配 4.2');
  assert.equal(rankProjectMemory([wrong, exact], '缓存版本 4.2')[0], exact);
  const longGoal = Array.from({ length: 80 }, (_, i) => 'word' + String.fromCharCode(97 + i % 26) + Math.floor(i / 26)).join(' ');
  assert.equal(rankProjectMemory([wrong, exact], longGoal + ' 4.2')[0], exact);
  const excerpt = memoryMatchWindow('缓存版本 4.20 ' + '背景信息'.repeat(80) + '真实版本 4.2', '缓存版本 4.2', 60);
  assert.match(excerpt.text, /真实版本 4\.2/u);
  assert.doesNotMatch(excerpt.text, /4\.20/u);
});
