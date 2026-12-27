import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, parse, relative, sep, win32 } from 'node:path';
import test, { type TestContext } from 'node:test';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { resolveFileTarget, type ProjectFileOptions } from '../apps/agent/full-disk-files.ts';
import { fixtureLink } from './helpers/fixture-link.ts';

const native = { skip: !['darwin', 'win32'].includes(process.platform), timeout: 60000 };
const names = ['read_file', 'list_files', 'search_project', 'write_file', 'edit_file', 'delete_file'];

test('Windows full access gives the worker a local directory and slash-relative filename, even across drives', async () => {
  const project = 'C:\\work\\demo';
  const folder = 'D:\\app\\LightMao\\LightMao\\resources\\app';
  const file = win32.join(folder, 'package.json');
  const host = {
    paths: win32,
    homedir: () => 'C:\\Users\\Mao',
    realpath: async (path: string) => path,
    isDirectory: async (path: string) => path === folder,
  };
  const read = (path: string) => resolveFileTarget(project, 'read_file_page', path, host);
  const expected = {
    root: folder, absolute: file, path: 'package.json', tool: 'read_file', details: { externalFile: true },
  };
  assert.deepEqual(await read(file), expected);
  assert.deepEqual(await read(file.replaceAll('\\', '/')), expected);
  assert.deepEqual(await resolveFileTarget('D:\\work\\demo', 'read_file_json', file, host), expected);
  assert.deepEqual(await resolveFileTarget(project, 'search_project', folder, host), {
    ...expected, absolute: folder, path: '.', tool: 'search_project',
  });
  assert.deepEqual(await read('..\\other\\file.txt'), {
    ...expected, root: 'C:\\work\\other', absolute: 'C:\\work\\other\\file.txt', path: 'file.txt',
  });
  assert.deepEqual(await read('~\\notes.txt'), {
    ...expected, root: host.homedir(), absolute: 'C:\\Users\\Mao\\notes.txt', path: 'notes.txt',
  });
  for (const name of names) {
    assert.equal(await resolveFileTarget(project, name, 'src\\lib/util.ts', host), 'src/lib/util.ts');
    assert.equal(await resolveFileTarget(project, name, 'c:\\WORK\\demo\\src\\index.ts', host), 'src/index.ts');
  }
  assert.equal(await read('src\\..\\index.ts'), 'index.ts');
  assert.equal(await read('src/index.ts'), undefined);
  assert.equal(await resolveFileTarget(project, 'inspect_module_links', file, host), undefined);
  assert.deepEqual(await read('.lightmao\\MEMORY.md'), {
    root: win32.join(project, '.lightmao'), absolute: win32.join(project, '.lightmao', 'MEMORY.md'),
    path: 'MEMORY.md', tool: 'read_file', details: { projectContextFile: true, readOnly: true },
  });
  await assert.rejects(read('D:relative\\package.json'), { code: 'WINDOWS_DRIVE_RELATIVE', message: /完整路径/ });
  const alias = { ...host, realpath: async (path: string) => path === folder ? project : path };
  assert.equal(await resolveFileTarget(project, 'edit_file', file, alias), 'package.json');
});

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'lightmao-disk-')));
  const root = join(dir, 'project'), sibling = join(dir, 'other');
  const executor = new IsolatedExecutor(join(dir, 'runtime'));
  t.after(async () => {
    await executor.close();
    await rm(dir, { recursive: true, force: true });
  });
  await Promise.all([mkdir(root), mkdir(sibling)]);
  const auth: string[] = [], changes: string[] = [];
  const options: ProjectFileOptions = {
    fullDisk: true,
    authorizeExternal: async (path, name) => { auth.push(name + ' ' + path); },
  };
  function tools(access?: ProjectFileOptions) {
    const all = createProjectTools(root, names, executor, undefined, false, undefined, undefined, {
      authorize: async paths => {
        if (paths.includes('protected.txt')) throw Error('受保护路径');
        auth.push(...paths);
      },
      record: (_, change) => changes.push(...change.files.map(item => item.path)),
    }, undefined, access);
    return async (name: string, path: string, args: object = {}) => {
      const tool = all.find(item => item.name === name)!;
      const result = await tool.execute('call', { path, ...args });
      return { text: result.content.map(c => c.type === 'text' ? c.text : '').join(''), details: result.details };
    };
  }
  return { root, sibling, executor, auth, changes, tools, options, call: tools(options) };
}

