import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual, parseArgs } from 'node:util';

// Independent read-only audit: no production parser, Store, provider, engine,
// model, resume, evaluated game writer or acceptance grant.
const { values } = parseArgs({ options: {
  native: { type: 'string' }, agent: { type: 'string' }, output: { type: 'string' },
} });
assert(values.native && values.agent && values.output);
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
const artifacts: { path: string; bytes: number; sha256: string }[] = [];
const bytes = async (path: string) => {
  path = resolve(path); const raw = await readFile(path);
  artifacts.push({ path, bytes: raw.length, sha256: hash(raw) }); return raw;
};
const json = async (path: string) => JSON.parse((await bytes(path)).toString());
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : JSON.stringify(v);
function pointer(value: unknown, path: string): { missing: boolean; value?: unknown } {
  assert(/^(?:\/(?:[^~\/]|~[01])*){0,8}$/u.test(path));
  if (!path) return { missing: false, value };
  for (const raw of path.slice(1).split('/')) {
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key) ||
      Array.isArray(value) && !/^(?:0|[1-9][0-9]*)$/u.test(key)) return { missing: true };
    value = (value as Record<string, unknown>)[key];
  }
  return { missing: false, value };
}
function database(path: string, owner: string) {
  const db = new DatabaseSync(path, { readOnly: true }); db.exec('BEGIN');
  const rows = (kind: string) => (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
    .all(kind, owner) as { data: string }[]).map(r => JSON.parse(r.data));
  const get = (kind: string, id: string) => {
    const found = rows(kind).find(r => r.id === id); assert(found, kind + ':' + id); return found;
  };
  return { rows, get, close: () => { db.exec('ROLLBACK'); db.close(); } };
}
function publicJob(job: any) {
  const { inputHash, connectionRevision, workerPid, enginePid, ...view } = job;
  assert.equal(workerPid, undefined); assert.equal(enginePid, undefined); return view;
}
function probe(get: (kind: string, id: string) => any, job: any) {
  const source = get('engine-input', job.id), log = get('engine-log', job.id);
  assert.equal(job.action, 'probe_state');
  assert.equal(digest(source.files), source.sha256); assert.equal(source.sha256, job.snapshot.sha256);
  assert.equal(source.files.length, job.snapshot.fileCount);
  assert.equal(source.totalBytes, job.snapshot.totalBytes);
  assert.equal(source.totalBytes, source.files.reduce((n: number, f: any) => n + f.bytes, 0));
  assert.equal(new Set(source.files.map((f: any) => f.path)).size, source.files.length);
  for (let i = 1; i < source.files.length; i++) assert(source.files[i - 1].path < source.files[i].path);
  const input = { action: job.action, frames: job.frames, timeoutSeconds: job.timeoutSeconds,
    requestId: job.requestId, visible: job.visible, stateProbe: job.stateProbe };
  assert.equal(digest(input), job.inputHash);
  const request = get('engine-request', hash(`${job.projectId}\0${job.runId}\0${job.requestId}`));
  assert.equal(request.jobId, job.id); assert.equal(request.inputHash, job.inputHash);
  if (!job.phases.length) {
    assert.equal(job.code, 'ENGINE_STATE_PROBE_SOURCE_MISMATCH');
    assert.notEqual(source.sha256, job.stateProbe.sourceSha256);
    assert.equal(job.stateProbeReport, undefined); return { source, log };
  }
  assert.deepEqual(job.phases.map((p: any) => p.name), ['import', 'probe_state']);
  assert(job.phases.every((p: any) => p.code === 0 && p.errorCount === 0 && p.signal === null));
  assert.equal(job.visible, false); assert.equal(job.verification, 'process_only');
  const match = /^\n\[import \/ stdout\]\n([^]*)\n\[import \/ stderr\]\n([^]*)\n\n\[probe_state \/ stdout\]\n([^]*)\n\[probe_state \/ stderr\]\n([^]*)\n$/u.exec(log.text);
  assert(match, 'Full original native logs required');
  const lines = match[3].split('\n').filter(s => s.startsWith('LIGHTMAO_STATE_PROBE:'));
  assert.equal(lines.length, 1); assert(Buffer.byteLength(lines[0]) <= 24000);
  const wire = JSON.parse(lines[0].slice('LIGHTMAO_STATE_PROBE:'.length));
  assert.equal(wire.protocol, 'godot-state-probe-wire-v1');
  const driver = get('engine-state-probe-driver', job.id);
  assert.equal(hash(driver.text), driver.sha256); assert.equal(driver.path, 'lightmao_state_probe.gd');
  assert.equal(driver.nonce, wire.nonce); assert.equal(driver.sourceSha256, source.sha256);
  assert(driver.text.includes('script.get_script_method_list()'));
  assert(driver.text.includes('var actual_result = producer.callv(step.method, step.args)'));
  assert(driver.text.includes('var returned = _json(actual_result)'));
  assert(driver.text.includes('consumer.call(step.consumeMethod, actual_result)'));
  assert(driver.text.indexOf('var returned = _json(actual_result)') <
    driver.text.indexOf('consumer.call(step.consumeMethod, actual_result)'));
  assert(!driver.text.includes('emit_signal'));
  const encoded = /^const SPEC = ("(?:[^"\\]|\\.)*")$/mu.exec(driver.text); assert(encoded);
  assert.deepEqual(JSON.parse(JSON.parse(encoded[1])), job.stateProbe);
  const report = job.stateProbeReport; assert(report);
  assert.equal(report.protocol, 'godot-state-probe-v1'); assert.equal(report.sourceSha256, source.sha256);
  assert.equal(report.sourceSha256, job.stateProbe.sourceSha256); assert.equal(report.driverSha256, driver.sha256);
  assert.equal(report.scope, 'producer-return-consumer-interface-diagnostic');
  assert.equal(report.inputOrigin, 'host-called-producer-methods');
  assert.equal(report.transferOrigin, 'native-producer-return');
  assert.equal(report.consumerObservationOrigin, 'project-method-return');
  assert.equal(report.grantsAcceptance, false);
  for (const name of ['producer', 'consumer']) {
    const f = source.files.find((f: any) => f.path === job.stateProbe[name]); assert(f);
    assert.deepEqual(report[name], { path: f.path, sha256: f.sha256 });
  }
  assert.deepEqual(report.before, wire.before); assert.deepEqual(report.steps, wire.steps);
  let unavailable = wire.reason || (wire.unsupported ? 'non_json_observation' : '');
  const expectedSteps = job.stateProbe.steps.map((s: any, index: number) => ({
    index, method: s.method, ...(s.consumeMethod ? { consumeMethod: s.consumeMethod } : {}),
  }));
  if (!unavailable && (!isDeepStrictEqual(wire.steps.map((s: any) => ({
    index: s.index, method: s.method, ...(s.consumeMethod ? { consumeMethod: s.consumeMethod } : {}),
  })), expectedSteps) || wire.steps.some((s: any) => !!s.consumeMethod !== Object.hasOwn(s, 'consumerResult'))))
    unavailable = 'incomplete_state_transfer_steps';
  if (unavailable) {
    assert.equal(report.status, 'unavailable'); assert.equal(report.reason, unavailable);
    assert.equal(job.status, 'failed'); assert.equal(job.code, 'ENGINE_STATE_PROBE_UNAVAILABLE');
    assert.deepEqual(report.assertions, []);
  } else {
    assert(job.stateProbe.steps.some((s: any) => s.consumeMethod));
    const observations = wire.steps.map((s: any) => s.after), results = wire.steps.map((s: any) => s.result);
    const assertions = job.stateProbe.assertions.map((a: any) => {
      const actual = pointer(observations, a.path), returned = Object.hasOwn(a, 'equalsResult')
        ? pointer(results, a.equalsResult) : { missing: false, value: a.equals };
      return { ...a, passed: !actual.missing && !returned.missing && isDeepStrictEqual(actual.value, returned.value),
        observedMissing: actual.missing, ...(!actual.missing ? { observed: actual.value } : {}),
        ...(Object.hasOwn(a, 'equalsResult') ? { expectedMissing: returned.missing,
          ...(!returned.missing ? { expected: returned.value } : {}) } : {}) };
    });
    assert(assertions.length); assert.deepEqual(report.assertions, assertions);
    const passed = assertions.every((a: any) => a.passed);
    assert.equal(report.status, passed ? 'passed' : 'mismatch');
    assert.equal(job.status, passed ? 'completed' : 'failed');
    if (!passed) assert.equal(job.code, 'ENGINE_STATE_PROBE_ASSERTIONS_FAILED');
  }
  return { source, log, wire, driver };
}

