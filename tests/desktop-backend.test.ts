import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile, readFile } from 'node:fs/promises';
import { createMockApi } from '../scripts/mock-model.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const { BackendSettings, backendURL, environments, namespace, probeBackend } = createRequire(
  import.meta.url,
)('../apps/desktop/backend.cjs');
test('backend switch preparation requires desktop control and an idle actual Agent, then blocks new mutations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-backend-idle-'));
  const api = await createMockApi({ dataDir: dir, demo: true });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({
    dataDir: dir,
    apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
  });
  try {
    const auth = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const headers = { authorization: `Bearer ${auth.token}` };
    const bootstrap = (await local.app.inject({ url: '/local/bootstrap', headers })).json();
    const session = (
      await local.app.inject({
        url: '/local/sessions',
        method: 'POST',
        headers,
        payload: { projectId: bootstrap.projects[0].id },
      })
    ).json();
    const run = (
      await local.app.inject({
        url: `/local/sessions/${session.id}/runs`,
        method: 'POST',
        headers,
        payload: { mode: 'ark', prompt: '检查项目目录' },
      })
    ).json();
    assert.equal(run.status, 'running');
    const control = {
      'x-lightmao-desktop-key': (await readFile(join(dir, 'desktop-control.key'))).toString('hex'),
    };
    assert.equal(
      (
        await local.app.inject({
          url: '/local/native/prepare-shutdown',
          method: 'POST',
          payload: { requireIdle: true },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await local.app.inject({
          url: '/local/native/prepare-shutdown',
          method: 'POST',
          headers: control,
          payload: { requireIdle: true },
        })
      ).statusCode,
      409,
    );
    await local.app.inject({
      url: `/local/runs/${run.id}/stop`,
      method: 'POST',
      headers,
      payload: {},
    });
    assert.equal(
      (
        await local.app.inject({
          url: '/local/native/prepare-shutdown',
          method: 'POST',
          headers: control,
          payload: { requireIdle: true },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await local.app.inject({
          url: '/local/projects',
          method: 'POST',
          headers,
          payload: { name: 'must not be created' },
        })
      ).statusCode,
      503,
    );
    assert.equal((await local.app.inject({ url: '/local/health' })).statusCode, 200);
  } finally {
    await local.app.close();
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('desktop backend settings normalize origins, bind revisions and reject unsafe URLs, links and corruption', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-backend-settings-'));
  try {
    assert.equal(backendURL(' https://example.test:443/ '), 'https://example.test');
    assert.equal(backendURL('http://127.0.0.1:4318'), 'http://127.0.0.1:4318');
    for (const url of [
      'file:///tmp',
      'http://remote.test',
      'https://user:secret@example.test',
      'https://example.test/api',
      'https://example.test/?token=secret',
      'https://example.test/#private',
      'javascript:alert(1)',
      '',
    ])
      assert.throws(() => backendURL(url));
    const settings = new BackendSettings(dir);
    assert.deepEqual(settings.read(), {
      url: 'https://api.lightmao.tensorbytes.com',
      localUrl: 'http://127.0.0.1:4318',
      revision: 0,
      custom: [],
    });
    assert.equal(settings.save('https://backend-a.test', 0).revision, 1);
    assert.equal((await stat(settings.path)).mode & 0o777, 0o600);
    assert.throws(() => settings.save('https://backend-b.test', 0), { status: 409 });
    assert.equal(settings.save('https://backend-a.test/', 1).changed, false);
    assert.notEqual(namespace('https://backend-a.test'), namespace('https://backend-b.test'));
    assert.equal(new BackendSettings(dir).read().url, 'https://backend-a.test');
    const target = join(dir, 'outside');
    await writeFile(target, 'secret');
    await rm(settings.path);
    await symlink(target, settings.path);
    assert.throws(() => settings.read());
    await rm(settings.path);
    await writeFile(settings.path, '{broken');
    assert.throws(() => settings.save('https://backend-b.test', 0));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('environment edits persist without activating, enforce unique origins and protect presets and active data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-environment-'));
  try {
    const store = new BackendSettings(dir);
    const { url, localUrl } = store.read();
    const save = (name: string, address: string, previousUrl?: string) =>
      store.edit(
        { action: 'save', name, url: address, previousUrl, revision: store.read().revision },
        store.read().url,
      );
    const remove = (previousUrl: string) =>
      store.edit(
        { action: 'remove', previousUrl, revision: store.read().revision },
        store.read().url,
      );
    assert.deepEqual(
      environments(store.read(), url).map((item: { kind: string }) => item.kind),
      ['official', 'local'],
    );
    const first = save('  设计组  ', 'Design.test:443/');
    assert.equal(first, 'https://design.test');
    assert.equal(save('', '127.0.0.1:4077'), 'http://127.0.0.1:4077');
    assert.equal(new BackendSettings(dir).read().url, url);
    assert.throws(() => store.edit({ action: 'remove', previousUrl: first, revision: 1 }, url), {
      status: 409,
    });
    assert.throws(() => store.edit(null, url), { status: 400 });
    assert.throws(() => save('重复', first + '/'), /已在环境列表/);
    assert.throws(() => save('重复', url), /已在环境列表/);
    assert.throws(() => save('官方环境', 'other.test'));
    assert.throws(() => save('地址', 'https://user:pwd@other.test'));
    assert.throws(() => save('地址', 'http://remote.test'));
    assert.throws(() => save('地址', 'not a domain'));
    assert.throws(() => save('更改', 'invalid.test', url));
    assert.throws(() => save('更改', 'remote.test', localUrl));
    assert.throws(() => remove(url));
    assert.throws(() => remove(localUrl));
    assert.equal(store.read().revision, 2);
    assert.equal(save('', 'localhost:5555', localUrl), 'http://localhost:5555');
    assert.equal(store.read().localUrl, 'http://localhost:5555');
    store.save(first, 3);
    assert.throws(() => remove(first));
    assert.throws(() => save('新地址', 'new.test', first));
    save('团队', first, first);
    const reloaded = new BackendSettings(dir).read();
    assert.equal(reloaded.url, first);
    assert.equal(reloaded.custom[0].name, '团队');
    store.save(url, reloaded.revision);
    const changed = save('新地址', 'new.test', first);
    remove(changed);
    assert.deepEqual(store.read().custom, [{ name: '', url: 'http://127.0.0.1:4077' }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('previous implicit and single-origin installations keep their address and namespace through edits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-previous-environment-'));
  try {
    const store = new BackendSettings(dir);
    const official = store.read().url;
    const previous = 'https://lightmao.tensorbytes.com';
    const oldData = join(dir, 'workspaces', namespace(previous));
    await mkdir(oldData, { recursive: true });
    await writeFile(join(oldData, 'local.sqlite'), 'unchanged');
    assert.equal(store.read().url, previous);
    store.save(official, 0);
    assert.equal(store.read().custom[0].url, previous);
    assert.equal(await readFile(join(oldData, 'local.sqlite'), 'utf8'), 'unchanged');
    const saved = 'https://team.test';
    await writeFile(store.path, JSON.stringify({ url: saved, revision: 7 }));
    assert.equal(store.read().url, saved);
    store.save(official, 7);
    assert.equal(store.read().custom[0].url, saved);
    assert.equal(store.read().revision, 8);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('desktop backend probe accepts compatible health only, bounds responses and never follows redirects or sends credentials', async () => {
  let mode = 'ok',
    redirected = false;
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization || req.headers.cookie || '');
    if (req.url === '/redirected') {
      redirected = true;
      res.end('{}');
      return;
    }
    if (mode === 'redirect') {
      res.writeHead(302, { location: '/redirected' }).end();
      return;
    }
    if (mode === 'large') {
      res.end('x'.repeat(40000));
      return;
    }
    if (mode === 'wrong') {
      res.end(JSON.stringify({ service: 'other', ok: true }));
      return;
    }
    if (mode === 'protocol') {
      res.end(JSON.stringify({ service: 'LightMao API', ok: true, protocolVersion: 2 }));
      return;
    }
    res.end(
      JSON.stringify({
        service: 'LightMao API',
        ok: true,
        protocolVersion: 1,
        demoAllowed: mode === 'demo',
      }),
    );
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await assert.rejects(() => probeBackend('https://remote.test', true), /本地环境/);
    assert.equal((await probeBackend(url.replace('http://', ''), true)).url, url);
    assert.equal((await probeBackend(url)).service, 'LightMao API');
    for (const value of ['redirect', 'large', 'wrong', 'protocol', 'demo']) {
      mode = value;
      await assert.rejects(() => probeBackend(url));
    }
    assert.equal(redirected, false);
    assert(seen.every((v) => v === ''));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});