test('full access resolves explicit paths but leaves ordinary paths and unrelated tools alone', async t => {
  const { root, sibling } = await fixture(t);
  const path = join(sibling, 'data.txt');
  const homePath = '~/' + relative(homedir(), path).split(sep).join('/');
  const expected = { root: sibling, absolute: path, path: 'data.txt',
    tool: 'read_file', details: { externalFile: true } };
  for (const input of [path, '../other/data.txt', homePath])
    assert.deepEqual(await resolveFileTarget(root, 'read_file_page', input), expected);
  assert.equal(await resolveFileTarget(root, 'inspect_module_links', path), undefined);
  assert.equal(await resolveFileTarget(root, 'read_file_page', 'src/data.txt'), undefined);
  assert.equal(await resolveFileTarget(root, 'edit_file', join(root, 'data.txt')), 'data.txt');
});

test('the read-only skill directory snapshot preserves large resources and rejects external links', native, async t => {
  const { sibling, executor, root } = await fixture(t);
  const folder = join(sibling, 'local-skill');
  await mkdir(join(folder, 'scripts'), { recursive: true });
  await mkdir(join(folder, 'assets'));
  await writeFile(join(folder, 'SKILL.md'), '---\nname: local-skill\ndescription: test\n---\n');
  await writeFile(join(folder, 'scripts', 'never-run.js'), 'throw Error("unexpected execution")');
  const resource = Buffer.alloc(1024 * 1024, 9);
  await writeFile(join(folder, 'assets', 'large.bin'), resource);
  const snapshot = () => executor.file<{files: {path: string; base64: string}[]}>(
    folder, false, 'snapshot_skill', {});
  const { files } = await snapshot();
  assert.equal(files.length, 3);
  assert.deepEqual(Buffer.from(files.find(f => f.path === 'assets/large.bin')!.base64, 'base64'), resource);
  await writeFile(join(root, 'private.txt'), 'unrelated');
  const alias = join(folder, 'assets', 'alias.txt');
  await link(join(root, 'private.txt'), alias);
  await assert.rejects(snapshot(), /硬链接/);
  await rm(alias);
  await fixtureLink(root, join(folder, 'assets', 'link'), true);
  await assert.rejects(snapshot(), /符号链接/);
});

test('Windows external paths support a drive listing, comma directories and project-relative backslashes',
  { skip: process.platform !== 'win32', timeout: 45000 }, async t => {
    const { root, sibling, executor, call, auth, tools } = await fixture(t);
    const drive = parse(sibling).root;
    await assert.rejects(executor.file(drive, false, 'list_files', { path: '.' }),
      { code: 'PROJECT_PATH_FORBIDDEN' });
    const listing = await call('list_files', drive);
    assert.equal(listing.details.externalFile, true, listing.text);
    assert.ok(auth.includes('list_files ' + drive));
    const folder = join(sibling, '团队, 资料');
    await mkdir(folder);
    const target = join(folder, '文档.txt');
    const write = await call('write_file', target, { content: 'external-data', createOnly: true });
    assert.equal(write.details.externalFile, true, write.text);
    assert.equal(await readFile(target, 'utf8'), 'external-data');
    assert.match((await call('read_file', target)).text, /external-data/);
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src', 'doc.txt'), 'local-data');
    const restricted = tools();
    assert.match((await restricted('read_file', 'src\\doc.txt')).text, /local-data/);
    assert.equal((await restricted('read_file', target)).details.failed, true);
  });

