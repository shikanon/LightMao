import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { EngineService } from '../apps/agent/engines.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import type { EngineJob, Run, ToolDetail } from '../packages/shared/types.ts';

const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const runtimeSourcePaths = [
  'apps/agent/engine-runner.ts', 'apps/agent/engines.ts', 'apps/agent/engine-tools.ts',
  'apps/agent/playtest-tools.ts', 'apps/agent/playtests.ts', 'packages/shared/types.ts',
  'tests/godot-source-pin-native.test.ts', 'dist/agent/engine-worker.js', 'dist/runtime/file-worker.cjs',
];
const runtimeSources = () => Promise.all(runtimeSourcePaths.map(async path => ({
  path: resolve(path), sha256: sha(await readFile(resolve(path))),
})));
// Independent input counter. Never copied to a recording evaluation project.
const files = {
  'project.godot': '[application]\nconfig/name="Source pin fixture"\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
  'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="SourcePinFixture" type="Node2D"]\nscript = ExtResource("1")\n',
  'main.gd': `extends Node2D
var presses := 0
func _input(event):
\tif event is InputEventKey and event.pressed and not event.echo:
\t\tpresses += 1
func lightmao_observe():
\treturn {"presses":presses}
func lightmao_actions():
\treturn [] if presses else [{"id":"start","label":"Start","key":"SPACE","frames":2}]
`,
};