const native = await json(values.native), agent = await json(values.agent);
assert.equal(native.protocol, 'unbilled-native-godot-state-probe-v1');
assert.equal(agent.protocol, 'unbilled-native-godot-state-agent-v1');
assert.equal(native.passed, true); assert.equal(agent.passed, true); assert.deepEqual(agent.errors, []);
assert.equal(native.evaluatedRuntime, undefined);
assert.deepEqual(agent.evaluatedRuntime, { mode: 'working-tree' });
assert.equal(agent.childRequests, 7); assert.equal(agent.mainRequests, 11);
const jobsOut: any[] = [];
let serviceChain: any;
for (const e of [native, agent]) {
  assert.equal(e.paidCalls, 0); assert.equal(e.evaluatedCaseWrites, 0);
  assert.equal(e.grantsAcceptance, false); assert.equal(e.fullGoalComplete, false);
  const databases = e === native ? [e.database] : e.databases;
  for (const d of databases) assert.equal(hash(await bytes(d.path)), d.sha256);
  const dbPath = databases.find((d: any) => e === native || d.path.endsWith('/agent/local.sqlite')).path;
  const db = database(dbPath, e.owner);
  try {
    for (const [kind, rows] of Object.entries(e.records)) assert.deepEqual(db.rows(kind), rows);
    assert.equal(db.rows('playtest').length, 0); assert.equal(db.rows('godot-playtest-input').length, 0);
    const candidateSources = [e.sources.stateProducer, e.sources.stateConsumer, e.sources.repairedConsumer];
    if (e === native) {
      const bad = 'last = {"units":[{"id":u.id,"kind":u.get("kind","goblin"),"hp":u.hp}],"tick":state.tick}';
      const good = 'last = {"units":[{"id":u.id,"kind":u.key,"hp":u.hp}],"tick":state.tick}';
      candidateSources.push(e.sources.stateConsumer.replace(bad, good.replace('"hp":u.hp',
        '"hp":100 if state.tick == 1 else u.hp')));
      candidateSources.push(e.sources.stateConsumer.replace(bad, good + '\n\tstate.units[0].hp = 0'));
      candidateSources.push(e.sources.stateConsumer.replace('func accept(state):',
        'func accept(state):\n\tcall_deferred("_consume", state)\nfunc _consume(state):').replace(bad, good));
      for (const original of e.originals) {
        const logic = await bytes(join(original.originalRoot, 'gameplay/battle_sim.gd'));
        const view = await bytes(join(original.originalRoot, 'runtime/battle_view.gd'));
        assert.equal(hash(logic), original.producerSha256); assert.equal(hash(original.producer), hash(logic));
        assert.equal(hash(view), original.viewSha256); assert.equal(hash(original.decoder), original.decoderSha256);
        assert.deepEqual(original.functions.map((f: any) => f.name),
          ['set_units', '_assign_formation', '_formation_pos', '_kind_label']);
        for (const fn of original.functions) assert(view.toString().includes(fn.text) && original.decoder.includes(fn.text));
        const receipt = await json(join(original.originalRoot, '../../../..', 'receipt.json'));
        for (const [path, sha256] of [['gameplay/battle_sim.gd', hash(logic)], ['runtime/battle_view.gd', hash(view)]])
          assert.equal(receipt.finalSource.files.find((f: any) => f.path === path).sha256, sha256);
        candidateSources.push(original.producer, original.decoder, original.decoder.replace(
          'str(d.get("kind", "goblin"))', 'str(d.get("kind", d.get("key", "goblin")))'));
      }
    }
    const jobs = db.rows('engine-job');
    for (const job of jobs) {
      const n = probe(db.get, job);
      for (const f of n.source.files) {
        const candidate = candidateSources.find((s: string) => hash(s) === f.sha256);
        const raw = candidate === undefined ? await bytes(join(e.project.root, f.path)) : Buffer.from(candidate);
        assert.equal(hash(raw), f.sha256); assert.equal(raw.length, f.bytes);
      }
      jobsOut.push({ id: job.id, sourceSha256: n.source.sha256, status: job.status, code: job.code,
        reportStatus: job.stateProbeReport?.status, reason: job.stateProbeReport?.reason,
        logSha256: hash(n.log.text), driverSha256: n.driver?.sha256 });
    }
    if (e === native) {
      assert.equal(jobs.length, 12);
      assert.deepEqual(jobs.map(j => j.stateProbeReport?.status ?? j.code), [
        'mismatch', 'ENGINE_STATE_PROBE_SOURCE_MISMATCH', 'passed', 'mismatch', 'mismatch',
        'passed', 'unavailable', 'unavailable', 'unavailable', 'passed', 'mismatch', 'passed',
      ]);
      assert.equal(jobs[4].stateProbeReport.assertions[0].passed, false);
      assert.equal(jobs[4].stateProbeReport.assertions[1].passed, true);
      assert.equal(jobs[5].stateProbeReport.steps[0].result.units[0].hp, 99);
      assert.equal(jobs[10].stateProbeReport.assertions.filter((a: any) => !a.passed).length, 5);
      assert(jobs[10].stateProbeReport.assertions.every((a: any) => a.observed === 'goblin'));
      assert(jobs[11].stateProbeReport.assertions.every((a: any) => a.passed));
      continue;
    }
    assert.equal(jobs.length, 3); assert.equal(e.productionBudgetsChanged, false);
    const task = db.get('subagent-task', e.taskId), goal = db.get('agent-goal', e.goalId);
    assert.equal(task.role.kind, 'tester'); assert.deepEqual(task.writePaths, []); assert.deepEqual(task.changes, []);
    assert.equal(task.status, 'reported'); assert.notEqual(goal.status, 'completed'); assert(!goal.completionCandidate);
    const events = db.rows('trace-event'), chains: any[] = [], linked = new Set<string>();
    const payload = (event: any) => {
      const p = db.get('trace-payload', event.payloadRef);
      assert.equal(hash(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256); return JSON.parse(p.text);
    };
    for (const head of db.rows('trace-head')) {
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash: expected, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(digest(body), expected); previous = expected;
        if (event.payloadRef) payload(event);
        if (event.kind === 'tool.finished' && event.toolDetailRef) linked.add(event.toolDetailRef);
      }
      assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
      chains.push({ id: head.id, events: chain.length, lastHash: previous });
    }
    assert.equal(events.length, chains.reduce((n, c) => n + c.events, 0));
    const details = db.rows('tool-detail'), archives = new Map<string, any>();
    assert.deepEqual(linked, new Set(details.map(d => d.id)));
    for (const d of details) {
      const p = db.get('tool-payload', d.id), archive = JSON.parse(p.text);
      assert.equal(d.id, hash(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
      assert.equal(hash(p.text), d.sha256); assert.equal(archive.isError, d.isError);
      archives.set(d.toolCallId, { detail: d, archive });
      if (d.name === 'run_godot') {
        const output = JSON.parse(text(archive.result.content)), job = db.get('engine-job', output.id);
        const { source, logRef, ...rest } = output;
        assert.equal(source, 'godot-engine'); assert.equal(logRef, job.id); assert.deepEqual(rest, publicJob(job));
        assert.equal(d.isError, job.status !== 'completed'); assert.equal(job.requestId, d.runId + ':' + d.toolCallId);
        assert.equal(job.projectId, d.projectId); assert.equal(job.runId, d.runId);
      }
    }
    const wireKey = (v: any) => JSON.stringify([v.messages, v.tools ?? [], v.tool_choice,
      v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls, v.stream]);
    const gateway = new Set<any>(e.gatewayWires), upstream = new Set<any>(e.wires), requests: any[] = [];
    for (const event of events.filter(v => v.kind === 'model.request')) {
      const sent = events.filter(v => v.traceId === event.traceId && v.spanId === event.spanId && v.kind === 'model.http_request');
      assert.equal(sent.length, 1); const http = payload(sent[0]);
      assert.equal(new URL(http.endpoint.origin).hostname, '127.0.0.1');
      const g = [...gateway].find(w => w.sha256 === http.requestBody.sha256); assert(g); gateway.delete(g);
      assert.equal(hash(g.body), g.sha256); assert.equal(Buffer.byteLength(g.body), g.bytes);
      const actual = JSON.parse(g.body); assert.equal(wireKey(actual), wireKey(payload(event)));
      const u = [...upstream].find(w => wireKey(JSON.parse(w.body)) === wireKey(actual)); assert(u); upstream.delete(u);
      assert.equal(hash(u.body), u.sha256); assert.equal(Buffer.byteLength(u.body), u.bytes); requests.push(actual);
    }
    assert.equal(gateway.size, 0); assert.equal(upstream.size, 0);
    const tools = (r: any) => r.messages.filter((m: any) => m.role === 'tool');
    for (const id of ['child-probe', 'main-probe-before'])
      assert(requests.some(r => tools(r).some((m: any) => m.tool_call_id === id &&
        text(m.content).includes('"observed":"goblin"') && text(m.content).includes('"expected":"monk"'))));
    for (const id of ['child-state-skill', 'main-state-skill']) {
      const a = archives.get(id).archive;
      assert.equal(a.arguments.skillId, e.skillPage.skillId); assert.equal(a.arguments.offset, e.skillPage.offset);
      assert.equal(JSON.parse(text(a.result.content)).data.text, e.skillPage.text);
      assert(requests.some(r => tools(r).some((m: any) => m.tool_call_id === id &&
        text(m.content).includes('Godot状态返回交接取证'))));
    }
    const edit = archives.get('main-edit-consumer').archive;
    assert.equal(edit.arguments.expectedSha256, hash(e.sources.stateConsumer));
    assert.equal(JSON.parse(text(edit.result.content)).sha256, hash(e.sources.repairedConsumer));
    assert.equal(archives.get('main-history').archive.arguments.ref, archives.get('main-probe-before').detail.id);
    assert(!requests.some(r => tools(r).some((m: any) => m.tool_call_id === 'main-history')));
    const completion = archives.get('main-reject-completion');
    assert.equal(completion.detail.isError, true);
    assert.deepEqual(Object.keys(completion.archive.arguments).sort(), ['contractHash', 'evidence']);
    assert(text(completion.archive.result.content).includes('状态返回交接探针仅为接口诊断'));
    assert.equal(completion.archive.arguments.evidence[0].ref,
      JSON.parse(text(archives.get('main-probe-after').archive.result.content)).id);
    const child = requests.filter(r => r.messages.filter((m: any) => m.role === 'system')
      .map((m: any) => text(m.content)).join('\n').includes('你是 LightMao 的独立子 Agent'));
    assert.equal(child.length, 7);
    for (const r of child) {
      const names = r.tools.map((t: any) => t.function.name);
      assert(names.includes('run_godot') && names.includes('inspect_godot_integration'));
      assert(!names.includes('write_file') && !names.includes('edit_file'));
      const declaration = r.tools.find((t: any) => t.function.name === 'run_godot').function;
      assert(JSON.stringify(declaration.parameters).includes('equalsResult'));
      assert(declaration.description.includes('真实返回值原样'));
    }
    assert(db.rows('goal-checkpoint').filter(c => c.input.operation?.name === 'run_godot')
      .every(c => !c.input.execution && !c.input.verifiedEvidence?.some((v: any) => v.kind === 'engine-job')));
    serviceChain = { traceEvents: events.length, archives: details.length, requests: requests.length,
      originalHttpBodies: e.wires.length + e.gatewayWires.length, chains, childReadOnly: true,
      retiredHistoricalProbe: true, completionDiagnosticRejected: true, actualSkillPageConsumed: true };
  } finally { db.close(); }
  for (const d of databases) assert.equal(hash(await readFile(d.path)), d.sha256);
}
const output = resolve(values.output);
await writeFile(output, JSON.stringify({
  protocol: 'independent-godot-state-probe-audit-v1', passed: true, at: new Date().toISOString(),
  artifacts, jobs: jobsOut, serviceChain, readOnlyDatabases: true,
  probeScopes: { directHelperJobs: 12, directHelperRuntimeIdentityRecorded: false,
    serviceJobs: 3, serviceRuntimeMode: 'working-tree', frozenServiceJobs: 0 },
  originalModuleDiagnosis: { units: 8, lostIdentities: 5, originalDecoder: 'goblin',
    repairedFixtureIdentities: 8, rendererExecuted: false, audioExecuted: false,
    observer: 'independent-fixture-json-decoder-observer', originalObserveExecuted: false },
  paidCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  unmet: ['真实模型自主完成游戏', '整局真实玩法输入', '同阶段像素达标', '连续动作达标', '全部音轨达标', '游戏事件与视听语义同步达标'],
}, null, 2), { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output, sha256: hash(await readFile(output)), jobs: jobsOut.length, serviceChain }));