test('six file tools use isolated external roots, absolute search cursors and separate versions', native, async t => {
  const { root, sibling, call, auth, changes, executor } = await fixture(t);
  const path = join(sibling, 'nested', 'data.txt'), content = 'needle\n'.repeat(25) + 'last';
  await writeFile(join(root, 'data.txt'), 'unrelated');
  const writes = await executor.captureFileMutations(root, () =>
    call('write_file', '../other/nested/data.txt', { content, createOnly: true }));
  assert.deepEqual(writes.effects, []);
  assert.equal(writes.value.details.externalFile, true, writes.value.text);
  assert.equal(JSON.parse(writes.value.text).path, path);
  assert.equal(await readFile(path, 'utf8'), content);
  await writeFile(path, 'changed immediately after creation');
  assert.equal((await call('delete_file', path)).details.failed, true);
  await writeFile(path, content);
  assert.equal((await call('write_file', path, { content: 'replace', createOnly: true })).details.failed, true);
  const list = await call('list_files', '../other/nested');
  assert.equal(list.details.externalFile, true);
  assert.deepEqual(JSON.parse(list.text), [{ name: 'data.txt', type: 'file' }]);
  const page = await call('read_file', path, { offset: 1, limit: 5 });
  assert.equal(page.details.externalFile, true, page.text);
  assert.equal(page.details.inspection, undefined);
  assert.match(page.text, /\needle\n/);
  assert.equal(JSON.parse(page.text.split('\n')[0]).path, path);
  const search = await call('search_project', sibling, { query: 'needle' });
  assert.equal(search.details.externalFile, true, search.text);
  assert.equal(search.details.projectSearch, undefined);
  assert.equal(search.details.inspection, undefined);
  const found = JSON.parse(search.text);
  assert.equal(found.matches[0].path, path);
  assert.equal(found.next.path, path);
  const next = await call('search_project', sibling, { query: 'needle', cursor: found.next });
  assert.equal(next.details.failed, undefined, next.text);
  assert.equal(JSON.parse(next.text).scope.resumed, true);
  assert.equal((await call('search_project', join(sibling, 'nested'), { query: 'needle',
    cursor: { ...found.next, path: join(root, 'data.txt') } })).details.failed, true);
  const edit = { oldText: 'last', newText: 'changed' };
  assert.equal((await call('edit_file', path, edit)).details.failed, undefined);
  await writeFile(path, 'changed by another writer');
  assert.equal((await call('delete_file', path)).details.failed, true);
  await call('read_file', path);
  assert.equal((await call('delete_file', path)).details.failed, undefined);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.equal(await readFile(join(root, 'data.txt'), 'utf8'), 'unrelated');
  for (const name of names) assert.ok(auth.some(a => a.startsWith(name + ' ')), name);
  assert.deepEqual(changes, []);
});

test('explicit external hidden directories and JSON pages retain bounds without changing ordinary reads', native, async t => {
  const { root, sibling, call, tools } = await fixture(t);
  const dir = join(sibling, '.local-data'), path = join(dir, 'info.json');
  await mkdir(dir);
  const key = 'k'.repeat(375), value = '猫'.repeat(4800);
  const written = await call('write_file', '../other/.local-data/info.json', {
    content: JSON.stringify({ [key]: value }), createOnly: true,
  });
  assert.equal(written.details.externalFile, true);
  assert.equal(written.details.failed, undefined, written.text);
  await writeFile(join(root, 'info.json'), '{}');
  const regular = await tools({ fullDisk: false })('read_file', 'info.json');
  assert.equal(regular.details.inspection.path, 'info.json');
  assert.equal(regular.details.externalFile, undefined);
  const homePath = '~/' + relative(homedir(), path).split(sep).join('/');
  const args = { jsonPointer: '/' + key, limit: 4000 };
  const page = await call('read_file', homePath, args);
  assert.equal(page.details.failed, undefined, page.text);
  assert.equal(page.details.inspection, undefined);
  assert.ok(page.text.length <= 4800);
  const metadata = JSON.parse(page.text.split('\n')[0]);
  const next = await call('read_file', path, { ...args, valueOffset: metadata.jsonSelection.nextValueOffset });
  assert.equal(next.details.failed, undefined, next.text);
  assert.equal(JSON.parse(next.text.split('\n')[0]).offset, metadata.nextOffset);
  const extract = (text: string) => text.split('\n')[2];
  assert.equal(extract(page.text) + extract(next.text), JSON.stringify(value));
});

