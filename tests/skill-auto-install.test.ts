import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import fastify from 'fastify';
import { ZodError } from 'zod';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { LocalSkills } from '../apps/agent/skills.ts';
import {
  ensureOfficialSkill,
  officialSkillScope,
  registerSkillAutoInstall,
  skillAutoInstallEnabled,
} from '../apps/agent/skill-auto-install.ts';
import { Store } from '../packages/shared/store.ts';
import { skillMarket, marketPackage } from '../packages/skills/marketplace.ts';

const url = '/local/settings/skill-auto-install';
const entry = skillMarket.find((item) => item.id === 'natural-writing')!;
const game = skillMarket.find((item) => item.id === 'playtest-observation')!;
const bundle = marketPackage(entry.id, entry.version)!;

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-skill-install-'));
  const file = join(dir, 'local.sqlite');
  const store = new Store(file);
  const local = new LocalSkills(store, dir, new IsolatedExecutor(dir), new ProjectService(store, dir));
  const app = fastify();
  const owner = 'first-account';
  registerSkillAutoInstall(app, store, (request) => request.headers.authorization!);
  app.setErrorHandler((error, _, reply) => {
    if (error instanceof ZodError) return reply.code(400).send();
    throw error;
  });
  t.after(async () => {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const downloads: string[] = [];
  const options: Parameters<typeof ensureOfficialSkill>[0] = {
    store, local, owner, entry, projectId: 'project-a', team: null, cloudSkills: [],
    pauses: () => ({}),
    download: async (path) => {
      downloads.push(path);
      assert.equal(path, '/api/skill-market/' + entry.id + '/' + entry.version);
      return bundle;
    },
  };
  const change = (enabled: boolean) =>
    app.inject({ url, method: 'PATCH', headers: { authorization: owner }, payload: { enabled } });
  const install = (overrides: Partial<typeof options> = {}) => ensureOfficialSkill({ ...options, ...overrides });
  return { app, change, file, store, local, owner, install, downloads };
}

test('official auto-install defaults on, persists per account, and rejects untrusted settings', async (t) => {
  const { app, file, change, owner, install, downloads } = await fixture(t);
  const headers = { authorization: owner };
  const initial = await app.inject({ url, headers });
  assert.deepEqual(initial.json(), { enabled: true });
  assert.equal(initial.headers['cache-control'], 'no-store');
  for (const payload of [{ enabled: 'false' }, { enabled: false, owner: 'second-account' }]) {
    assert.equal((await app.inject({ url, method: 'PATCH', headers, payload })).statusCode, 400);
  }
  assert.deepEqual((await change(false)).json(), { enabled: false });
  const db = new Store(file);
  try {
    assert.equal(skillAutoInstallEnabled(db, owner), false);
    assert.equal(skillAutoInstallEnabled(db, 'second-account'), true);
  } finally {
    db.close();
  }
  await assert.rejects(install(), { code: 'SKILL_AUTO_INSTALL_DISABLED' });
  assert.deepEqual(downloads, []);
  assert.deepEqual((await change(true)).json(), { enabled: true });
  const skill = await install();
  assert.equal(skill.slug, entry.id);
  assert.equal(skill.bundleSha256, entry.sha256);
  assert.deepEqual(skill.scope, { kind: 'global' });
  assert(!('content' in skill || 'manifest' in skill));
  await change(false);
  assert.equal((await install()).id, skill.id);
  assert.equal(downloads.length, 1);
});

test('concurrent installs deduplicate and never re-enable, unpause, replace or broaden a copy', async (t) => {
  const { owner, local, install, downloads } = await fixture(t);
  const [a, b] = await Promise.all([install(), install()]);
  assert.equal(a.id, b.id);
  assert.equal(local.list(owner).length, 1);
  const count = downloads.length;
  await assert.rejects(install({ pauses: () => ({ skills: [a.id] }) }), {
    code: 'SKILL_CONFLICT',
  });
  await local.patch(owner, a.id, { enabled: false });
  await assert.rejects(install(), { code: 'SKILL_CONFLICT' });
  assert.equal(local.get(owner, a.id).enabled, false);
  await local.patch(owner, a.id, {
    enabled: true,
    scope: { kind: 'expert-team', expertTeamId: 'game-godot' },
  });
  await assert.rejects(install(), { code: 'SKILL_CONFLICT' });
  await local.patch(owner, a.id, {
    scope: { kind: 'global' },
    content: local.get(owner, a.id).content + '\n本机修改',
  });
  await assert.rejects(install(), { code: 'SKILL_CONFLICT' });
  assert.match(local.get(owner, a.id).content, /本机修改/);
  assert.equal(local.list(owner).length, 1);
  assert.equal(downloads.length, count);
});

test('official market skills respect the current workbench and existing cloud copies', async (t) => {
  const { install, downloads } = await fixture(t);
  assert.equal(officialSkillScope(game, null), undefined);
  assert.equal(officialSkillScope(game, 'content-creation'), undefined);
  await assert.rejects(install({ entry: game }), { code: 'SKILL_SCOPE' });
  await assert.rejects(install({ entry: { ...entry, publisher: 'other' } }), { code: 'SKILL_SCOPE' });
  const copy = { ...entry, id: 'custom', enabled: false, updatedAt: new Date().toISOString() };
  await assert.rejects(install({ cloudSkills: [copy] }), { code: 'SKILL_CONFLICT' });
  assert.deepEqual(downloads, []);
  const source = { entry: game, download: async () => marketPackage(game.id, game.version)! };
  const skill = await install({ ...source, team: 'game-canvas-2d' });
  assert.deepEqual(skill.scope, { kind: 'expert-team', expertTeamId: 'game-canvas-2d' });
  await assert.rejects(install({ ...source, team: 'game-godot' }), { code: 'SKILL_CONFLICT' });
});

test('tampered bundles, mismatched versions and replacement grants cannot install', async (t) => {
  const { install, store, owner, local } = await fixture(t);
  for (const metadata of [
    { sha256: 'f'.repeat(64) }, { fileCount: 0 }, { totalBytes: 1 }, { version: '2.0.0' },
  ]) {
    await assert.rejects(install({ entry: { ...entry, ...metadata }, download: async () => bundle }),
      { code: 'SKILL_INTEGRITY' });
  }
  const download = async () => ({ ...bundle, replaceId: 'local:unexpected' });
  await assert.rejects(install({ download }), ZodError);
  assert.deepEqual(local.list(owner), []);
  assert.deepEqual(store.list('skill-stage', owner), []);
});

test('the install checks revocation and aborts after download and rechecks pauses at commit', async (t) => {
  const { install, change, store, owner, local } = await fixture(t);
  await assert.rejects(install({
    download: async () => { await change(false); return bundle; },
  }), { code: 'SKILL_AUTO_INSTALL_DISABLED' });
  await change(true);
  const controller = new AbortController();
  await assert.rejects(install({
    signal: controller.signal,
    download: async () => { controller.abort(); return bundle; },
  }), { name: 'AbortError' });
  let paused = false;
  await assert.rejects(install({
    pauses: () => ({ skills: paused ? [entry.id] : [] }),
    download: async () => { paused = true; return bundle; },
  }), { code: 'SKILL_PAUSED' });
  assert.deepEqual(local.list(owner), []);
  assert.deepEqual(store.list('skill-stage', owner), []);
});
