import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { referenceProductionToolEvolutionV34Runtime } from './reference-production-tool-evolution-v34.mts';

// Independent read-only audit. No production parser, Store, provider, engine,
// model invocation, resume or evaluated game writer is imported.
const { values } = parseArgs({ options: {
  original: { type: 'string' }, native: { type: 'string' }, agent: { type: 'string' },
  originalAudit: { type: 'string' }, output: { type: 'string' },
  'runtime-root': { type: 'string' }, 'runtime-sha256': { type: 'string' },
} });
assert(values.original && values.native && values.agent && values.originalAudit && values.output);
assert.equal(!!values['runtime-root'], !!values['runtime-sha256']);
if (values['runtime-root']) assert.equal(values['runtime-sha256'], referenceProductionToolEvolutionV34Runtime);
const expectedRuntime = values['runtime-root']
  ? await authenticateReferenceRuntime(values['runtime-root'], values['runtime-sha256']) : undefined;
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
const artifacts: { path: string; bytes: number; sha256: string }[] = [];
const bytes = async (path: string) => {
  path = resolve(path); const data = await readFile(path);
  artifacts.push({ path, bytes: data.length, sha256: hash(data) }); return data;
};
const evidence = async (path: string) => JSON.parse((await bytes(path)).toString());
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : JSON.stringify(v);
function database(path: string, owner: string) {
  const db = new DatabaseSync(path, { readOnly: true }); db.exec('BEGIN');
  const rows = (kind: string) => (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
    .all(kind, owner) as { data: string }[]).map(r => JSON.parse(r.data));
  const get = (kind: string, id: string) => {
    const found = rows(kind).find(v => v.id === id); assert(found, kind + ':' + id); return found;
  };
  return { rows, get, close: () => { db.exec('ROLLBACK'); db.close(); } };
}
function publicJob(job: any) {
  const { inputHash, connectionRevision, workerPid, enginePid, ...view } = job;
  assert.equal(workerPid, undefined); assert.equal(enginePid, undefined); return view;
}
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
function inputIdentity(get: (kind: string, id: string) => any, job: any) {
  const source = get('engine-input', job.id);
  assert.equal(digest(source.files), source.sha256);
  assert.equal(source.sha256, job.snapshot.sha256);
  assert.equal(source.files.length, job.snapshot.fileCount);
  assert.equal(source.totalBytes, job.snapshot.totalBytes);
  assert.equal(source.totalBytes, source.files.reduce((n: number, f: any) => n + f.bytes, 0));
  for (const [i, file] of source.files.entries()) if (i) assert(source.files[i - 1].path < file.path);
  const input = { action: job.action, ...(job.script ? { script: job.script } : {}),
    frames: job.frames, timeoutSeconds: job.timeoutSeconds, requestId: job.requestId, visible: job.visible,
    ...(job.signalProbe ? { signalProbe: job.signalProbe } : {}) };
  assert.equal(digest(input), job.inputHash);
  const request = get('engine-request', hash(`${job.projectId}\0${job.runId}\0${job.requestId}`));
  assert.equal(request.jobId, job.id); assert.equal(request.inputHash, job.inputHash);
  return source;
}
function probe(get: (kind: string, id: string) => any, job: any) {
  const source = inputIdentity(get, job), log = get('engine-log', job.id);
  assert.equal(job.action, 'probe_signal');
  assert.equal(Object.hasOwn(job.signalProbe, 'args'), false);
  if (!job.phases.length) {
    assert.equal(job.code, 'ENGINE_SIGNAL_PROBE_SOURCE_MISMATCH');
    assert.notEqual(source.sha256, job.signalProbe.sourceSha256);
    assert.equal(job.signalProbeReport, undefined); return { source, log };
  }
  assert.deepEqual(job.phases.map((p: any) => p.name), ['import', 'probe_signal']);
  assert(job.phases.every((p: any) => p.code === 0 && p.errorCount === 0 && p.signal === null));
  const match = /^\n\[import \/ stdout\]\n([^]*)\n\[import \/ stderr\]\n([^]*)\n\n\[probe_signal \/ stdout\]\n([^]*)\n\[probe_signal \/ stderr\]\n([^]*)\n$/u.exec(log.text);
  assert(match, 'Full native phase logs required');
  const lines = match[3].split('\n').filter(s => s.startsWith('LIGHTMAO_SIGNAL_PROBE:'));
  assert.equal(lines.length, 1);
  const wire = JSON.parse(lines[0].slice('LIGHTMAO_SIGNAL_PROBE:'.length));
  assert.equal(wire.protocol, 'godot-produced-signal-probe-wire-v1');
  const driver = get('engine-signal-probe-driver', job.id);
  assert.equal(hash(driver.text), driver.sha256);
  assert.equal(driver.path, 'lightmao_signal_probe.gd');
  assert.equal(driver.nonce, wire.nonce);
  assert.equal(driver.sourceSha256, source.sha256);
  assert(driver.text.includes(`const NONCE = "${wire.nonce}"`));
  assert(driver.text.includes('producer.callv(step.method, step.args)'));
  assert(driver.text.includes('p_script.get_script_method_list()'));
  assert(!driver.text.includes('producer.callv("emit_signal"'));
  assert(driver.text.includes('consumer.call(spec.observeMethod)'));
  const encoded = /^const SPEC = ("(?:[^"\\]|\\.)*")$/mu.exec(driver.text); assert(encoded);
  assert.deepEqual(JSON.parse(JSON.parse(encoded[1])), job.signalProbe);
  const report = job.signalProbeReport; assert(report);
  assert.equal(report.protocol, 'godot-produced-signal-probe-v1');
  assert.equal(report.sourceSha256, source.sha256);
  assert.equal(report.sourceSha256, job.signalProbe.sourceSha256);
  assert.equal(report.driverSha256, driver.sha256);
  assert.equal(report.scope, 'producer-method-event-interface-diagnostic');
  assert.equal(report.inputOrigin, 'host-called-producer-methods');
  assert.equal(report.consumerObservationOrigin, 'project-method-return');
  assert.equal(report.grantsAcceptance, false);
  assert.equal(Object.hasOwn(report, 'injectedArgs'), false);
  assert.deepEqual(report.emission, job.signalProbe.emission);
  for (const name of ['producer', 'consumer']) {
    const file = source.files.find((f: any) => f.path === job.signalProbe[name]); assert(file);
    assert.deepEqual(report[name], { path: file.path, sha256: file.sha256 });
  }
  assert.deepEqual(report.signature, wire.signature);
  assert.deepEqual(report.capturedArgs, wire.capturedArgs);
  assert.deepEqual(report.methodCalls, wire.methodCalls);
  const expectedCalls = job.signalProbe.emission.calls.flatMap((c: any, index: number) =>
    Array.from({ length: c.repeat }, (_, iteration) => ({ index, iteration })));
  let unavailable = wire.reason || (wire.unsupported ? 'non_json_observation' : '');
  if (!unavailable && !isDeepStrictEqual(wire.methodCalls.map((c: any) =>
    ({ index: c.index, iteration: c.iteration })), expectedCalls)) unavailable = 'incomplete_producer_method_calls';
  if (!unavailable && (wire.capturedArgs.length < job.signalProbe.emission.minEvents ||
    wire.capturedArgs.length > job.signalProbe.emission.maxEvents)) unavailable = 'produced_signal_event_count_mismatch';
  if (!unavailable && wire.capturedArgs.some((a: any[]) => a.length !== wire.signature.length))
    unavailable = 'produced_signal_arity_mismatch';
  if (unavailable) {
    assert.equal(report.status, 'unavailable'); assert.equal(report.reason, unavailable);
    assert.equal(job.status, 'failed'); assert.equal(job.code, 'ENGINE_SIGNAL_PROBE_UNAVAILABLE');
    assert.deepEqual(report.assertions, []);
  } else {
    assert.deepEqual(report.before, wire.before); assert.deepEqual(report.after, wire.after);
    const assertions = job.signalProbe.assertions.map((a: any) => {
      const actual = pointer(wire.after, a.path);
      const expected = Object.hasOwn(a, 'equalsEvent') ? pointer(wire.capturedArgs, a.equalsEvent)
        : { missing: false, value: a.equals };
      return { ...a, passed: !actual.missing && !expected.missing && isDeepStrictEqual(actual.value, expected.value),
        observedMissing: actual.missing, ...(!actual.missing ? { observed: actual.value } : {}),
        ...(Object.hasOwn(a, 'equalsEvent') ? { expectedMissing: expected.missing,
          ...(!expected.missing ? { expected: expected.value } : {}) } : {}) };
    });
    assert(assertions.length > 0); assert.deepEqual(report.assertions, assertions);
    const passed = assertions.every((a: any) => a.passed);
    assert.equal(report.status, passed ? 'passed' : 'mismatch');
    assert.equal(job.status, passed ? 'completed' : 'failed');
    if (!passed) assert.equal(job.code, 'ENGINE_SIGNAL_PROBE_ASSERTIONS_FAILED');
  }
  assert.equal(job.verification, 'process_only');
  return { source, log, driver, wire };
}
const originalAudit = await evidence(values.originalAudit);
assert.equal(originalAudit.verified, true); assert.equal(originalAudit.readOnlyDatabases, true);
assert(originalAudit.cases.every((c: any) => c.actualPlays === 0 && c.fullFidelity === 'unproved'));
const original = await evidence(values.original);
assert.equal(original.protocol, 'original-godot-produced-signal-diagnosis-v1');
assert.equal(original.job.status, 'completed');
assert.equal(hash(original.log), original.logSha256);
assert.equal(hash(original.script), original.scriptSha256);
assert(original.script.includes('sim.start_battle()') && original.script.includes('sim.simulate(4.0)'));
assert(!original.script.includes('emit_signal'));
const originalTexts = new Map<string, string>();
for (const file of original.originals) {
  const raw = await bytes(join(original.originalRoot, file.path));
  assert.equal(hash(raw), file.sha256); assert.equal(raw.length, file.bytes);
  originalTexts.set(file.path, raw.toString());
}
for (const fn of original.functions) {
  assert.equal(hash(fn.text), fn.sha256);
  assert(originalTexts.get('runtime/battle_view.gd')!.includes(fn.text));
  assert(original.consumer.includes(fn.text));
}
assert.equal(hash(original.consumer), original.consumerSha256);
const originalDb = database(original.database, original.owner);
try {
  await bytes(original.database);
  const job = originalDb.get('engine-job', original.job.id);
  assert.deepEqual(publicJob(job), original.job);
  const source = inputIdentity(originalDb.get, job);
  assert.deepEqual(source, original.input);
  assert.equal(originalDb.get('engine-log', job.id).text, original.log);
  for (const f of source.files) {
    const raw = await bytes(join(original.project.root, f.path)); assert.equal(hash(raw), f.sha256);
  }
  const line = original.log.split('\n').filter((s: string) => s.startsWith('LIGHTMAO_PRODUCED_SIGNAL_ORIGINAL:'));
  assert.equal(line.length, 1);
  assert.deepEqual(JSON.parse(line[0].slice('LIGHTMAO_PRODUCED_SIGNAL_ORIGINAL:'.length)), original.observed);
  const observed = original.observed;
  assert.equal(observed.started, true); assert.equal(observed.connected, true);
  assert.equal(observed.attacks.length, 9); assert.equal(observed.skills.length, 1);
  assert.equal(observed.skills[0].damages.length, 4);
  assert(observed.skills[0].damages.every((d: any) => d.amount === 1000));
  assert.equal(observed.direct.skills[0].value, 0); assert.equal(observed.direct.skills[0].target, '');
  for (const [i, attack] of observed.attacks.entries()) {
    assert.equal(observed.direct.attacks[i].src, attack.attacker_id);
    assert.equal(observed.direct.attacks[i].dst, attack.target_id);
    assert.equal(observed.direct.attacks[i].damage, attack.damage);
    assert.equal(observed.bound.attacks[i].damage, 0);
  }
} finally { originalDb.close(); }

