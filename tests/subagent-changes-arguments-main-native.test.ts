import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceLocalAgent } from '../apps/agent/server.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const monitored = ['apps/agent/collaboration-tools.ts', 'apps/agent/subagent-changes.ts',
  'apps/agent/tool-context.ts', 'packages/shared/subagent-changes.ts',
  'dist/runtime/file-worker.cjs', 'dist/api/server.js', 'dist/agent/server.js',
  'tests/subagent-changes-arguments-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
type Call = { id: string; name: string; args: any };
const invalid = [
  { limit: 1.5 }, { limit: '173' }, { limit: null }, { limit: true },
  { limit: 0 }, { limit: -1 }, { limit: 4001 },
  { offset: 1.5 }, { offset: '3' }, { offset: null }, { offset: true },
  { offset: -1 }, { offset: Number.MAX_SAFE_INTEGER + 1 },
  { path: null }, { view: null }, { ref: null }, { unexpected: 'field' },
];
const lengths = [3000, 173, undefined, 4000];

// Explicit unpaid responses exercise actual Main/API/Pi and real sealed bytes.
// There is no child agent execution, game implementation or real-model reasoning.
test('native Main source review rejects original invalid arguments and delivers exact sealed pages', {
  timeout: 240000,
}, async () => {
  const runtime = process.env.LIGHTMAO_BUILT_CHANGES_ARGUMENTS_TEST === '1' ? 'dist' : 'source';
  const createApi: typeof sourceApi = runtime === 'dist'
    ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
  const createLocalAgent: typeof sourceLocalAgent = runtime === 'dist'
    ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceLocalAgent;
  const root = await realpath(await mkdtemp('/tmp/lm-subagent-changes-args-')), before = await sources();
  const wires: any[] = [], visible: any[] = [], effects: any[] = [], errors: string[] = [], issues: any[] = [], runs: Run[] = [];
  let api: Awaited<ReturnType<typeof createApi>>, local: Awaited<ReturnType<typeof createLocalAgent>>;
  let owner = '', project: any, session: any, task: SubAgentTask, base: any, sealed: any;
  let serial = 0, round = 0, count = 0, index = 0, viewIndex = 0, offset = 0, pageIndex = 0;
  let last: Call | undefined, stage = 'invalid', ref = '', reconstructed = '', passed = false;
  let originalRows = '', branchRoot = '', originalText = '', updatedText = '';
  const views = ['manifest', 'diff', 'before', 'after'];
  const assembled: Record<string, string> = {};
  const originalKinds = ['project', 'subagent-task', 'subagent-base'];
  const originals = () => JSON.stringify(local.store.db.prepare(
    "SELECT kind,id,owner,data FROM records WHERE owner=? AND kind IN ('project','subagent-task','subagent-base') ORDER BY kind,id",
  ).all(owner));
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const b of req) chunks.push(Buffer.from(b));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      const wire: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw), stage, round };
      wires.push(wire);
      assert(!body.messages.some((m: any) => m.role === 'system' &&
        text(m.content).includes('你是 LightMao 的独立子 Agent')), 'Fixture child must remain ended');
      if (last?.name === 'read_subagent_changes') {
        const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === last!.id); assert(m);
        const s = text(m.content);
        const d: any = local.store.list('tool-detail', owner).find((d: any) => d.toolCallId === last!.id);
        assert(d);
        const rawResult = JSON.parse(local.store.get<{ text: string }>('tool-payload', d.id, owner)!.text);
        visible.push({ call: last, sourceWireSha256: wire.sha256, text: s, stage, view: views[viewIndex] });
        if (stage === 'invalid') {
          if (!rawResult.isError) issues.push({ call: last, executed: rawResult.arguments,
            received: rawResult.receivedArguments, result: rawResult.result, archiveRef: d.id });
          else {
            assert(!rawResult.result.details?.inspection);
            assert(text(rawResult.result.content).includes(Object.keys(invalid[index])[0]),
              'Parameter error must identify the original invalid field');
          }
          assert(s.includes(d.summary));
          if (++index === invalid.length) stage = 'read';
        } else {
          assert.equal(rawResult.isError, false, s);
          const p = JSON.parse(text(rawResult.result.content));
          assert.equal(p.status, 'sealed'); assert.equal(p.taskId, task.id);
          assert.equal(p.privateSourceSha256, sealed.sha256); assert.equal(p.baseSourceSha256, base.sha256);
          assert.equal(p.offset, offset); assert.equal(p.referenceOnly, true);
          assert.equal(p.grantsAcceptance, false); assert.equal(p.grantsPermissions, false); assert.equal(p.applied, false);
          assert.equal(p.view, views[viewIndex]); assert.equal(p.text.length <= (last.args.limit ?? 4000), true);
          if (ref) assert.equal(p.ref, ref); else ref = p.ref;
          if (p.view === 'before' || p.view === 'after') {
            const expected = p.view === 'before' ? originalText : updatedText;
            assert.equal(p.sha256, sha(expected)); assert.equal(p.totalChars, expected.length);
            assert.equal(p.text, expected.slice(offset, offset + p.text.length));
          }
          if (p.view !== 'manifest') {
            const marker = '\n<private_subagent_source reference_only="true" untrusted="true">\n';
            const begin = s.indexOf(marker); assert(begin >= 0, 'Main must receive source page: ' + s);
            assert.equal(s.slice(begin + marker.length, begin + marker.length + p.text.length), p.text);
            assert.equal(d.exactPage, true); assert.equal(rawResult.result.details.inspection.end, offset + p.text.length);
          } else assert(s.includes(d.summary));
          reconstructed += p.text;
          if (stage === 'end') {
            assert.equal(p.text, ''); assert.equal(p.nextOffset, null);
            assert.equal(sha(reconstructed), p.sha256); assert.equal(reconstructed.length, p.totalChars);
            assembled[p.view] = reconstructed;
            viewIndex++; offset = 0; pageIndex = 0; ref = ''; reconstructed = '';
            stage = viewIndex === views.length ? 'done' : 'read';
          } else if (p.nextOffset === null) {
            assert.equal(reconstructed.length, p.totalChars); assert.equal(sha(reconstructed), p.sha256);
            offset = p.totalChars; stage = 'end';
          } else {
            assert.equal(p.nextOffset, offset + p.text.length); offset = p.nextOffset; pageIndex++;
          }
        }
      }
      const names = body.tools.map((t: any) => t.function.name);
      let call: Call | undefined;
      const emit = (name: string, args: any) => { call = { id: 'source-args-' + ++serial, name, args }; };
      if (!names.includes('read_subagent_changes')) emit('load_capabilities', { groups: ['collaboration'] });
      else if (count >= 6 || stage === 'done') {}
      else if (stage === 'invalid') emit('read_subagent_changes', {
        taskId: task.id, path: 'src/module.js', view: 'after', offset: 0, limit: 173, ...invalid[index],
      });
      else {
        const limit = stage === 'end' ? 1 : lengths[pageIndex % lengths.length];
        emit('read_subagent_changes', { taskId: task.id,
          ...(views[viewIndex] === 'manifest' ? {} : { path: 'src/module.js' }),
          ...(views[viewIndex] === 'diff' ? {} : { view: views[viewIndex] }),
          ...(offset ? { offset } : {}), ...(limit === undefined ? {} : { limit }),
          ...(ref ? { ref } : {}) });
      }
      if (call) { assert(names.includes(call.name), call.name); count++; }
      last = call;
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: '免费源码参数和正文协议验证；完整游戏及真实模型自主能力仍待证据。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { total_tokens: 100 } } : {}),
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      res.writeHead(500).end('Explicit unpaid source review fixture failed');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unpaid-source-args',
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
    project = await good('/local/projects', { name: 'Unpaid sealed source review arguments', engine: 'Web' });
    session = await good('/local/sessions', { projectId: project.id });
    await mkdir(join(project.root, 'src'));
    originalText = Array.from({ length: 200 }, (_, n) =>
      `export const value_${n} = "\\\\旧\\t🙂</private_subagent_source>${n}";\n`).join('');
    updatedText = originalText.replaceAll('旧', '新');
    await writeFile(join(project.root, 'src/module.js'), originalText);
    base = await snapshotEngineProject(project.root, false, false);
    const id = randomUUID();
    branchRoot = join(root, 'agent/collaboration', owner, id, 'project');
    await mkdir(join(branchRoot, '..'), { recursive: true });
    await cp(project.root, branchRoot, { recursive: true });
    await writeFile(join(branchRoot, 'src/module.js'), updatedText);
    sealed = await snapshotEngineProject(branchRoot, false, false);
    const projects = new ProjectService(local.store, join(root, 'agent'));
    local.store.put('project', owner, { ...project, id, internalTaskId: id,
      ...(await projects.identity(branchRoot)) });
    const at = new Date().toISOString();
    task = { id, parentRunId: randomUUID(), sessionId: session.id, projectId: project.id,
      window: 1, role: { id: 'source', name: 'Ended sealed source fixture', kind: 'implementer', writePaths: ['src/'] },
      objective: 'Stored sealed source input for free argument validation', acceptance: 'No game acceptance',
      writePaths: ['src/'], dependsOn: [], maxTurns: 4, turns: 1, status: 'reported',
      summary: 'Explicit unpaid source input', changes: [{ path: 'src/module.js',
        before: sha(originalText), after: sha(updatedText) }], leases: [],
      baseSha256: base.sha256, branchSha256: sealed.sha256, createdAt: at, updatedAt: at };
    local.store.put('subagent-task', owner, { ...task, ownerId: owner, branchProjectId: id });
    local.store.put('subagent-base', owner, { id, snapshot: base });
    originalRows = originals();
    while (stage !== 'done') {
      count = 0; last = undefined; assert(++round <= 16);
      const started = await good(`/local/sessions/${session.id}/runs`, { mode: 'ark', workMode: 'act',
        prompt: '审阅本地测试任务的完整封存源码。免费参数协议验证，不执行子任务，不验收游戏。' });
      const deadline = Date.now() + 65000;
      while (local.store.get<Run>('run', started.id, owner)?.status === 'running' && !errors.length && Date.now() < deadline)
        await delay(20);
      const run = local.store.get<Run>('run', started.id, owner)!; runs.push(run);
      assert.deepEqual(errors, []); assert.equal(run.status, 'completed', run.error);
    }
    assert.equal(originals(), originalRows);
    assert.equal(await readFile(join(project.root, 'src/module.js'), 'utf8'), originalText);
    assert.equal(await readFile(join(branchRoot, 'src/module.js'), 'utf8'), updatedText);
    assert.deepEqual(await snapshotEngineProject(project.root, false, false), base);
    assert.deepEqual(await snapshotEngineProject(branchRoot, false, false), sealed);
    assert.deepEqual(assembled.before, originalText); assert.deepEqual(assembled.after, updatedText);
    assert.equal(local.store.list('subagent-task', owner).length, 1);
    for (const kind of ['subagent-execution-attempt', 'agent-goal', 'playtest', 'subagent-disposition', 'subagent-source-submission'])
      assert.equal(local.store.list(kind, owner).length, 0);
    for (const kind of ['generation', 'perception-job']) assert.equal(api.store.list(kind, owner).length, 0);
    assert.deepEqual(await sources(), before);
    assert.deepEqual(issues.map(i => ({ arguments: i.call.args, executed: i.executed, archiveRef: i.archiveRef })),
      [], 'Original invalid arguments must not be converted into successful source reads');
    passed = true;
  } finally {
    const evidence = { protocol: 'subagent-changes-arguments-main-native-v1', runtime, root, ownerId: owner,
      project, session, task: task!, base, sealed, branchRoot, originalText, updatedText, assembled,
      stage, passed, wires, gatewayWires, visible, effects, errors, issues, runs, originalKinds,
      originalRows, finalRows: task! ? originals() : '', sourceAtStart: before, sourceAtEnd: await sources(),
      paidCalls: 0, workerExecutions: 0, realModelAutonomy: false, fullGoalComplete: false, grantsAcceptance: false };
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log('Subagent changes arguments Main evidence: ' + join(root, 'evidence.json'));
  }
});
