import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../apps/api/server.ts';

test('only admin may rotate official keys, audit and API never return key material, provider uses updated key after restart', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-credentials-'));
  const received: string[] = [];
  const upstream = createServer((req, res) => {
    received.push(req.headers.authorization ?? '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { total_tokens: 2, prompt_tokens: 1, completion_tokens: 1 },
      }),
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const adminEmail = 'owner@example.test',
    adminPassword = 'Test-owner-12345678';
  const start = () =>
    createApi({
      dataDir,
      adminEmail,
      adminPassword,
      arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port,
    });
  let api = await start();
  t.after(async () => {
    upstream.closeAllConnections();
    upstream.close();
    await api.app.close();
    await rm(dataDir, { force: true, recursive: true });
  });
  const login = async () =>
    (
      await api.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: adminEmail, password: adminPassword },
      })
    ).json().token;
  let owner = await login();
  const member = (
    await api.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'member@example.test', password: 'Test-member-12345678', name: 'Member' },
    })
  ).json().token;
  assert(owner && member);
  const route = '/api/admin/credentials';
  const keys = [crypto.randomUUID(), crypto.randomUUID()];
  const read = (token: string) =>
    api.app.inject({ url: route, headers: { authorization: 'Bearer ' + token } });
  const write = (token: string, revision: number, secret: string | null) =>
    api.app.inject({
      url: route + '/ark',
      method: 'PUT',
      headers: { authorization: 'Bearer ' + token },
      payload: { revision, secret },
    });
  assert.equal((await read(member)).statusCode, 403);
  assert.equal((await write(member, 0, keys[0])).statusCode, 403);
  for (const [revision, key] of keys.entries()) {
    const update = await write(owner, revision, key);
    assert.equal(update.statusCode, 200, update.body);
    assert(!update.body.includes(key));
    assert.equal((await write(owner, revision, key)).statusCode, 409);
    assert(!(await read(owner)).body.includes(key));
    assert(!JSON.stringify(api.store.list('audit')).includes(key));
    assert(!JSON.stringify(api.store.list('official-credential')).includes(key));
    if (!revision) {
      await api.app.close();
      api = await start();
      owner = await login();
    }
    const result = await api.app.inject({
      method: 'POST',
      url: '/api/v1/chat/completions',
      headers: { authorization: 'Bearer ' + owner },
      payload: {
        model: 'doubao',
        messages: [{ role: 'user', content: 'Hello' }],
        stream: false,
        max_tokens: 1024,
      },
    });
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(received.at(-1), 'Bearer ' + key);
  }
  assert.equal((await write(owner, 2, null)).statusCode, 200);
  assert.equal((await read(owner)).json().find((v: any) => v.kind === 'ark').source, 'none');
});
