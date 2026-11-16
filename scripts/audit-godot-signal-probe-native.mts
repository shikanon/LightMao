import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';

// Read-only original SQLite, raw HTTP, native logs and source bytes. No Agent,
// Store, provider, production probe parser, generation or game writer imports.
const { values } = parseArgs({ options: {
  failure: { type: 'string' }, reproduction: { type: 'string' },
  native: { type: 'string' }, agent: { type: 'string' }, output: { type: 'string' },
  'runtime-root': { type: 'string' }, 'runtime-sha256': { type: 'string' },
} });
assert(values.failure && values.reproduction && values.native && values.agent && values.output);
assert.equal(!!values['runtime-root'], !!values['runtime-sha256']);
const expectedRuntime = values['runtime-root']
  ? await authenticateReferenceRuntime(values['runtime-root'], values['runtime-sha256']) : undefined;
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : JSON.stringify(v);
const artifacts: { path: string; bytes: number; sha256: string }[] = [];
async function bytes(path: string) {
  path = resolve(path);
  const data = await readFile(path);
  artifacts.push({ path, bytes: data.length, sha256: hash(data) });
  return data;
}
async function evidence(path: string) { return JSON.parse((await bytes(path)).toString()); }
function database(path: string, owner: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec('BEGIN');
  const rows = (kind: string) => (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
    .all(kind, owner) as { data: string }[]).map(r => JSON.parse(r.data));
  const get = (kind: string, id: string) => {
    const row = db.prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
      .get(kind, owner, id) as { data: string } | undefined;
    assert(row, kind + ':' + id); return JSON.parse(row.data);
  };
  return { rows, get, close: () => { db.exec('ROLLBACK'); db.close(); } };
}
function publicJob(job: any) {
  const { inputHash, connectionRevision, workerPid, enginePid, ...result } = job;
  assert.equal(workerPid, undefined); assert.equal(enginePid, undefined);
  return result;
}
function pointer(value: unknown, path: string): { missing: boolean; value?: unknown } {
  if (!path) return { missing: false, value };
  for (const raw of path.slice(1).split('/')) {
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key) ||
      Array.isArray(value) && !/^(?:0|[1-9][0-9]*)$/u.test(key)) return { missing: true };
    value = (value as Record<string, unknown>)[key];
  }
  return { missing: false, value };
}
function nativeWire(get: (kind: string, id: string) => any, job: any) {
  const source = get('engine-input', job.id), log = get('engine-log', job.id);
  assert.equal(source.id, job.id); assert.equal(digest(source.files), source.sha256);
  assert.equal(source.sha256, job.snapshot.sha256);
  assert.equal(source.files.length, job.snapshot.fileCount);
  assert.equal(source.totalBytes, source.files.reduce((n: number, f: any) => n + f.bytes, 0));
  assert.equal(source.totalBytes, job.snapshot.totalBytes);
  for (const [i, file] of source.files.entries()) if (i) assert(source.files[i - 1].path < file.path);
  const input = { action: job.action, ...(job.script ? { script: job.script } : {}),
    frames: job.frames, timeoutSeconds: job.timeoutSeconds, requestId: job.requestId, visible: job.visible,
    ...(job.signalProbe ? { signalProbe: job.signalProbe } : {}) };
  assert.equal(digest(input), job.inputHash);
  const request = get('engine-request', hash(`${job.projectId}\0${job.runId}\0${job.requestId}`));
  assert.equal(request.jobId, job.id); assert.equal(request.inputHash, job.inputHash);
  if (!job.phases.length) {
    assert(['ENGINE_SIGNAL_PROBE_SOURCE_MISMATCH', 'EEXIST'].includes(job.code));
    assert.equal(job.signalProbeReport, undefined); return { source, log };
  }
  assert.deepEqual(job.phases.map((p: any) => p.name), ['import', 'probe_signal']);
  assert(job.phases.every((p: any) => p.code === 0 && p.errorCount === 0 && p.signal === null));
  const match = /^\n\[import \/ stdout\]\n([^]*)\n\[import \/ stderr\]\n([^]*)\n\n\[probe_signal \/ stdout\]\n([^]*)\n\[probe_signal \/ stderr\]\n([^]*)\n$/u.exec(log.text);
  assert(match, 'Complete original import/probe logs required');
  const lines = match[3].split('\n').filter(line => line.startsWith('LIGHTMAO_SIGNAL_PROBE:'));
  assert.equal(lines.length, 1);
  const wire = JSON.parse(lines[0].slice('LIGHTMAO_SIGNAL_PROBE:'.length));
  assert.equal(wire.protocol, 'godot-signal-probe-wire-v1');
  const driver = get('engine-signal-probe-driver', job.id);
  assert.equal(hash(driver.text), driver.sha256);
  assert.equal(driver.sourceSha256, source.sha256);
  assert.equal(driver.path, 'lightmao_signal_probe.gd');
  assert.equal(driver.nonce, wire.nonce);
  assert(driver.text.includes(`const NONCE = "${driver.nonce}"`));
  assert(driver.text.includes('producer.callv("emit_signal", [spec.signal] + spec.args)'));
  assert(driver.text.includes('consumer.call(spec.observeMethod)'));
  assert(driver.text.includes('consumer_signal_connection_missing'));
  const encodedSpec = /^const SPEC = ("(?:[^"\\]|\\.)*")$/mu.exec(driver.text);
  assert(encodedSpec);
  assert.deepEqual(JSON.parse(JSON.parse(encodedSpec[1])), job.signalProbe);
  const report = job.signalProbeReport;
  assert(report); assert.equal(report.protocol, 'godot-signal-probe-v1');
  assert.equal(report.sourceSha256, source.sha256);
  assert.equal(report.sourceSha256, job.signalProbe.sourceSha256);
  assert.equal(report.driverSha256, driver.sha256);
  assert.equal(report.scope, 'single-injected-event-interface-diagnostic');
  assert.equal(report.inputOrigin, 'host-injected-signal');
  assert.equal(report.consumerObservationOrigin, 'project-method-return');
  assert.equal(report.grantsAcceptance, false);
  for (const name of ['producer', 'consumer']) {
    assert.equal(report[name].path, job.signalProbe[name]);
    assert.equal(report[name].sha256, source.files.find((f: any) => f.path === job.signalProbe[name]).sha256);
  }
  assert.deepEqual(report.injectedArgs, job.signalProbe.args);
  assert.deepEqual(report.signature, wire.signature);
  assert.deepEqual(report.capturedArgs, wire.capturedArgs);
  if (report.status === 'unavailable') {
    assert.equal(job.status, 'failed'); assert.equal(job.code, 'ENGINE_SIGNAL_PROBE_UNAVAILABLE');
    assert.equal(report.reason, wire.reason);
    assert.deepEqual(report.assertions, []);
  } else {
    assert.equal(wire.reason, ''); assert.equal(wire.unsupported, false);
    assert.deepEqual(wire.capturedArgs, [job.signalProbe.args]);
    assert.equal(wire.signature.length, job.signalProbe.args.length);
    assert.deepEqual(report.before, wire.before); assert.deepEqual(report.after, wire.after);
    const assertions = job.signalProbe.assertions.map((a: any) => {
      const value = pointer(wire.after, a.path);
      return { ...a, passed: !value.missing && isDeepStrictEqual(value.value, a.equals),
        observedMissing: value.missing, ...(!value.missing ? { observed: value.value } : {}) };
    });
    assert.deepEqual(report.assertions, assertions);
    const passed = assertions.every((a: any) => a.passed);
    assert.equal(report.status, passed ? 'passed' : 'mismatch');
    assert.equal(job.status, passed ? 'completed' : 'failed');
    if (!passed) assert.equal(job.code, 'ENGINE_SIGNAL_PROBE_ASSERTIONS_FAILED');
  }
  assert.equal(job.verification, 'process_only');
  return { source, log, driver, wire };
}

