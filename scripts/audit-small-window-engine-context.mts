import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent original bytes/database audit. No production budget/parser,
// Store, provider, model, engine, acceptance grant or evaluated-project writes.
const { values } = parseArgs({ options: {
  control: { type: 'string' }, evidence: { type: 'string' }, output: { type: 'string' },
} });
assert(values.control && values.evidence && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
const artifacts: { path: string; sha256: string; bytes: number }[] = [];
async function original(path: string) {
  path = resolve(path); const raw = await readFile(path);
  artifacts.push({ path, sha256: sha(raw), bytes: raw.length }); return raw;
}
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : JSON.stringify(v);
const key = (wire: any) => JSON.stringify([wire.messages, wire.tools, wire.tool_choice,
  wire.max_tokens, wire.max_completion_tokens, wire.parallel_tool_calls]);
function segments(o: any) {
  const messageBytes = o.messages.map((m: any) => bytes(m.role === 'system'
    ? { role: m.role, content: m.content, sections: m.sections }
    : m.role === 'toolResult'
      ? { role: m.role, toolCallId: m.toolCallId, content: m.content }
      : { role: m.role, content: m.content ?? m }) + 64);
  const tools = o.tools.map(({ name, description, parameters }: any) => ({ name, description, parameters }));
  return messageBytes.reduce((n: number, v: number) => n + v, 0) + bytes({ tools }) + 64;
}
async function audit(path: string, control: boolean) {
  const raw = await original(path), e = JSON.parse(raw.toString());
  assert.equal(e.protocol, 'small-window-engine-context-fixture-v1');
  assert.equal(e.evaluatedRuntime.mode, 'working-tree');
  assert.equal(e.expected, control ? 'blocked' : 'completed');
  assert.equal(e.paidCalls, 0); assert.deepEqual(e.apiGenerations, []);
  if (!control) {
    assert.equal(e.grantsAcceptance, false); assert.equal(e.fullGoalComplete, false);
    for (const source of e.evaluatedRuntime.sources)
      assert.equal(sha(await original(resolve(source.path))), source.sha256);
  }
  const db = new DatabaseSync(join(dirname(path), 'agent/local.sqlite'), { readOnly: true });
  const cloud = new DatabaseSync(join(dirname(path), 'api/server.sqlite'), { readOnly: true });
  db.exec('BEGIN'); cloud.exec('BEGIN');
  const rows = (kind: string, database = db) => (database.prepare(
    'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
  ).all(kind, e.ownerId) as { data: string }[]).map(r => JSON.parse(r.data));
  const get = (kind: string, id: string) => {
    const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, e.ownerId) as { data: string } | undefined;
    assert(row, `${kind}:${id}`); return JSON.parse(row.data);
  };
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(event.payloadSha256, p.sha256);
    return JSON.parse(p.text);
  };
  try {
    assert.deepEqual(get('run', e.final.id), e.final);
    assert.deepEqual(rows('engine-job'), e.jobs);
    assert.deepEqual(rows('tool-detail'), e.details);
    assert.deepEqual(rows('generation', cloud), []);
    assert.deepEqual(rows('perception-job', cloud), []);
    assert.deepEqual(rows('playtest'), []);
    assert.deepEqual(rows('agent-goal'), []);
    assert.deepEqual(rows('subagent-task'), []);
    assert.equal(e.project.engine, 'Godot');
    const events = rows('trace-event'), heads = rows('trace-head');
    let eventCount = 0, archiveCount = 0;
    const archives: { detail: any; value: any }[] = [];
    for (const head of heads) {
      assert.equal(head.kind, 'run');
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(digest(body), hash); previous = hash; eventCount++;
        if (event.payloadRef) payload(event);
        if (event.kind === 'tool.finished') {
          const detail = get('tool-detail', event.toolDetailRef);
          const p = get('tool-payload', detail.id);
          assert.equal(sha(p.text), detail.sha256);
          assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
          assert.equal(detail.name, event.name); assert.equal(detail.state, 'completed');
          const value = JSON.parse(p.text); assert.equal(value.isError, false);
          const response = events.find(v => v.kind === 'model.attempt.finished' &&
            v.payloadRef && payload(v).content?.some((c: any) =>
              c.type === 'toolCall' && c.id === detail.toolCallId));
          assert(response);
          const call = payload(response).content.find((c: any) => c.type === 'toolCall' &&
            c.id === detail.toolCallId);
          assert.equal(call.name, detail.name);
          assert.deepEqual(call.arguments, value.arguments);
          archives.push({ detail, value }); archiveCount++;
        }
      }
      assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
    }
    assert.equal(eventCount, events.length); assert.equal(archiveCount, e.details.length);
    for (const o of e.observations) {
      assert.equal(o.model.contextWindowTokens, 64000);
      assert.equal(o.model.maxOutputTokens, 8192);
      assert.equal(segments(o), o.totalBytes);
      assert.equal(o.systemBytes, o.messageBytes.filter((m: any) => m.role === 'system')
        .reduce((n: number, m: any) => n + m.bytes, 0));
      for (const d of o.declarations)
        assert.equal(d.bytes, bytes({ name: d.name, description: d.description, parameters: d.parameters }));
    }
    const requestEvents = events.filter(v => v.kind === 'model.request');
    const budgetEvents = events.filter(v => v.kind === 'context.budget');
    if (control) {
      assert.equal(e.final.status, 'failed'); assert.equal(e.final.toolCount, 0);
      assert.equal(e.final.toolErrorCount, 0); assert.equal(e.jobs.length, 0);
      assert.equal(e.observations.length, 1); assert.equal(e.observations[0].outcome, 'blocked');
      assert.equal(e.observations[0].totalBytes, 50881);
      assert(e.observations[0].totalBytes > 64000 - 8192 - 4096 - Math.floor((64000 - 8192 - 4096) / 16));
      assert.deepEqual(e.requests, []); assert.equal(requestEvents.length, 0);
      assert.equal(events.filter(v => v.kind === 'model.http_request').length, 0);
      return { e, summary: { path: resolve(path), sha256: sha(raw), blockedBeforeTransport: true,
        originalObservationBytes: e.observations[0].totalBytes, traceEvents: eventCount,
        toolArchives: archiveCount, nativeJobs: 0, requests: 0 } };
    }
    assert.equal(e.final.status, 'completed'); assert.equal(e.final.toolErrorCount, 0);
    assert.equal(e.final.toolCount, 2); assert.equal(e.disabled.status, 'completed');
    assert.deepEqual(get('run', e.disabled.id), e.disabled);
    assert.equal(e.disabled.toolCount, 0);
    assert.equal(e.jobs.length, 1); assert.equal(e.observations.length, 4);
    assert(e.observations.every((o: any) => o.outcome === 'prepared'));
    assert.equal(requestEvents.length, 4); assert.equal(budgetEvents.length, 4);
    assert.equal(e.gatewayRequests.length, 4); assert.equal(e.requests.length, 4);
    const remainingGateway = new Set<any>(e.gatewayRequests), remainingUpstream = new Set<any>(e.requests);
    const wires: any[] = [], budgets: any[] = [];
    for (const event of requestEvents) {
      const boundary = events.filter(v => v.kind === 'model.http_request' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(boundary.length, 1);
      const sent = payload(boundary[0]), declared = payload(event);
      assert.match(sent.endpoint.origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
      const gateway = [...remainingGateway].find(g => g.sha256 === sent.requestBody.sha256);
      assert(gateway); remainingGateway.delete(gateway);
      assert.equal(sha(gateway.body), gateway.sha256);
      assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
      assert.equal(sent.requestBody.bytes, gateway.bytes);
      const received = JSON.parse(gateway.body);
      const upstream = [...remainingUpstream].find(u => key(JSON.parse(u.body)) === key(received));
      assert(upstream); remainingUpstream.delete(upstream);
      assert.equal(sha(upstream.body), upstream.sha256);
      assert.equal(Buffer.byteLength(upstream.body), upstream.bytes);
      const actual = JSON.parse(upstream.body);
      assert.equal(key(received), key(declared)); assert.equal(key(actual), key(declared));
      const toolNames = actual.tools.map((t: any) => t.function.name);
      const roster = events.find(v => v.kind === 'context.tools.declared' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert(roster); assert.deepEqual(payload(roster).tools, toolNames);
      assert(!toolNames.includes('run_browser_playtest'));
      const budgetEvent = budgetEvents.find(v => v.traceId === event.traceId && v.spanId === event.spanId);
      assert(budgetEvent); const budget = payload(budgetEvent);
      assert.equal(budget.contextWindowTokens, 64000); assert.equal(budget.outputTokens, 8192);
      assert.equal(budget.requestReserveTokens, 4096);
      assert.equal(budget.estimateSource, 'unobserved_utf8_upper');
      assert.equal(budget.preciseTokenizer, false);
      assert(budget.inputTokens + budget.outputTokens + budget.requestReserveTokens <= 64000);
      assert.equal(received.max_tokens, 8192);
      const independentlyMeasured = 1024 +
        received.messages.reduce((n: number, m: any) => n + bytes(m) + 64, 0) +
        received.tools.reduce((n: number, t: any) => n + bytes(t) + 64, 0);
      assert.equal(independentlyMeasured, budget.inputTokens);
      budgets.push(budget); wires.push({ actual, event });
      const observation = e.observations[wires.length - 1];
      for (const tool of actual.tools) {
        const before = observation.tools.find((t: any) => t.name === tool.function.name);
        assert(before);
        assert.deepEqual(tool.function, { name: before.name, description: before.description,
          parameters: before.parameters });
      }
    }
    assert.equal(remainingGateway.size, 0); assert.equal(remainingUpstream.size, 0);
    const main = wires.filter(w => w.event.traceId === e.final.id);
    assert.equal(main.length, 3);
    const nativeNames = ['run_godot', 'read_engine_log', 'run_godot_playtest', 'read_playtest_log'];
    for (const w of main) {
      const declared = w.actual.tools.map((t: any) => t.function.name);
      for (const name of nativeNames) assert(declared.includes(name));
    }
    const job = e.jobs[0], input = get('engine-input', job.id), log = get('engine-log', job.id);
    assert.equal(job.projectId, e.project.id); assert.equal(job.runId, e.final.id);
    assert.equal(job.action, 'script'); assert.equal(job.script, 'tests/smoke.gd');
    assert.equal(job.status, 'completed'); assert.equal(job.verification, 'tests_passed');
    assert.deepEqual(job.phases.map((p: any) => p.name), ['import', 'script']);
    assert(job.phases.every((p: any) => p.code === 0 && p.errorCount === 0));
    assert.equal(input.sha256, digest(input.files)); assert.equal(input.sha256, job.snapshot.sha256);
    for (const file of input.files) {
      const source = await original(join(e.project.root, file.path));
      assert.equal(source.length, file.bytes); assert.equal(sha(source), file.sha256);
      assert.equal(sha(await original(resolve('examples/godot-startrail', file.path))), file.sha256);
    }
    assert.deepEqual(Object.keys(log).sort(), ['id', 'text']);
    assert.deepEqual(archives.map(a => a.detail.name), ['run_godot', 'read_engine_log']);
    assert.deepEqual(archives[0].value.arguments, { action: 'script', script: 'tests/smoke.gd' });
    assert.deepEqual(archives[1].value.arguments, { jobId: job.id, offset: 0, limit: 4000 });
    const full = JSON.parse(text(archives[1].value.result.content));
    assert.equal(full.text, log.text); assert(full.text.includes('LIGHTMAO_TESTS'));
    assert.equal(full.nextOffset, null); assert.equal(full.totalChars, log.text.length);
    const consumed = main[2].actual.messages.find((m: any) => m.role === 'tool' &&
      m.tool_call_id === archives[1].detail.toolCallId);
    assert(consumed);
    assert.deepEqual(JSON.parse(consumed.content.split('\n')[1]), full);
    const disabled = wires.find(w => w.event.traceId === e.disabled.id);
    assert(disabled); assert(!disabled.actual.tools.some((t: any) => t.function.name === 'run_godot'));
    assert(!disabled.actual.tools.some((t: any) => t.function.name === 'read_engine_log'));
    return { e, summary: { path: resolve(path), sha256: sha(raw), traceEvents: eventCount,
      toolArchives: archiveCount, nativeJobs: 1, requests: wires.length, twoLayerHttpBodies: wires.length * 2,
      peakObservationBytes: Math.max(...e.observations.map((o: any) => o.totalBytes)),
      peakFinalInputUpper: Math.max(...budgets.map(b => b.inputTokens)),
      contextWindow: 64000, output: 8192, reserve: 4096, fullNativeLogChars: full.text.length,
      engineSnapshotSha256: input.sha256, actualLogSha256: sha(log.text) } };
  } finally {
    db.exec('ROLLBACK'); cloud.exec('ROLLBACK'); db.close(); cloud.close();
  }
}
const control = await audit(values.control!, true), result = await audit(values.evidence!, false);
const before = new Map<string, any>(control.e.observations[0].declarations.map((d: any) => [d.name, d]));
for (const d of result.e.observations[0].declarations) {
  if (d.name === 'load_capabilities') continue;
  assert.deepEqual(d, before.get(d.name), `${d.name} complete declaration changed`);
}
const removed = [...before.keys()].filter(name =>
  !result.e.observations[0].declarations.some((d: any) => d.name === name));
assert.deepEqual(removed, ['run_browser_playtest']);
const report = { protocol: 'small-window-engine-context-independent-audit-v1', paidCalls: 0,
  grantsAcceptance: false, fullGoalComplete: false, control: control.summary,
  verified: result.summary, removedAutomaticDeclaration: removed, artifacts };
await writeFile(resolve(values.output!), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ output: resolve(values.output!), control: control.summary, verified: result.summary }));
