import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import type { PersonalModel, LocalBootstrap, Run } from '../packages/shared/types.ts';
import { randomBytes } from 'node:crypto';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { DEFAULT_AGENT_MODEL } from '../packages/shared/model-budget.ts';
import { fixture } from './helpers/task-board.ts';
import { useProjectFiles } from './helpers/project-file-fixture.ts';

async function personalService(t: TestContext) {
  const apiKey = 'personal-fixture-' + crypto.randomUUID();
  const received: { auth?: string; url?: string; body: any; extra: string[] }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    received.push({
      url: req.url,
      auth: req.headers.authorization,
      body,
      extra: Object.keys(req.headers).filter((n) => n.startsWith('x-lightmao')),
    });
    if (JSON.stringify(body.input).includes('REJECT_ME')) {
      res.writeHead(401);
      res.end(apiKey);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (type: string, data: object) =>
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
    const response = { id: 'resp_mock', model: body.model, status: 'in_progress', output: [] };
    send('response.created', { response });
    const policy = body.text?.format?.type === 'json_object';
    if (policy) assert(!JSON.stringify(body.input).includes('input_image'));
    const tool = !policy && !body.input.some((v: any) => v.type === 'function_call_output');
    const item = tool
      ? {
          id: 'fc_1',
          type: 'function_call',
          call_id: 'call_1',
          name: 'list_files',
          arguments: '',
          status: 'in_progress',
        }
      : { id: 'msg_mock', type: 'message', role: 'assistant', content: [], status: 'in_progress' };
    send('response.output_item.added', { item, output_index: 0 });
    const part = { type: 'output_text', text: '', annotations: [] };
    const text = policy ? JSON.stringify(JSON.stringify(body.input).includes('Do not upload.')
      ? {sendImages:'forbid', quote:'Do not upload.'} : {sendImages:'unspecified'})
      : 'Personal model result';
    if (tool) send('response.function_call_arguments.delta', { delta: '{}', output_index: 0 });
    else {
      send('response.content_part.added', { part, output_index: 0, content_index: 0 });
      send('response.output_text.delta', { delta: text, output_index: 0, content_index: 0 });
    }
    const done = {
      ...item,
      status: 'completed',
      ...(tool ? { arguments: '{}' } : { content: [{ ...part, text }] }),
    };
    send('response.output_item.done', { item: done, output_index: 0 });
    send('response.completed', {
      response: {
        ...response,
        status: 'completed',
        output: [done],
        usage: { input_tokens: 100, output_tokens: 12, total_tokens: 112 },
      },
    });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1';
  const settings = { baseUrl: baseUrl + '/responses', modelId: 'my-model', apiKey, enabled: true };
  return { apiKey, received, baseUrl, settings };
}

test('a direct conversation and its tool loop work without any official gateway key', async (t) => {
  const { dir, good, requests, sessionId } = await fixture(t, undefined, false);
  await useProjectFiles(t, dir);
  const { settings, received, apiKey } = await personalService(t);
  await good('/local/personal-model', { revision: 0, settings }, 'PATCH');
  const run = await good<Run>('/local/sessions/' + sessionId + '/runs', {
    mode: 'ark',
    prompt: 'List the files in this project.',
  });
  const start = Date.now();
  let result = run;
  while (result.status === 'running' && Date.now() - start < 10000) {
    await delay(35);
    result = await good<Run>('/local/runs/' + run.id);
  }
  assert.equal(result.status, 'completed', result.error);
  assert.equal(received.length, 2);
  assert.equal(requests.length, 0);
  const events = JSON.stringify(await good('/local/runs/' + run.id + '/events'));
  assert(events.includes('Personal model result'));
  assert(!events.includes(apiKey));
});

test('personal Responses model persists locally and keeps the official gateway and task overrides isolated', async (t) => {
  const { dir, api, call, good, projectId, sessionId, requests, until, restart } = await fixture(t);
  await useProjectFiles(t, dir);
  const route = '/local/personal-model';
  const { settings, received, baseUrl, apiKey } = await personalService(t);
  const save = (revision: number, settings: unknown) =>
    good<PersonalModel>(route, { revision, settings }, 'PATCH');
  const saved = await save(0, { ...settings, imageInput: 'on' });
  assert.equal(saved.imageInput, 'on');
  assert.equal(saved.baseUrl, baseUrl);
  assert(!JSON.stringify(saved).includes(apiKey));
  const member = await api.app.inject({
    url: '/api/auth/register',
    method: 'POST',
    payload: { name: 'Member', email: 'second@example.test', password: 'Second-model-123456' },
  });
  assert.equal(member.statusCode, 200);
  const other = await call(route, undefined, undefined, member.json().token);
  assert.equal(other.statusCode, 200);
  assert.equal(other.json().configured, false);
  assert(!other.body.includes(settings.modelId));
  assert.equal((await call(route, { revision: 0, settings: null }, 'PATCH')).statusCode, 409);
  await restart();
  const local = await good<LocalBootstrap>('/local/bootstrap');
  assert.deepEqual(local.personalModel, saved);
  assert(!JSON.stringify(local).includes(apiKey));
  for (const url of [
    'http://example.org/v1',
    'https://example.org/v1?secret=bad',
    'https://other.example.org/v1',
  ]) {
    const result = await call(
      route,
      { revision: 1, settings: { ...settings, baseUrl: url, apiKey: undefined } },
      'PATCH',
    );
    assert.equal(result.statusCode, 400);
  }
  await good('/local/board/lanes', {
    sessionId,
    projectId,
    name: 'models',
    tasks: [
      { prompt: 'BOARD_PERSONAL' },
      { prompt: 'BOARD_OVERRIDE', modelId: DEFAULT_AGENT_MODEL },
      { prompt: 'REJECT_ME' },
    ],
  });
  const board = await until((b) => b.lanes[0]?.tasks.some((t) => t.status === 'blocked'));
  assert.deepEqual(
    board.lanes[0].tasks.map((t) => t.status),
    ['completed', 'completed', 'blocked'],
    JSON.stringify(board.lanes[0].tasks).slice(0, 1300),
  );
  assert(!JSON.stringify(board).includes(apiKey));
  assert.deepEqual(
    requests.map((v) => v.prompt),
    ['BOARD_OVERRIDE'],
  );
  assert.equal(received.length, 3);
  for (const { url, auth, body, extra } of received) {
    assert.equal(auth, 'Bearer ' + apiKey);
    assert.deepEqual(extra, []);
    assert.equal(url, '/v1/responses');
    assert.equal(body.model, 'my-model');
    assert.equal(body.stream, true);
    assert.equal(body.store, false);
    assert(body.tools.some((tool: any) => tool.type === 'function' && tool.name === 'list_files'));
    assert(!JSON.stringify(body).includes(apiKey));
  }
  assert(received[1].body.input.some((v: any) => v.type === 'function_call_output'));
  const paused = await save(1, { ...settings, apiKey: undefined, enabled: false });
  assert.equal(paused.enabled, false);
  assert.equal(paused.configured, true);
  assert.equal((await save(2, null)).configured, false);
});

test('custom Responses image input sends a selected preview with text only when enabled', async (t) => {
  const { dir, api, headers, good, sessionId } = await fixture(t, undefined, false);
  await useProjectFiles(t, dir);
  const { settings, received } = await personalService(t);
  const assetIds: string[] = [];
  for (let i = 0; i < 8; i++) {
    const form = new FormData();
    const png = encodePng({ width: 240, height: 240, data: randomBytes(240 * 240 * 4) });
    form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'selected.png');
    const uploaded = await fetch(api.app.listeningOrigin + '/api/assets', {
      method: 'POST',
      headers,
      body: form,
    });
    assert.equal(uploaded.status, 200);
    const asset = (await uploaded.json()) as { id: string };
    assetIds.push(asset.id);
  }
  for (const [revision, imageInput] of ['auto', 'on', 'on', 'on', 'off'].entries()) {
    await good(
      '/local/personal-model',
      { revision, settings: { ...settings, imageInput, contextWindowTokens: 258000 } },
      'PATCH',
    );
    const prompt =
      (revision === 2 ? 'Do not upload. ' : '') + 'Describe the selected image ' + revision;
    const start = received.length;
    let run = await good<Run>('/local/sessions/' + sessionId + '/runs', {
      mode: 'ark',
      prompt,
      assetIds: revision === 3 ? [] : assetIds,
    });
    const deadline = Date.now() + 15000;
    while (run.status === 'running' && Date.now() < deadline) {
      await delay(35);
      run = await good<Run>('/local/runs/' + run.id);
    }
    assert.equal(run.status, 'completed', run.error);
    const inputs = received.slice(start).map(r => r.body);
    const classified = inputs.filter(body => body.text?.format?.type === 'json_object');
    assert.equal(classified.length, revision === 1 || revision === 2 ? 1 : 0);
    const input = inputs.find(body => body.text?.format?.type !== 'json_object').input;
    const user = input.find(
      (m: any) => m.role === 'user' && JSON.stringify(m.content).includes(prompt),
    );
    assert.ok(user);
    const decoded = revision === 1;
    assert(!JSON.stringify(user).includes('未能读取图片'));
    const events = await good<import('../packages/shared/types.ts').RunEvent[]>('/local/runs/' + run.id + '/events');
    const receipt = events.find(e => e.type === 'model.image_input');
    if (revision === 3) assert.equal(receipt, undefined);
    else {
      assert.equal(receipt?.data.attachments, 8);
      assert.equal(receipt?.data.included, decoded ? 8 : 0);
      assert.equal(receipt?.data.status, 200);
      assert(!JSON.stringify(receipt).includes('base64'));
      if (revision === 2) assert.match(String(receipt?.data.reason), /禁止上传/);
    }
    if (decoded) {
      assert.equal(user.content.filter((part: any) => part.type === 'input_image').length, 8);
      assert(JSON.stringify(input).length > 258000);
    }
    const preview = /data:image\/jpeg;base64,/;
    assert.equal(preview.test(JSON.stringify(user)), decoded);
    assert.equal(preview.test(JSON.stringify(input)), decoded);
  }
});
