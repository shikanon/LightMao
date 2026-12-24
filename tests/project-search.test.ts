import { fixtureLink } from './helpers/fixture-link.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, link, realpath } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { searchProject, createProjectTools } from '../apps/agent/sandbox.ts';
import {
  projectSearchLimits,
  matchesProjectGlob,
  type ProjectSearchResult,
} from '../apps/agent/project-search.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createApi } from '../apps/api/server.ts';

const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
async function fsFixture(
  fn: (
    root: string,
    write: (path: string, data: string | Buffer) => Promise<void>,
  ) => Promise<void>,
) {
  const parent = await mkdtemp(join(tmpdir(), 'lm-project-search-')),
    root = join(parent, 'project');
  await mkdir(root);
  const write = async (path: string, data: string | Buffer) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), data);
  };
  try {
    await fn(root, write);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}
test('literal current-source search preserves UTF16 offsets, original UTF8/BOM SHA and exact bounded snippets across subdirectories', () =>
  fsFixture(async (root, write) => {
    const text = '\uFEFF中文😀前言\nfunction drawBoss(){ return "needle.*("; }\n末尾';
    await write('src/render.js', text);
    await write('src/other.ts', 'No target');
    await write('elsewhere.js', 'needle.*(');
    const result = await searchProject(root, { query: 'needle.*(', path: 'src', glob: '*.js' });
    assert.equal(result.matches.length, 1);
    assert.equal(result.complete, true);
    assert.equal(result.truncated, false);
    const hit = result.matches[0];
    assert.equal(hit.path, 'src/render.js');
    assert.equal(hit.line, 2);
    assert.equal(hit.charOffset, text.indexOf('needle.*('));
    assert.equal(hit.totalChars, text.length);
    assert.equal(hit.fileSha256, sha(text));
    assert.equal(hit.snippet, text.slice(hit.snippetOffset, hit.snippetEnd));
    assert.equal(result.offsetEncoding, 'utf16-code-units');
    assert.deepEqual(await readFile(join(root, 'src/render.js'), 'utf8'), text);
    assert.equal(
      (await searchProject(root, { query: 'needle.*(', path: 'src', glob: '*.ts' })).matches.length,
      0,
    );
    assert(matchesProjectGlob('角色😀.gd', '角色?.gd'));
    assert(!matchesProjectGlob('render.ts', '*.js'));
  }));
test('policy excludes protected names/symlinks and exposes incomplete binary, invalid UTF8, hardlink and oversized text without reading outside', () =>
  fsFixture(async (root, write) => {
    const canary = 'PRIVATE_PASSWORD_OUTSIDE_CANARY';
    await write('ok.js', 'ordinary source');
    await write('.env', canary);
    await write('password.txt', canary);
    await write('secrets.json', canary);
    await write('credentials/config.js', canary);
    await write('binary.js', Buffer.from([65, 0, 66]));
    await write('encoding.js', Buffer.from([0xff, 0xfe, 65]));
    await write('huge.js', Buffer.alloc(projectSearchLimits.fileBytes + 1, 65));
    const outside = join(dirname(root), 'outside.js');
    await writeFile(outside, canary);
    await fixtureLink(outside, join(root, 'escape.js'));
    await fixtureLink(dirname(root), join(root, 'outside-dir'), true);
    await link(outside, join(root, 'hardlink.js'));
    const result = await searchProject(root, { query: canary });
    assert.equal(result.matches.length, 0);
    assert.equal(result.complete, false);
    assert.equal(result.truncated, true);
    for (const name of [
      'protected',
      'symlink',
      'binary',
      'invalid_utf8',
      'file_too_large',
      process.platform === 'win32' ? 'unreadable_or_changed' : 'non_regular',
    ])
      assert(result.skipped[name] > 0, name);
    assert(!JSON.stringify(result).includes(canary));
    for (const path of [
      '../outside.js',
      outside,
      'password.txt',
      '.env',
      'escape.js',
      'credentials/config.js',
      'bad\\path',
    ])
      await assert.rejects(searchProject(root, { query: 'x', path }));
    await assert.rejects(searchProject(root, { query: 'x', regex: true }));
    await assert.rejects(searchProject(root, { query: 'x', glob: '../*.js' }));
    assert.equal(await readFile(outside, 'utf8'), canary);
  }));
