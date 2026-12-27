import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { createApi } from '../apps/api/server.ts';

const { connectVoice } = createRequire(import.meta.url)('../apps/desktop/voice-realtime.cjs');
const headers = (token: string) => ({ authorization: 'Bearer ' + token });

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-voice-service-'));
  const provider = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(provider, 'listening');
  const address = provider.address();
  assert(address && typeof address !== 'string');
  const api = await createApi({
    dataDir,
    arkKey: randomUUID(),
    voiceKey: randomUUID(),
    demo: true,
    petVoiceEndpoint: 'ws://127.0.0.1:' + address.port + '/realtime',
  });
  t.after(async () => {
    await api.app.close();
    for (const socket of provider.clients) socket.terminate();
    provider.close();
    await rm(dataDir, { force: true, recursive: true });
  });
  const apiBase = await api.app.listen({ host: '127.0.0.1', port: 0 });
  const auth = async (url: string, payload = {}) => {
    const response = await api.app.inject({ method: 'POST', url, payload });
    assert.equal(response.statusCode, 200);
    return response.json().token as string;
  };
  const owner = await auth('/api/auth/demo');
  const member = await auth('/api/auth/register', {
    email: 'member@example.test',
    name: 'Member',
    password: randomUUID(),
  });
  const configure = (revision: number, secret: string | null, token = owner) =>
    api.app.inject({
      method: 'PUT',
      url: '/api/admin/credentials/bailian',
      headers: headers(token),
      payload: { revision, secret },
    });
  const issue = (mode: string, token = member) =>
    api.app.inject({
      method: 'POST',
      url: '/api/voice/session',
      headers: headers(token),
      payload: { mode },
    });
  const connect = (ticket: string) =>
    new WebSocket(apiBase + '/api/voice/realtime', { headers: headers(ticket) });
  return { api, apiBase, provider, member, configure, issue, connect };
}

test('only admins configure pet voice, independent of Ark and speech synthesis, with no key readback', async (t) => {
  const { api, member, configure, issue, connect, apiBase } = await fixture(t);
  const secret = 'sk-' + randomUUID();
  assert.equal((await issue('chat', '')).statusCode, 401);
  assert.equal((await issue('chat')).statusCode, 503);
  assert.equal((await configure(0, secret, member)).statusCode, 403);
  assert.equal((await configure(0, 'invalid')).statusCode, 400);
  const saved = await configure(0, secret);
  assert.equal(saved.statusCode, 200);
  assert(!saved.body.includes(secret));
  assert(!JSON.stringify(api.store.list('official-credential')).includes(secret));
  assert(!JSON.stringify(api.store.list('audit')).includes(secret));
  assert.equal((await issue('arbitrary-model')).statusCode, 400);
  const device = api.auth.device(
    api.auth.authenticate(headers(member).authorization),
    'id',
    'test',
  );
  assert.equal((await issue('chat', device.token)).statusCode, 403);
  const grant = await issue('chat');
  assert.equal(grant.statusCode, 200);
  assert.equal(grant.headers['cache-control'], 'no-store');
  assert.deepEqual(Object.keys(grant.json()), ['ticket']);
  assert(!grant.body.includes(secret));
  const removed = await configure(1, null);
  assert.equal(
    removed.json().find((item: { kind: string }) => item.kind === 'bailian').source,
    'none',
  );
  assert.equal((await issue('control')).statusCode, 503);
  const attempt = connectVoice({ mode: 'chat', ticket: grant.json().ticket, apiBase });
  await assert.rejects(attempt.ready, /联系管理员/);
  await configure(2, secret);
  const outstanding = (await issue('control')).json().ticket;
  api.auth.logout(api.auth.authenticate(headers(member).authorization));
  await assert.rejects(once(connect(outstanding), 'open'), /401/);
  await assert.rejects(once(connect(member), 'open'), /401/);
});

test(
  'one-use voice tickets bind the mode, relay PCM, follow key changes and discard provider diagnostics',
  { timeout: 10000 },
  async (t) => {
    const { configure, issue, provider, connect } = await fixture(t);
    for (const [revision, mode] of ['chat', 'control'].entries()) {
      const secret = 'sk-' + randomUUID();
      assert.equal((await configure(revision, secret)).statusCode, 200);
      const ticket = (await issue(mode)).json().ticket;
      const connected = once(provider, 'connection');
      const client = connect(ticket);
      const [upstream, req] = await connected;
      assert.equal(req.headers.authorization, 'Bearer ' + secret);
      assert.match(req.url, mode === 'chat' ? /omni-flash-realtime$/ : /asr-flash-realtime$/);
      await assert.rejects(once(connect(ticket), 'open'), /401/);
      const send = (type: string, fields = {}) =>
        upstream.send(JSON.stringify({ type, ...fields }));
      send('session.created');
      const config = JSON.parse((await once(upstream, 'message'))[0].toString());
      assert.equal(config.type, 'session.update');
      assert.deepEqual(config.session.modalities, mode === 'chat' ? ['text', 'audio'] : ['text']);
      send('session.updated', { secret });
      assert.deepEqual(JSON.parse((await once(client, 'message'))[0].toString()), {
        type: 'session.updated',
      });
      client.send(Buffer.from([1, 2]));
      const frame = JSON.parse((await once(upstream, 'message'))[0].toString());
      assert.equal(frame.type, 'input_audio_buffer.append');
      assert.equal(frame.audio, 'AQI=');
      const closed = once(client, 'close');
      if (mode === 'chat') {
        client.send('cancel');
        assert.equal(
          JSON.parse((await once(upstream, 'message'))[0].toString()).type,
          'response.cancel',
        );
        send('error', { error: { code: 'InvalidApiKey', message: secret } });
        const [code, reason] = await closed;
        assert.equal(code, 4503);
        assert.equal(reason.length, 0);
      } else {
        client.send(JSON.stringify({ type: 'session.update', model: 'other' }));
        assert.equal((await closed)[0], 1008);
      }
    }
  },
);
