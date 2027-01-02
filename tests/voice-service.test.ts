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

test('card speech uses the paired account ASR relay and only returns joined finals', async (t) => {
  const { apiBase, issue, configure, provider } = await fixture(t);
  const { cardSpeech } = createRequire(import.meta.url)('../apps/desktop/card-speech.cjs');
  assert.equal((await configure(0, 'sk-' + randomUUID())).statusCode, 200);
  const received: object[] = [];
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const speech = cardSpeech(apiBase, (event: { type: string }) => {
    received.push(event);
    if (event.type === 'transcript') finish();
  });
  t.after(speech.close);
  const audio: Buffer[] = [];
  provider.on('connection', (socket, req) => {
    assert.match(req.url!, /qwen3-asr-flash-realtime/);
    const send = (type: string, extra = {}) => socket.send(JSON.stringify({ type, ...extra }));
    send('session.created');
    socket.on('message', (data) => {
      const packet = JSON.parse(data.toString());
      if (packet.type === 'session.update') {
        assert.equal(packet.session.sample_rate, 16000);
        return send('session.updated');
      }
      assert.equal(packet.type, 'input_audio_buffer.append');
      audio.push(Buffer.from(packet.audio, 'base64'));
      if (audio.length === 1 || audio.length === 3) {
        const item_id = 'part' + audio.length;
        send('input_audio_buffer.speech_started', { item_id });
        send('conversation.item.input_audio_transcription.text', { item_id, text: '临时识别' });
        send('input_audio_buffer.speech_stopped', { item_id });
        const final = { item_id, transcript: audio.length === 1 ? '你好，' : '轻喵。' };
        send('conversation.item.input_audio_transcription.completed', final);
        send('conversation.item.input_audio_transcription.completed', final);
      }
    });
  });
  const clip = { turn: 1, pcm: Buffer.alloc(9600, 3).toString('base64') };
  assert(!speech.begin({ turn: 0, pcm: clip.pcm }));
  assert(!speech.begin({ turn: 1, pcm: 'AA==' }));
  assert(!speech.begin({ turn: 1, pcm: Buffer.alloc(256002).toString('base64') }));
  assert(speech.begin(clip));
  assert(!speech.begin(clip));
  speech.start(1, (await issue('control')).json().ticket);
  const timer = setTimeout(finish, 7000);
  t.after(() => clearTimeout(timer));
  await done;
  assert.deepEqual(received, [
    { type: 'speech', turn: 1 },
    { type: 'transcript', turn: 1, text: '你好，轻喵。' },
  ]);
  assert.equal(audio.length, 10);
  assert(Buffer.concat(audio.slice(0, 3)).equals(Buffer.alloc(9600, 3)));
  assert(Buffer.concat(audio.slice(3)).equals(Buffer.alloc(22400)));
  assert(speech.begin({ ...clip, turn: 2 }));
  speech.close();
  speech.start(2, 'x'.repeat(43));
  assert.equal(received.length, 3);
});
