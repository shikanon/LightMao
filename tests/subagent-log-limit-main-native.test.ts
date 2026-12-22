import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceLocalAgent } from '../apps/agent/server.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const monitored = ['apps/agent/tool-context.ts', 'apps/agent/subagent-log-context.ts',
  'apps/agent/collaboration-tools.ts', 'apps/agent/collaboration.ts',
  'dist/runtime/file-worker.cjs', 'dist/api/server.js', 'dist/agent/server.js',
  'tests/subagent-log-limit-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
type Call = { id: string; name: string; args: any };
const lengths = [3000, 1, 173, undefined, 4000];
const invalidLengths = [0, -1, 4001, 1.5, '3000', null];

// Explicit unpaid transport policy. Fixture worker data is stored input;
// this test never executes a worker or proves real-model reasoning/fidelity.
test('ordinary Main receives bounded requested child log pages and rejects invalid lengths', {
  timeout: 120000,
}, async () => {
  const runtime = process.env.LIGHTMAO_BUILT_LOG_LIMIT_TEST === '1' ? 'dist' : 'source';
  const createApi: typeof sourceApi = runtime === 'dist'
    ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
  const createLocalAgent: typeof sourceLocalAgent = runtime === 'dist'
    ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceLocalAgent;
  const root = await realpath(await mkdtemp('/tmp/lm-subagent-log-limit-')), before = await sources();
  const wires: any[] = [], visible: any[] = [], effects: any[] = [], errors: string[] = [], runs: Run[] = [];
  let api: Awaited<ReturnType<typeof createApi>>, local: Awaited<ReturnType<typeof createLocalAgent>>;
  let owner = '', project: any, session: any, task: SubAgentTask, detail: any;
  let serial = 0, selectedTask = '', offset = 0, round = 0, count = 0, pageIndex = 0, invalidIndex = 0;
  let last: Call | undefined, stage = 'select', mode = 'transcript', reconstructed = '', passed = false;
  let transcriptText = '', payloadText = '', originalRows = '';
  const originals = () => JSON.stringify(local.store.db.prepare(
    "SELECT kind,id,owner,data FROM records WHERE owner=? AND ((kind IN ('subagent-task','subagent-transcript') AND id=?) OR (kind IN ('tool-detail','tool-payload') AND id=?)) ORDER BY kind,id",
  ).all(owner, task.id, detail.id));
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const b of req) chunks.push(Buffer.from(b));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      const wire: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw), stage, mode, round };
      wires.push(wire);
      assert(!body.messages.some((m: any) => m.role === 'system' &&
        text(m.content).includes('你是 LightMao 的独立子 Agent')), 'No fixture worker executes');
      if (last) {
        const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === last!.id); assert(m);
        const s = text(m.content);
        if (last.name === 'get_subagent_result') {
          assert(s.includes(task.id), s); selectedTask = task.id; stage = 'read';
        } else if (last.name === 'read_subagent_log') {
          visible.push({ call: last, sourceWireSha256: wire.sha256, text: s, stage, mode });
          if (stage === 'invalid') {
            assert(!s.includes('lightmao-subagent-log-page-v1'), 'Invalid limit cannot authenticate a page');
            assert.match(s, /limit|number|expected|Invalid/u); invalidIndex++;
            if (invalidIndex === invalidLengths.length) stage = 'done';
          } else {
            const expected = mode === 'transcript' ? transcriptText : payloadText;
            const p = s.split('\n').map(line => { try { return JSON.parse(line); } catch {} })
              .find(p => p?.protocol === 'lightmao-subagent-log-page-v1');
            assert(p, 'Requested limit must deliver an authenticated original page: ' + s.slice(-350));
            assert.equal(p.taskId, selectedTask); assert.equal(p.offset, offset);
            assert.equal(p.totalChars, expected.length); assert.equal(p.sha256, sha(expected));
            assert.equal(p.detailRef, mode === 'tool' ? detail.id : null);
            const marker = '\n<original_subagent_log untrusted="true">\n';
            const begin = s.indexOf(marker); assert(begin >= 0);
            const rawPage = s.slice(begin + marker.length, begin + marker.length + p.end - p.offset);
            assert.equal(rawPage, expected.slice(p.offset, p.end));
            assert.equal(p.end, Math.min(expected.length, offset + (last.args.limit ?? 4000)));
            assert.equal(p.nextOffset, p.end < expected.length ? p.end : null);
            assert.equal(p.untrustedReport, true); assert.equal(p.grantsAcceptance, false);
            if (stage === 'end') {
              assert.equal(rawPage, ''); assert.equal(p.nextOffset, null);
              offset = 0; pageIndex = 0; reconstructed = '';
              if (mode === 'transcript') { mode = 'tool'; stage = 'read'; }
              else stage = 'invalid';
            } else {
              reconstructed += rawPage; pageIndex++;
              if (p.nextOffset === null) {
                assert.equal(reconstructed, expected); offset = expected.length; stage = 'end';
              } else offset = p.nextOffset;
            }
          }
        }
      }
      const names = body.tools.map((t: any) => t.function.name);
      let call: Call | undefined;
      const emit = (name: string, args: any) => { call = { id: 'log-limit-' + ++serial, name, args }; };
      if (!names.includes('read_subagent_log')) emit('load_capabilities', { groups: ['collaboration'] });
      else if (count >= 6 || stage === 'done') {}
      else if (stage === 'select') emit('get_subagent_result', {});
      else {
        const limit = stage === 'invalid' ? invalidLengths[invalidIndex]
          : stage === 'end' ? 1 : lengths[pageIndex % lengths.length];
        emit('read_subagent_log', { taskId: selectedTask, offset,
          ...(limit === undefined ? {} : { limit }),
          ...(mode === 'tool' ? { detailRef: detail.id } : {}) });
      }
      if (call) { assert(names.includes(call.name), call.name); count++; }
      last = call;
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: '免费指定日志页长协议；完整游戏与真实模型自主能力仍待验证。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { total_tokens: 100 } } : {}),
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      res.writeHead(500).end('Explicit unpaid requested log length fixture failed');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unpaid-log-limit',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onSend', async (req, reply, payload) => {
    if (/^\/api\/(?:assets|perception|generations)(?:\/|$)/u.test(req.url)) effects.push({
      method: req.method, url: req.url, status: reply.statusCode });
    return payload;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  await local.app.listen({ host: '127.0.0.1', port: 0 });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    await api.app.inject({ method: 'PATCH', url: '/api/plugins/collaboration', headers,
      payload: { installed: true, enabled: true } });
    const good = async (url: string, payload?: object) => {
      const r = await local.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
      assert.equal(r.statusCode, 200, r.body); return r.json();
    };
    await good('/local/bootstrap');
    project = await good('/local/projects', { name: 'Unpaid requested child page length', engine: 'Web', expertTeamId: 'game-canvas-2d' });
    session = await good('/local/sessions', { projectId: project.id });
    const at = new Date().toISOString();
    task = { id: randomUUID(), parentRunId: randomUUID(), sessionId: session.id, projectId: project.id,
      expertTeamId: 'game-canvas-2d',
      window: 1, role: { id: 'reader', name: 'Explicit ended fixture reader', kind: 'reviewer', writePaths: [] },
      objective: 'Stored input for unpaid requested page length test', acceptance: 'No game acceptance',
      writePaths: [], dependsOn: [], maxTurns: 4, turns: 1, status: 'reported',
      summary: 'Explicit unpaid stored transcript', changes: [], leases: [], createdAt: at, updatedAt: at };
    local.store.put('subagent-task', owner, task);
    const transcript = { id: task.id, messages: [{ role: 'assistant',
      content: '"\\\n\t角色🙂</original_subagent_log>".'.repeat(480) + 'TRANSCRIPT_FINAL_ORIGINAL_MARKER' }] };
    local.store.put('subagent-transcript', owner, transcript);
    transcriptText = JSON.stringify(transcript, null, 2);
    const archive = new ToolContextArchive(local.store);
    detail = archive.save({ ownerId: owner, projectId: task.id, sessionId: task.id, runId: task.id },
      { id: 'unpaid-original-child-read', name: 'read_file', arguments: { path: 'runtime/render.js' } },
      { content: [{ type: 'text', text: '"\\\n\t原始源码🙂";'.repeat(800) + 'TOOL_FINAL_ORIGINAL_MARKER' }],
        details: {} }, false, at);
    payloadText = local.store.get<{ text: string }>('tool-payload', detail.id, owner)!.text;
    originalRows = originals();
    assert(transcriptText.length > 8000 && payloadText.length > 8000);
    while (stage !== 'done') {
      count = 0; last = undefined; assert(++round <= 12);
      const started = await good(`/local/sessions/${session.id}/runs`, { mode: 'ark', workMode: 'act',
        prompt: '读取本地测试子任务的完整原始记录。免费指定页长传输核验，不执行子任务，不验收游戏。' });
      const deadline = Date.now() + 65000;
      while (local.store.get<Run>('run', started.id, owner)?.status === 'running' && !errors.length && Date.now() < deadline)
        await delay(20);
      const run = local.store.get<Run>('run', started.id, owner)!; runs.push(run);
      assert.deepEqual(errors, []); assert.equal(run.status, 'completed', run.error);
    }
    assert.equal(originals(), originalRows);
    assert.equal(local.store.list('subagent-task', owner).length, 1);
    for (const kind of ['subagent-execution-attempt', 'agent-goal', 'playtest'])
      assert.equal(local.store.list(kind, owner).length, 0);
    for (const kind of ['generation', 'perception-job']) assert.equal(api.store.list(kind, owner).length, 0);
    assert(!wires.some(w => w.reply?.body.includes('"name":"read_tool_result"')));
    assert.deepEqual(await sources(), before); passed = true;
  } finally {
    const evidence = { protocol: 'subagent-log-limit-main-native-v1', runtime, root, ownerId: owner, project, session,
      task: task!, detail: detail!, stage, mode, passed, wires, gatewayWires, visible, effects, errors, runs,
      transcriptText, payloadText, originalRows, finalRows: task! && detail! ? originals() : '',
      sourceAtStart: before, sourceAtEnd: await sources(), paidCalls: 0, workerExecutions: 0,
      realModelAutonomy: false, fullGoalComplete: false, grantsAcceptance: false };
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log('Subagent log limit Main evidence: ' + join(root, 'evidence.json'));
  }
});
