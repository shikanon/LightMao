import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { createApi } from '../apps/api/server.ts';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createReferenceGameRelay } from '../scripts/reference-game-relay.ts';
import { referenceBenchmarkMediaBudget, referenceContinuationCaps, referenceGameCaps } from '../scripts/reference-game-benchmark.ts';

const listen = (server: Server) => new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
const origin = (server: Server) => `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const close = async (server: Server) => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
};

test('native audio generation uses the benchmark relay without mixing understanding, credentials or original effects', { timeout: 25000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-reference-audio-relay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wav = Buffer.alloc(44 + 2400 * 2);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 0; i < 2400; i++) wav.writeInt16LE(Math.round(6000 * Math.sin(i / 9)), 44 + i * 2);
  const packets: { path?: string; body: Buffer; id?: string; key?: string; authorization?: string }[] = [];
  const voice = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    packets.push({
      path: req.url, body, id: String(req.headers['x-api-request-id']),
      key: String(req.headers['x-api-key']), authorization: req.headers.authorization,
    });
    res.setHeader('content-type', 'application/json');
    res.setHeader('x-tt-logid', 'audio-relay-fixture-log');
    if (JSON.parse(body.toString()).text_prompt === 'Unknown effect') {
      res.writeHead(502).end('{"error":"ambiguous fixture result"}');
      return;
    }
    res.end(JSON.stringify({ audio: wav.toString('base64'), duration: 0.1, original_duration: 0.2 }));
  });
  const arkPackets: { body: string; authorization?: string; key?: string }[] = [];
  const ark = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    arkPackets.push({ body, authorization: req.headers.authorization, key: req.headers['x-api-key'] as string });
    res.setHeader('content-type', 'application/json');
    res.end('{"choices":[]}');
  });
  await listen(voice);
  await listen(ark);
  t.after(() => close(voice));
  t.after(() => close(ark));
  const caps = { ...referenceGameCaps, audioGeneration: 2 };
  const { audioGeneration: _newCap, ...legacyCaps } = referenceGameCaps;
  const legacyCounts = { chat: 17, audio: 4 };
  const legacySnapshot = JSON.stringify({ legacyCaps, legacyCounts });
  const legacy = referenceContinuationCaps(legacyCaps, legacyCounts);
  assert.equal(legacy.caps.audioGeneration, 0, 'legacy cases never receive a new provider allowance implicitly');
  assert.equal(legacy.counts.audio, 4);
  assert.equal(legacy.counts.chat, 17);
  assert.equal(legacy.counts.audioGeneration, 0);
  assert.equal(referenceBenchmarkMediaBudget(legacy.caps).audio, 0);
  assert.equal(referenceContinuationCaps(legacyCaps, legacyCounts, { audioGeneration: 1 }).caps.audioGeneration, 1);
  assert.equal(JSON.stringify({ legacyCaps, legacyCounts }), legacySnapshot);
  const state = {
    caps, counts: Object.fromEntries(Object.keys(caps).map((key) => [key, 0])),
    requests: [], transportErrors: 0,
  };
  let allowed = false;
  let saves = 0;
  const relay = createReferenceGameRelay({
    state, save: async () => { saves++; }, allowProvider: () => allowed,
    deadline: () => Date.now() + 15000,
    arkBase: new URL(origin(ark) + '/api/v3'), arkKey: 'ark-relay-protocol-fixture',
    audioEndpoint: new URL(origin(voice) + '/api/v3/tts/create'),
    audioKey: 'voice-relay-protocol-fixture',
  });
  await listen(relay);
  t.after(() => close(relay));
  const denied = await fetch(origin(relay) + '/api/v3/tts/create', {
    method: 'POST', body: '{}',
  });
  assert.equal(denied.status, 409);
  assert.equal(packets.length, 0);
  assert.equal(Object.values(state.counts).reduce((a, b) => a + b, 0), 0);
  assert.equal(saves, 0);
  allowed = true;
  const api = await createApi({
    dataDir: join(dir, 'api'), voiceKey: 'backend-only-audio-relay',
    voiceEndpoint: origin(relay) + '/api/v3/tts/create',
    arkKey: 'backend-only-ark-relay', arkBase: origin(relay) + '/api/v3',
  });
  t.after(() => api.app.close());
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const auth = await api.app.inject({ method: 'POST', url: '/api/auth/register', payload: {
    name: 'Audio relay fixture', email: 'audio-relay@example.test', password: 'disposable-fixture-password',
  } });
  assert.equal(auth.statusCode, 200);
  const { user, token } = auth.json();
  const boot = (await api.app.inject({
    method: 'GET', url: '/api/bootstrap', headers: { authorization: 'Bearer ' + token },
  })).json();
  assert.equal(boot.features.audioGeneration, true);
  assert.equal(referenceBenchmarkMediaBudget(caps).audio, 2);
  const reference = await api.assets.upload(user.id, 'reference.wav', 'audio/wav', wav);
  const executor = new IsolatedExecutor(join(dir, 'runtime'));
  t.after(() => executor.close());
  const root = await mkdtemp(join(dir, 'project-'));
  const tools = createMediaTools({
    apiUrl: origin(api.app.server), token, projectId: randomUUID(), sessionId: randomUUID(),
    runId: randomUUID(), root, executor,
    allowed: ['generate_audio', 'wait_media_job', 'get_media_job', 'import_generated_asset'],
    audioGeneration: true, generationHistory: true, runIds: new Set<string>(),
    assetIds: new Set([reference.id]), report: () => {},
  });
  const invoke = async (name: string, id: string, args: unknown) => {
    const out = await tools.find((tool) => tool.name === name)!.execute(id, args as never);
    return JSON.parse((out.content[0] as { text: string }).text);
  };
  const started = await invoke('generate_audio', 'make', {
    name: 'Cue', prompt: 'Reference rhythm fixture @音频1', referenceAssetId: reference.id,
  });
  assert.ok(started.jobId, JSON.stringify(started));
  const job = await invoke('wait_media_job', 'wait', { jobId: started.jobId, seconds: 5 });
  assert.equal(job.status, 'completed', JSON.stringify(job));
  assert.equal(packets.length, 1);
  assert.equal(packets[0].id, job.jobId);
  assert.equal(packets[0].key, 'voice-relay-protocol-fixture');
  assert.equal(packets[0].authorization, undefined);
  assert.equal(packets[0].path, '/api/v3/tts/create');
  assert.deepEqual(JSON.parse(packets[0].body.toString()).references, [{ audio_data: wav.toString('base64') }]);
  assert.equal(job.audioOutput.providerLogId, 'audio-relay-fixture-log');
  assert.equal(job.asset.sha256, createHash('sha256').update(wav).digest('hex'));
  const imported = await invoke('import_generated_asset', 'import', { jobId: job.jobId, path: 'assets/cue.wav' });
  assert.equal(imported.sha256, job.asset.sha256);
  assert.deepEqual(await readFile(join(root, 'assets/cue.wav')), wav);
  assert.equal(state.counts.audioGeneration, 1);
  assert.equal(state.counts.audio, 0);
  const audioBody = JSON.stringify({ messages: [{ content: [{ type: 'input_audio', input_audio: { data: 'fixture', format: 'wav' } }] }] });
  const understood = await fetch(origin(relay) + '/api/v3/chat/completions', {
    method: 'POST', body: audioBody,
  });
  assert.equal(understood.status, 200);
  assert.equal(state.counts.audio, 1);
  assert.deepEqual(arkPackets, [{ body: audioBody, authorization: 'Bearer ark-relay-protocol-fixture', key: undefined }]);
  const uncertain = await invoke('generate_audio', 'unknown', { name: 'Ambiguous', prompt: 'Unknown effect' });
  await invoke('wait_media_job', 'wait-unknown', { jobId: uncertain.jobId, seconds: 5 });
  const reconciled = await invoke('get_media_job', 'reconcile', { jobId: uncertain.jobId, reconcile: true });
  assert.equal(reconciled.status, 'unknown');
  assert.equal(packets.length, 2, 'reconciliation must not replay the charged original');
  assert.equal(state.counts.audioGeneration, 2);
  const capped = await fetch(origin(relay) + '/api/v3/tts/create', {
    method: 'POST', headers: { 'x-api-request-id': randomUUID() }, body: '{}',
  });
  assert.equal(capped.status, 429);
  assert.equal(packets.length, 2);
  assert.equal(state.counts.audioGeneration, 2);
  for (const [method, path] of [['GET', '/api/v3/tts/create'], ['POST', '/unrecognized']]) {
    assert.equal((await fetch(origin(relay) + path, { method })).status, 400);
  }
  const serialized = JSON.stringify(state);
  for (const value of ['voice-relay-protocol-fixture', 'ark-relay-protocol-fixture', 'Reference rhythm fixture', wav.toString('base64')])
    assert.equal(serialized.includes(value), false, 'public receipt omits provider secrets and media bodies');
});