test('Godot source pin binds actual snapshots, rejects races before execution and preserves original requests',
  { skip: !available, timeout: 90000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-godot-source-pin-')));
    const store = new Store(join(root, 'local.sqlite'));
    const projects = new ProjectService(store, root), executor = new IsolatedExecutor(root);
    const engines = new EngineService(store, root, executor, projects, godot);
    const owner = randomUUID(), session = randomUUID(), runId = randomUUID();
    const requests: { body: string; sha256: string }[] = [];
    const backend = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const part of req) chunks.push(Buffer.from(part));
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ body, sha256: sha(body) });
      const data = JSON.parse(body);
      const answers = Object.fromEntries(Object.entries(data.questions).map(([id, raw]) => {
        const q = raw as { criteria: Record<string, unknown> };
        const keys = Object.keys(q.criteria);
        const choice = id === 'operation' ? 'PRESS_KEY' : keys[0];
        return [id, { type: 'choice', choice, confidence: 1,
          probabilities: Object.fromEntries(keys.map(key => [key, key === choice ? 1 : 0])) }];
      }));
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        requestId: 'unbilled-source-pin-' + requests.length, model: 'local-protocol-fixture', answers,
      }));
    });
    await new Promise<void>(done => backend.listen(0, '127.0.0.1', done));
    const service = new PlaytestService(store, root, executor, projects,
      `http://127.0.0.1:${(backend.address() as { port: number }).port}`, undefined, engines);
    const evidence: Record<string, unknown> = {
      protocol: 'godot-source-pin-direct-fixture-v1', root, ownerId: owner, runId, sessionId: session,
      paidCalls: 0, grantsAcceptance: false, fullGoalComplete: false,
      runtime: { mode: 'working-tree', sources: await runtimeSources() },
      sources: [], cases: [], requests,
    };
    t.after(async () => {
      evidence.jobs = store.list('engine-job', owner);
      evidence.playtests = store.list('playtest', owner);
      evidence.inputs = store.list('godot-playtest-input', owner);
      await service.close(); await engines.close(); await executor.close();
      backend.closeAllConnections();
      await new Promise<void>(done => backend.close(() => done()));
      store.close();
      await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
      console.log('Godot source-pin direct evidence: ' + join(root, 'evidence.json'));
    });
    assert((await executor.ready()).available);
    const project = await projects.create(owner, {
      name: 'Source pin native evidence', engine: 'Godot', description: 'Unbilled independent fixture',
    });
    evidence.project = project;
    for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
    const fingerprint = () => executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {});
    const source = await fingerprint();
    evidence.original = source;
    evidence.sources = Object.entries(files).map(([path, text]) => ({ path, text, sha256: sha(text) }));
    const grant = await engines.prepare(owner, project.id);
    await engines.confirm(owner, project.id, grant.grantId);
    const cases = evidence.cases as Record<string, unknown>[];
    async function execute(name: string, raw: Record<string, unknown>, authorize = async () => {}) {
      const started = await engines.start(owner, project.id, raw, authorize, runId);
      const final = await engines.wait(owner, started.id);
      cases.push({ name, args: raw, job: final });
      return final;
    }
    const pinned = { action: 'run', frames: 2, timeoutSeconds: 30, requestId: 'pinned-run',
      expectedSourceSha256: source.sha256 };
    const same = await execute('same-source-run', pinned);
    assert.equal(same.status, 'completed', JSON.stringify(same));
    assert.equal(same.snapshot?.sha256, source.sha256);
    assert.deepEqual(same.phases.map(p => [p.name, p.code, p.errorCount]),
      [['import', 0, 0], ['run', 0, 0]]);
    await writeFile(join(project.root, 'external.txt'), 'external bytes after original request');
    const changed = await fingerprint();
    evidence.changed = changed;
    const replay = await execute('same-request-original-result', pinned);
    assert.equal(replay.id, same.id);
    await assert.rejects(engines.start(owner, project.id, {
      ...pinned, expectedSourceSha256: changed.sha256,
    }, async () => {}, runId), /同一请求/);
    async function noExecution(job: EngineJob, expected: string, actual: string) {
      assert.equal(job.status, 'failed', JSON.stringify(job));
      assert.equal(job.code, 'ENGINE_SOURCE_MISMATCH');
      assert.equal(job.snapshot?.sha256, actual);
      assert.notEqual(actual, expected);
      assert.deepEqual(job.phases, []); assert.deepEqual(job.artifacts, []);
      assert.equal(job.verification, 'not_run');
      assert.equal(store.get('engine-driver', job.id, owner), undefined);
      assert.equal(store.list<{ jobId: string }>('godot-playtest-observation', owner)
        .filter(o => o.jobId === job.id).length, 0);
      assert.equal(store.list<{ jobId: string }>('godot-playtest-input', owner)
        .filter(o => o.jobId === job.id).length, 0);
      const input = store.get<EngineSnapshot>('engine-input', job.id, owner)!;
      assert.equal(sha(JSON.stringify(input.files)), actual);
    }
    const stale = await execute('stale-run', { ...pinned, requestId: 'stale-run' });
    await noExecution(stale, source.sha256, changed.sha256);
    let calls = 0;
    const raced = await execute('request-to-snapshot-race', {
      ...pinned, requestId: 'race-run', expectedSourceSha256: changed.sha256,
    }, async () => {
      if (++calls === 1) await writeFile(join(project.root, 'race.txt'), 'changed during authorization');
    });
    const racedSource = await fingerprint();
    evidence.raced = racedSource;
    await noExecution(raced, changed.sha256, racedSource.sha256);
    const playArgs = {
      requestId: 'stale-playtest', expectedSourceSha256: source.sha256,
      goal: 'Exercise the requested source version with one physical key',
      maxDurationSeconds: 30, maxSteps: 2,
      stopWhen: { all: [{ field: 'presses', op: 'eq', value: 1 }] },
      assertions: [{ field: 'presses', op: 'eq', value: 1 }],
    };
    const failedStart = await service.startGodot(owner, project.id, session, playArgs,
      'unbilled-loopback', async () => {}, runId);
    const failedPlay = await service.wait(owner, failedStart.id);
    cases.push({ name: 'stale-playtest', args: playArgs, playtest: failedPlay });
    assert.equal(failedPlay.status, 'failed', JSON.stringify(failedPlay));
    assert.equal(failedPlay.sourceSha256, racedSource.sha256);
    assert.equal(failedPlay.inputActions, 0); assert.equal(failedPlay.steps, 0);
    assert.equal(requests.length, 0);
    await noExecution(engines.get(owner, failedPlay.engineJobId!), source.sha256, racedSource.sha256);
    const currentArgs = { ...playArgs, requestId: 'current-playtest', expectedSourceSha256: racedSource.sha256 };
    const currentStart = await service.startGodot(owner, project.id, session, currentArgs,
      'unbilled-loopback', async () => {}, runId);
    const currentPlay = await service.wait(owner, currentStart.id);
    cases.push({ name: 'current-playtest', args: currentArgs, playtest: currentPlay });
    assert.equal(currentPlay.status, 'passed', JSON.stringify(currentPlay));
    assert.equal(currentPlay.sourceSha256, racedSource.sha256);
    assert.equal(currentPlay.inputActions, 1);
    assert.equal(currentPlay.lastObservedState?.presses, 1);
    assert.equal(requests.length, 1);
    assert.equal((await service.startGodot(owner, project.id, session, currentArgs,
      'unbilled-loopback', async () => {}, runId)).id, currentPlay.id);
    await assert.rejects(service.startGodot(owner, project.id, session,
      { ...currentArgs, expectedSourceSha256: source.sha256 }, 'unbilled-loopback', async () => {}, runId), /同一/);
    const legacy = await execute('unpinned-legacy-run', {
      action: 'run', frames: 2, timeoutSeconds: 30, requestId: 'legacy-run',
    });
    assert.equal(legacy.status, 'completed', JSON.stringify(legacy));
    assert.equal(legacy.snapshot?.sha256, racedSource.sha256);
    for (const value of ['short', 'A'.repeat(64), 'a'.repeat(65), 123]) {
      await assert.rejects(engines.start(owner, project.id, { ...pinned, requestId: randomUUID(),
        expectedSourceSha256: value }, async () => {}, runId));
      await assert.rejects(service.startGodot(owner, project.id, session,
        { ...playArgs, requestId: randomUUID(), expectedSourceSha256: value },
        'unbilled-loopback', async () => {}, runId));
    }
    assert.equal(await readFile(join(project.root, 'main.gd'), 'utf8'), files['main.gd']);
    evidence.verified = true;
  });