test('pagination is tied to query/path/glob/protocol and exact file SHA, with no omitted matches or claims about historical scope', () =>
  fsFixture(async (root, write) => {
    const text = Array.from(
      { length: 19 },
      (_, index) => 'x'.repeat(350) + 'needle-' + index + '\n',
    ).join('');
    await write('src/a.js', text);
    await write('src/b.js', 'last needle');
    const expected = [...text.matchAll(/needle/g)].map((match) => ['src/a.js', match.index]),
      seen: unknown[] = [];
    expected.push(['src/b.js', 5]);
    let result = await searchProject(root, { query: 'needle', path: 'src' }),
      first = result;
    for (let page = 0; page < 30; page++) {
      assert(Buffer.byteLength(JSON.stringify(result)) <= projectSearchLimits.outputBytes);
      seen.push(...result.matches.map((match) => [match.path, match.charOffset]));
      if (!result.next) break;
      assert.equal(result.complete, false);
      assert.equal(result.truncated, true);
      result = await searchProject(root, { query: 'needle', path: 'src', cursor: result.next });
      assert.equal(result.scope.resumed, true);
    }
    assert.deepEqual(seen, expected);
    assert.equal(result.complete, true);
    assert.match(result.coverage, /not whole-file/);
    assert(first.next);
    await assert.rejects(
      searchProject(root, { query: 'different', path: 'src', cursor: first.next! }),
      { code: 'SEARCH_CURSOR_STALE' },
    );
    await assert.rejects(
      searchProject(root, {
        query: 'needle',
        path: 'src',
        cursor: { ...first.next!, path: 'src/b.js', fileSha256: '0'.repeat(64) },
      }),
      { code: 'SEARCH_CURSOR_STALE' },
    );
    await write('src/a.js', text + 'changed');
    await assert.rejects(
      searchProject(root, { query: 'needle', path: 'src', cursor: first.next! }),
      { code: 'SEARCH_CURSOR_STALE' },
    );
  }));
test('fixed scan budgets are explicit partial scans with safe continuation, never complete no-match answers', () =>
  fsFixture(async (root, write) => {
    for (let i = 0; i < 210; i++)
      await write('many/file-' + String(i).padStart(3, '0') + '.js', 'ordinary');
    const fileLimited = await searchProject(root, { query: 'absent', path: 'many' });
    assert.equal(fileLimited.complete, false);
    assert.equal(fileLimited.stoppedBy, 'file_budget');
    assert(fileLimited.next);
    assert.equal(fileLimited.matches.length, 0);
    const remainder = await searchProject(root, {
      query: 'absent',
      path: 'many',
      cursor: fileLimited.next!,
    });
    assert.equal(remainder.complete, true);
    assert.equal(remainder.scope.resumed, true);
    for (let i = 0; i < 20; i++)
      await write('bytes/f-' + String(i).padStart(2, '0') + '.js', 'a'.repeat(127000));
    const byteLimited = await searchProject(root, { query: 'absent', path: 'bytes' });
    assert.equal(byteLimited.complete, false);
    assert.equal(byteLimited.stoppedBy, 'byte_budget');
    assert(byteLimited.scanned.bytes <= projectSearchLimits.scanBytes);
    for (let i = 0; i < 4100; i++) await write('entries/f-' + i + '.js', 'a');
    const entryLimited = await searchProject(root, { query: 'absent', path: 'entries' });
    assert.equal(entryLimited.complete, false);
    assert.equal(entryLimited.scope.enumerationComplete, false);
    assert.equal(entryLimited.next, null);
    assert(entryLimited.scanned.entries <= projectSearchLimits.entries);
  }));

