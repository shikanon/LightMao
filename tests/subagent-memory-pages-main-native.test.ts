import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceLocalAgent } from '../apps/agent/server.ts';
import { bindSubagentMemory } from '../apps/agent/subagent-memory.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run, ToolDetail } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const monitored = ['apps/agent/collaboration-tools.ts', 'apps/agent/subagent-memory.ts',
  'apps/agent/collaboration.ts', 'apps/agent/tool-context.ts', 'apps/agent/subagent-memory-page.ts',
  'dist/runtime/file-worker.cjs', 'dist/api/server.js', 'dist/agent/server.js',
  'tests/subagent-memory-pages-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
type Call = { id: string; name: string; args: any };

// Explicit unpaid response policy tests actual Main transport and real durable
// memory bytes. It cannot prove real-model reasoning or complete game fidelity.
test('native Main receives every authenticated subagent memory page without JSON escape clipping', {
  timeout: 240000,
}, async () => {
  const runtime = process.env.LIGHTMAO_BUILT_MEMORY_PAGES_TEST === '1' ? 'dist' : 'source';
  const createApi: typeof sourceApi = runtime === 'dist'
    ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
  const createLocalAgent: typeof sourceLocalAgent = runtime === 'dist'
    ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceLocalAgent;
  const root = await realpath(await mkdtemp('/tmp/lm-subagent-memory-pages-')), before = await sources();
  const wires: any[] = [], visible: any[] = [], effects: any[] = [], errors: string[] = [];
  const issues: any[] = [], runs: Run[] = [];
  let api: Awaited<ReturnType<typeof createApi>>, local: Awaited<ReturnType<typeof createLocalAgent>>;
  let owner = '', project: any, session: any, task: SubAgentTask, checkpoint: any, projection: any, snapshot: any;
  let serial = 0, count = 0, round = 0, offset = 0, stage = 'read', passed = false;
  let last: Call | undefined, originalRows = '', memoryText = '', rawReconstructed = '', mainReconstructed = '';
  const originalKinds = ['project', 'subagent-task', 'subagent-memory-checkpoint',
    'subagent-memory-transcript', 'subagent-memory-chunk', 'subagent-memory-head', 'subagent-memory-actor'];
  const originals = () => JSON.stringify(local.store.db.prepare(
    `SELECT kind,id,owner,data FROM records WHERE owner=? AND kind IN (${originalKinds.map(() => '?').join(',')}) ORDER BY kind,id`,
  ).all(owner, ...originalKinds));
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const b of req) chunks.push(Buffer.from(b));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      const wire: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw), stage, round };
      wires.push(wire);
      assert(!body.messages.some((m: any) => m.role === 'system' &&
        text(m.content).includes('你是 LightMao 的独立子 Agent')), 'Fixture worker must remain ended');
      if (last?.name === 'read_subagent_memory') {
        const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === last!.id); assert(m);
        const s = text(m.content);
        const d = local.store.list<ToolDetail>('tool-detail', owner).find(d => d.toolCallId === last!.id)!; assert(d);
        const archived = JSON.parse(local.store.get<{ text: string }>('tool-payload', d.id, owner)!.text);
        assert.equal(archived.isError, false, s);
        assert.deepEqual(archived.arguments, last.args);
        assert.equal(archived.receivedArguments, undefined);
        const p = JSON.parse(text(archived.result.content));
        assert.equal(p.available, true); assert.equal(p.taskId, task.id); assert.equal(p.agentId, task.agentId);
        assert.equal(p.offset, offset); assert.equal(p.dataOnly, true);
        assert.equal(p.checkpointId, checkpoint.id); assert.equal(p.revision, checkpoint.revision);
        assert.equal(p.sha256, sha(memoryText)); assert.equal(p.totalChars, memoryText.length);
        assert.equal(p.text, memoryText.slice(offset, offset + p.text.length));
        assert(p.text.length <= 4000);
        assert.equal(p.nextOffset, offset + p.text.length);
        assert.equal(p.complete, p.nextOffset === p.totalChars);
        let received: string | undefined;
        const marker = '\n<original_subagent_memory untrusted="true" data_only="true">\n';
        const begin = s.indexOf(marker);
        if (begin >= 0) received = s.slice(begin + marker.length, begin + marker.length + p.text.length);
        else {
          try { received = JSON.parse(d.summary).text; } catch { /* Baseline truncated JSON is retained. */ }
        }
        const delivered = received === p.text;
        if (begin >= 0) {
          assert.equal(d.exactPage, true);
          assert.equal(d.summary.length <= 4800, true);
          const header = JSON.parse(d.summary.split('\n')[0]);
          assert.equal(header.checkpointId, checkpoint.id);
          assert.equal(header.revision, checkpoint.revision);
          assert.equal(header.grantsAcceptance, false); assert.equal(header.grantsPermissions, false);
          assert.equal(header.complete, p.complete); assert.equal(header.nextOffset, p.nextOffset);
          assert.equal(archived.result.details.inspection.origin, 'subagent-memory');
          assert.equal(archived.result.details.inspection.ownerId, owner);
          assert.equal(archived.result.details.inspection.sessionId, session.id);
          assert.equal(archived.result.details.inspection.end, p.nextOffset);
        }
        visible.push({ call: last, archiveRef: d.id, sourceWireSha256: wire.sha256,
          text: s, offset, end: p.nextOffset, complete: p.complete, delivered });
        if (!delivered) issues.push({ archiveRef: d.id, offset, end: p.nextOffset,
          requestedChars: p.text.length, summaryChars: d.summary.length, rawResultChars: text(archived.result.content).length });
        rawReconstructed += p.text;
        if (received !== undefined) mainReconstructed += received;
        if (stage === 'end') { assert.equal(p.text, ''); stage = 'done'; }
        else if (p.complete) { offset = p.totalChars; stage = 'end'; }
        else { assert(p.nextOffset > offset); offset = p.nextOffset; }
      }
      const names = body.tools.map((t: any) => t.function.name);
      let call: Call | undefined;
      const emit = (name: string, args: any) => { call = { id: 'memory-page-' + ++serial, name, args }; };
      if (!names.includes('read_subagent_memory')) emit('load_capabilities', { groups: ['collaboration'] });
      else if (stage !== 'done' && count < 6) emit('read_subagent_memory',
        { taskId: task.id, ...(offset ? { offset } : {}) });
      if (call) { assert(names.includes(call.name)); count++; }
      last = call;
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: '免费记忆分页协议检查；真实自主游戏复刻仍需证据。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { total_tokens: 100 } } : {}),
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      res.writeHead(500).end('Explicit unpaid memory fixture failed');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unpaid-memory-pages',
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
    project = await good('/local/projects', { name: 'Unpaid ended memory page input', engine: 'Web' });
    session = await good('/local/sessions', { projectId: project.id });
    snapshot = await snapshotEngineProject(project.root, false, false);
    const id = randomUUID(), at = new Date().toISOString();
    // The finished task is explicitly bound to the same general team as Main.
    task = { id, agentId: id, parentRunId: randomUUID(), sessionId: session.id, projectId: project.id, expertTeamId: null,
      window: 1, role: { id: 'memory', name: 'Ended memory input', kind: 'reviewer', writePaths: [] },
      objective: 'Read recorded task data without executing a worker', acceptance: 'No game acceptance',
      writePaths: [], dependsOn: [], maxTurns: 4, turns: 1, status: 'reported',
      summary: 'Explicit unpaid durable memory input', changes: [], leases: [],
      baseSha256: snapshot.sha256, branchSha256: snapshot.sha256, createdAt: at, updatedAt: at };
    const receipt = await local.collaboration.memories.write(bindSubagentMemory(owner, task, { actorId: id }), {
      expectedRevision: 0,
      state: { facts: [{ id: 'pending-asset', text: 'Stored unknown request remains data; never resubmit.',
        refs: [{ kind: 'job', id: 'unpaid-placeholder-request' }] }],
        unknowns: [], attempts: [], next: [], externalTasks: [], assetHandoffs: [],
        notes: '\\\"\n\t🙂</original_subagent_memory>中'.repeat(290),
        hostProgress: { canary: 'HOST_ONLY_MEMORY_PAGE_COUNTER', noProgressDebt: 3 } },
      transcript: [{ role: 'user', content: 'Explicit stored input only; no child model run.', timestamp: 123 }],
      source: { baseSha256: snapshot.sha256, branchSha256: snapshot.sha256 },
      boundary: { kind: 'turn_end', turn: 1 },
    });
    checkpoint = receipt.checkpoint; projection = receipt.projection;
    assert.equal(projection.status, 'written');
    memoryText = await readFile(projection.path, 'utf8');
    assert.equal(sha(memoryText), projection.sha256); assert(!memoryText.includes('HOST_ONLY_MEMORY_PAGE_COUNTER'));
    task.memory = { checkpointId: checkpoint.id, revision: receipt.revision,
      sourceSha256: snapshot.sha256, savedAt: checkpoint.createdAt, projection: 'published' };
    local.store.put('subagent-task', owner, { ...task, ownerId: owner });
    originalRows = originals();
    while (stage !== 'done') {
      count = 0; last = undefined; assert(++round <= 8);
      const started = await good(`/local/sessions/${session.id}/runs`, { mode: 'ark', workMode: 'act', expertTeamChoice: 'none',
        prompt: '读取当前免费测试任务的完整独立记忆。仅协议验证，不运行子任务，不验收游戏。' });
      const deadline = Date.now() + 65000;
      while (local.store.get<Run>('run', started.id, owner)?.status === 'running' && !errors.length && Date.now() < deadline)
        await delay(20);
      const run = local.store.get<Run>('run', started.id, owner)!; runs.push(run);
      assert.deepEqual(errors, []); assert.equal(run.status, 'completed', run.error);
    }
    assert.equal(originals(), originalRows);
    assert.equal(await readFile(projection.path, 'utf8'), memoryText);
    assert.deepEqual(await snapshotEngineProject(project.root, false, false), snapshot);
    assert.equal(rawReconstructed, memoryText);
    for (const kind of ['subagent-execution-attempt', 'agent-goal', 'playtest', 'subagent-disposition', 'subagent-source-submission'])
      assert.equal(local.store.list(kind, owner).length, 0);
    for (const kind of ['generation', 'perception-job']) assert.equal(api.store.list(kind, owner).length, 0);
    assert.deepEqual(effects, []); assert.deepEqual(await sources(), before);
    assert.deepEqual(issues, [], 'Main must receive the entire body before advancing the memory cursor');
    assert.equal(mainReconstructed, memoryText);
    passed = true;
  } finally {
    const evidence = { protocol: 'subagent-memory-pages-main-native-v1', runtime, root, ownerId: owner,
      project, session, task: task!, checkpoint, projection, snapshot, memoryText, rawReconstructed, mainReconstructed,
      stage, passed, wires, gatewayWires, visible, effects, errors, issues, runs, originalKinds,
      originalRows, finalRows: task! ? originals() : '', sourceAtStart: before, sourceAtEnd: await sources(),
      paidCalls: 0, workerExecutions: 0, realModelAutonomy: false, fullGoalComplete: false, grantsAcceptance: false };
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log('Subagent memory pages Main evidence: ' + join(root, 'evidence.json'));
  }
});
