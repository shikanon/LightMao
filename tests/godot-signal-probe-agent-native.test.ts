import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { loadReferenceRuntime, authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { AgentGoal, EngineJob, Run, ToolDetail } from '../packages/shared/types.ts';
import * as injectedFixture from './fixtures/godot-signal-probe.ts';
import * as producedFixture from './fixtures/godot-produced-signal-probe.ts';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const producedMode = process.env.LIGHTMAO_GODOT_PRODUCED_SIGNAL === '1';
const producerSource = producedMode ? producedFixture.producer : injectedFixture.producerSource;
const consumerSource = producedMode ? producedFixture.consumer : injectedFixture.consumerSource;
const badAdapter = producedMode ? producedFixture.bad : injectedFixture.badAdapter;
const goodAdapter = producedMode ? producedFixture.good : injectedFixture.goodAdapter;
const probeCase = producedMode ? producedFixture.producedCase : injectedFixture.probeCase;
const diagnosticProtocol = producedMode ? 'godot-produced-signal-probe-v1' : 'godot-signal-probe-v1';
const faultNeedle = producedMode ? '"observed":[]' : '"observed":0';
const assertFault = (result: any) => {
  assert.equal(result.signalProbeReport.status, 'mismatch');
  assert.equal(result.signalProbeReport.protocol, diagnosticProtocol);
  if (producedMode) {
    assert.deepEqual(result.signalProbeReport.assertions[1].observed, []);
    assert.deepEqual(result.signalProbeReport.assertions[1].expected, [{ unit_id: 'foe-1', amount: 37 }]);
    assert.equal(result.signalProbeReport.inputOrigin, 'host-called-producer-methods');
    assert.equal(Object.hasOwn(result.signalProbeReport, 'injectedArgs'), false);
  } else assert.equal(result.signalProbeReport.after.damage, 0);
};
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : JSON.stringify(v);
function respond(res: ServerResponse, id?: string, name?: string, args?: object, content?: string) {
  const delta = name ? { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] } :
    { role: 'assistant', content: content ?? '仅核对注入事件接口；完整游戏、真实输入、连续画面动作与全部同步声音尚未验收。' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const finish of [false, true]) res.write('data: ' + JSON.stringify({
    id: 'explicit-unbilled-signal-probe-fixture',
    choices: [{ index: 0, delta: finish ? {} : delta, finish_reason: finish ? name ? 'tool_calls' : 'stop' : null }],
    ...(finish ? { usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 } } : {}),
  }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

test(`actual read-only child and Main consume native ${producedMode ? 'produced' : 'injected'} event faults; fixture repair cannot finish a Goal`, {
  timeout: 120000,
}, async t => {
  assert.equal(process.platform, 'darwin');
  const runtime = await loadReferenceRuntime(process.env.LIGHTMAO_GODOT_SIGNAL_PROBE_RUNTIME_ROOT,
    process.env.LIGHTMAO_GODOT_SIGNAL_PROBE_RUNTIME_SHA256);
  const root = await realpath(await mkdtemp('/tmp/lm-godot-signal-agent-'));
  let api: any, local: any, owner = '', project: any, sessionId = '', childSessionId = '', taskId = '';
  let goal: AgentGoal, final: Run | undefined, reported: any, passed = false;
  let skillPage: { skillId: string; offset: number; text: string } | undefined;
  const wires: any[] = [], mainWires: any[] = [], childWires: any[] = [], errors: string[] = [];
  let gatewayWires: any[] = [];
  const detail = (id: string) => (local.store.list('tool-detail', owner) as ToolDetail[]).find(d => d.toolCallId === id)!;
  const result = (id: string) => {
    const d = detail(id);
    return JSON.parse(text(JSON.parse(local.store.get('tool-payload', d.id, owner).text).result.content));
  };
  const assertConsumed = (body: any, id: string, needle: string) => {
    assert(body.messages.some((m: any) => m.role === 'tool' && text(m.content).includes(needle)),
      'Actual next HTTP request must consume ' + id + ': ' + needle);
  };
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks), body = JSON.parse(raw.toString());
      wires.push({ path: req.url, body: raw.toString(), bytes: raw.length, sha256: hash(raw) });
      const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
      const names = body.tools?.map((v: any) => v.function.name) ?? [];
      if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
        respond(res, undefined, undefined, undefined, JSON.stringify({ summary: '真实注入事件诊断已归档；完整游戏保真仍待验收。' })); return;
      }
      if (body.tool_choice?.function?.name === 'update_plan') {
        respond(res, 'probe-plan', 'update_plan', { objective: goal.objective, contractHash: goal.contractHash,
          steps: [{ id: 'probe', text: '核对生产者和消费者，验证确定事件并按原文修复接口',
            acceptance: goal.objective, status: 'in_progress' }] }); return;
      }
      assert(names.includes('run_godot') && names.includes('inspect_godot_integration'));
      const declared = body.tools.find((v: any) => v.function.name === 'run_godot').function;
      assert(JSON.stringify(declared.parameters).includes('probe_signal'));
      assert(declared.description.includes('不证明生产触发'));
      if (producedMode) {
        assert(JSON.stringify(declared.parameters).includes('emission'));
        assert(JSON.stringify(declared.parameters).includes('equalsEvent'));
        assert(declared.description.includes('当前生产脚本实际声明的方法'));
      }
      if (system.includes('你是 LightMao 的独立子 Agent')) {
        childWires.push(body);
        if (producedMode && childWires.length === 1) {
          assert(names.includes('read_skill_resource'));
          respond(res, 'child-produced-skill', 'read_skill_resource', {
            skillId: skillPage!.skillId, path: 'SKILL.md', offset: skillPage!.offset, limit: 1400,
          }); return;
        }
        if (producedMode) assertConsumed(body, 'child-produced-skill', 'Godot事件接口取证（实际方法）');
        const n = childWires.length - Number(producedMode);
        assert(!names.includes('write_file') && !names.includes('edit_file'), 'A tester keeps original read-only scope');
        if (n === 1) respond(res, 'child-producer', 'read_file', { path: probeCase.producer, limit: 4000 });
        else if (n === 2) {
          assertConsumed(body, 'child-producer', producerSource);
          respond(res, 'child-consumer', 'read_file', { path: probeCase.consumer, limit: 4000 });
        } else if (n === 3) {
          assertConsumed(body, 'child-consumer', badAdapter);
          respond(res, 'child-inspect', 'inspect_godot_integration', {});
        } else if (n === 4) respond(res, 'child-probe', 'run_godot', { action: 'probe_signal', timeoutSeconds: 30,
          signalProbe: { ...probeCase, sourceSha256: result('child-inspect').sourceSnapshotSha256 } });
        else if (n === 5) {
          const r = result('child-probe');
          assertFault(r);
          assertConsumed(body, 'child-probe', faultNeedle);
          if (producedMode) assertConsumed(body, 'child-probe', '"amount":37');
          respond(res, 'child-log', 'read_engine_log', { jobId: r.id, limit: 4000 });
        } else {
          assert.equal(n, 6); assertConsumed(body, 'child-log', 'LIGHTMAO_SIGNAL_PROBE:'); respond(res);
        }
        return;
      }
      mainWires.push(body);
      if (producedMode && mainWires.length === 1) {
        assert(names.includes('read_skill_resource'));
        respond(res, 'main-produced-skill', 'read_skill_resource', {
          skillId: skillPage!.skillId, path: 'SKILL.md', offset: skillPage!.offset, limit: 1400,
        }); return;
      }
      if (producedMode) assertConsumed(body, 'main-produced-skill', 'Godot事件接口取证（实际方法）');
      const n = mainWires.length - Number(producedMode);
      if (n === 1) respond(res, 'main-inspect-before', 'inspect_godot_integration', {});
      else if (n === 2) respond(res, 'main-probe-before', 'run_godot', { action: 'probe_signal', timeoutSeconds: 30,
        signalProbe: { ...probeCase, sourceSha256: result('main-inspect-before').sourceSnapshotSha256 } });
      else if (n === 3) {
        const r = result('main-probe-before');
        assertFault(r);
        assertConsumed(body, 'main-probe-before', faultNeedle);
        if (producedMode) assertConsumed(body, 'main-probe-before', '"amount":37');
        respond(res, 'main-log-before', 'read_engine_log', { jobId: r.id, limit: 4000 });
      } else if (n === 4) {
        assertConsumed(body, 'main-log-before', 'LIGHTMAO_SIGNAL_PROBE:');
        respond(res, 'main-read-consumer', 'read_file', { path: probeCase.consumer, limit: 4000 });
      } else if (n === 5) {
        assertConsumed(body, 'main-read-consumer', badAdapter);
        respond(res, 'main-edit-consumer', 'edit_file', { path: probeCase.consumer,
          oldText: badAdapter, newText: goodAdapter, expectedSha256: hash(consumerSource) });
      } else if (n === 6) {
        assert.equal(result('main-edit-consumer').sha256, hash(consumerSource.replace(badAdapter, goodAdapter)));
        assert(!body.messages.some((m: any) => m.role === 'tool' &&
          text(m.content).includes('"protocol":"' + diagnosticProtocol + '"') && text(m.content).includes('"status":"mismatch"')),
        'Successful source mutation retires the old event diagnostic');
        respond(res, 'main-historical-probe', 'read_tool_result', { ref: detail('main-probe-before').id, view: 'result', limit: 4000 });
      } else if (n === 7) {
        assert(!body.messages.some((m: any) => m.role === 'tool' &&
          text(m.content).includes('"protocol":"' + diagnosticProtocol + '"') && text(m.content).includes('"status":"mismatch"')),
        'A historical reread cannot refresh that diagnostic');
        respond(res, 'main-inspect-after', 'inspect_godot_integration', {});
      } else if (n === 8) {
        assert.notEqual(result('main-inspect-after').sourceSnapshotSha256, result('main-inspect-before').sourceSnapshotSha256);
        respond(res, 'main-probe-after', 'run_godot', { action: 'probe_signal', timeoutSeconds: 30,
          signalProbe: { ...probeCase, sourceSha256: result('main-inspect-after').sourceSnapshotSha256 } });
      } else if (n === 9) {
        const r = result('main-probe-after');
        assert.equal(r.signalProbeReport.status, 'passed'); assert.equal(r.verification, 'process_only');
        assertConsumed(body, 'main-probe-after', '"grantsAcceptance":false');
        if (producedMode) assertConsumed(body, 'main-probe-after', '"host-called-producer-methods"');
        respond(res, 'main-reject-completion', 'complete_goal', { contractHash: goal.contractHash,
          evidence: [{ kind: 'engine-job', ref: r.id }] });
      } else {
        assert.equal(n, 10); assert.equal(detail('main-reject-completion').isError, true);
        assertConsumed(body, 'main-reject-completion', producedMode ? '实际生产方法事件探针仅为诊断' : '仅为诊断'); respond(res);
      }
    } catch (e) {
      errors.push(e instanceof Error ? e.stack ?? e.message : String(e));
      if (!res.headersSent) res.writeHead(500);
      res.end('{}');
    }
  });
  t.after(async () => {
    await local?.app.close(); await api?.app.close(); upstream.closeAllConnections();
    if (upstream.listening) await new Promise<void>(r => upstream.close(() => r()));
    const databases = [];
    for (const path of [join(root, 'agent/local.sqlite'), join(root, 'api/server.sqlite')])
      try { databases.push({ path, sha256: hash(await readFile(path)) }); } catch { /* Setup failure retained. */ }
    const records: Record<string, any[]> = {};
    if (databases.some(d => d.path.endsWith('/agent/local.sqlite'))) {
      const db = new DatabaseSync(join(root, 'agent/local.sqlite'), { readOnly: true });
      try {
        for (const kind of ['run', 'agent-goal', 'goal-checkpoint', 'engine-job', 'engine-log', 'engine-input',
          'engine-request', 'engine-signal-probe-driver', 'tool-detail', 'tool-payload', 'trace-head', 'trace-event',
          'trace-payload', 'trace-blob', 'subagent-task', 'subagent-base', 'subagent-progress',
          'godot-playtest-input', 'playtest'])
          records[kind] = (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
            .all(kind, owner) as { data: string }[]).map(r => JSON.parse(r.data));
      } finally { db.close(); }
    }
    const evidence = join(root, 'evidence.json');
    await writeFile(evidence, JSON.stringify({
      protocol: producedMode ? 'unbilled-native-godot-produced-signal-agent-v1' : 'unbilled-native-godot-signal-agent-v1',
      owner, project, sessionId, childSessionId, taskId, goalId: goal?.id, skillPage,
      evaluatedRuntime: runtime.identity,
      exitAuthentication: runtime.identity.mode === 'frozen-release'
        ? await authenticateReferenceRuntime(runtime.identity.root, runtime.identity.sha256) : undefined,
      sources: { producerSource, consumerSource, repairedConsumer: consumerSource.replace(badAdapter, goodAdapter) },
      final, reported, passed, wires, gatewayWires, childRequests: childWires.length, mainRequests: mainWires.length,
      errors, databases, records, cleanupComplete: true, paidCalls: 0, evaluatedCaseWrites: 0,
      productionBudgetsChanged: false, fullGoalComplete: false, grantsAcceptance: false,
    }, null, 2), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence, passed, childRequests: childWires.length, mainRequests: mainWires.length, errors }));
  });
  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r));
  api = await runtime.createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unbilled-signal-probe',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port });
  gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await runtime.createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin,
    tickMs: 3600000, godotPath: resolve('.lightmao/tools/godot/4.7.2/Godot.app') });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id;
  if (producedMode) {
    const stock = api.store.list('skill', owner).find((s: any) => s.slug === 'game-static-audit');
    const offset = stock.content.indexOf('Godot事件接口取证（实际方法）');
    assert(offset >= 0);
    skillPage = { skillId: stock.id, offset, text: stock.content.slice(offset, offset + 1400) };
  }
  const headers = { authorization: 'Bearer ' + login.token };
  const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const r = await local.app.inject({ method, url, headers, payload });
    assert.equal(r.statusCode, 200, r.body); return r.json();
  };
  await call('GET', '/local/bootstrap');
  project = await call('POST', '/local/projects', { name: 'Signal interface native Agent fixture', engine: 'Godot' });
  await mkdir(join(project.root, 'gameplay')); await mkdir(join(project.root, 'runtime'));
  await writeFile(join(project.root, probeCase.producer), producerSource);
  await writeFile(join(project.root, probeCase.consumer), consumerSource);
  await writeFile(join(project.root, 'project.godot'), '[application]\nconfig/name="Agent signal probes"\n');
  await local.engines.useConfiguredEngine(owner, project.id);
  childSessionId = (await call('POST', '/local/sessions', { projectId: project.id })).id;
  const parent: Run = { id: randomUUID(), projectId: project.id, sessionId: childSessionId, mode: 'ark',
    workMode: 'act', status: 'running', startedAt: new Date().toISOString(),
    prompt: '只读检查当前 Godot 事件接口', text: '' };
  local.store.put('run', owner, parent);
  local.traces.start({ owner, project: project.id, session: childSessionId, run: parent.id }, {});
  local.collaboration.setPlan(owner, childSessionId, project.id, {
    objective: parent.prompt, milestones: ['Diagnose actual event interface without source writes'],
    roles: [{ id: 'signal-tester', name: 'Signal tester', kind: 'tester', capabilities: ['game'], writePaths: [] }],
  });
  const task = await local.collaboration.delegate(owner, login.token, childSessionId, project.id, parent.id, 'ark',
    { roleId: 'signal-tester', objective: parent.prompt,
      acceptance: '保留原生信号与消费错值；注入诊断不证明真实玩法与视听保真', writePaths: [] }, 'owned-signal-test');
  taskId = task.id;
  const childDeadline = Date.now() + 40000;
  reported = local.collaboration.get(owner, project.id, taskId);
  while (['queued', 'running'].includes(reported.status) && Date.now() < childDeadline && !errors.length)
    reported = await local.collaboration.wait(owner, project.id, taskId, Math.min(25, (childDeadline - Date.now()) / 1000));
  assert.deepEqual(errors, []); assert.equal(reported.status, 'reported', reported.summary);
  assert.deepEqual(reported.changes, []);
  assert.equal(await readFile(join(project.root, probeCase.consumer), 'utf8'), consumerSource);
  local.store.put('run', owner, { ...parent, status: 'completed', endedAt: new Date().toISOString() });
  local.traces.append(owner, parent.id, { kind: 'run.finished', name: 'Read-only event diagnostics reported', spanId: parent.id, status: 'completed' });
  sessionId = (await call('POST', '/local/sessions', { projectId: project.id })).id;
  goal = local.workflows.create(owner, sessionId, project.id,
    '核对并修复 Godot 事件数据接口；真实玩家输入、完整画面、连续动作与全部同步音频仍需另行验收', 'ark',
    { evidencePolicy: 'artifact' });
  const started = await call('POST', '/local/sessions/' + sessionId + '/runs', {
    prompt: '继续', mode: 'ark', workMode: 'goal', goalId: goal.id,
  });
  const deadline = Date.now() + 45000;
  while (local.store.get('run', started.id, owner).status === 'running' && Date.now() < deadline && !errors.length) await delay(20);
  assert.deepEqual(errors, []); final = local.store.get('run', started.id, owner);
  assert.equal(final!.status, 'completed', final!.error);
  assert.equal(mainWires.length, 10 + Number(producedMode));
  assert.equal(childWires.length, 6 + Number(producedMode));
  assert.equal(await readFile(join(project.root, probeCase.consumer), 'utf8'), consumerSource.replace(badAdapter, goodAdapter));
  assert.notEqual(local.workflows.goal(owner, sessionId).status, 'completed');
  assert(!local.workflows.goal(owner, sessionId).completionCandidate);
  const probeJobs = local.store.list('engine-job', owner).filter((j: EngineJob) => j.action === 'probe_signal');
  assert.equal(probeJobs.length, 3);
  assert.equal(local.store.list('godot-playtest-input', owner).length, 0);
  assert.equal(local.store.list('playtest', owner).length, 0);
  passed = true;
});