test(
  'actual isolated worker tools keep the whole UTF8 result <=6KiB, expose only first real snippet inspection, honor authorization and cancel a real PID without mutation',
  { skip: process.platform !== 'darwin', timeout: 45000 },
  () =>
    fsFixture(async (root, write) => {
      const path = ['中'.repeat(45), '层'.repeat(45), '文'.repeat(45), 'render.js'].join('/');
      const source = Array.from(
        { length: 18 },
        (_, index) => '中文😀\\"'.repeat(45) + 'needle-' + index + '\n',
      ).join('');
      await write(path, source);
      const before = sha(await readFile(join(root, path)));
      const compiled = await build({
        entryPoints: [resolve('apps/agent/file-worker.ts')],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        target: 'node24',
        write: false,
        logLevel: 'silent',
      });
      const module = Buffer.from(compiled.outputFiles![0].contents),
        executor = new IsolatedExecutor(join(dirname(root), 'runtime'));
      await executor.ready();
      assert.equal(executor.status.available, true, executor.status.error);
      const bridge = {
        file: async (
          project: string,
          writable: boolean,
          operation: string,
          args: Record<string, unknown>,
          signal?: AbortSignal,
        ) => {
          assert.equal(writable, false);
          project = await realpath(project);
          const result = await executor.runJSON<any>(
            executor.executable,
            [],
            { root: project, writable: false, sensitive: false, outputBytes: 12000 },
            { root: project, operation, args },
            signal,
            { source: module, extension: 'cjs' },
          );
          if (!result.ok)
            throw Object.assign(Error(result.error), {
              code: result.code,
              statusCode: result.statusCode,
            });
          return result.value;
        },
      } as IsolatedExecutor;
      try {
        assert(
          !createProjectTools(root, ['read_file'], bridge).some(
            (tool) => tool.name === 'search_project',
          ),
        );
        const tools = createProjectTools(root, ['search_project', 'read_file'], bridge),
          tool = tools.find((tool) => tool.name === 'search_project')!;
        const response = await tool.execute('search', { query: 'needle', glob: '*.js' });
        assert(!(response.details as any).failed, JSON.stringify(response.content));
        assert(Buffer.byteLength(JSON.stringify(response)) <= 6 * 1024);
        const data = JSON.parse(
            response.content.find((part) => part.type === 'text')!.text,
          ) as ProjectSearchResult,
          first = data.matches[0];
        assert(first);
        assert.equal(first.fileSha256, before);
        assert.equal(first.totalChars, source.length);
        assert.equal(first.snippet, source.slice(first.snippetOffset, first.snippetEnd));
        assert(data.next);
        assert.equal(data.complete, false);
        assert(first.snippet.length <= 800);
        assert.equal((response.details as any).filePage, undefined);
        assert.deepEqual((response.details as any).inspection, {
          origin: 'project-file',
          path: first.path,
          fileSha256: first.fileSha256,
          offset: first.snippetOffset,
          end: first.snippetOffset + first.snippet.length,
          totalChars: first.totalChars,
        });
        const page = await tools
          .find((tool) => tool.name === 'read_file')!
          .execute('page', {
            path: first.path,
            offset: first.snippetOffset,
            limit: first.snippet.length,
          });
        assert(page.content.find((part) => part.type === 'text')!.text.includes(first.snippet));
        const empty = await tool.execute('empty', { query: 'absent', glob: '*.js' });
        assert.equal((empty.details as any).inspection, undefined);
        const controller = new AbortController(),
          spawn = executor.spawn.bind(executor);
        let pid: number | undefined;
        executor.spawn = async (...args: Parameters<IsolatedExecutor['spawn']>) => {
          const process = await spawn(...args);
          pid = process.child.pid;
          controller.abort(Error('ACTUAL_SEARCH_CANCELLED'));
          return process;
        };
        const cancelled = await tool.execute('cancel', { query: 'needle' }, controller.signal);
        assert.equal((cancelled.details as any).failed, true);
        assert.equal((cancelled.details as any).outcome, 'unknown');
        assert(pid);
        assert.notEqual(pid, process.pid);
        assert.throws(() => process.kill(pid!, 0), { code: 'ESRCH' });
        assert.equal(sha(await readFile(join(root, path))), before);
      } finally {
        await executor.close();
      }
    }),
);

