import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { nextDesktopRelease } from '../apps/api/desktop-release-feed.ts';
import { createApi } from '../apps/api/server.ts';
import { newerVersion, validReleaseUrl } from '../packages/shared/publications.ts';

const resources = '/api/official-resources',
  releases = '/api/desktop-releases';
const edit = '/api/admin/official-resources',
  announce = '/api/admin/desktop-releases';
const version = '0.10.1',
  url = 'https://github.com/shikanon/LightMao/releases/tag/v0.10.1';
test('desktop notifications require a newer stable release and the matching LightMao tag', () => {
  assert(newerVersion(version, '0.9.8'));
  for (const v of ['0.10.1', '0.10.2', '1.0.0', '0.9.1-beta', 'invalid'])
    assert(!newerVersion(version, v));
  assert(validReleaseUrl(url, version));
  assert(validReleaseUrl(url.replace('tag', 'download') + '/LightMao.exe', version));
  assert(!validReleaseUrl(url, '0.10.2'));
  assert(!validReleaseUrl(url.replace('github.com', 'github.com.example.org'), version));
  assert(!validReleaseUrl(url + '/../v0.10.2', version));
});

test('automatic notices require both official assets, survive withdrawals and never downgrade', () => {
  const initial = { revision: 0, items: [] };
  const files = ['win32-x64.zip', 'macos-arm64.dmg'].map((suffix) => {
    const name = 'LightMao-' + version + '-' + suffix;
    return {
      name,
      state: 'uploaded',
      size: 32,
      digest: 'sha256:' + 'a'.repeat(64),
      browser_download_url: url.replace('tag', 'download') + '/' + name,
    };
  });
  const raw = { tag_name: 'v' + version, draft: false, prerelease: false, assets: files };
  for (const invalid of [
    { draft: true },
    { prerelease: true },
    { assets: files.slice(1) },
    { assets: [files[0], { ...files[1], digest: null }] },
    { assets: [{ ...files[0], browser_download_url: 'https://example.org' }, files[1]] },
  ])
    assert.equal(nextDesktopRelease(initial, { ...raw, ...invalid }), undefined);
  const next = nextDesktopRelease(initial, raw)!;
  assert.deepEqual(
    next.items.map((r) => r.target),
    ['win32-x64', 'darwin-arm64'],
  );
  assert.equal(nextDesktopRelease({ ...next, items: [] }, raw), undefined);
  assert.equal(nextDesktopRelease({ ...next, lastAutomaticVersion: '1.0.0' }, raw), undefined);
});

test('developer publishes resources and target-specific releases, members can only read published items', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lm-publications-'));
  let service = await createApi({ dataDir, demo: true });
  t.after(async () => {
    await service.app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const call = async (path: string, token = '', payload?: object, status = 200) => {
    const res = await service.app.inject({
      method: payload ? 'POST' : 'GET',
      url: path,
      payload,
      headers: token ? { authorization: 'Bearer ' + token } : {},
    });
    assert.equal(res.statusCode, status, path + ' ' + res.statusCode);
    return res.json();
  };
  const demo = await call('/api/auth/demo', '', {});
  assert.equal(demo.user.role, 'admin');
  const admin = demo.token;
  const member = (
    await call('/api/auth/register', '', {
      name: 'Member',
      email: 'member@example.test',
      password: 'local-fixture-password',
    })
  ).token;
  assert((await call('/api/bootstrap', member)).features.publications);
  await call(resources, '', undefined, 401);
  await call(edit, member, undefined, 403);
  await call(edit, member, {}, 403);
  await call(announce, member, {}, 403);
  const initial = await call(resources, member);
  assert.equal(initial.items.length, 0);
  const upload = {
    revision: initial.revision,
    action: 'upload',
    resource: { title: '测试', intro: '文档', board: 'office', format: 'txt', content: 'hello' },
  };
  await call(edit, admin, { ...upload, resource: { ...upload.resource, format: 'exe' } }, 400);
  await call(
    edit,
    admin,
    { ...upload, resource: { ...upload.resource, content: 'a'.repeat(131073) } },
    400,
  );
  const draft = await call(edit, admin, upload);
  const id = draft.items[0].id;
  assert.equal((await call(resources, member)).items.length, 0);
  await call(edit, admin, { revision: initial.revision, action: 'publish', id }, 409);
  const pub = await call(edit, admin, { revision: draft.revision, action: 'publish', id });
  assert.equal((await call(resources, member)).items[0].content, 'hello');
  assert.deepEqual(await call(resources + '?since=' + pub.revision, member), {
    revision: pub.revision,
  });
  await call(edit, admin, { revision: pub.revision, action: 'remove', id }, 409);
  const off = await call(edit, admin, { revision: pub.revision, action: 'withdraw', id });
  assert.equal((await call(resources, member)).items.length, 0);
  await call(edit, admin, { revision: off.revision, action: 'remove', id });
  service.store.put('publication', 'system', {
    id: 'resources',
    revision: off.revision + 1,
    items: [
      { id: 'writing', published: true },
      { ...upload.resource, id, published: true },
    ],
  });
  service.store.put('config', 'system', { id: 'password-developer', enabled: true });
  const update = {
    revision: 0,
    action: 'publish',
    target: 'win32-x64',
    version,
    url,
    notes: 'new',
  };
  await call(announce, admin, { ...update, url: 'https://example.com' }, 400);
  await call(announce, admin, update);
  await call(announce, admin, { ...update, revision: 1, target: 'darwin-arm64' });
  assert.equal((await call(releases, member)).items.length, 2);
  await call(announce, admin, { action: 'withdraw', revision: 2, target: 'win32-x64' });
  await service.app.close();
  service = await createApi({ dataDir, demo: true });
  assert.equal((await call('/api/health')).demoAllowed, false);
  await call('/api/auth/refresh', '', {}, 401);
  await call('/api/auth/demo', '', {}, 403);
  const user = (
    await call('/api/auth/login', '', {
      email: 'member@example.test',
      password: 'local-fixture-password',
    })
  ).token;
  assert.deepEqual(
    (await call(resources, user)).items.map((t: { id: string }) => t.id),
    [id],
  );
  assert.deepEqual(
    (await call(releases, user)).items.map((i: { target: string }) => i.target),
    ['darwin-arm64'],
  );
});
