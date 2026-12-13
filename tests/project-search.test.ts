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
