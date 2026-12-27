import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import type { AuthService, Principal } from './auth.ts';

const models = { chat: 'qwen3.5-omni-flash-realtime', control: 'qwen3-asr-flash-realtime' };
const request = z.object({ mode: z.enum(['chat', 'control']) }).strict();
type Mode = keyof typeof models;
type Grant = { owner: string; session: string; mode: Mode; expires: number };
const endpoint = 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime';

function configuration(mode: Mode) {
  const chat = mode === 'chat';
  return {
    modalities: chat ? ['text', 'audio'] : ['text'],
    input_audio_format: 'pcm',
    input_audio_transcription: chat ? { model: models.control } : { language: 'zh' },
    turn_detection: { type: 'server_vad', threshold: chat ? 0.5 : 0, silence_duration_ms: 500 },
    ...(chat
      ? {
          output_audio_format: 'pcm',
          voice: 'Tina',
          instructions:
            '你是 LightMao 的桌面宠物轻喵。用用户的语言自然地聊天，回答简短、亲切，不读 Markdown。你在聊天模式，看不到屏幕，也不能操作电脑。若用户想让你执行操作，提醒对方切换到“操作电脑”。',
        }
      : { sample_rate: 16000 }),
  };
}

function providerFailure(code: string) {
  if (/quota|balance|arrear|429|rate.?limit|throttl/i.test(code)) return 4429;
  if (/401|403|authentication|invalidapi|unauthorized|accessdenied/i.test(code)) return 4503;
  return 4502;
}

// The desktop sends only mono PCM and two control messages. Model selection,
// session configuration, diagnostics and provider credentials stay on the server.
function relay(client: WebSocket, mode: Mode, key: string, base: string) {
  const url = new URL(base);
  url.searchParams.set('model', models[mode]);
  const upstream = new WebSocket(url, {
    headers: { Authorization: 'Bearer ' + key },
    handshakeTimeout: 10000,
    maxPayload: 2 ** 20,
    perMessageDeflate: false,
  });
  let ready = false,
    closed = false;
  const deadline = setTimeout(() => end(4502), 14000);
  function end(code: number) {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    upstream.terminate();
    client.close(code);
  }
  client.on('close', () => end(1000));
  client.on('error', () => end(1002));
  upstream.on('error', (err) => end(providerFailure(err.message)));
  upstream.on('close', () => end(4502));
  function send(type: string, data = {}) {
    if (upstream.readyState !== WebSocket.OPEN || upstream.bufferedAmount > 256000)
      return end(4502);
    upstream.send(JSON.stringify({ event_id: randomUUID(), type, ...data }));
  }
  client.on('message', (data, binary) => {
    if (closed || client.readyState !== WebSocket.OPEN) return;
    if (!ready) return end(1008);
    if (binary && Buffer.isBuffer(data) && data.length && data.length % 2 === 0)
      return send('input_audio_buffer.append', { audio: data.toString('base64') });
    if (!binary && mode === 'chat') {
      if (data.toString() === 'clear') return send('input_audio_buffer.clear');
      if (data.toString() === 'cancel') return send('response.cancel');
    }
    end(1008);
  });
  upstream.on('message', (data) => {
    if (closed || client.readyState !== WebSocket.OPEN) return;
    if (client.bufferedAmount > 1024000) return end(4502);
    let event;
    try {
      event = JSON.parse(data.toString());
    } catch {
      return end(4502);
    }
    const type = event?.type;
    const forward = (fields = {}) => client.send(JSON.stringify({ type, ...fields }));
    // Never relay raw provider frames, including session metadata or error messages.
    switch (type) {
      case 'session.created':
        return send('session.update', { session: configuration(mode) });
      case 'session.updated':
        clearTimeout(deadline);
        ready = true;
        return forward();
      case 'input_audio_buffer.speech_started':
      case 'input_audio_buffer.speech_stopped':
      case 'conversation.item.input_audio_transcription.failed':
        return forward({ item_id: event.item_id });
      case 'conversation.item.input_audio_transcription.text':
      case 'conversation.item.input_audio_transcription.delta':
        return forward({
          item_id: event.item_id,
          text: event.text,
          stash: event.stash,
          delta: event.delta,
        });
      case 'conversation.item.input_audio_transcription.completed':
        return forward({
          item_id: event.item_id,
          event_id: event.event_id,
          transcript: event.transcript,
        });
      case 'response.created':
        return forward();
      case 'response.audio_transcript.delta':
      case 'response.audio.delta':
        if (mode === 'chat') forward({ delta: event.delta });
        return;
      case 'response.audio_transcript.done':
        if (mode === 'chat') forward({ transcript: event.transcript });
        return;
      case 'response.done':
        if (event.response?.status === 'failed')
          return end(providerFailure(event.response.status_details?.error?.code));
        return forward();
      case 'error':
        if (/no active response|cancel.*not active/i.test(event.error?.message))
          return forward({ cancelled: true });
        end(providerFailure(event.error?.code));
    }
  });
}