test('external access is opt-in and cannot bypass project hooks, symlink checks or revoked authorization', native, async t => {
  const { root, sibling, changes, call, auth, tools } = await fixture(t);
  const path = join(sibling, 'file.txt');
  await writeFile(path, 'external');
  for (const access of [undefined, { fullDisk: false }]) {
    const scoped = tools(access);
    assert.equal((await scoped('read_file', path)).details.failed, true);
    assert.equal((await scoped('write_file', '../other/file.txt', { content: 'bad' })).details.failed, true);
  }
  const alias = join(sibling, 'alias');
  await fixtureLink(root, alias, true);
  const outward = join(root, 'outward');
  await fixtureLink(sibling, outward, true);
  for (const file of ['outward/file.txt', join(outward, 'file.txt'), join(alias, 'outward', 'file.txt')]) {
    assert.equal((await call('read_file', file)).details.failed, true);
    assert.equal((await call('write_file', file, { content: 'bad' })).details.failed, true);
  }
  await writeFile(join(root, 'protected.txt'), 'original');
  for (const file of [join(root, 'protected.txt'), '../other/alias/protected.txt'])
    assert.match((await call('write_file', file, { content: 'bad' })).text, /受保护路径/);
  assert.equal(await readFile(join(root, 'protected.txt'), 'utf8'), 'original');
  assert.equal((await call('write_file', join(root, 'ordinary.txt'), { content: 'ok' })).details.failed, undefined);
  assert.deepEqual(auth, ['ordinary.txt']);
  assert.deepEqual(changes, ['ordinary.txt']);
  const link = join(sibling, 'link.txt');
  await fixtureLink(path, link);
  assert.equal((await call('delete_file', link)).details.failed, true);
  const revoked = tools({ fullDisk: true, authorizeExternal: async () => { throw Error('已撤销'); } });
  assert.match((await revoked('read_file', path)).text, /已撤销/);
  assert.match((await revoked('write_file', path, { content: 'bad' })).text, /已撤销/);
  assert.equal(await readFile(path, 'utf8'), 'external');
  let authorized = 0;
  const duringWrite = tools({ fullDisk: true, authorizeExternal: async () => {
    if (++authorized > 1) throw Error('写入前已撤销');
  } });
  assert.match((await duringWrite('write_file', path, { content: 'bad' })).text, /写入前已撤销/);
  assert.equal(await readFile(path, 'utf8'), 'external');
  const swapped = tools({ fullDisk: true, authorizeExternal: async () => {
    await rename(sibling, sibling + '-moved');
    await fixtureLink(root, sibling, true);
  } });
  assert.equal((await swapped('write_file', join(sibling, 'new.txt'), { content: 'bad' })).details.failed, true);
  await assert.rejects(readFile(join(root, 'new.txt')), { code: 'ENOENT' });
});

test('only an authorized design write creates the missing project context directory', native, async t => {
  const { root, tools, call, executor, changes } = await fixture(t);
  const dir = join(root, '.lightmao'), design = '.lightmao/DESIGN.md';
  assert.equal((await call('read_file', design)).details.failed, true);
  assert.equal((await call('write_file', '.lightmao/MEMORY.md', { content: 'bad' })).details.failed, true);
  const denied = tools({ fullDisk: true, authorizeExternal: async () => { throw Error('只读'); } });
  assert.match((await denied('write_file', design, { content: 'bad' })).text, /只读/);
  await assert.rejects(realpath(dir), { code: 'ENOENT' });
  const writes = await executor.captureFileMutations(root, () =>
    call('write_file', design, { content: 'first design', createOnly: true }));
  assert.equal(writes.value.details.projectContextFile, true, writes.value.text);
  assert.equal(writes.value.details.failed, undefined, writes.value.text);
  assert.deepEqual(writes.effects, []);
  assert.deepEqual(changes, []);
  assert.equal(await readFile(join(root, design), 'utf8'), 'first design');
});

test('project context files have no source evidence, allow design edits and keep the memory copy read-only', native, async t => {
  const { root, sibling, changes, call, tools } = await fixture(t);
  const folder = join(root, '.lightmao');
  await mkdir(folder);
  const design = '.lightmao/DESIGN.md', memory = '.lightmao/MEMORY.md';
  for (const path of [memory, design, '.lightmao/private.md']) await writeFile(join(root, path), 'start');
  assert.equal((await tools()('read_file', memory)).details.failed, true);
  assert.equal((await call('read_file', '.lightmao/private.md')).details.failed, true);
  const read = await call('read_file', memory);
  assert.equal(read.details.projectContextFile, true, read.text);
  assert.equal(read.details.readOnly, true);
  assert.equal(read.details.inspection, undefined);
  for (const name of ['write_file', 'edit_file', 'delete_file'])
    assert.equal((await call(name, join(root, memory), { content: 'bad' })).details.failed, true);
  assert.equal(await readFile(join(root, memory), 'utf8'), 'start');
  const edit = await call('edit_file', design, { oldText: 'start', newText: 'done' });
  assert.equal(edit.details.projectContextFile, true, edit.text);
  assert.equal(await readFile(join(root, design), 'utf8'), 'done');
  assert.equal((await call('delete_file', design)).details.failed, true);
  assert.deepEqual(changes, []);
  await rename(folder, join(sibling, 'moved'));
  await fixtureLink(join(sibling, 'moved'), folder, true);
  assert.equal((await call('read_file', memory)).details.failed, true);
});
