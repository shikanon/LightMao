import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, writeFile, mkdir, access } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { engineRunSchema } from '../apps/agent/engine-runner.ts';
import { engineExecution } from '../apps/agent/execution-observation.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { createApi } from '../apps/api/server.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';
import { loadReferenceRuntime, authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { EngineJob, Run, ToolDetail, Skill } from '../packages/shared/types.ts';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const goodPath = 'gameplay/library.gd', brokenPath = 'runtime/view.gd';
const goodSource = `extends RefCounted
func _init() -> void:
	DirAccess.make_dir_recursive_absolute("res://lightmao_artifacts")
	var f = FileAccess.open("res://lightmao_artifacts/instance-ran.txt", FileAccess.WRITE)
	f.store_string("A compiler check must not instantiate this class")
func measure(value: int) -> int:
	return value + 1
`;
const badLine = 'var broken: int = "not-an-integer"';
const fixedLine = 'var broken: int = 2';
const brokenSource = `extends Node2D\n${badLine}\nfunc measure() -> int:\n\treturn broken\n`;
const configuration = '[application]\nconfig/name="Independent compilation fixture"\nrun/main_scene="res://missing.tscn"\n';
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : JSON.stringify(v);

function respond(res: ServerResponse, call?: { id: string; name: string; args: object }, content?: string) {
  const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.args) } }] } :
    { role: 'assistant', content: content ?? '编译诊断已归档；运行、输入、画面、动作和完整同步音频仍待实际验证。' };
  const frame = (value: object, finish: string | null) => 'data: ' + JSON.stringify({
    id: 'explicit-unbilled-independent-gdscript-check', choices: [{ index: 0, delta: value, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 } } : {}),
  }) + '\n\n';
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
}

test('independent compiler action requires a relative script and has no scene or window authority', () => {
  const base = { action: 'check_script', script: 'gameplay/library.gd', requestId: 'compiler-fixture' };
  assert.equal(engineRunSchema.parse(base).script, base.script);
  for (const change of [
    { script: undefined }, { script: '../foreign.gd' }, { script: '/tmp/foreign.gd' },
    { script: 'res://foreign.gd' }, { script: 'a\\b.gd' }, { script: 'scene.tscn' },
    { visible: true }, { argv: ['--editor'] }, { movieCapture: { width: 240, height: 240 } },
  ]) assert.throws(() => engineRunSchema.parse({ ...base, ...change }));
  assert.throws(() => engineRunSchema.parse({ ...base, action: 'validate' }));
});

test('compiler skill migrates only the exact prior stock and preserves disabled and custom content', async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-godot-compiler-skill-'));
  const api = await createApi({ dataDir: root, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === 'game-implementation')!;
    const original = (await readFile(new URL('./fixtures/game-implementation-pre-json-selection.md', import.meta.url), 'utf8')).trimEnd();
    const previous = original.split('\n').filter(line => !line.startsWith('Godot独立模块交付前') &&
      !line.startsWith('Godot事件接口取证') && !line.startsWith('Godot状态返回交接取证')).join('\n');
    assert.equal(hash(previous), '77af3beae00e0d2a34848e6161e16d8c3fddc79c23b6b7e8c91e2af67ddd2a84');
    api.store.put('skill', owner, { ...stock, content: previous, enabled: false, revision: 14 });
    const custom = { ...stock, id: randomUUID(), content: 'Custom compiler guidance', enabled: false, revision: 9 };
    api.store.put('skill', owner, custom);
    api.store.remove('skill-upgrade', owner + ':game-godot-independent-script-check-v1', owner);
    const response = await api.app.inject({ method: 'GET', url: '/api/bootstrap', headers });
    assert.equal(response.statusCode, 200);
    const current = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.equal(current.content, gameDevelopmentSkills.find(s => s.slug === stock.slug)!.content);
    assert.equal(current.enabled, false);
    assert.equal(current.revision, 15);
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    await api.app.inject({ method: 'GET', url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('skill', stock.id, owner), current);
  } finally { await api.app.close(); }
});