const native = await evidence(values.native), agent = await evidence(values.agent);
assert.equal(native.protocol, 'unbilled-native-godot-produced-signal-probe-v1');
assert.equal(agent.protocol, 'unbilled-native-godot-produced-signal-agent-v1');
assert.equal(native.passed, true); assert.equal(agent.passed, true); assert.deepEqual(agent.errors, []);
// The retained direct EngineService fixture did not write a runtime identity.
// Do not invent one or include its eleven jobs in frozen service evidence.
assert.equal(native.evaluatedRuntime, undefined);
if (expectedRuntime) {
  assert.equal(agent.evaluatedRuntime.mode, 'frozen-release');
  for (const key of ['root', 'sha256', 'fileCount'] as const)
    assert.equal(agent.evaluatedRuntime[key], expectedRuntime[key]);
  assert.equal(agent.exitAuthentication.sha256, expectedRuntime.sha256);
  assert.equal(agent.exitAuthentication.root, expectedRuntime.root);
} else assert.equal(agent.evaluatedRuntime.mode, 'working-tree');
assert.equal(agent.childRequests, 7); assert.equal(agent.mainRequests, 11);
const nativeResults: any[] = [];
let serviceChain: any;
for (const e of [native, agent]) {
  assert.equal(e.paidCalls, 0); assert.equal(e.evaluatedCaseWrites, 0);
  assert.equal(e.grantsAcceptance, false); assert.equal(e.fullGoalComplete, false);
  const databases = e === native ? [e.database] : e.databases;
  for (const d of databases) assert.equal(hash(await bytes(d.path)), d.sha256);
  const db = database(databases.find((d: any) => e === native || d.path.endsWith('/agent/local.sqlite')).path, e.owner);
  try {
    for (const [kind, rows] of Object.entries(e.records)) assert.deepEqual(db.rows(kind), rows);
    assert.equal(db.rows('playtest').length, 0); assert.equal(db.rows('godot-playtest-input').length, 0);
    const candidates = e === native ? [e.sources.producer, e.sources.consumer, e.sources.repairedConsumer,
      e.sources.repairedConsumer.replace('func observe(): return last', 'func observe(): return Vector2.ONE'),
      e.sources.consumer.replace('last = {"caster":payload.caster,"damages":[],"amount":payload.get("value",0)}',
        'call_deferred("_consume", payload)').replace('func observe():',
          'func _consume(payload):\n\tlast = payload.duplicate(true)\nfunc observe():'),
      ...e.originals.flatMap((o: any) => [o.producer, o.decoder])]
      : [e.sources.producerSource, e.sources.consumerSource, e.sources.repairedConsumer];
    const jobs = db.rows('engine-job');
    for (const job of jobs) {
      const n = probe(db.get, job);
      for (const f of n.source.files) {
        const archived = candidates.find((v: string) => hash(v) === f.sha256);
        const raw = archived === undefined ? await bytes(join(e.project.root, f.path)) : Buffer.from(archived);
        assert.equal(hash(raw), f.sha256); assert.equal(raw.length, f.bytes);
      }
      nativeResults.push({ id: job.id, sourceSha256: n.source.sha256, status: job.status, code: job.code,
        reportStatus: job.signalProbeReport?.status, reason: job.signalProbeReport?.reason,
        logSha256: hash(n.log.text), driverSha256: n.driver?.sha256 });
    }
    if (e === native) {
      assert.equal(jobs.length, 11);
      assert.deepEqual(jobs.map(j => j.signalProbeReport?.status ?? j.code), [
        'mismatch', 'ENGINE_SIGNAL_PROBE_SOURCE_MISMATCH', 'passed', 'mismatch', 'unavailable',
        'unavailable', 'unavailable', 'passed', 'unavailable', 'passed', 'mismatch',
      ]);
      const last = jobs.at(-1).signalProbeReport;
      assert.equal(last.assertions[0].observed, 0); assert.equal(last.assertions[0].expected, 1000);
      assert.equal(last.assertions[1].observed, ''); assert.equal(last.capturedArgs[0][0].damages.length, 4);
      for (const o of e.originals) {
        assert.equal(hash(o.producer), o.producerSha256);
        assert.equal(hash(await bytes(join(o.originalRoot, 'gameplay/battle_sim.gd'))), o.producerSha256);
        const view = (await bytes(join(o.originalRoot, 'runtime/battle_view.gd'))).toString();
        assert.equal(hash(view), o.viewSha256);
        assert.equal(hash(o.decoder), o.decoderSha256);
        for (const fn of o.functions) assert(view.includes(fn.text) && o.decoder.includes(fn.text));
      }
      continue;
    }
    assert.equal(jobs.length, 3); assert.equal(e.productionBudgetsChanged, false);
    const task = db.get('subagent-task', e.taskId);
    assert.equal(task.role.kind, 'tester'); assert.deepEqual(task.writePaths, []); assert.deepEqual(task.changes, []);
    assert.equal(task.status, 'reported');
    const goal = db.get('agent-goal', e.goalId);
    assert.notEqual(goal.status, 'completed'); assert(!goal.completionCandidate);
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
        assert.equal(source, 'godot-engine'); assert.equal(logRef, job.id);
        assert.deepEqual(rest, publicJob(job)); assert.equal(d.isError, job.status !== 'completed');
        assert.equal(job.requestId, d.runId + ':' + d.toolCallId);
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
        text(m.content).includes('"observed":[]') && text(m.content).includes('"amount":37'))));
    for (const id of ['child-produced-skill', 'main-produced-skill']) {
      const a = archives.get(id).archive;
      assert.equal(a.arguments.skillId, e.skillPage.skillId); assert.equal(a.arguments.offset, e.skillPage.offset);
      const result = JSON.parse(text(a.result.content));
      assert.equal(result.data.text, e.skillPage.text);
      assert(requests.some(r => tools(r).some((m: any) => m.tool_call_id === id &&
        text(m.content).includes('Godot事件接口取证（实际方法）'))));
    }
    const edit = archives.get('main-edit-consumer').archive;
    assert.equal(edit.arguments.expectedSha256, hash(e.sources.consumerSource));
    assert.equal(JSON.parse(text(edit.result.content)).sha256, hash(e.sources.repairedConsumer));
    assert.equal(archives.get('main-historical-probe').archive.arguments.ref, archives.get('main-probe-before').detail.id);
    assert(!requests.some(r => tools(r).some((m: any) => m.tool_call_id === 'main-historical-probe')));
    const completion = archives.get('main-reject-completion');
    assert.equal(completion.detail.isError, true);
    assert.deepEqual(Object.keys(completion.archive.arguments).sort(), ['contractHash', 'evidence']);
    assert(text(completion.archive.result.content).includes('实际生产方法事件探针仅为诊断'));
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
      assert(JSON.stringify(declaration.parameters).includes('equalsEvent'));
      assert(declaration.description.includes('当前生产脚本实际声明的方法'));
    }
    assert(db.rows('goal-checkpoint').filter(c => c.input.operation?.name === 'run_godot')
      .every(c => !c.input.execution && !c.input.verifiedEvidence?.some((v: any) => v.kind === 'engine-job')));
    serviceChain = { traceEvents: events.length, archives: details.length, requests: requests.length,
      originalHttpBodies: e.wires.length + e.gatewayWires.length, chains,
      childReadOnly: true, retiredHistoricalProbe: true, completionDiagnosticRejected: true,
      actualSkillPageConsumed: true, runtimeMode: agent.evaluatedRuntime.mode };
  } finally { db.close(); }
}
for (const e of [original, originalAudit]) {
  assert.equal(e.paidCalls, 0); assert.equal(e.evaluatedCaseWrites, 0);
}
const output = resolve(values.output);
await writeFile(output, JSON.stringify({
  protocol: 'independent-godot-produced-signal-probe-audit-v1', passed: true,
  ...(expectedRuntime ? { runtime: expectedRuntime,
    exitAuthentication: await authenticateReferenceRuntime(expectedRuntime.root, expectedRuntime.sha256) } : {}),
  artifacts, nativeResults, serviceChain,
  probeScopes: { directHelperJobs: 11, directHelperRuntimeIdentityRecorded: false,
    frozenServiceJobs: expectedRuntime ? 3 : 0, serviceRuntimeMode: agent.evaluatedRuntime.mode },
  originalModuleDiagnosis: { attacks: 9, skills: 1, actualTargets: 4, actualAmount: 1000,
    decodedValue: 0, decodedTarget: '', scope: original.scope, rendererExecuted: false },
  paidCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  unmet: ['真实模型自主完成游戏', '整局真实玩法输入', '同阶段像素达标', '连续动作达标', '全部音轨达标', '游戏事件与视听语义同步达标'],
}, null, 2), { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output, sha256: hash(await readFile(output)),
  nativeJobs: nativeResults.length, serviceChain }));