export function registerPetVoice(
  app: FastifyInstance,
  auth: AuthService,
  principal: (req: object) => Principal,
  credential: () => string | undefined,
  base = endpoint,
) {
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: 32000,
    perMessageDeflate: false,
  });
  const tickets = new Map<string, Grant>();
  const active = new Map<WebSocket, Grant>();
  const awaitingPong = new WeakSet<WebSocket>();
  const attempts = new Map<string, { until: number; count: number }>();
  const valid = (grant: Grant) => auth.sessionActive(grant.owner, grant.session);
  // Use the normal authenticated HTTP transport (including account refresh).
  // The native socket only receives a short-lived, single-use voice ticket.
  app.post('/api/voice/session', { bodyLimit: 256 }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { mode } = request.parse(req.body);
    const { user, token } = principal(req);
    if (!token.sessionId) return reply.code(403).send({ error: '请重新登录 LightMao' });
    if (!credential())
      return reply
        .code(503)
        .send({ error: '语音服务尚未开通，请联系管理员。', code: 'VOICE_UNAVAILABLE' });
    const now = Date.now();
    let rate = attempts.get(user.id);
    if (!rate || now >= rate.until) {
      rate = { until: now + 60000, count: 0 };
      attempts.set(user.id, rate);
    }
    if (++rate.count > 30) return reply.code(429).send({ error: '语音连接过于频繁，请稍后重试。' });
    const ticket = randomBytes(32).toString('base64url');
    tickets.set(ticket, { owner: user.id, session: token.sessionId, mode, expires: now + 20000 });
    return { ticket };
  });

  app.server.on('upgrade', (req, socket, head) => {
    const reject = (status: string) =>
      socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\n\r\n');
    if (req.url !== '/api/voice/realtime') return reject('404 Not Found');
    const ticket = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
    const grant = ticket && tickets.get(ticket);
    if (ticket) tickets.delete(ticket);
    if (!grant || Date.now() >= grant.expires || !valid(grant)) return reject('401 Unauthorized');
    const key = credential();
    if (!key) return reject('503 Service Unavailable');
    let connections = 0;
    for (const entry of active.values()) if (entry.owner === grant.owner) connections++;
    if (connections >= 2) return reject('429 Too Many Requests');
    sockets.handleUpgrade(req, socket, head, (client) => {
      active.set(client, grant);
      client.on('pong', () => awaitingPong.delete(client));
      client.once('close', () => active.delete(client));
      relay(client, grant.mode, key, base);
    });
  });
  // Keep quiet calls alive through the reverse proxy. Stop on logout, revoked
  // login or removal of the administrator's credential, even during a call.
  const maintenance = setInterval(() => {
    const now = Date.now();
    for (const [key, grant] of tickets) if (now >= grant.expires) tickets.delete(key);
    for (const [owner, rate] of attempts) if (now >= rate.until) attempts.delete(owner);
    const enabled = active.size > 0 && !!credential();
    for (const [client, grant] of active) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if (awaitingPong.has(client)) client.terminate();
      else if (!valid(grant)) client.close(4401);
      else if (!enabled) client.close(4503);
      else {
        awaitingPong.add(client);
        client.ping();
      }
    }
  }, 15000);
  maintenance.unref();
  app.addHook('preClose', async () => {
    clearInterval(maintenance);
    tickets.clear();
    for (const client of active.keys()) client.terminate();
    sockets.close();
  });
}