const failure = await evidence(values.failure), reproduction = await evidence(values.reproduction);
assert.equal(failure.protocol, 'original-godot-signal-envelope-diagnosis-v1');
assert.equal(failure.job.status, 'failed');
assert(failure.log.includes('Cannot infer the type of "bt"'));
assert(failure.log.includes('Cannot infer the type of "ht"'));
assert(failure.log.includes('Failed to load script "res://runtime/battle_view.gd"'));
assert.equal(reproduction.protocol, 'original-godot-signal-envelope-diagnosis-v1');
assert.equal(reproduction.job.status, 'completed');
assert.equal(reproduction.scope, 'verbatim-original-event-functions-and-original-producer; fixture-hit-sink; original-view-and-main-unexecuted');
for (const e of [failure, reproduction]) {
  assert.equal(e.paidCalls, 0); assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.fullGoalComplete, false);
  assert.equal(hash(e.log), e.logSha256);
  for (const file of e.originals) {
    const actual = await bytes(join(e.originalRoot, file.path));
    assert.equal(hash(actual), file.sha256); assert.equal(actual.length, file.bytes);
  }
}
for (const [path, e] of [[values.failure, failure], [values.reproduction, reproduction]] as const) {
  // The first experimental receipt had an incorrect metadata-only DB path;
  // the actual Store path follows the original fixture source: root/store.
  const dbPath = join(dirname(resolve(path)), 'store');
  await bytes(dbPath);
  const db = database(dbPath, e.owner);
  try {
    assert.deepEqual(publicJob(db.get('engine-job', e.job.id)), e.job);
    assert.equal(db.get('engine-log', e.job.id).text, e.log);
    assert.deepEqual(db.get('engine-input', e.job.id), e.inputs);
    assert.equal(digest(e.inputs.files), e.inputs.sha256);
    for (const file of e.inputs.files) {
      const actual = await bytes(join(e.project.root, file.path));
      assert.equal(hash(actual), file.sha256);
    }
  } finally { db.close(); }
}
const originalView = (await bytes(join(reproduction.originalRoot, 'runtime/battle_view.gd'))).toString();
for (const fn of reproduction.functions) {
  assert.equal(hash(fn.text), fn.sha256);
  assert(originalView.includes(fn.text)); assert(reproduction.consumer.includes(fn.text));
}
assert.equal(hash(reproduction.consumer), reproduction.consumerSha256);
assert.equal(hash(reproduction.script), reproduction.scriptSha256);
assert.equal(reproduction.observed.connected, true);
assert.deepEqual(reproduction.observed.captured, [reproduction.observed.injected]);
assert.deepEqual(reproduction.observed.direct, { src: 'a', dst: 'b', damage: 37, kind: 'normal', crit: true });
assert.equal(reproduction.observed.bound.dst, '');
assert.equal(reproduction.observed.bound.damage, 0);
assert.equal(reproduction.observed.bound.crit, false);
assert(reproduction.observed.bound.src.includes('"damage": 37'));