test('HTTP bootstrap adds builtin workspace search once while preserving disabled/custom fields and explicit later removal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-search-upgrade-')),
    api = await createApi({ dataDir: dir, demo: true });
  try {
    const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json(),
      owner = login.user.id,
      headers = { authorization: 'Bearer ' + login.token };
    const id = owner + ':workspace',
      original = {
        ...api.store.get<any>('plugin', id, owner),
        tools: ['custom_reader', 'read_file', 'list_files'],
        installed: true,
        enabled: false,
        name: 'User workspace label',
        revision: 17,
        custom: { keep: 'USER_CONFIGURATION' },
      };
    api.store.put('permissions', owner, { id: owner, mode: 'custom', revision: 7 });
    api.store.put('plugin', owner, original);
    api.store.remove('plugin-upgrade', owner + ':workspace-search-v1', owner);
    const foreign = { ...original, id: 'bob:workspace', catalogId: 'workspace' };
    api.store.put('plugin', 'bob', foreign);
    const response = await api.app.inject({ url: '/api/bootstrap', headers });
    assert.equal(response.statusCode, 200, response.body);
    const stored = api.store.get<any>('plugin', id, owner);
    assert.deepEqual(stored, { ...original, tools: [...original.tools, 'search_project'] });
    assert.equal(
      response.json().plugins.find((plugin: any) => plugin.id === 'workspace').enabled,
      false,
    );
    assert.deepEqual(api.store.get('plugin', 'bob:workspace', 'bob'), foreign);
    assert(api.store.get('plugin-upgrade', owner + ':workspace-search-v1', owner));
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('plugin', id, owner), stored);
    const removed = { ...stored, tools: original.tools };
    api.store.put('plugin', owner, removed);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(
      api.store.get('plugin', id, owner),
      removed,
      'the marker prevents forcing a deleted tool back into the stored row',
    );
    api.store.remove('plugin', id, owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.equal(api.store.get('plugin', id, owner), undefined);
    assert.equal(api.store.list('usage', 'system').length, 0);
  } finally {
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('directory cursors survive projection, expose all 210 files and reject stale or swapped queries', () =>
  fsFixture(async (root, write) => {
    const { listDirectoryPage } = await import('../apps/agent/project-directory.ts');
    const { summarizeToolOutput } = await import('../apps/agent/tool-context.ts');
    const names = Array.from(
      { length: 210 },
      (_, i) => 'file-' + String(i).padStart(3, '0') + '.ts',
    );
    for (const name of names) await write('src/' + name, 'hello');
    const collected: string[] = [];
    let cursor: string | null = null;
    let first: string | undefined;
    do {
      const page = await listDirectoryPage(root, { path: 'src', cursor: cursor ?? undefined });
      assert(!Array.isArray(page));
      assert.equal(page.total, 210);
      const projected = JSON.parse(summarizeToolOutput('list_files', JSON.stringify(page), false));
      assert.deepEqual(projected, page);
      collected.push(...page.entries.map((row) => row.name));
      assert.equal(page.complete, !page.next);
      cursor = page.next;
      first ??= cursor ?? undefined;
    } while (cursor);
    assert.deepEqual(collected, names);
    assert(first);
    await assert.rejects(listDirectoryPage(root, { path: 'src', query: 'file', cursor: first }), {
      code: 'DIRECTORY_CURSOR_STALE',
    });
    await write('src/new.ts', 'new');
    await assert.rejects(listDirectoryPage(root, { path: 'src', cursor: first }), {
      code: 'DIRECTORY_CURSOR_STALE',
    });
    await write('src/local/QuickPlayer.ts', 'demo');
    await write('node_modules/QuickPlayer.ts', 'demo');
    await write('src/.hidden/QuickPlayer.ts', 'demo');
    await write('src/secrets.json', 'demo');
    const ranked = await listDirectoryPage(root, { query: 'qkply', glob: 'src/**/*.ts' });
    assert(!Array.isArray(ranked));
    assert.deepEqual(
      ranked.entries.map((row) => row.name),
      ['src/local/QuickPlayer.ts'],
    );
    await assert.rejects(listDirectoryPage(root, { glob: '../*' }));
  }));

test('broad preview and per-file count surface a rare match on page one, with independent cursors', () =>
  fsFixture(async (root, write) => {
    await write('src/a.js', 'key\n'.repeat(300));
    await write('src/nested/b.js', 'key\n');
    await write('src/nested/b.ts', 'key');
    const args = { query: 'key', glob: 'src/**/*.js' };
    const first = await searchProject(root, args);
    assert.deepEqual(first.alsoFoundIn, ['src/nested/b.js']);
    assert.equal(first.matches.length, 8);
    assert(first.next);
    await assert.rejects(searchProject(root, { ...args, mode: 'files', cursor: first.next }), {
      code: 'SEARCH_CURSOR_STALE',
    });
    const counts = await searchProject(root, { ...args, mode: 'count' });
    assert.deepEqual(
      counts.matches.map((m) => [m.path, m.count]),
      [
        ['src/a.js', 300],
        ['src/nested/b.js', 1],
      ],
    );
    assert.equal(counts.complete, true);
    const { projectSearchContext } = await import('../apps/agent/project-search-context.ts');
    const shown = JSON.parse(projectSearchContext(counts, 1580)!);
    assert.deepEqual(
      shown.matches.map((m: { count: number }) => m.count),
      [300, 1],
    );
    const pattern = await searchProject(root, { ...args, flags: 'i', mode: 'count' });
    assert.equal(pattern.matches[0].lowerBound, true);
    assert.equal(pattern.matches[1].count, 1);
    for (let i = 0; i < 12; i++) await write('more/f' + i + '.ts', 'key '.repeat(100));
    const files: string[] = [];
    let cursor;
    do {
      const page = await searchProject(root, { query: 'key', path: 'more', mode: 'count', cursor });
      assert(page.matches.every((m) => m.count === 100));
      files.push(...page.matches.map((m) => m.path));
      cursor = page.next ?? undefined;
    } while (cursor);
    assert.equal(files.length, 12);
    assert.equal(new Set(files).size, 12);
  }));

test('common source extensions, UTF-16 offsets in Rust regex, case, word, context and JS/TS navigation', () =>
  fsFixture(async (root, write) => {
    for (const ext of ['go', 'kt', 'swift', 'java', 'vue', 'sh'])
      await write('src/test.' + ext, 'target');
    assert.equal((await searchProject(root, { query: 'target' })).matches.length, 6);
    const path = 'demo.ts';
    const source =
      '\uFEFF中文🙂\r\nfunction task42() {}\r\nfunction main(){ TASK42(); task42(); task42_extra(); }\n// task42';
    await write(path, source);
    const hits = await searchProject(root, { path, query: 'task[0-9]+', flags: 'riw', context: 0 });
    assert.deepEqual(
      hits.matches.map((m) => [m.charOffset, m.line]),
      Array.from(source.matchAll(/\btask[0-9]+\b/gi), (m) => [
        m.index,
        source.slice(0, m.index).split('\n').length,
      ]),
    );
    assert(!hits.matches[0].snippet.includes('main'));
    const nearby = await searchProject(root, { path, query: 'main', context: 1 });
    assert(nearby.matches[0].snippet.startsWith('function task42'));
    assert(nearby.matches[0].snippet.endsWith('// task42'));
    assert.equal((await searchProject(root, { path, query: 'task[0-9]+' })).matches.length, 0);
    const symbols = await searchProject(root, { path, query: 'task42', mode: 'symbol' });
    assert.deepEqual(
      symbols.matches.map((m) => [m.role, m.caller]),
      [
        ['declaration', undefined],
        ['call', 'main'],
      ],
    );
    await assert.rejects(searchProject(root, { path, query: 'foo|', flags: 'r' }), {
      code: 'SEARCH_PATTERN_INVALID',
    });
    await assert.rejects(searchProject(root, { path, query: '(?=foo)', flags: 'r' }), {
      code: 'SEARCH_PATTERN_INVALID',
    });
    await assert.rejects(searchProject(root, { path, query: 'task', flags: 'rx' }));
    await write('other/x.png', 'unknown');
    const missing = await searchProject(root, { path: 'other', query: 'none' });
    assert.equal(missing.complete, false);
    assert.equal(missing.stoppedBy, 'unsupported_extension');
  }));

test('positioned windows round-trip a multi-block UTF-8 match and reject stale versions and split pairs', () =>
  fsFixture(async (root, write) => {
    const { readTextPage } = await import('../apps/agent/project-read.ts');
    const path = 'index.html',
      query = '页🙂界';
    const source =
      '\uFEFF\r\n' + 'x'.repeat(65536 - 7) + query + 'x'.repeat(1024 * 1024) + '\r\n' + query;
    await write(path, source);
    const found = await searchProject(root, { path, query });
    assert.equal(found.complete, true);
    assert.deepEqual(
      found.matches.map((m) => [m.charOffset, m.line]),
      [
        [source.indexOf(query), 2],
        [source.lastIndexOf(query), 3],
      ],
    );
    for (const m of found.matches) {
      const args = { path, offset: m.charOffset, fileSha256: m.fileSha256 };
      const page = await readTextPage(root, { ...args, limit: 4 });
      assert.equal(page.text, query);
      assert.equal(page.totalChars, source.length);
      assert.equal(page.sha256, sha(source));
      await assert.rejects(readTextPage(root, { ...args, offset: m.charOffset + 2 }), /字符中间/);
    }
    await assert.rejects(readTextPage(root, { path, offset: 0 }), /512 KiB/);
    await write(path, source + '!');
    await assert.rejects(
      readTextPage(root, { path, offset: 0, fileSha256: found.matches[0].fileSha256 }),
      { code: 'SEARCH_SOURCE_CHANGED' },
    );
    const partial = await searchProject(root, { path, query, flags: 'i' });
    assert.equal(partial.complete, false);
    assert.match(partial.guidance!, /无 flags/);
  }));

test('reused inventory rechecks directory membership, content and version even across same-size changes', () =>
  fsFixture(async (root, write) => {
    const { searchProjectContents } = await import('../apps/agent/project-search.ts');
    const { projectPath } = await import('../apps/agent/project-file-access.ts');
    const { projectPathPartBlocked } =
      await import('../apps/agent/missing-directory-observation.ts');
    const reuse: import('../apps/agent/project-search.ts').SearchReuse = {};
    const search = (query: string) =>
      searchProjectContents(
        root,
        { query },
        { path: (p) => projectPath(root, p), blocked: projectPathPartBlocked },
        undefined,
        reuse,
      );
    await write('src/a.js', 'AA');
    const a = await search('miss'),
      before = reuse.inventory;
    assert(before);
    await write('src/a.js', 'BB');
    assert.notEqual((await search('miss')).scanVersion, a.scanVersion);
    assert.equal((await search('BB')).matches.length, 1);
    assert.equal(reuse.inventory, before);
    await write('src/b.js', 'BB');
    assert.equal((await search('BB')).matches.length, 2);
    assert.notEqual(reuse.inventory, before);
  }));

test(
  'packaged read workers execute patterns, positions and syntax in the macOS sandbox',
  { skip: process.platform !== 'darwin', timeout: 45000 },
  () =>
    fsFixture(async (root, write) => {
      const executor = new IsolatedExecutor(join(dirname(root), 'workers'));
      try {
        await executor.ready();
        const path = 'src/test.ts';
        await write(path, '// 中文🙂\nfunction target(){}\nfunction launch(){ target(); }');
        const search = (args: Record<string, unknown>) =>
          executor.file<ProjectSearchResult>(root, false, 'search_project', { path, ...args });
        const r = await search({ query: 'TARGET', flags: 'iw' });
        assert.equal(r.matches.length, 2);
        const located = r.matches[1];
        const page = await executor.file<{ text: string }>(root, false, 'read_file_page', {
          path,
          fileSha256: located.fileSha256,
          offset: located.charOffset,
          limit: 6,
        });
        assert.equal(page.text, 'target');
        const symbols = await search({ query: 'target', mode: 'symbol' });
        assert.equal(symbols.matches[1].caller, 'launch');
        const files = await executor.file<{ entries: { name: string }[] }>(
          root,
          false,
          'list_files',
          { query: 'tst', glob: 'src/**/*.ts' },
        );
        assert.equal(files.entries[0].name, path);
        assert(
          Array.isArray(await executor.file(root, false, 'list_project_files', { path: 'src' })),
        );
      } finally {
        await executor.close();
      }
    }),
);

test(
  'native search uses pinned tools and preserves permission, location, cursor and cancellation contracts',
  { skip: process.platform !== 'darwin', timeout: 45000 },
  () =>
    fsFixture(async (root, write) => {
      const { nativeSearchPath } = await import('../apps/agent/native-search.ts');
      if (!nativeSearchPath() && !process.env.CI) return;
      assert(nativeSearchPath());
      const executor = new IsolatedExecutor(join(dirname(root), 'native-tools'));
      const commands: string[] = [];
      const spawn = executor.spawn.bind(executor);
      executor.spawn = async (...params: Parameters<IsolatedExecutor['spawn']>) => {
        commands.push(params[0].split('/').at(-1)!);
        return spawn(...params);
      };
      const search = (args: Record<string, unknown>) =>
        executor.file<ProjectSearchResult>(root, false, 'search_project', args);
      const list = (args: Record<string, unknown>) =>
        executor.file<{ entries: { name: string }[] }>(root, false, 'list_files', args);
      try {
        await executor.ready();
        commands.length = 0; // Exclude the sandbox readiness probe.
        const path = 'src/QuickPlayer.ts';
        const source =
          '\uFEFF// 中文🙂\r\nfunction play(a: string){}\nconst label="play(x)";\n// play(song)\n' +
          Array.from({ length: 15 }, (_, i) => 'play(\n  song' + i + '\n);').join('\n');
        await write(path, source);
        await write('src/other.ts', 'const text = "play(data)"');
        for (const p of [
          'credentials/QuickPlayer.ts',
          'node_modules/QuickPlayer.ts',
          '.git/QuickPlayer.ts',
          'src/Secrets.json',
          'src/password.txt',
        ])
          await write(p, 'private-canary');
        await writeFile(join(dirname(root), 'outside.ts'), 'private-canary');
        await fixtureLink(join(dirname(root), 'outside.ts'), join(root, 'escape.ts'));
        await link(join(dirname(root), 'outside.ts'), join(root, 'hardlink.ts'));
        const tools = createProjectTools(root, ['search_project', 'list_files'], executor);
        assert.equal(tools.length, 2);
        assert(
          JSON.stringify(tools.find((t) => t.name === 'search_project')!.parameters).includes(
            '"ast"',
          ),
        );
        assert.deepEqual(
          (await list({ query: 'qkply', glob: '**/*.ts' })).entries.map((e) => e.name),
          [path],
        );
        assert.deepEqual(
          (await list({ path: 'src', glob: '**/*' })).entries.map((e) => e.name),
          ['QuickPlayer.ts', 'other.ts'],
        );
        const miss = await search({ query: 'private-canary' });
        assert(!miss.matches.length);
        assert(miss.skipped.non_regular);
        assert(!miss.complete);
        for (const p of ['.git', '../', '/etc', 'credentials', 'escape.ts'])
          await assert.rejects(search({ path: p, query: 'canary' }));
        await assert.rejects(list({ path: '../', query: 'canary' }));
        const literal = await search({ query: 'play(', path });
        const old = await searchProject(root, { query: 'play(', path });
        assert.deepEqual(literal.matches, old.matches);
        assert.deepEqual(literal.next, old.next);
        const re = await search({ path, query: 'SONG[0-9]+', flags: 'riw', mode: 'count' });
        assert.equal(re.matches[0].count, 15);
        assert.equal(re.matches[0].charOffset, source.indexOf('song0'));
        const args = { mode: 'ast', glob: 'src/**/*.ts', query: 'play($VALUE)' };
        const first = await search(args);
        assert(first.next);
        assert.equal(first.matches.length, 8);
        const second = await search({ ...args, cursor: first.next });
        const ranges = [...first.matches, ...second.matches].map((m) =>
          source.slice(m.charOffset, m.charOffset + m.matchLength),
        );
        assert.deepEqual(
          ranges,
          Array.from({ length: 15 }, (_, i) => 'play(\n  song' + i + '\n)'),
        );
        assert.deepEqual(new Set(commands), new Set(['fd', 'lightmao-search']));
        await assert.rejects(search({ ...args, flags: 'i' }), { code: 'SEARCH_AST_INVALID' });
        await assert.rejects(search({ ...args, mode: 'content', cursor: first.next }), {
          code: 'SEARCH_CURSOR_STALE',
        });
        await write(path, source + '!');
        await assert.rejects(search({ ...args, cursor: first.next }), {
          code: 'SEARCH_CURSOR_STALE',
        });
        const aborted = new AbortController();
        aborted.abort();
        await assert.rejects(executor.file(root, false, 'search_project', args, aborted.signal), {
          name: 'AbortError',
        });
        assert.equal(await readFile(join(dirname(root), 'outside.ts'), 'utf8'), 'private-canary');
      } finally {
        await executor.close();
      }
    }),
);

test(
  'native syntax search supports distinct languages and nested matches across a page boundary',
  { skip: process.platform !== 'darwin', timeout: 45000 },
  () =>
    fsFixture(async (root, write) => {
      const { nativeSearchPath } = await import('../apps/agent/native-search.ts');
      if (!nativeSearchPath() && !process.env.CI) return;
      const ex = new IsolatedExecutor(join(dirname(root), 'ast'));
      try {
        await ex.ready();
        for (const [ext, src] of [
          ['py', '# send(x)\nsend(data)'],
          ['go', 'package p\nfunc run(){send(data)}'],
          ['js', '// send(arg)\nsend(data);'],
          ['rs', 'fn run(){ send(data); }'],
          ['java', 'class C{ void run(){send(data);} }'],
        ]) {
          const path = 'demo.' + ext;
          await write(path, src);
          const page = await ex.file<ProjectSearchResult>(root, false, 'search_project', {
            query: 'send($ARG)',
            mode: 'ast',
            path,
          });
          assert.equal(page.matches.length, 1, JSON.stringify({ ext, page }));
          assert.equal(page.matches[0].charOffset, src.indexOf('send(data)'));
        }
        const path = 'nested.ts';
        await write(path, 'wrap('.repeat(10) + 'x' + ')'.repeat(10));
        const query = { path, query: 'wrap($X)', mode: 'ast' };
        const first = await ex.file<ProjectSearchResult>(root, false, 'search_project', query);
        assert(first.next);
        const next = await ex.file<ProjectSearchResult>(root, false, 'search_project', {
          ...query,
          cursor: first.next,
        });
        assert.deepEqual(
          [...first.matches, ...next.matches].map((m) => m.charOffset),
          Array.from({ length: 10 }, (_, i) => 5 * i),
        );
      } finally {
        await ex.close();
      }
    }),
);
