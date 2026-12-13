import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLocalAgent } from '../apps/agent/server.ts';
import { createMockApi } from '../scripts/mock-model.ts';

test('manual game verification stays removed while schedules remain available', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-retired-'));
  const api = await createMockApi({ dataDir, demo: true });
  const apiUrl = await api.app.listen({ host: '127.0.0.1', port: 0 });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  const headers = { authorization: 'Bearer ' + login.token };
  const options = { dataDir, apiUrl, tickMs: 60000 };
  const local = await createLocalAgent(options);
  t.after(async () => {
    await local.app.close();
    await api.app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const bootstrap = async () => {
    const res = await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  const after = await bootstrap();
  const projectId = after.projects[0].id;
  assert.deepEqual(after.schedules, []);
  assert(!('browserGameLibrary' in after.runtime));
  assert(!('gamePlaytests' in after.runtime));
  assert.equal(after.runtime.previewReplacement, true);
  const routes = local.app.printRoutes({ commonPrefix: false });
  for (const path of ['schedules', 'task-occurrences']) {
    const response = await local.app.inject({ method: 'GET', url: '/local/' + path, headers });
    assert.equal(response.statusCode, 200, path);
  }
  assert.doesNotMatch(routes, /\/(engines?|engine-jobs|engine-grants|engine-file-grants|browser-games|game-versions|playtests)\b/);
  for (const path of ['engines/detected', 'browser-games',
    'projects/' + projectId + '/engine-jobs', 'projects/' + projectId + '/playtests']) {
    const response = await local.app.inject({ method: 'GET', url: '/local/' + path, headers });
    assert.equal(response.statusCode, 404, path);
  }
  const source = await local.app.inject({
    method: 'GET', url: '/local/sessions/' + after.sessions[0].id + '/assessment-source', headers,
  });
  assert.equal(source.statusCode, 200);
  assert.deepEqual(source.json(), {});
});