const native = await evidence(values.native), agent = await evidence(values.agent);
assert.equal(native.protocol, 'unbilled-native-godot-signal-probe-v1');
assert.equal(agent.protocol, 'unbilled-native-godot-signal-agent-v1');
assert.equal(native.passed, true); assert.equal(agent.passed, true);
assert.equal(agent.childRequests, 6); assert.equal(agent.mainRequests, 10);
assert.deepEqual(agent.errors, []);
assert.equal(agent.productionBudgetsChanged, false); assert.equal(agent.cleanupComplete, true);
if (agent.evaluatedRuntime?.mode === 'frozen-release') {
  const authenticated = await authenticateReferenceRuntime(agent.evaluatedRuntime.root, agent.evaluatedRuntime.sha256);
  assert.equal(agent.evaluatedRuntime.fileCount, authenticated.fileCount);
  assert.equal(agent.exitAuthentication.sha256, authenticated.sha256);
  assert.equal(agent.exitAuthentication.root, authenticated.root);
} else assert.equal(agent.evaluatedRuntime?.mode, 'working-tree');
if (expectedRuntime) {
  assert.equal(agent.evaluatedRuntime.mode, 'frozen-release');
  assert.equal(agent.evaluatedRuntime.sha256, expectedRuntime.sha256);
  assert.equal(agent.evaluatedRuntime.root, expectedRuntime.root);
  assert.equal(agent.exitAuthentication.sha256, expectedRuntime.sha256);
}
const nativeResults: any[] = [];
for (const e of [native, agent]) {
  assert.equal(e.paidCalls, 0); assert.equal(e.evaluatedCaseWrites, 0);
  assert.equal(e.grantsAcceptance, false); assert.equal(e.fullGoalComplete, false);
  const meta = e === native ? e.database : e.databases.find((d: any) => d.path.endsWith('/agent/local.sqlite'));
  assert.equal(hash(await bytes(meta.path)), meta.sha256);
  if (e === agent) for (const d of e.databases.filter((d: any) => d.path !== meta.path))
    assert.equal(hash(await bytes(d.path)), d.sha256);
  const db = database(meta.path, e.owner);
  try {
    for (const [kind, rows] of Object.entries(e.records)) assert.deepEqual(db.rows(kind), rows);
    assert.equal(db.rows('playtest').length, 0);
    assert.equal(db.rows('godot-playtest-input').length, 0);
    const jobs = db.rows('engine-job');
    for (const job of jobs) {
      assert.equal(job.action, 'probe_signal');
      const n = nativeWire(db.get, job);
      const candidateSources = [e.sources.producerSource, e.sources.consumerSource, e.sources.repairedConsumer,
        e.sources.scalarProducer, e.sources.scalarConsumer,
        e.sources.scalarConsumer?.replace('source.impact.connect(func(value): _accept(["payload"], [value]))', 'pass'),
        e.sources.scalarConsumer?.replace('func observe(): return last', 'func observe(): return Vector2.ONE')]
        .filter((value): value is string => typeof value === 'string');
      for (const file of n.source.files) {
        const archived = candidateSources.find(value => hash(value) === file.sha256);
        const content = archived === undefined
          ? await bytes(join(db.get('project', job.projectId).root, file.path)) : Buffer.from(archived);
        assert.equal(hash(content), file.sha256); assert.equal(content.length, file.bytes);
      }
      nativeResults.push({ id: job.id, projectId: job.projectId, runId: job.runId,
        sourceSha256: n.source.sha256, status: job.status, code: job.code,
        reportStatus: job.signalProbeReport?.status, reason: job.signalProbeReport?.reason,
        logSha256: hash(n.log.text), driverSha256: n.driver?.sha256 });
    }
    if (e === native) {
      assert.equal(jobs.length, 10);
      assert.deepEqual(jobs.map(j => j.signalProbeReport?.status ?? j.code), [
        'mismatch', 'ENGINE_SIGNAL_PROBE_SOURCE_MISMATCH', 'passed', 'mismatch',
        'unavailable', 'unavailable', 'passed', 'unavailable', 'unavailable', 'EEXIST',
      ]);
      continue;
    }
    assert.equal(jobs.length, 3);
    const task = db.get('subagent-task', agent.taskId);
    assert.equal(task.role.kind, 'tester'); assert.deepEqual(task.writePaths, []);
    assert.equal(task.status, 'reported'); assert.deepEqual(task.changes, []);
    const goal = db.get('agent-goal', agent.goalId);
    assert.notEqual(goal.status, 'completed'); assert(!goal.completionCandidate);
    assert.equal(db.get('run', agent.final.id).status, 'completed');
    const events = db.rows('trace-event'), linked = new Set<string>(), chains: any[] = [];
    const payload = (event: any) => {
      const p = db.get('trace-payload', event.payloadRef);
      assert.equal(hash(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
      return JSON.parse(p.text);
    };
    for (const head of db.rows('trace-head')) {
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash: h, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(digest(body), h); previous = h;
        if (event.payloadRef) payload(event);
        if (event.kind === 'tool.finished' && event.toolDetailRef) {
          assert(!linked.has(event.toolDetailRef)); linked.add(event.toolDetailRef);
        }
      }
      assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
      chains.push({ id: head.id, events: chain.length, lastHash: previous });
    }
    assert.equal(events.length, chains.reduce((n, c) => n + c.events, 0));
    const details = db.rows('tool-detail');
    assert.deepEqual(linked, new Set(details.map(d => d.id)));
    const originals = new Map<string, any>();
    for (const d of details) {
      const p = db.get('tool-payload', d.id), a = JSON.parse(p.text);
      assert.equal(d.id, hash(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
      assert.equal(hash(p.text), d.sha256); assert.equal(a.isError, d.isError);
      originals.set(d.toolCallId, { detail: d, archive: a });
      const event = events.find(v => v.toolDetailRef === d.id && v.kind === 'tool.finished');
      assert.equal(event.name, d.name);
      if (d.name === 'run_godot') {
        const output = JSON.parse(text(a.result.content)), job = db.get('engine-job', output.id);
        const { source, logRef, ...publicOutput } = output;
        assert.equal(source, 'godot-engine'); assert.equal(logRef, job.id);
        assert.deepEqual(publicOutput, publicJob(job));
        assert.equal(job.requestId, d.runId + ':' + d.toolCallId);
        assert.equal(d.isError, job.status !== 'completed');
        assert.equal(job.projectId, d.projectId); assert.equal(job.runId, d.runId);
      }
    }
    const wireKey = (v: any) => JSON.stringify([v.messages, v.tools ?? [], v.tool_choice,
      v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls, v.stream]);
    const gateway = new Set<any>(e.gatewayWires), upstream = new Set<any>(e.wires), requests: any[] = [];
    for (const event of events.filter(v => v.kind === 'model.request')) {
      const sent = events.filter(v => v.traceId === event.traceId && v.spanId === event.spanId && v.kind === 'model.http_request');
      assert.equal(sent.length, 1);
      const o = payload(sent[0]);
      assert.equal(new URL(o.endpoint.origin).hostname, '127.0.0.1');
      const g = [...gateway].find(w => w.sha256 === o.requestBody.sha256);
      assert(g); gateway.delete(g); assert.equal(hash(g.body), g.sha256);
      assert.equal(Buffer.byteLength(g.body), g.bytes);
      const actual = JSON.parse(g.body), declared = payload(event);
      assert.equal(wireKey(actual), wireKey(declared));
      const u = [...upstream].find(w => wireKey(JSON.parse(w.body)) === wireKey(actual));
      assert(u); upstream.delete(u); assert.equal(hash(u.body), u.sha256);
      assert.equal(Buffer.byteLength(u.body), u.bytes);
      requests.push(actual);
    }
    assert.equal(gateway.size, 0); assert.equal(upstream.size, 0);
    const tools = (body: any) => body.messages.filter((m: any) => m.role === 'tool');
    for (const id of ['child-probe', 'main-probe-before'])
      assert(requests.some(r => tools(r).some((m: any) =>
        m.tool_call_id === id && text(m.content).includes('"observed":0') &&
        text(m.content).includes('"status":"mismatch"'))));
    const edited = originals.get('main-edit-consumer')!;
    assert.equal(edited.archive.arguments.expectedSha256, hash(e.sources.consumerSource));
    assert.equal(JSON.parse(text(edited.archive.result.content)).sha256, hash(e.sources.repairedConsumer));
    const prior = originals.get('main-probe-before')!, historical = originals.get('main-historical-probe')!;
    assert.equal(historical.archive.arguments.ref, prior.detail.id);
    assert(!requests.some(r => tools(r).some((m: any) => m.tool_call_id === 'main-historical-probe')),
      'Historical diagnostic stays retired in actual HTTP requests');
    const completion = originals.get('main-reject-completion')!;
    assert.equal(completion.detail.isError, true);
    assert.deepEqual(Object.keys(completion.archive.arguments).sort(), ['contractHash', 'evidence']);
    assert(text(completion.archive.result.content).includes('仅为诊断'));
    const good = originals.get('main-probe-after')!;
    assert.equal(completion.archive.arguments.evidence[0].ref, JSON.parse(text(good.archive.result.content)).id);
    const childRequests = requests.filter(r => r.messages.filter((m: any) => m.role === 'system')
      .map((m: any) => text(m.content)).join('\n').includes('你是 LightMao 的独立子 Agent'));
    assert.equal(childRequests.length, 6);
    for (const r of childRequests) {
      const names = r.tools.map((t: any) => t.function.name);
      assert(names.includes('run_godot') && names.includes('inspect_godot_integration'));
      assert(!names.includes('write_file') && !names.includes('edit_file'));
    }
    assert(db.rows('goal-checkpoint').filter(c => c.input.operation?.name === 'run_godot')
      .every(c => !c.input.execution && !c.input.verifiedEvidence?.some((v: any) => v.kind === 'engine-job')));
    nativeResults.push({ agent: true, traceEvents: events.length, archives: details.length,
      modelRequests: requests.length, gatewayRequests: e.gatewayWires.length, upstreamRequests: e.wires.length,
      chains, retiredHistoricalProbe: true, completionDiagnosticRejected: true, childReadOnly: true });
  } finally { db.close(); }
}
const output = resolve(values.output);
await writeFile(output, JSON.stringify({
  protocol: 'independent-godot-signal-probe-audit-v1', passed: true,
  evaluatedRuntime: expectedRuntime ?? agent.evaluatedRuntime, artifacts, nativeResults,
  originalModulesUnchanged: true, originalViewCompileFailurePreserved: true,
  eventAdapterReproduction: { direct: reproduction.observed.direct, bound: reproduction.observed.bound,
    scope: reproduction.scope },
  paidCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  unmet: ['真实模型自主完成游戏', '整局真实玩法输入', '同阶段像素达标', '连续动作达标', '全部音轨达标', '游戏事件与视听语义同步达标'],
}, null, 2), { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output, sha256: hash(await readFile(output)), nativeJobs: nativeResults.filter(v => v.id).length }));
