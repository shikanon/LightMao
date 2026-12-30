import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthService } from '../apps/api/auth.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { McpManager, mcpCreateSchema, mcpPatchSchema } from '../apps/agent/mcp.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { LocalSkills } from '../apps/agent/skills.ts';
import {
  mcpInstallCount,
  mcpScope,
  type CapabilityScope,
} from '../packages/shared/expert-teams.ts';
import { Store } from '../packages/shared/store.ts';

test('device slots follow the expiry instant, renewal, revocation and restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-device-expiry-'));
  const path = join(dir, 'auth.sqlite');
  let store = new Store(path);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  let time = Date.now();
  const options = { now: () => time, deviceTtlMs: 1000 };
  let auth = new AuthService(store, options);
  const user = await auth.createUser('test', 'test@example.invalid', randomUUID(), 'member');
  const login = () => auth.authenticate('Bearer ' + auth.login(user, 'local').token);
  let session = login();
  const add = (id: number) => auth.device(session, 'device-' + id, 'test');
  const count = () => auth.devices(user.id).filter((d) => !d.revokedAt).length;
  const first = add(0);
  time += 100;
  for (let i = 1; i < 19; i++) add(i);
  assert.equal(count(), 19);
  const last = add(19);
  assert.equal(count(), 20);
  assert.equal(add(19).grant.id, last.grant.id);
  time += 899;
  assert.throws(() => add(20), { code: 'DEVICE_LIMIT' });
  assert.equal(auth.authenticate('Bearer ' + first.token).user.id, user.id);
  time++;
  assert.equal(count(), 19);
  assert.throws(() => auth.authenticate('Bearer ' + first.token), { code: 'AUTH_EXPIRED' });
  const replacement = add(20);
  assert.equal(count(), 20);
  assert.throws(() => add(0), { code: 'DEVICE_LIMIT' });
  auth.revokeDevice(user.id, replacement.grant.id);
  session = login();
  assert.equal(count(), 19);
  add(21);
  assert.throws(() => add(20), { code: 'DEVICE_LIMIT' });
  time += 1001;
  auth.prune();
  store.close();
  store = new Store(path);
  auth = new AuthService(store, options);
  assert.equal(count(), 0);
  add(22);
  assert.equal(count(), 1);
});

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-mcp-limit-'));
  const store = new Store(join(dir, 'store.sqlite'));
  const executor = new IsolatedExecutor(dir);
  const projects = new ProjectService(store, dir);
  const local = new LocalSkills(store, dir, executor, projects);
  const mcp = new McpManager({
    dataDir: dir,
    executor,
    store,
    projects,
    encrypt: (s) => s,
    decrypt: (s) => s,
  });
  t.after(async () => {
    await mcp.close();
    await executor.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const owner = randomUUID();
  const make = (name: string) => projects.create(owner, { name, engine: '通用', description: '' });
  const a = await make('A'),
    b = await make('B');
  const install = (projectId: string, scope?: CapabilityScope) =>
    mcp.create(
      owner,
      mcpCreateSchema.parse({
        projectId,
        scope,
        name: randomUUID(),
        transport: 'http',
        endpoint: 'https://example.invalid/mcp',
      }),
    );
  return { dir, store, projects, mcp, local, owner, a, b, install };
}

test('MCP quota is per installation scope, including concurrent installs and scope changes', async (t) => {
  const { projects, mcp, owner, a, b, install } = await fixture(t);
  const team = { kind: 'expert-team', expertTeamId: 'game-godot' } as const;
  const global = { kind: 'global' } as const;
  const project = { kind: 'project', projectId: b.id } as const;
  for (let i = 0; i < 20; i++) await install(a.id, team);
  projects.patch(owner, a.id, { status: 'archived' });
  await mcp.suspendProject(owner, a.id);
  await assert.rejects(install(b.id, team), /此工作台最多安装/);
  const spare = await install(b.id, { kind: 'expert-team', expertTeamId: 'content-creation' });
  for (let i = 0; i < 19; i++) await install(b.id);
  assert.equal(mcpInstallCount(mcp.list(owner, b.id), project), 19);
  const results = await Promise.allSettled([install(b.id), install(b.id, project)]);
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
  const connections = mcp.list(owner, b.id);
  assert.equal(mcpInstallCount(connections, project), 20);
  assert.equal(mcpInstallCount(connections, team), 20);
  await assert.rejects(install(b.id), /此项目最多安装/);
  for (let i = 0; i < 20; i++) await install(b.id, global);
  await assert.rejects(install(b.id, global), /全局范围最多安装/);
  const move = (scope: CapabilityScope) =>
    mcp.patch(owner, spare.id, mcpPatchSchema.parse({ scope }));
  for (const scope of [project, team, global]) await assert.rejects(move(scope), /最多安装/);
  assert.equal(mcp.list(owner).find((p) => p.id === spare.id)?.revision, spare.revision);
  await mcp.remove(owner, connections.find((p) => mcpScope(p).kind === 'project')!.id);
  assert.deepEqual((await move(project)).scope, project);
  assert.deepEqual((await move(project)).scope, project);
});

test('replaying a local grant at quota returns the existing installation', async (t) => {
  const { mcp, owner, a, install } = await fixture(t);
  const external = await mkdtemp(join(tmpdir(), 'lightmao-plugin-source-'));
  t.after(() => rm(external, { recursive: true, force: true }));
  const path = join(external, 'plugin.cjs');
  await writeFile(path, '// test');
  const { grantId } = await mcp.grant(owner, a.id, path);
  const input = mcpCreateSchema.parse({
    projectId: a.id,
    name: 'local',
    transport: 'stdio',
    grantId,
  });
  for (let i = 0; i < 19; i++) await install(a.id);
  const first = await mcp.create(owner, input);
  assert.equal((await mcp.create(owner, input)).id, first.id);
  assert.equal(mcp.list(owner).length, 20);
});

test('paused installations survive disable and scope changes, not permanent uninstall', async (t) => {
  const { mcp, owner, local, projects, store, a, b, install } = await fixture(t);
  const plugin = await install(a.id, { kind: 'global' });
  const content = '---\nname: my-guide\ndescription: Test guide\n---\nHello\n';
  const { grantId } = await local.upload(owner, {
    rootName: 'my-guide',
    files: [{ path: 'SKILL.md', base64: Buffer.from(content).toString('base64') }],
  });
  const { skill } = await local.import(owner, { grantId, enabled: true, category: '自定义' });
  for (const { id } of [a, b]) {
    projects.setCapabilityPause(owner, id, 'mcp', plugin.id, true);
    projects.setCapabilityPause(owner, id, 'skills', skill.id, true);
  }
  projects.patch(owner, b.id, { status: 'archived' });
  await mcp.patch(owner, plugin.id, { scope: { kind: 'project', projectId: a.id } });
  await local.patch(owner, skill.id, { enabled: false });
  assert.deepEqual(projects.capabilityPauses(owner, b.id), {
    mcp: [plugin.id],
    skills: [skill.id],
  });
  await local.remove(owner, skill.id);
  await mcp.remove(owner, plugin.id);
  assert.deepEqual(store.list('project-capability-pauses', owner), []);
  assert.throws(() => projects.setCapabilityPause(owner, a.id, 'mcp', plugin.id, true), {
    code: 'PROJECT_CAPABILITY_NOT_FOUND',
  });
  const reinstalled = await install(a.id);
  assert.deepEqual(projects.setCapabilityPause(owner, a.id, 'mcp', reinstalled.id, true), {
    mcp: [reinstalled.id],
  });
});

test('old pause lists recover without losing offline skills or other owners’ settings', async (t) => {
  const { owner, store, projects, a, install } = await fixture(t);
  const orphanIds = Array.from({ length: 500 }, () => randomUUID());
  const pauses = {
    mcp: orphanIds,
    skills: [...orphanIds.map((id) => 'local:' + id), 'cloud'],
    plugins: ['workspace'],
  };
  const other = randomUUID(),
    untouched = { id: randomUUID(), pauses };
  store.put('project-capability-pauses', owner, { id: a.id, pauses });
  store.put('project-capability-pauses', other, untouched);
  const live = await install(a.id);
  const retained = { skills: ['cloud'], plugins: ['workspace'], mcp: [live.id] };
  assert.deepEqual(projects.setCapabilityPause(owner, a.id, 'mcp', live.id, true), retained);
  assert.deepEqual(projects.capabilityPauses(owner, a.id), retained);
  assert.deepEqual(store.get('project-capability-pauses', a.id, owner), {
    id: a.id,
    pauses: retained,
  });
  assert.deepEqual(store.get('project-capability-pauses', untouched.id, other), untouched);
  const pause = (n: number) =>
    projects.setCapabilityPause(owner, a.id, 'skills', 'cloud-' + n, true);
  for (let i = 2; i <= 498; i++) pause(i);
  assert.equal(pause(499).skills?.length, 499);
  assert.equal(pause(500).skills?.length, 500);
  assert.throws(() => pause(501), { code: 'PROJECT_CAPABILITY_LIMIT' });
});