test('ordinary Main reads a current native SHA, sees original mismatch evidence and chooses a new pinned playtest',
  { skip: !available, timeout: 90000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-godot-source-pin-main-')));
    type Http = { body: string; sha256: string; reply?: { body: string; sha256: string; bytes: number } };
    const requests: Http[] = [];
    const decisions: Http[] = [];
    const errors: string[] = [];
    let mainTurn = 0, sourceSha256 = '', failedPlaytestId = '';
    const oldSha256 = sha('explicitly older independent source version');
    let api: Awaited<ReturnType<typeof createApi>> | undefined;
    let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
    let owner = '', sessionId = '', projectId = '', final: Run | undefined;
    let gatewayRequests: ReturnType<typeof captureNativeGatewayBodies> = [];
    const evaluatedSources = await runtimeSources();
    const toolText = (body: any) => body.messages.filter((m: any) => m.role === 'tool')
      .map((m: any) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = JSON.parse(raw);
        if (req.url === '/api/v1/systemone') {
          const captured: Http = { body: raw, sha256: sha(raw) };
          decisions.push(captured);
          const answers = Object.fromEntries(Object.entries(body.questions).map(([id, raw]) => {
            const q = raw as { criteria: Record<string, unknown> };
            const keys = Object.keys(q.criteria), choice = id === 'operation' ? 'PRESS_KEY' : keys[0];
            return [id, { type: 'choice', choice, confidence: 1,
              probabilities: Object.fromEntries(keys.map(key => [key, key === choice ? 1 : 0])) }];
          }));
          const reply = JSON.stringify({
            requestId: 'unbilled-main-native-source-pin-' + decisions.length,
            model: 'local-protocol-fixture', answers,
          });
          captured.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
          res.writeHead(200, { 'content-type': 'application/json' }).end(reply);
          return;
        }
        assert.equal(req.url, '/chat/completions');
        const captured: Http = { body: raw, sha256: sha(raw) };
        requests.push(captured);
        const names = body.tools.map((t: any) => t.function.name);
        const previous = toolText(body);
        let call: { name: string; args: Record<string, unknown> } | undefined;
        switch (mainTurn++) {
          case 0:
            call = { name: 'inspect_godot_integration', args: {} };
            break;
          case 1:
            sourceSha256 = previous.match(/"sourceSnapshotSha256"\s*:\s*"([a-f0-9]{64})"/u)![1];
            assert(names.includes('run_godot'));
            assert(body.tools.find((t: any) => t.function.name === 'run_godot')
              .function.parameters.properties.expectedSourceSha256);
            call = { name: 'run_godot', args: {
              action: 'run', frames: 2, timeoutSeconds: 30, expectedSourceSha256: sourceSha256,
            } };
            break;
          case 2:
            assert(previous.includes(sourceSha256));
            assert(previous.includes('process_only'));
            assert(body.tools.find((t: any) => t.function.name === 'run_godot_playtest')
              .function.parameters.properties.expectedSourceSha256);
            call = { name: 'run_godot_playtest', args: {
              expectedSourceSha256: oldSha256, goal: 'Check the explicitly requested older source',
              maxDurationSeconds: 30, maxSteps: 2,
              assertions: [{ field: 'presses', op: 'eq', value: 1 }],
            } };
            break;
          case 3: {
            assert.match(previous, /实际快照不符/);
            assert.equal(decisions.length, 0);
            const failed = local!.store.list<any>('playtest', owner).find(j => j.status === 'failed');
            assert(failed);
            failedPlaytestId = failed.id;
            call = { name: 'read_playtest_log', args: { jobId: failed.id, view: 'raw' } };
            break;
          }
          case 4:
            assert(previous.includes(failedPlaytestId));
            call = { name: 'inspect_godot_integration', args: {} };
            break;
          case 5:
            assert(previous.includes(sourceSha256));
            call = { name: 'run_godot_playtest', args: {
              expectedSourceSha256: sourceSha256, goal: 'Exercise the currently inspected source with one physical key',
              maxDurationSeconds: 30, maxSteps: 2,
              stopWhen: { all: [{ field: 'presses', op: 'eq', value: 1 }] },
              assertions: [{ field: 'presses', op: 'eq', value: 1 }],
            } };
            break;
          case 6:
            assert.match(previous, /"presses"\s*:\s*1/u);
            assert.match(previous, /"driver_inputs"\s*:\s*1/u);
            assert.equal(decisions.length, 1);
            break;
          default: throw Error('Unexpected extra Main request');
        }
        if (call) assert(names.includes(call.name), `Missing ${call.name}`);
        const delta = call ? { role: 'assistant', tool_calls: [{
          index: 0, id: 'source-pin-main-' + mainTurn, type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        }] } : { role: 'assistant',
          content: '当前指定版本取得一次真实输入，完整录屏玩法与视听复刻尚未验收。' };
        const frame = (delta: unknown, stop: string | null) => 'data: ' + JSON.stringify({
          id: 'unbilled-source-pin-main-fixture', object: 'chat.completion.chunk', model: 'local-fixture',
          choices: [{ index: 0, delta, finish_reason: stop }],
          ...(stop ? { usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } } : {}),
        }) + '\n\n';
        const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        captured.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
      } catch (error) {
        errors.push(String(error)); res.writeHead(500).end('source-pin fixture failed');
      }
    });
    let passed = false, project: any;
    try {
      await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
      api = await createApi({
        dataDir: join(root, 'api'), demo: true, arkKey: 'unbilled-loopback-source-pin',
        arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      });
      gatewayRequests = captureNativeGatewayBodies(api.app);
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      local = await createLocalAgent({
        dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, godotPath: godot, tickMs: 3600000,
      });
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id;
      const headers = { authorization: 'Bearer ' + login.token };
      async function good(url: string, payload?: object) {
        const response = await local!.app.inject({
          method: payload ? 'POST' : 'GET', url, headers, payload,
        });
        assert.equal(response.statusCode, 200, response.body); return response.json();
      }
      await good('/local/bootstrap');
      project = await good('/local/projects', { name: 'Ordinary Main native source version', engine: 'Godot' });
      projectId = project.id;
      for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
      const grant = await local.engines.prepare(owner, projectId);
      await local.engines.confirm(owner, projectId, grant.grantId);
      const session = await good('/local/sessions', { projectId });
      sessionId = session.id;
      const initial = await good(`/local/sessions/${sessionId}/runs`, {
        mode: 'ark', workMode: 'act',
        prompt: '验证已有 Godot 工程。核对静态入口后按完整源码SHA运行及试玩，读取错误原日志后由你重新决定版本。保持原工程不变，完整录屏复刻仍需后续验证。',
      });
      const deadline = Date.now() + 75000;
      while (Date.now() < deadline && local.store.get<Run>('run', initial.id, owner)?.status === 'running' && !errors.length)
        await delay(20);
      final = local.store.get<Run>('run', initial.id, owner)!;
      assert.deepEqual(errors, []);
      assert.equal(final.status, 'completed', JSON.stringify(final));
      assert.equal(mainTurn, 7);
      const tools = local.store.list<ToolDetail>('tool-detail', owner);
      assert.deepEqual(tools.map(t => t.name), ['inspect_godot_integration', 'run_godot', 'run_godot_playtest',
        'read_playtest_log', 'inspect_godot_integration', 'run_godot_playtest']);
      const jobs = local.store.list<EngineJob>('engine-job', owner);
      assert.equal(jobs.length, 3);
      assert.equal(jobs[1].code, 'ENGINE_SOURCE_MISMATCH');
      assert.deepEqual(jobs[1].phases, []);
      assert(jobs.every(j => j.snapshot?.sha256 === sourceSha256));
      const plays = local.store.list<any>('playtest', owner);
      assert.equal(plays.length, 2);
      assert.equal(plays[0].inputActions, 0); assert.equal(plays[0].steps, 0);
      assert.equal(plays[0].expectedSourceSha256, oldSha256);
      assert.equal(plays[1].status, 'passed'); assert.equal(plays[1].inputActions, 1);
      assert.equal(plays[1].expectedSourceSha256, sourceSha256);
      for (const [path, text] of Object.entries(files))
        assert.equal(await readFile(join(project.root, path), 'utf8'), text);
      assert.deepEqual(api.store.list('generation', owner), []);
      assert.deepEqual(api.store.list('perception-job', owner), []);
      assert.deepEqual(local.store.list('agent-goal', owner), []);
      passed = true;
    } finally {
      const data = {
        protocol: 'godot-source-pin-main-fixture-v1', root, passed, ownerId: owner, sessionId, projectId,
        project, final, sourceSha256, oldSha256, failedPlaytestId, requests, decisions, gatewayRequests, errors,
        runtime: { mode: 'working-tree', sources: evaluatedSources }, files,
        paidCalls: 0, grantsAcceptance: false, fullGoalComplete: false,
        jobs: local?.store.list('engine-job', owner), playtests: local?.store.list('playtest', owner),
        tools: local?.store.list('tool-detail', owner),
      };
      await local?.app.close(); await api?.app.close();
      upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      await writeFile(join(root, 'evidence.json'), JSON.stringify(data, null, 2));
      console.log('Godot source-pin Main evidence: ' + join(root, 'evidence.json'));
    }
  });
