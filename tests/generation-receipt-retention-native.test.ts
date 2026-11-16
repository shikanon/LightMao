// Loopback models exercise the real API, Agent and SDK without paid generation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile, mkdtemp, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import { ToolContextArchive, TOOL_CONTEXT_LIMITS } from '../apps/agent/tool-context.ts';
import type { Run, ToolDetail, GenerationJob } from '../packages/shared/types.ts';

const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
const negativeControl = process.env.LIGHTMAO_TEST_DISABLE_RECEIPT_RETENTION === '1';
if (negativeControl)
  (ToolContextArchive.prototype as any).generationReceipt = () => undefined;
test('native Main preserves actual generated handles across a new round, history projection and ordinary tool pressure',
  { timeout: 45000 }, async () => {
  const dir = await realpath(await mkdtemp('/tmp/lightmao-native-generation-handles-'));
  const wav = Buffer.alloc(44 + 4800);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36);
  wav.writeUInt32LE(4800, 40);
  for (let i = 0; i < 2400; i++) wav.writeInt16LE(Math.round(6000 * Math.sin(i / 9)), 44 + i * 2);
  const wires: any[] = [], errors: string[] = [], audioRequests: any[] = [];
  let api: Awaited<ReturnType<typeof createApi>> | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
  let owner: string, phase = 1, phaseCount = 0, jobIds: string[] = [];
  const handleVisibility: { count: number; visible: number; originalPairs: number }[] = [];
  const prompt = (i: number) => ({ name: 'Native receipt fixture ' + i,
    prompt: 'Generate a synthetic short tone for handle retention fixture ' + i });
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (req.url === '/fixture-audio') {
        assert.equal(req.headers['x-api-key'], 'unbilled-audio-fixture');
        audioRequests.push({ requestId: req.headers['x-api-request-id'], body });
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          audio: wav.toString('base64'), duration: 0.1, original_duration: 0.1,
        }));
        return;
      }
      phaseCount++; wires.push({ phase, count: phaseCount, body });
      const tool = (id: string, name: string, args: object, index = 0) => ({
        index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
      });
      const calls = phase === 1 && phaseCount === 1
        ? Array.from({ length: 5 }, (_, i) => tool('native-generation-' + i, 'generate_audio', prompt(i), i))
        : phase === 2 && phaseCount <= 8
          ? [tool('pressure-' + phaseCount, 'list_files', { path: 'src' })]
          : phase === 2 && phaseCount === 9 && jobIds.every(id => JSON.stringify(body.messages).includes(id))
            ? jobIds.map((id, i) => tool('original-wait-' + i, 'wait_media_job', { jobId: id, seconds: 1 }, i))
            : [];
      if (phase === 1 && phaseCount === 1)
        assert(body.tools.some((t: any) => t.function?.name === 'generate_audio'));
      if (phase === 2) {
        // Inspect actual SDK wire before choosing the original wait identities.
        // The fixture never fabricates job IDs or supplies them in a user prompt.
        const text = JSON.stringify(body.messages);
        const receipts = body.messages.filter((m: any) => m.role === 'tool' &&
          m.tool_call_id?.startsWith('native-generation-'));
        handleVisibility.push({ count: phaseCount, visible: jobIds.filter(id => text.includes(id)).length,
          originalPairs: receipts.length });
        if (negativeControl) {
          assert.equal(receipts.length, 0);
          assert.equal(handleVisibility.at(-1)!.visible, 0);
        } else {
          assert(jobIds.every(id => text.includes(id)), 'Original handles must survive every continuation wire');
          assert.equal(receipts.length, 5);
        }
        const originalCalls = body.messages.flatMap((m: any) => m.tool_calls ?? [])
          .filter((c: any) => c.id.startsWith('native-generation-'));
        assert.equal(originalCalls.length, negativeControl ? 0 : 5);
        for (let i = 0; !negativeControl && i < 5; i++)
          assert.deepEqual(JSON.parse(originalCalls.find((c: any) => c.id === 'native-generation-' + i).function.arguments), prompt(i));
      }
      const delta = calls.length
        ? { role: 'assistant', reasoning_content: 'fixture-native-retention-' + phaseCount, tool_calls: calls }
        : { role: 'assistant', content: '测试操作已记录；未导入，没有游戏运行或质量验收证据。' };
      const frame = (part: object, finish: string | null) => 'data: ' + JSON.stringify({
        id: 'unbilled-native-generation-retention', choices: [{ index: 0, delta: part, finish_reason: finish }],
        ...(finish ? { usage: { prompt_tokens: 1000, completion_tokens: 60, total_tokens: 1060 } } : {}),
      }) + '\n\n';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(frame(delta, null) + frame({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
    } catch (e) { errors.push(String(e)); res.writeHead(500).end('{}'); }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  try {
    const base = 'http://127.0.0.1:' + (upstream.address() as AddressInfo).port;
    api = await createApi({ dataDir: join(dir, 'api'), demo: true,
      arkKey: 'unbilled-native-fixture', arkBase: base,
      voiceKey: 'unbilled-audio-fixture', voiceEndpoint: base + '/fixture-audio',
      maxOutputTokens: 128000, permissionMode: 'full', generationPollMs: 10 });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    local = await createLocalAgent({ dataDir: join(dir, 'agent'), apiUrl: api.app.listeningOrigin,
      tickMs: 3600000 });
    const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
      const r = await local!.app.inject({ method, url, headers, payload });
      assert.equal(r.statusCode, 200, r.body); return r.json();
    };
    await call('GET', '/local/bootstrap');
    const project = await call('POST', '/local/projects', { name: 'Native handles fixture', engine: 'Web' });
    await mkdir(join(project.root, 'src'));
    for (let i = 0; i < 90; i++)
      await writeFile(join(project.root, 'src/module-' + String(i).padStart(3, '0') + '.mjs'), 'export const value = ' + i + ';\n');
    const session = await call('POST', '/local/sessions', { projectId: project.id });
    const run = async (text: string) => {
      const started = await call('POST', '/local/sessions/' + session.id + '/runs', { prompt: text, mode: 'ark' });
      const deadline = Date.now() + 35000;
      let saved: Run;
      do {
        saved = local!.store.get<Run>('run', started.id, owner)!;
        if (saved.status !== 'running') break;
        await new Promise<void>(done => setTimeout(done, 20));
      } while (Date.now() < deadline);
      assert.equal(saved.status, 'completed', saved.error);
      return saved;
    };
    const first = await run('生成五个短测试音效，保留提交回执并报告。');
    const jobs = api.store.list<GenerationJob>('generation', owner);
    assert.equal(jobs.length, 5);
    jobIds = jobs.map(j => j.id);
    assert.equal(new Set(jobIds).size, 5);
    assert.equal(local.store.list('agent-goal', owner).length, 0);
    const archive = new ToolContextArchive(local.store);
    const sessions = new SessionService({ store: local.store, key: Buffer.alloc(32, 1),
      normalize: archive.normalize.bind(archive),
      checkRef: (ref, user, p, runs) => assert(runs.has(archive.find(user, p, ref).runId)) });
    const prior = sessions.get(session.id, owner).messages;
    const summary = { id: randomUUID(), projectId: project.id, at: new Date().toISOString(), mode: 'ark',
      sourceIds: prior.map(m => m.id), sourceHash: digest(prior.map(m => ({ ...m, outcome: 'completed' }))),
      items: [{ kind: 'reported', text: prior.at(-1)!.text, sourceIds: [prior.at(-1)!.id] }],
      unconfirmedRuns: 0 };
    local.store.put('conversation-memory', owner, { ...summary, sha256: digest(summary) });
    const beforeMemory = local.store.get('conversation-memory', summary.id, owner);
    phase = 2; phaseCount = 0;
    const second = await run('继续查看 src 目录，然后用已有回执等待同一批音效；报告未验证事项。');
    assert.deepEqual(errors, []);
    assert.equal(audioRequests.length, 5);
    assert.equal(new Set(audioRequests.map(q => q.requestId)).size, 5);
    assert.equal(phaseCount, negativeControl ? 9 : 10);
    assert.deepEqual(local.store.get('conversation-memory', summary.id, owner), beforeMemory);
    assert.equal(local.store.list('playtest', owner).length, 0);
    assert.equal(local.store.list('agent-goal', owner).length, 0);
    const details = local.store.list<ToolDetail>('tool-detail', owner);
    const original = details.filter(d => d.runId === first.id && d.name === 'generate_audio');
    const waits = details.filter(d => d.runId === second.id && d.name === 'wait_media_job');
    assert.equal(original.length, 5); assert.equal(waits.length, negativeControl ? 0 : 5);
    for (const d of [...original, ...waits]) {
      assert.equal(d.state, 'completed'); assert(!d.isError);
      const p: { text: string } = local.store.get<{ text: string }>('tool-payload', d.id, owner)!;
      assert.equal(hash(p.text), d.sha256);
    }
    const waitedIds = waits.map(d => JSON.parse(local!.store.get<{ text: string }>('tool-payload', d.id, owner)!.text).arguments.jobId);
    assert.deepEqual([...waitedIds].sort(), negativeControl ? [] : [...jobIds].sort());
    assert.equal(api.store.list('generation', owner).length, 5);
    const receipt = { protocol: 'native-generation-receipt-sdk-delivery-v1', verified: true,
      dir, firstRunId: first.id, secondRunId: second.id, originalJobIds: jobIds,
      originalCalls: original, waits, wires, audioRequests, actualAudioProviderRequests: 5,
      negativeControl, handleVisibility,
      historicalMemoryUnchanged: true, ordinaryPressureCalls: 8,
      originalLimits: TOOL_CONTEXT_LIMITS, paidCalls: 0, originalCaseWrites: 0,
      grantsAcceptance: false, fullGoalComplete: false };
    if (process.env.LIGHTMAO_GENERATION_RECEIPT_NATIVE_REPORT)
      await writeFile(process.env.LIGHTMAO_GENERATION_RECEIPT_NATIVE_REPORT,
        JSON.stringify(receipt, null, 2), { flag: 'wx', mode: 0o600 });
  } finally {
    if (local) await local.app.close();
    if (api) await api.app.close();
    upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
  }
});
