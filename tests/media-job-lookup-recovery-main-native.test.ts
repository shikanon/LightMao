import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run, ToolDetail } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const wav = Buffer.alloc(4844);
wav.write('RIFF'); wav.writeUInt32LE(4836, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28);
wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36);
wav.writeUInt32LE(4800, 40);
for (let i = 0; i < 2400; i++) wav.writeInt16LE(Math.round(Math.sin(i / 9) * 6000), 44 + i * 2);
const monitored = ['apps/agent/media-tools.ts', 'apps/agent/media-submission-inbox.ts',
  'apps/agent/generation-history.ts', 'dist/api/server.js', 'dist/agent/server.js',
  'dist/runtime/file-worker.cjs', 'tests/media-job-lookup-recovery-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
type Call = { id: string; name: string; args: any };
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';

// Explicit unpaid response policy, real native tool/HTTP execution. This
// verifies receipt delivery and recovery, not real-model reasoning or games.
test('ordinary Main recovers a wrong media ID using original request and scoped history without resubmission',
  { timeout: 90000 }, async () => {
    const runtime = process.env.LIGHTMAO_BUILT_MEDIA_LOOKUP_TEST === '1' ? 'dist' : 'source';
    const createApi: typeof sourceApi = runtime === 'dist'
      ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
    const createLocalAgent: typeof sourceLocalAgent = runtime === 'dist'
      ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceLocalAgent;
    const root = await realpath(await mkdtemp('/tmp/lm-media-lookup-recovery-')), before = await sources();
    const wires: any[] = [], effects: any[] = [], audioRequests: any[] = [], errors: string[] = [], visible: any[] = [];
    let api: Awaited<ReturnType<typeof createApi>>, local: Awaited<ReturnType<typeof createLocalAgent>>;
    let owner = '', project: any, session: any, runId = '', jobId = '', requestId = '', originalRows = '';
    const wrongId = randomUUID();
    let audioResponse: ServerResponse | undefined, originalSubmission: ToolDetail | undefined;
    let audioStarted!: () => void;
    const started = new Promise<void>(resolve => audioStarted = resolve);
    let last: Call | undefined, passed = false;
    const original = () => JSON.stringify(api.store.db.prepare(
      "SELECT kind,id,owner,data FROM records WHERE owner=? AND kind='generation' AND id=?",
    ).all(owner, jobId));
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const c of req) chunks.push(Buffer.from(c));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        if (req.url === '/fixture-audio') {
          audioRequests.push({ requestId: req.headers['x-api-request-id'], bytes: Buffer.byteLength(raw),
            sha256: sha(raw), body: raw });
          audioResponse = res; audioStarted(); return;
        }
        assert.equal(req.url, '/chat/completions');
        const wire: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) };
        wires.push(wire);
        const count = wires.length - 1;
        const names = body.tools.map((t: any) => t.function.name);
        const received = last && body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === last!.id);
        let value: any;
        if (last) {
          assert(received, 'Actual tool result must enter the next native model request');
          const content = text(received.content);
          const line = content.split('\n').find(line => line.startsWith('{'));
          assert(line, 'Tool summary must contain its bounded receipt JSON');
          value = JSON.parse(line);
          visible.push({ call: last, wireSha256: wire.sha256, text: content, value });
        }
        let call: Call | undefined;
        const emit = (name: string, args: any) => {
          assert(names.includes(name), 'Recovery tool must be available on the actual wire: ' + name);
          call = { id: 'media-lookup-' + count, name, args };
        };
        if (count === 0) emit('load_capabilities', { groups: ['audio'] });
        else if (count === 1) emit('generate_audio', {
          name: 'original_unpaid_lookup_tone', prompt: 'An explicitly unbilled short synthetic tone for receipt recovery.',
        });
        else if (count === 2) {
          assert.equal(value.status, 'created'); jobId = value.jobId; assert.notEqual(jobId, wrongId);
          originalSubmission = local.store.list<ToolDetail>('tool-detail', owner)
            .find(d => d.toolCallId === last!.id);
          assert(originalSubmission && !originalSubmission.isError);
          await started;
          audioResponse!.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            audio: wav.toString('base64'), duration: 0.1, original_duration: 0.1,
          }));
          assert.equal((await api.generations.wait(owner, jobId, 5000)).status, 'completed');
          originalRows = original();
          emit('wait_media_job', { jobId: wrongId, seconds: 1 });
        } else if (count === 3 || count === 5) {
          assert.equal(value.outcome, 'unknown');
          assert.equal(value.code, 'MEDIA_JOB_LOOKUP_NOT_FOUND',
            'An exact authenticated wrong-ID failure must carry bounded recovery guidance');
          assert.equal(value.lookup.jobId, wrongId); assert.equal(value.lookup.httpStatus, 404);
          assert.equal(value.recovery.protocol, 'media-job-lookup-recovery-v1');
          assert.equal(value.recovery.originalReceipt.tool, 'get_media_job');
          assert.equal(value.recovery.originalReceipt.parametersFrom, 'original_jobId_or_requestId');
          assert.deepEqual(value.recovery.history, { tool: 'get_media_job', parameters: {} });
          assert.equal(value.recovery.resubmit, false);
          if (count === 3) {
            const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
            const match = /<lightmao_media_submission_inbox data_only="true">\n([\s\S]*?)\n<\/lightmao_media_submission_inbox>/u.exec(system);
            assert(match, 'Choose exact ID only from the existing authenticated original submission inbox');
            const item = JSON.parse(match[1]).items.find((v: any) =>
              v.originalSubmission.toolCallId === 'media-lookup-1');
            assert(item); assert.equal(item.jobId, jobId); assert.equal(item.status, 'completed');
            requestId = item.requestId;
            assert.equal(requestId, runId + ':media-lookup-1');
            assert.equal(item.originalSubmission.archiveRef, originalSubmission!.id);
            assert.equal(item.asset.sha256, sha(wav));
            emit(value.recovery.originalReceipt.tool, { requestId });
          } else emit(value.recovery.history.tool, value.recovery.history.parameters);
        } else if (count === 4) {
          assert.equal(value.jobId, jobId); assert.equal(value.status, 'completed');
          assert.equal(value.asset.sha256, sha(wav));
          emit('get_media_job', { jobId: wrongId });
        } else if (count === 6) {
          assert.equal(value.coverage, 'goal-filtered-project-history-page');
          assert.equal(value.complete, true);
          assert.equal(value.jobs.length, 1); assert.equal(value.jobs[0].jobId, jobId);
          assert.equal(value.jobs[0].status, 'completed');
          emit('get_media_job', { jobId: value.jobs[0].jobId });
        } else if (count === 7 || count === 8) {
          if (count === 7) {
            assert.equal(value.jobId, jobId); assert.equal(value.status, 'completed');
            assert.equal(value.asset.sha256, sha(wav));
          } else assert.deepEqual(value, { status: 'diagnosed', remaining: 1 });
          // The real job was found. Each deliberately wrong ID has its own
          // failed query receipt, never claim the real job belongs to that ID.
          const failed = visible[count === 7 ? 2 : 4];
          const evidence = /详情引用 ([a-f0-9]{64})/u.exec(failed.text)?.[1];
          assert(evidence);
          emit('resolve_operation', { status: 'diagnosed', evidence,
            finding: '错误任务号 ' + failed.value.lookup.jobId + ' 查询返回 404。已按原始回执找回 ' + jobId + ' 并核实完成，未重复提交。' });
        } else {
          assert.equal(count, 9);
          assert.deepEqual(value, { status: 'diagnosed', remaining: 0 });
        }
        last = call;
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
          : { role: 'assistant', content: '已按原回执找回测试音轨，未重提生成。完整游戏和真实模型自主能力仍待验证。' };
        const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish ? { usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } } : {}),
        }) + '\n\n';
        const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        wire.reply = { body: reply, bytes: Buffer.byteLength(reply), sha256: sha(reply) };
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
        if (!res.headersSent) res.writeHead(500);
        res.end('Explicit unpaid media lookup fixture failed');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const base = 'http://127.0.0.1:' + (upstream.address() as { port: number }).port;
    api = await createApi({ dataDir: join(root, 'api'), demo: true, permissionMode: 'full',
      arkKey: 'explicit-unpaid-media-lookup', arkBase: base, voiceKey: 'explicit-unpaid-tone',
      voiceEndpoint: base + '/fixture-audio', generationPollMs: 10 });
    const gatewayWires = captureNativeGatewayBodies(api.app);
    api.app.addHook('onSend', async (req, reply, payload) => {
      if (/^\/api\/(?:assets|generations|perception)(?:\/|$)/u.test(req.url)) effects.push({
        method: req.method, url: req.url, status: reply.statusCode });
      return payload;
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
      const good = async (url: string, payload?: object) => {
        const r = await local.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
        assert.equal(r.statusCode, 200, r.body); return r.json();
      };
      await good('/local/bootstrap');
      project = await good('/local/projects', { name: 'Explicit unpaid media lookup recovery', engine: 'Godot' });
      session = await good('/local/sessions', { projectId: project.id });
      const run = await good(`/local/sessions/${session.id}/runs`, { mode: 'ark', workMode: 'act',
        prompt: '生成一个本地测试音轨，按原回执查询状态；任务ID错误时先找回原任务，不重复生成。' });
      runId = run.id;
      const deadline = Date.now() + 65000;
      while (local.store.get<Run>('run', runId, owner)?.status === 'running' && !errors.length && Date.now() < deadline)
        await delay(20);
      assert.deepEqual(errors, []);
      assert.equal(local.store.get<Run>('run', runId, owner)!.status, 'completed');
      assert.equal(wires.length, 10); assert.equal(audioRequests.length, 1);
      assert.equal(api.store.list('generation', owner).length, 1);
      assert.equal(original(), originalRows);
      assert.deepEqual(local.store.get('tool-detail', originalSubmission!.id, owner), originalSubmission);
      assert.equal(local.store.list('agent-goal', owner).length, 0);
      assert.equal(local.store.list('subagent-task', owner).length, 0);
      assert.equal(local.store.list('playtest', owner).length, 0);
      assert.equal(api.store.list('perception-job', owner).length, 0);
      assert.deepEqual(await sources(), before); passed = true;
    } finally {
      const evidence = { protocol: 'media-job-lookup-recovery-main-native-v1', runtime, root, ownerId: owner,
        project, session, runId, jobId, requestId, wrongId, passed, wires, gatewayWires, effects, visible,
        audioRequests, errors, originalSubmission, originalRows, finalRows: originalRows ? original() : '',
        sourceAtStart: before, sourceAtEnd: await sources(), paidCalls: 0, realModelAutonomy: false,
        fullGoalComplete: false, grantsAcceptance: false };
      audioResponse?.end(); await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o600 });
      console.log('Media job lookup recovery Main evidence: ' + join(root, 'evidence.json'));
    }
  });