test('actual Main obtains independent native compiler diagnostics and repairs only its current module',
  { timeout: 120000 }, async t => {
    assert.equal(process.platform, 'darwin', 'This native evidence requires the installed macOS sandbox');
    const godotPath = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
    await access(godotPath);
    const root = await realpath(await mkdtemp('/tmp/lm-godot-script-check-native-'));
    const runtime = await loadReferenceRuntime(process.env.LIGHTMAO_GODOT_SCRIPT_CHECK_RUNTIME_ROOT,
      process.env.LIGHTMAO_GODOT_SCRIPT_CHECK_RUNTIME_SHA256);
    const rawRequests: any[] = [], errors: string[] = [];
    let api: any, local: any, owner = '', project: any, session: any, goal: any;
    let stage = 0, originalRefusal: any, final: Run | undefined, gatewayRawRequests: any[] = [];
    let boundaries: any, saved = false;
    const tool = (id: string): ToolDetail | undefined =>
      local.store.list('tool-detail', owner).find((d: ToolDetail) => d.toolCallId === id);
    const job = (id: string): EngineJob | undefined => {
      const detail = tool(id);
      if (!detail) return;
      const value = JSON.parse(local.store.get('tool-payload', detail.id, owner).text);
      let body: any;
      try { body = JSON.parse(text(value.result.content)); }
      catch (error) {
        // Pi's actual declaration rejection is plain text, not an engine job.
        if (detail.isError) return;
        throw error;
      }
      return body.id ? local.engines.get(owner, body.id) : undefined;
    };
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString();
        rawRequests.push({ path: req.url, body: raw, bytes: Buffer.byteLength(raw), sha256: hash(raw) });
        const body = JSON.parse(raw), system = body.messages.filter((m: any) => m.role === 'system')
          .map((m: any) => text(m.content)).join('\n');
        if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
          respond(res, undefined, JSON.stringify({ summary: '独立编译与原生失败已归档；全部运行及保真仍未验收。' }));
          return;
        }
        if (body.tool_choice?.function?.name === 'update_plan') {
          respond(res, { id: 'compiler-plan', name: 'update_plan', args: {
            objective: goal.objective, contractHash: goal.contractHash,
            steps: [{ id: 'compile', text: '核对已有库脚本的实际编译诊断',
              acceptance: '编译仅为诊断；运行、真实输入、画面、动作和完整同步声音仍须验证', status: 'in_progress' }],
          } });
          return;
        }
        stage++;
        const calls: { id: string; name: string; args: object }[] = [
          { id: 'read-original-library', name: 'read_file', args: { path: goodPath, limit: 4000 } },
          { id: 'check-before-config', name: 'run_godot', args: { action: 'check_script', script: goodPath, timeoutSeconds: 30 } },
          { id: 'read-compiler-log', name: 'read_engine_log', args: {} as object },
          { id: 'author-missing-scene-config', name: 'write_file', args: { path: 'project.godot', content: configuration } },
          { id: 'ordinary-import-failure', name: 'run_godot', args: { action: 'validate', timeoutSeconds: 30 } },
          { id: 'read-original-view', name: 'read_file', args: { path: brokenPath, limit: 4000 } },
          { id: 'check-broken-view', name: 'run_godot', args: { action: 'check_script', script: brokenPath, timeoutSeconds: 30 } },
          { id: 'repair-own-view', name: 'edit_file', args: {
            path: brokenPath, expectedSha256: hash(brokenSource), oldText: badLine, newText: fixedLine,
          } },
          { id: 'check-repaired-view', name: 'run_godot', args: { action: 'check_script', script: brokenPath, timeoutSeconds: 30 } },
          { id: 'reject-compiler-as-completion', name: 'complete_goal', args: {} as object },
        ];
        if (stage === 3) {
          const checked = job('check-before-config');
          if (!checked) {
            originalRefusal = tool('check-before-config');
            respond(res); return;
          }
          assert.equal(checked.status, 'completed', JSON.stringify(checked));
          assert.deepEqual(checked.phases.map(p => p.name), ['check_script']);
          assert.equal(checked.verification, 'process_only');
          assert(!checked.snapshot!.fileCount || !local.store.get('engine-input', checked.id, owner)
            .files.some((f: any) => f.path === 'project.godot'));
          assert(body.messages.some((m: any) => text(m.content).includes('check_script')),
            'The actual next Main request must retain its compiler receipt');
          const props = body.tools.find((v: any) => v.function.name === 'run_godot').function.parameters;
          assert(JSON.stringify(props).includes('check_script'));
          calls[2].args = { jobId: checked.id, offset: 0, limit: 4000 };
        }
        if (stage === 6) {
          const imported = job('ordinary-import-failure')!;
          assert.equal(imported.status, 'failed');
          assert.deepEqual(imported.phases.map(p => p.name), ['import']);
          assert(imported.diagnostics.some(s => s.includes('missing.tscn')));
        }
        if (stage === 8) {
          const broken = job('check-broken-view')!;
          assert.equal(broken.status, 'failed');
          assert.equal(broken.phases[0].code, 0, 'Native code0 cannot hide compiler errors');
          assert(broken.phases[0].errorCount > 0);
          assert(broken.diagnostics.some(s => s.includes('Parse Error') && s.includes(brokenPath + ':2')));
          assert(system.includes('Parse Error') || body.messages.some((m: any) => text(m.content).includes('Parse Error')));
        }
        if (stage === 10) {
          const repaired = job('check-repaired-view')!;
          assert.equal(repaired.status, 'completed', JSON.stringify(repaired));
          assert(repaired.phases.every(p => p.errorCount === 0));
          calls[9].args = { contractHash: goal.contractHash, evidence: [
            { kind: 'file', ref: brokenPath }, { kind: 'engine-job', ref: repaired.id },
          ] };
        }
        if (stage === 11) {
          assert.equal(tool('reject-compiler-as-completion')?.isError, true,
            'Successful compilation must not become completion evidence, including artifact Goals');
          respond(res); return;
        }
        assert(stage <= calls.length, 'Unexpected extra Main stage');
        respond(res, calls[stage - 1]);
      } catch (error) {
        errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
        respond(res, undefined, '本地协议夹具未满足断言；不授予验收。');
      }
    });
    t.after(async () => {
      await local?.app.close();
      await api?.app.close();
      upstream.closeAllConnections();
      if (upstream.listening) await new Promise<void>(done => upstream.close(() => done()));
      if (!saved) console.log(JSON.stringify({ retainedRoot: root, paidCalls: 0, stage, errors }));
    });
    try {
      await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
      api = await runtime.createApi({ dataDir: join(root, 'api'), demo: true,
        arkKey: 'explicit-unbilled-script-check', arkBase: 'http://127.0.0.1:' +
          (upstream.address() as { port: number }).port });
      gatewayRawRequests = captureNativeGatewayBodies(api.app);
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      local = await runtime.createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin,
        godotPath, tickMs: 3600000 });
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id;
      const headers = { authorization: 'Bearer ' + login.token };
      const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => {
        const response = await (url.startsWith('/api/') ? api.app : local.app).inject({ method, url, headers, payload });
        assert.equal(response.statusCode, 200, response.body); return response.json();
      };
      await call('GET', '/local/bootstrap');
      await call('PATCH', '/api/plugins/godot', { installed: true, enabled: true });
      project = await call('POST', '/local/projects', { name: 'Independent GDScript fixture', engine: 'Godot' });
      await mkdir(join(project.root, 'gameplay')); await mkdir(join(project.root, 'runtime'));
      await writeFile(join(project.root, goodPath), goodSource);
      await writeFile(join(project.root, brokenPath), brokenSource);
      await writeFile(join(project.root, '.private.gd'), 'PRIVATE_SCRIPT_CHECK_CANARY');
      await writeFile(join(project.root, 'secrets.gd'), 'PROTECTED_SCRIPT_CHECK_CANARY');
      const grant = await call('POST', `/local/projects/${project.id}/engine/prepare`, {});
      const connection = await call('POST', `/local/projects/${project.id}/engine`, { grantId: grant.grantId });
      session = await call('POST', '/local/sessions', { projectId: project.id });
      goal = local.workflows.create(owner, session.id, project.id,
        '使用 Godot 核对并修复已有库模块的编译问题；运行、真实输入、画面、动作和完整同步音频仍需另行验证', 'ark',
        { evidencePolicy: 'artifact' });
      const main = await call('POST', `/local/sessions/${session.id}/runs`,
        { prompt: '继续', mode: 'ark', workMode: 'goal', goalId: goal.id });
      const deadline = Date.now() + 90000;
      while ((final = local.store.get('run', main.id, owner)).status === 'running') {
        assert(Date.now() < deadline, 'Main did not settle'); await delay(20);
      }
      if (!originalRefusal && errors.length === 0) {
        assert.equal(stage, 11, 'Main must finish the complete diagnostic chain before boundary probes');
        const originalCheck = job('check-before-config')!;
        const exact = { action: 'check_script', script: goodPath, timeoutSeconds: 30,
          requestId: main.id + ':check-before-config' };
        const reused = await local.engines.start(owner, project.id, exact, async () => {}, main.id, connection.revision);
        assert.equal(reused.id, originalCheck.id);
        await assert.rejects(local.engines.start(owner, project.id, { ...exact, script: brokenPath },
          async () => {}, main.id, connection.revision), { statusCode: 409 });
        assert.throws(() => local.engines.logs(owner, originalCheck.id, {}, new Set([randomUUID()])), { statusCode: 403 });
        assert.throws(() => local.engines.get(randomUUID(), originalCheck.id), { statusCode: 404 });
        const rejected: EngineJob[] = [];
        for (const script of ['runtime/missing.gd', 'secrets.gd']) {
          const started = await local.engines.start(owner, project.id,
            { action: 'check_script', script, requestId: 'target-' + script }, async () => {}, main.id, connection.revision);
          const ended = await local.engines.wait(owner, started.id);
          assert.equal(ended.status, 'failed'); assert.equal(ended.phases.length, 0);
          rejected.push(ended);
        }
        await call('PATCH', `/local/projects/${project.id}/engine`, { enabled: false, revision: connection.revision });
        await assert.rejects(local.engines.start(owner, project.id,
          { ...exact, requestId: 'disabled-compiler' }, async () => {}, main.id), { statusCode: 403 });
        boundaries = { reusedJobId: reused.id, changedRequestRejected: true, foreignRunLogRejected: true,
          foreignOwnerRejected: true, rejectedTargets: rejected, disabledEngineRejected: true };
        const checked = job('check-repaired-view')!;
        assert.equal(engineExecution(checked), undefined);
        assert.equal(await readFile(join(project.root, goodPath), 'utf8'), goodSource);
        assert.equal(await readFile(join(project.root, brokenPath), 'utf8'), brokenSource.replace(badLine, fixedLine));
        assert.equal(await readFile(join(project.root, 'project.godot'), 'utf8'), configuration);
        await assert.rejects(access(join(project.root, '.godot')), { code: 'ENOENT' });
        await assert.rejects(access(join(project.root, 'lightmao_artifacts')), { code: 'ENOENT' });
        assert(local.store.list('engine-job', owner).every((j: EngineJob) =>
          !j.artifacts.some(a => a.path === 'instance-ran.txt')));
        const checkpoints = local.store.list('goal-checkpoint', owner).filter((c: any) => c.goalId === goal.id);
        const checkArgs = [goodPath, brokenPath, brokenPath].map(script =>
          goalDigest({ action: 'check_script', script, timeoutSeconds: 30 }));
        const checkPoints = checkpoints.filter((c: any) => c.input.operation?.name === 'run_godot' &&
          checkArgs.includes(c.input.operation.argsSha256));
        assert.equal(checkPoints.length, 3, 'Bind all three actual check tool checkpoints');
        assert(checkPoints.every((c: any) => !c.input.execution &&
          !c.input.verifiedEvidence?.some((e: any) => e.kind === 'engine-job')));
        assert(local.workflows.goal(owner, session.id).runtime.validationDebt > 0);
        assert(!local.workflows.goal(owner, session.id).completionCandidate);
        assert.equal(local.store.list('playtest', owner).length, 0);
      }
    } finally {
      await local?.app.close(); local = undefined;
      const dbPath = join(root, 'agent/local.sqlite'), cloudPath = join(root, 'api/server.sqlite');
      const db = new DatabaseSync(dbPath, { readOnly: true });
      const kinds = ['run', 'agent-goal', 'agent-plan', 'goal-contract', 'goal-checkpoint',
        'engine-job', 'engine-log', 'engine-input', 'engine-request', 'tool-detail', 'tool-payload',
        'trace-head', 'trace-event', 'trace-payload', 'trace-blob', 'project', 'playtest'];
      const records = Object.fromEntries(kinds.map(k => [k, db.prepare('SELECT data FROM records WHERE kind=? AND owner=?')
        .all(k, owner).map((r: any) => JSON.parse(r.data))]));
      db.close();
      await api?.app.close(); api = undefined;
      await writeFile(join(root, 'evidence.json'), JSON.stringify({
        protocol: 'unbilled-native-godot-independent-script-check-v1', evaluatedRuntime: runtime.identity,
        exitAuthentication: runtime.identity.mode === 'frozen-release'
          ? await authenticateReferenceRuntime(runtime.identity.root, runtime.identity.sha256) : undefined,
        root, owner, project, sessionId: session?.id, goalId: goal?.id, final, stage, originalRefusal,
        errors, rawRequests, gatewayRawRequests, records, boundaries, source: {
          goodPath, goodSource, brokenPath, brokenSource, badLine, fixedLine, configuration,
        }, databases: [{ path: dbPath, sha256: hash(await readFile(dbPath)) },
          { path: cloudPath, sha256: hash(await readFile(cloudPath)) }],
        cleanupComplete: true, paidCalls: 0, originalCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false,
      }, null, 2));
      saved = true;
      console.log(JSON.stringify({ evidence: join(root, 'evidence.json'), stage, originalRefusal: !!originalRefusal, errors, paidCalls: 0 }));
    }
    assert.deepEqual(errors, []);
    assert.equal(originalRefusal, undefined, 'Original runtime refused the actual independent compile request');
    assert.equal(stage, 11);
    assert.equal(final?.status, 'completed');
  });
