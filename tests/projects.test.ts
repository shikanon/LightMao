import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile, readFile, lstat, rename, rm, realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createMockApi } from '../scripts/mock-model.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { Store } from '../packages/shared/store.ts';
import { useProjectFiles } from './helpers/project-file-fixture.ts';
import type {
  Project,
  ProjectDirectoryGrant,
  Run,
  RunEvent,
  Session,
  Schedule,
} from '../packages/shared/types.ts';

test('native project actions reject another window, subframe, origin and arbitrary renderer paths before opening a picker', async () => {
  const require = createRequire(import.meta.url);
  const { registerDesktopActions } = require('../apps/desktop/actions.cjs');
  const handlers = new Map<
    string,
    (event: unknown, input: unknown) => Promise<{ status: number }>
  >();
  const frame = { url: 'http://127.0.0.1:9000/' },
    contents = { mainFrame: frame };
  let dialogs = 0;
  registerDesktopActions({
    ipcMain: {
      handle: (name: string, fn: (event: unknown, input: unknown) => Promise<{ status: number }>) =>
        handlers.set(name, fn),
    },
    win: { webContents: contents },
    dialog: {
      showOpenDialog: () => {
        dialogs++;
      },
    },
    shell: {},
    origin: 'http://127.0.0.1:9000',
    agentBase: 'http://127.0.0.1:9001',
    dataDir: '/not-used',
  });
  for (const handler of handlers.values()) {
    await assert.rejects(() => handler({ sender: {}, senderFrame: frame }, {}), /Untrusted/);
    await assert.rejects(
      () => handler({ sender: contents, senderFrame: { url: frame.url } }, {}),
      /Untrusted/,
    );
    frame.url = 'https://untrusted.example/';
    await assert.rejects(() => handler({ sender: contents, senderFrame: frame }, {}), /Untrusted/);
    frame.url = 'http://127.0.0.1:9000/';
  }
  const result = await handlers.get('lightmao:select-project-directory')!(
    { sender: contents, senderFrame: frame },
    { token: 'a'.repeat(32), access: 'write', directory: '/etc' },
  );
  assert.equal(result.status, 400);
  assert.equal(dialogs, 0);
  const executable = await handlers.get('lightmao:open-project-document')!(
    { sender: contents, senderFrame: frame },
    { token: 'a'.repeat(32), projectId: '00000000-0000-4000-8000-000000000000', path: 'script.py' },
  );
  assert.equal(executable.status, 400);
  if (process.platform === 'win32') {
    const preview = handlers.get('lightmao:preview-markdown')!;
    for (const path of ['../a.md', 'docs/a.md', 'C:\\a.md', 'a.txt:b.md', 'nul.md', 'script.js']) {
      const response = await preview(
        { sender: contents, senderFrame: frame },
        { token: 'a'.repeat(32), projectId: '00000000-0000-4000-8000-000000000000', path },
      );
      assert.equal(response.status, 400, path);
    }
  }
});

