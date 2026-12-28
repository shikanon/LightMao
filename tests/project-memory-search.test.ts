import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import {
  PROJECT_MEMORY_RECALL_LIMIT,
  memoryMatchWindow,
  projectMemoryStartup,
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
  const note = (id: string, title: string, tags: string[], category = '构建') => ({
    id,
    path: id + '.md',
    title,
    tags,
    category,
    body: title,
    links: [],
    updatedAt: '2026-12-12',
  });
  const hydration = note('ssr', 'SSR 水合报错', ['首屏渲染', 'hydration', '白屏']);
  const auth = note('auth', '登录鉴权失败', ['登录', '鉴权', '白屏']);
  const build = note('build', 'SSR 构建命令', ['SSR']);
  const notes = [hydration, auth, build, note('other', '音效回退', [], '声音')];
  assert.equal(rankProjectMemory(notes, '首屏渲染异常')[0], hydration);
  assert.ok(rankProjectMemory(notes, 'SSR 排查').includes(hydration));
  assert.equal(rankProjectMemory(notes, '登录白屏，鉴权失败')[0], auth);
  assert.ok(rankProjectMemory(notes, 'SSR 排查').includes(build));
  assert.deepEqual(
    new Set(projectMemoryStartupOrder(notes, 'SSR 排查').slice(0, 2)),
    new Set([build, hydration]),
  );
  assert.deepEqual(rankProjectMemory(notes, '未注册的镍钛合金'), []);
  assert.deepEqual(rankProjectMemory([note('v', '4.20', [])], '4.2'), []);
});

test('literal error and version affinity beats generic titles', () => {
  const make = (id: string, title: string, body: string) => ({
    id,
    path: id + '.md',
    title,
    tags: [],
    category: 'decisions',
    body,
    links: [],
    updatedAt: '2026-12-12',
  });
  const wrong = make('a', '缓存版本', '缓存版本 4.20');
  const exact = make('b', '渲染', '修复后适配 4.2');
  assert.equal(rankProjectMemory([wrong, exact], '缓存版本 4.2')[0], exact);
  const longGoal = Array.from(
    { length: 80 },
    (_, i) => 'word' + String.fromCharCode(97 + (i % 26)) + Math.floor(i / 26),
  ).join(' ');
  assert.equal(rankProjectMemory([wrong, exact], longGoal + ' 4.2')[0], exact);
  const excerpt = memoryMatchWindow(
    '缓存版本 4.20 ' + '背景信息'.repeat(80) + '真实版本 4.2',
    '缓存版本 4.2',
    60,
  );
  assert.match(excerpt.text, /真实版本 4\.2/u);
  assert.doesNotMatch(excerpt.text, /4\.20/u);
});

function example(id: string, body: string, updatedAt = '2026-06-01'): ProjectMemorySearchNote {
  return {
    id,
    body,
    path: id + '.md',
    updatedAt,
    title: '记录',
    category: '工程',
    tags: [],
    links: [],
  };
}

test('literal paths, tool names, error codes and versions precede even a strong lexical match', () => {
  const weak = example(
    'lexical',
    'browser_open_tab ENOENTX 4.20 E12345 src/config.tsx ' + '缓存 配置 '.repeat(30),
    '2026-12-01',
  );
  weak.title = '缓存配置';
  const precise = example('precise', 'browser_open ENOENT 4.2. E1234', '2023-01-01');
  const notes = [weak, precise];
  const context = (n: ProjectMemorySearchNote) =>
    n === precise
      ? { codePaths: ['src/config.ts', 'src/界面.ts'], use: 'verify' as const }
      : { verified: true };
  for (const key of [
    'browser_open',
    'ENOENT',
    '4.2',
    'E1234',
    './src/config.ts',
    'src\\config.ts',
    'src/界面.ts',
  ]) {
    assert.deepEqual(rankProjectMemory(notes, key, undefined, context), [precise], key);
    const query = '缓存配置 ' + key;
    assert.equal(rankProjectMemory(notes, query, undefined, context)[0], precise, key);
    assert.equal(projectMemoryStartup(notes, query, undefined, context).ordered[0], precise, key);
  }
  assert.equal(
    rankProjectMemory(notes, '检查src/config.ts中的缓存配置', undefined, context)[0],
    precise,
  );
  assert.deepEqual(rankProjectMemory(notes, 'browser_op'), []);
});

test('BM25 rewards rare terms and normalizes repeated words by document length', () => {
  const short = example('short', 'preheat cache');
  const verbose = example('long', 'preheat cache ' + 'noise '.repeat(120), '2026-09-01');
  const repeated = example('repeated', 'cache '.repeat(80));
  const corpus = [
    repeated,
    verbose,
    short,
    ...Array.from({ length: 10 }, (_, i) => example('n' + i, 'cache')),
  ];
  assert.equal(rankProjectMemory(corpus, 'preheat cache')[0], short);
  assert.equal(rankProjectMemory(corpus, 'cache preheat')[0], short);
  assert.equal(rankProjectMemory([verbose, short], 'preheat')[0], short);
  assert.deepEqual(rankProjectMemory(corpus, 'warming'), []);
  assert.deepEqual(rankProjectMemory(corpus, '未注册的镍钛合金'), []);
});

test('host trust, validation, applicable scope, withdrawal, feedback and time only rerank actual hits', () => {
  const recent = example('recent', '导出设置', '2026-12-01');
  const old = example('old', '导出设置', '2023-01-01');
  const unrelated = example('unrelated', '打包步骤', '2026-12-02');
  const notes = [recent, old, unrelated];
  const query = 'iOS 导出设置';
  assert.deepEqual(rankProjectMemory(notes, query), [recent, old]);
  for (const signal of [
    { verified: true },
    { memoryKind: 'fact' as const },
    { appliesWhen: 'iOS' },
  ]) {
    const context = (n: ProjectMemorySearchNote) => (n === recent ? {} : signal);
    assert.deepEqual(rankProjectMemory(notes, query, undefined, context), [old, recent]);
    assert.deepEqual(rankProjectMemory(notes, query, new Set([old.id]), context), [recent, old]);
    const startup = projectMemoryStartup(notes, query, undefined, context);
    assert.equal(startup.ordered[0], old);
    assert.equal(startup.matches.has(unrelated.id), false);
  }
  for (const signal of [
    { use: 'resolve' as const },
    { use: 'verify' as const, verified: true },
    { withdrawWhen: 'iOS' },
    { verified: false },
  ]) {
    assert.deepEqual(
      rankProjectMemory(notes, query, undefined, (n) => (n === recent ? signal : {})),
      [old, recent],
    );
  }
  assert.deepEqual(
    rankProjectMemory(notes, '', undefined, () => ({ verified: true })),
    [unrelated, recent, old],
  );
});