test('legacy projects keep their original path during authorization, migration and metadata edits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-root-binding-'));
  const dataDir = join(root, 'runtime');
  const store = new Store(join(dataDir, 'local.sqlite'));
  const service = new ProjectService(store, dataDir);
  const owner = 'owner';
  try {
    const managed = await service.create(owner, { name: 'Managed', description: '', engine: '通用' });
    const other = await service.create(owner, { name: 'Other', description: '', engine: '通用' });
    const legacy = { ...managed, rootIdentity: undefined };
    store.put('project', owner, legacy);
    if (process.platform !== 'win32') {
      await rename(managed.root, managed.root + '-original');
      await symlink(other.root, managed.root, 'dir');
      await assert.rejects(service.requireAccess(managed.id, owner), { code: 'PROJECT_DIRECTORY_CHANGED' });
      assert.equal(service.get(managed.id, owner).root, managed.root);
      assert.equal(service.get(managed.id, owner).rootIdentity, undefined);
      await rm(managed.root);
      await rename(managed.root + '-original', managed.root);
    }
    const migrated = await service.requireAccess(managed.id, owner);
    assert.deepEqual(migrated.rootIdentity, managed.rootIdentity);
    const tampered = { name: 'New', root: other.root, rootIdentity: other.rootIdentity };
    assert.throws(() => service.patch(owner, managed.id, tampered), {
      code: 'PROJECT_DIRECTORY_FIXED',
    });
    const checkout = { ...migrated, root: other.root, rootIdentity: other.rootIdentity };
    service.withWorktree(owner, checkout, () => service.patch(owner, managed.id, { name: 'Edited' }));
    assert.equal(service.get(managed.id, owner).root, managed.root);
    assert.deepEqual(service.get(managed.id, owner).rootIdentity, managed.rootIdentity);

    const external = join(root, 'existing');
    await mkdir(external);
    const initial = await service.grant(owner, external, 'read');
    const imported = await service.connect(owner, initial.grantId, {});
    store.put('project', owner, { ...imported, rootIdentity: undefined });
    await assert.rejects(service.requireAccess(imported.id, owner), { code: 'PROJECT_AUTH_REQUIRED' });
    await assert.rejects(service.grant(owner, other.root, 'write', imported.id), {
      code: 'PROJECT_DIRECTORY_CHANGED',
    });
    const authorization = await service.grant(owner, external, 'write', imported.id);
    const restored = await service.connect(owner, authorization.grantId, {}, imported.id);
    assert.equal(restored.root, imported.root);
    assert.deepEqual(restored.rootIdentity, imported.rootIdentity);
    assert.equal(restored.access, 'write');
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('archiving or disconnecting releases a directory without transferring the old project to its replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-reuse-'));
  const dataDir = join(root, 'runtime');
  const store = new Store(join(dataDir, 'local.sqlite'));
  const service = new ProjectService(store, dataDir);
  const owner = 'owner';
  const overlap = { code: 'PROJECT_DIRECTORY_OVERLAP', statusCode: 409 };
  const folder = join(await realpath(root), 'shared');
  const child = join(folder, 'child');
  const create = (grant: ProjectDirectoryGrant) =>
    service.create(owner, { name: '同名项目', description: '', engine: '通用', grantId: grant.grantId });
  const prepare = () => service.grant(owner, folder, 'write', undefined, true);
  try {
    const original = await create(await prepare());
    await mkdir(child);
    await writeFile(join(folder, 'README.md'), '用户原有的文件');
    const archived = service.patch(owner, original.id, { status: 'archived' });
    const nextGrant = await prepare();
    const replacement = await create(nextGrant);
    assert.notEqual(replacement.id, original.id);
    assert.equal(replacement.root, original.root);
    assert.deepEqual(service.get(original.id, owner), archived);
    assert.equal((await create(nextGrant)).id, replacement.id);
    assert.throws(() => service.patch(owner, original.id, { status: 'active' }), overlap);
    assert.deepEqual(service.get(original.id, owner), archived);
    await assert.rejects(service.requireAccess(original.id, owner), { code: 'PROJECT_ARCHIVED' });
    await assert.rejects(service.grant('other', folder, 'write'), overlap);
    await assert.rejects(service.grant(owner, child, 'read'), overlap);

    const reconnect = await service.grant(owner, folder, 'write', replacement.id);
    service.patch(owner, replacement.id, { access: 'revoked' });
    const pending = await prepare();
    const imported = await service.connect(owner, (await service.grant(owner, folder, 'read')).grantId, {});
    assert.equal(imported.access, 'read');
    await assert.rejects(service.connect(owner, reconnect.grantId, {}, replacement.id), overlap);
    await assert.rejects(create(pending), overlap);
    await assert.rejects(service.requireAccess(replacement.id, owner), { code: 'PROJECT_AUTH_REQUIRED' });

    service.patch(owner, imported.id, { status: 'archived' });
    const nested = await service.connect(owner, (await service.grant(owner, child, 'write')).grantId, {});
    assert.throws(() => service.patch(owner, original.id, { status: 'active' }), overlap);
    await assert.rejects(prepare(), overlap);
    service.patch(owner, nested.id, { status: 'archived' });
    service.patch(owner, original.id, { status: 'active' });
    assert.throws(() => service.patch(owner, nested.id, { status: 'active' }), overlap);
    assert.equal((await service.requireAccess(original.id, owner)).root, folder);
    assert.equal(await readFile(join(folder, 'README.md'), 'utf8'), '用户原有的文件');
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('native directory grants enforce owner, read-only tools, idempotent import, revocation, archive and durable reconnection', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-projects-'));
  await useProjectFiles(t, root);
  const dataDir = join(root, 'runtime'),
    folder = join(root, 'games', 'Forest');
  await mkdir(folder, { recursive: true });
  await mkdir(join(folder, 'scripts'));
  await writeFile(join(folder, 'project.godot'), 'config_version=5\n');
  await writeFile(join(folder, 'scripts', 'player.gd'), 'extends Node\n');
  await writeFile(join(folder, 'README.md'), '# Existing game\n');
  const canonicalFolder = await realpath(folder);
  const api = await createMockApi({ dataDir, demo: true, permissionMode: 'custom' });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const apiBase = `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`;
  let local = await createLocalAgent({ dataDir, apiUrl: apiBase, tickMs: 3600000 });
  const first = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json<{ token: string; user: { id: string } }>();
  const other = (
    await api.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        name: 'Other',
        email: 'other-project@example.test',
        password: 'project-fixture-password',
      },
    })
  ).json<{ token: string; user: { id: string } }>();
  const key = (await readFile(join(dataDir, 'desktop-control.key'))).toString('hex');
  const call = (
    url: string,
    payload?: unknown,
    method?: 'POST' | 'PATCH' | 'GET',
    token = first.token,
    native = false,
  ) =>
    local.app.inject({
      method: method || (payload === undefined ? 'GET' : 'POST'),
      url,
      payload: payload === undefined ? undefined : JSON.stringify(payload),
      headers: {
        Authorization: `Bearer ${token}`,
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(native ? { 'X-Lightmao-Desktop-Key': key } : {}),
      },
    });
  const grant = async (access: 'read' | 'write', projectId?: string, directory = folder) => {
    const response = await call(
      '/local/project-grants',
      { directory, access, projectId },
      'POST',
      first.token,
      true,
    );
    assert.equal(response.statusCode, 200, response.body);
    return response.json<ProjectDirectoryGrant>();
  };
  const settle = async (id: string) => {
    for (let i = 0; i < 150; i++) {
      const run = local.store.get<Run>('run', id, first.user.id)!;
      if (run.status !== 'running') return run;
      await delay(20);
    }
    throw new Error('Run did not settle');
  };
  try {
    await call('/local/bootstrap');
    const keyFile = await lstat(join(dataDir, 'desktop-control.key'));
    assert(keyFile.isFile());
    assert.equal(keyFile.size, 32);
    assert.equal(keyFile.nlink, 1);
    // Windows reports writable files as 0666 regardless of their ACL.
    if (process.platform !== 'win32') assert.equal(keyFile.mode & 0o777, 0o600);
    const wrongKey = await local.app.inject({
      method: 'POST',
      url: '/local/project-grants',
      headers: { authorization: 'Bearer ' + first.token, 'X-Lightmao-Desktop-Key': '0'.repeat(64) },
      payload: { directory: folder, access: 'write' },
    });
    assert.equal(wrongKey.statusCode, 403);
    assert.equal(
      (await call('/local/project-grants', { directory: folder, access: 'write' })).statusCode,
      403,
    );
    const selected = await grant('read');
    // Creation may consume only a native write grant, never a raw renderer path.
    const create = (input: object) => call('/local/projects', { name: 'New', ...input });
    assert.equal((await create({ directory: folder })).statusCode, 400);
    assert.equal((await create({ grantId: selected.grantId })).statusCode, 403);
    const managed = (await create({})).json<Project>();
    assert.equal(managed.root, join(await realpath(dataDir), 'workspaces', first.user.id, managed.id));
    const custom = join(await realpath(root), 'Custom folder');
    const prepare = (directory: string) => call('/local/project-grants',
      { directory, access: 'write', prepareDirectory: true }, 'POST', first.token, true);
    assert.equal((await prepare(join(managed.root, 'nested'))).statusCode, 400);
    const prepared = await prepare(custom);
    assert.equal(prepared.statusCode, 200, prepared.body);
    const { grantId } = prepared.json<ProjectDirectoryGrant>();
    await writeFile(join(custom, 'README.md'), 'keep');
    const created = (await create({ grantId, engine: 'Godot' })).json<Project>();
    assert.equal(created.source, 'created');
    assert.equal(created.engine, 'Godot');
    assert.equal(created.access, 'write');
    assert.equal(created.root, custom);
    assert.equal((await create({ grantId, engine: 'Godot' })).json<Project>().id, created.id);
    assert.equal(await readFile(join(custom, 'README.md'), 'utf8'), 'keep');
    assert.equal((await prepare(join(custom, 'nested'))).statusCode, 409);
    await assert.rejects(lstat(join(custom, 'nested')), { code: 'ENOENT' });
    assert.equal(selected.engine, 'Godot');
    assert.equal(selected.access, 'read');
    assert(!JSON.stringify(local.store.list('project-grant')).includes(selected.grantId));
    assert.equal(
      (
        await call(
          '/local/projects/import',
          { name: 'Unauthorized', grantId: selected.grantId },
          'POST',
          other.token,
        )
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await call('/local/projects/import', {
          name: 'Raw path',
          root: folder,
          grantId: selected.grantId,
        })
      ).statusCode,
      400,
    );
    const imports = await Promise.all(
      [1, 2].map(() =>
        call('/local/projects/import', { name: 'Imported Forest', grantId: selected.grantId }),
      ),
    );
    assert(imports.every((r) => r.statusCode === 200));
    const project = imports[0].json<Project>();
    assert.equal(imports[1].json<Project>().id, project.id);
    assert.equal(project.root, canonicalFolder);
    assert.equal(project.source, 'imported');
    assert.equal(project.access, 'read');
    const expired = await grant('read', project.id);
    const expiredId = createHash('sha256').update(expired.grantId).digest('hex');
    const expiredRecord = local.store.get<{ id: string; expiresAt: string }>(
      'project-grant',
      expiredId,
      first.user.id,
    )!;
    local.store.put('project-grant', first.user.id, {
      ...expiredRecord,
      expiresAt: new Date(0).toISOString(),
    });
    assert.equal(
      (await call(`/local/projects/${project.id}/connect`, { grantId: expired.grantId }))
        .statusCode,
      409,
    );
    assert.equal(
      (
        await call(
          '/local/project-grants',
          { directory: folder, access: 'read' },
          'POST',
          other.token,
          true,
        )
      ).statusCode,
      409,
    );
    assert.equal(await readFile(join(folder, 'README.md'), 'utf8'), '# Existing game\n');
    assert.equal(
      (await call(`/local/projects/${project.id}`, { access: 'write' }, 'PATCH')).statusCode,
      400,
    );
    assert.equal(
      (await call(`/local/projects/${project.id}/files`, undefined, 'GET', other.token)).statusCode,
      404,
    );
    const listing = await call(`/local/projects/${project.id}/files?path=scripts`);
    assert.equal(listing.statusCode, 200, listing.body);
    assert.equal(listing.json<{ name: string }[]>()[0].name, 'player.gd');
    assert.equal((await call(`/local/projects/${project.id}/native-target`, {})).statusCode, 403);
    const target = await call(
      `/local/projects/${project.id}/native-target`,
      { path: 'scripts/player.gd' },
      'POST',
      first.token,
      true,
    );
    assert.equal(target.json<{ path: string }>().path, join(canonicalFolder, 'scripts/player.gd'));
    const overlap = await call(
      '/local/project-grants',
      { directory: join(folder, 'scripts'), access: 'read' },
      'POST',
      first.token,
      true,
    );
    assert.equal(overlap.statusCode, 409);
    await api.app.inject({
      method: 'PATCH',
      url: '/api/plugins/writer',
      headers: { Authorization: `Bearer ${first.token}` },
      payload: { installed: true, enabled: true },
    });
    const session = (await call('/local/sessions', { projectId: project.id })).json<Session>();
    const run = (
      await call(`/local/sessions/${session.id}/runs`, {
        prompt: 'Inspect imported game',
        mode: 'ark',
      })
    ).json<Run>();
    assert.equal((await settle(run.id)).status, 'completed');
    const context = local.store
      .list<RunEvent>('event', first.user.id)
      .find((e) => e.runId === run.id && e.type === 'context.loaded')!;
    assert(
      !(context.data.tools as string[]).includes('write_file'),
      'read-only import must remove the write tool even when the plugin is enabled',
    );
    const task = (
      await call('/local/schedules', {
        projectId: project.id,
        name: 'Project check',
        prompt: 'Inspect',
        frequency: 'interval',
        intervalMinutes: 60,
        time: '09:00',
        timezone: 'UTC',
        mode: 'ark',
        enabled: true,
      })
    ).json<Schedule>();
    const attempts = await Promise.all(
      [1, 2, 3].map(() =>
        call(`/local/sessions/${session.id}/runs`, { prompt: 'Inspect again', mode: 'ark' }),
      ),
    );
    assert.deepEqual(attempts.map((r) => r.statusCode).sort(), [200, 409, 409]);
    const second = attempts.find((r) => r.statusCode === 200)!.json<Run>();
    const reconnect = await grant('write', project.id);
    assert.equal(
      (await call(`/local/projects/${project.id}/connect`, { grantId: reconnect.grantId }))
        .statusCode,
      409,
      'access changes must wait for active work',
    );
    assert.equal(
      (await call(`/local/projects/${project.id}`, { status: 'archived' }, 'PATCH')).statusCode,
      200,
    );
    assert.equal((await settle(second.id)).status, 'cancelled');
    assert.equal(local.store.get<Schedule>('schedule', task.id, first.user.id)!.enabled, false);
    assert.equal((await call(`/local/projects/${project.id}/file?path=README.md`)).statusCode, 409);
    assert.equal((await call(`/local/sessions/${session.id}`)).json<Session>().messages.length, 4);
    assert.equal((await call('/local/sessions', { projectId: project.id })).statusCode, 409);
    assert.equal(
      (
        await call(
          `/local/projects/${project.id}`,
          { status: 'active', name: 'Renamed Forest' },
          'PATCH',
        )
      ).statusCode,
      200,
    );
    const writable = await call(`/local/projects/${project.id}/connect`, {
      grantId: reconnect.grantId,
    });
    assert.equal(writable.json<Project>().access, 'write');
    assert.equal(
      local.store.get<Schedule>('schedule', task.id, first.user.id)!.enabled,
      false,
      'restoring a project never silently enables its schedules',
    );
    await call(`/local/projects/${project.id}`, { access: 'revoked' }, 'PATCH');
    assert.equal((await call(`/local/projects/${project.id}/files`)).statusCode, 403);
    assert.equal(
      (
        await call(`/local/projects/${project.id}/connect`, { grantId: reconnect.grantId })
      ).json<Project>().access,
      'revoked',
      'replaying a consumed grant cannot restore revoked access',
    );
    const fresh = await grant('read', project.id);
    await call(`/local/projects/${project.id}/connect`, { grantId: fresh.grantId });
    await local.app.close();
    local = await createLocalAgent({ dataDir, apiUrl: apiBase, tickMs: 3600000 });
    assert.equal((await call(`/local/projects/${project.id}/files`)).statusCode, 200);
    assert.equal(
      (await call(`/local/bootstrap`))
        .json<{ projects: Project[] }>()
        .projects.find((p) => p.id === project.id)!.name,
      'Renamed Forest',
    );
    const saved = () => local.store.get<Project>('project', project.id, first.user.id)!;
    const before = saved();
    const changeDirectory = (directory: string) => call('/local/project-grants',
      { directory, access: 'write', projectId: project.id }, 'POST', first.token, true);
    const connect = (grantId: string) => call(`/local/projects/${project.id}/connect`, { grantId });
    const unrelated = join(root, 'different');
    await mkdir(unrelated);
    assert.equal((await changeDirectory(unrelated)).statusCode, 409);
    assert.equal((await call(`/local/projects/${project.id}`, { root: unrelated }, 'PATCH')).statusCode, 400);
    // A pre-upgrade grant can name another directory even though new grants cannot.
    const legacyGrant = async (directory: string) => {
      const { grantId } = await grant('write', undefined, unrelated);
      const id = createHash('sha256').update(grantId).digest('hex');
      const row = local.store.get<{ id: string }>('project-grant', id, first.user.id)!;
      const identity = await new ProjectService(local.store, dataDir).identity(directory);
      local.store.put('project-grant', first.user.id, { ...row, ...identity, projectId: project.id });
      return grantId;
    };
    assert.equal((await connect(await legacyGrant(unrelated))).statusCode, 409);
    const pending = await grant('write', project.id);
    await rename(folder, `${folder}-moved`);
    assert.equal((await changeDirectory(`${folder}-moved`)).statusCode, 409);
    assert.equal((await connect(await legacyGrant(`${folder}-moved`))).statusCode, 409);
    assert.equal((await connect(pending.grantId)).statusCode, 409);
    const full = await api.app.inject({
      method: 'PATCH',
      url: '/api/permissions',
      headers: { Authorization: 'Bearer ' + first.token },
      payload: { mode: 'full', revision: 0 },
    });
    assert.equal(full.statusCode, 200, full.body);
    const bootstrap = async () => {
      const response = await call('/local/bootstrap');
      assert.equal(response.statusCode, 200, response.body);
      const list = response.json<{ projects: Project[] }>().projects;
      assert(list.some(p => p.id === managed.id));
      return list.find(p => p.id === project.id)!;
    };
    assert.equal((await bootstrap()).access, 'read');
    await mkdir(folder);
    await writeFile(join(folder, 'README.md'), 'replacement directory');
    assert.equal(
      (await call(`/local/projects/${project.id}/file?path=README.md`)).statusCode,
      409,
      'a replacement at the same path must remain inaccessible',
    );
    assert.equal((await changeDirectory(folder)).statusCode, 409);
    assert.equal((await connect(await legacyGrant(folder))).statusCode, 409);
    assert.equal((await connect(pending.grantId)).statusCode, 409);
    assert.equal((await bootstrap()).access, 'read');
    assert.deepEqual(saved(), before);
    await rename(folder, `${folder}-replacement`);
    await rename(`${folder}-moved`, folder);
    assert.equal((await bootstrap()).access, 'write');
    assert.equal(saved().root, before.root);
    assert.deepEqual(saved().rootIdentity, before.rootIdentity);
    assert.equal(
      (await call(`/local/projects/${project.id}/file?path=README.md`)).json<{ text: string }>()
        .text,
      '# Existing game\n',
    );
  } finally {
    await local.app.close();
    await api.app.close();
    await rm(root, { recursive: true, force: true });
  }
});
