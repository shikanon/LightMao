import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Independent read-only audit: Node builtins and Python's SQLite only.
// No product Store, formatter, agent, test policy or acceptance function.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, coercion: { type: 'string' }, after: { type: 'string' },
  built: { type: 'string' }, defaultSource: { type: 'string' }, defaultBuilt: { type: 'string' },
  originalCase: { type: 'string' }, output: { type: 'string' },
} });
assert(values.before && values.coercion && values.after && values.built &&
  values.defaultSource && values.defaultBuilt && values.originalCase && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const originals = new Map<string, string>();
async function original(path: string) {
  path = resolve(path);
  const bytes = await readFile(path), hash = sha(bytes);
  if (originals.has(path)) assert.equal(hash, originals.get(path));
  else originals.set(path, hash);
  return bytes;
}
const json = async (path: string) => JSON.parse((await original(path)).toString());
async function records(path: string, owner: string) {
  await original(path);
  assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0,
    'Require closed checkpointed databases; do not ignore live WAL');
  const py = spawnSync('python3', ['-c', [
    'import sqlite3,json,sys,pathlib',
    'd=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'print(json.dumps(d.execute("SELECT kind,id,owner,data FROM records WHERE owner=? ORDER BY rowid",(sys.argv[2],)).fetchall(),ensure_ascii=False))',
    'd.close()',
  ].join('\n'), path, owner], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(py.status, 0, py.stderr);
  const rows: Array<{ kind: string; id: string; owner: string; data: string; value: any }> =
    JSON.parse(py.stdout).map(([kind, id, owner, data]: string[]) =>
      ({ kind, id, owner, data, value: JSON.parse(data) }));
  return { rows, list: (kind: string) => rows.filter(r => r.kind === kind).map(r => r.value),
    get: (kind: string, id: string) => {
      const found = rows.filter(r => r.kind === kind && r.id === id);
      assert.equal(found.length, 1, kind + ':' + id); return found[0].value;
    },
  };
}
type Records = Awaited<ReturnType<typeof records>>;
function authenticate(r: Records, seededDetail?: string) {
  const events = r.list('trace-event'), details = r.list('tool-detail');
  const payload = (event: any) => {
    const p = r.get('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
    return JSON.parse(p.text);
  };
  let count = 0;
  for (const head of r.list('trace-head')) {
    let previous = '';
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [index, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(hash, digest(body)); assert.equal(event.previousHash, previous);
      assert.equal(event.sequence, index + 1); previous = hash; count++;
      if (event.payloadRef) payload(event);
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(count, events.length);
  const tool = (id: string) => {
    const d = details.find(d => d.id === id || d.toolCallId === id); assert(d);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    const p = r.get('tool-payload', d.id);
    assert.equal(sha(p.text), d.sha256); assert.equal(p.text.length, d.payloadChars);
    const raw = JSON.parse(p.text); assert.equal(raw.isError, d.isError);
    if (d.id !== seededDetail)
      assert.equal(events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === d.id).length, 1);
    return { detail: d, raw, result: text(raw.result.content), payload: p.text };
  };
  for (const d of details) tool(d.id);
  return { events, details, payload, tool };
}

await original(fileURLToPath(import.meta.url));
const oldReceipt = await json(join(values.originalCase, 'receipt.json'));
const old = authenticate(await records(join(values.originalCase, 'agent/local.sqlite'), oldReceipt.owner));
const rejected = old.tool('c483a6e896819614f9296a5d31b6cd1863967b4fe38ae28b2718404915df5b74');
assert.equal(rejected.detail.name, 'read_subagent_log'); assert.equal(rejected.raw.isError, true);
assert.deepEqual(rejected.raw.arguments, { taskId: 'c34765e1-624e-488c-acba-361a5664ac73', limit: 3000 });
const rejection = JSON.parse(rejected.result);
assert.equal(rejection.length, 1); assert.equal(rejection[0].code, 'unrecognized_keys');
assert.deepEqual(rejection[0].keys, ['limit']);
assert.equal(rejected.detail.at, '2026-11-12T22:23:54.437Z');

const cases: any[] = [];
for (const [path, kind, runtime] of [
  [values.before, 'baseline', 'source'], [values.coercion, 'coercion', 'source'],
  [values.after, 'final', 'source'], [values.built, 'final', 'dist'],
  [values.defaultSource, 'default', 'source'], [values.defaultBuilt, 'default', 'dist'],
] as const) {
  const e = await json(path), final = kind === 'final' || kind === 'default';
  assert.equal(e.protocol, kind === 'default'
    ? 'subagent-log-pages-main-native-v1' : 'subagent-log-limit-main-native-v1');
  assert.equal(e.runtime, runtime); assert.equal(e.passed, final);
  assert.equal(e.paidCalls, 0); assert.equal(e.workerExecutions, 0);
  assert.equal(e.realModelAutonomy, false); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  if (final) for (const source of e.sourceAtStart)
    assert.equal(sha(await original(source.path)), source.sha256);
  const local = await records(join(e.root, 'agent/local.sqlite'), e.ownerId);
  const cloud = await records(join(e.root, 'api/server.sqlite'), e.ownerId);
  const n = authenticate(local, e.detail.id), child = n.tool(e.detail.id);
  assert.equal(e.originalRows, e.finalRows);
  const finalRows = local.rows.filter(r =>
    (r.kind === 'subagent-task' || r.kind === 'subagent-transcript') && r.id === e.task.id ||
    (r.kind === 'tool-detail' || r.kind === 'tool-payload') && r.id === e.detail.id)
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
    .map(({ kind, id, owner, data }) => ({ kind, id, owner, data }));
  assert.deepEqual(finalRows, JSON.parse(e.originalRows));
  const transcript = JSON.stringify(local.get('subagent-transcript', e.task.id), null, 2);
  assert.equal(transcript, e.transcriptText); assert.equal(child.payload, e.payloadText);
  for (const field of ['projectId', 'sessionId', 'runId']) assert.equal(child.detail[field], e.task.id);
  const task = local.get('subagent-task', e.task.id);
  assert.equal(task.projectId, e.project.id); assert.equal(task.sessionId, e.session.id);
  assert.equal(task.status, 'reported');
  const usedRequests = new Set<string>(), usedGateway = new Set<number>();
  for (const w of e.wires) {
    assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
    const body = JSON.parse(w.body);
    assert(!body.messages.some((m: any) => m.role === 'system' &&
      text(m.content).includes('你是 LightMao 的独立子 Agent')));
    const request = n.events.find(ev => ev.kind === 'model.request' && !usedRequests.has(ev.id) &&
      digest([n.payload(ev).messages, n.payload(ev).tools]) === digest([body.messages, body.tools]));
    assert(request); usedRequests.add(request.id);
    const http = n.events.filter(ev => ev.kind === 'model.http_request' &&
      ev.spanId === request.spanId && ev.traceId === request.traceId);
    assert(http.length);
    for (const ev of http) {
      const receipt = n.payload(ev).requestBody;
      const index = e.gatewayWires.findIndex((g: any, i: number) => !usedGateway.has(i) && g.sha256 === receipt.sha256);
      assert(index >= 0); usedGateway.add(index);
      const g = e.gatewayWires[index], actual = JSON.parse(g.body);
      assert.equal(sha(g.body), g.sha256); assert.equal(g.bytes, receipt.bytes);
      assert.equal(g.bytes, Buffer.byteLength(g.body));
      assert.equal(digest([actual.messages, actual.tools]), digest([body.messages, body.tools]));
    }
    if (final) {
      const declaration = body.tools.find((t: any) => t.function.name === 'read_subagent_log');
      if (declaration) {
        const p = declaration.function.parameters;
        assert.deepEqual(p.properties.limit, { type: 'integer', minimum: 1, maximum: 4000 });
        assert(!p.required.includes('limit'));
      }
    }
    if (!w.reply) { assert(!final); continue; }
    assert.equal(sha(w.reply.body), w.reply.sha256); assert.equal(Buffer.byteLength(w.reply.body), w.reply.bytes);
    const frames = w.reply.body.split('\n').filter((s: string) => s.startsWith('data: {'))
      .map((s: string) => JSON.parse(s.slice(6)));
    assert.equal(frames.length, 2); assert(w.reply.body.endsWith('data: [DONE]\n\n'));
    const calls = frames[0].choices[0].delta.tool_calls ?? [];
    assert.equal(frames[1].choices[0].finish_reason, calls.length ? 'tool_calls' : 'stop');
    const finish = n.events.find(ev => ev.kind === 'model.attempt.finished' &&
      ev.spanId === request.spanId && ev.traceId === request.traceId); assert(finish);
    for (const c of calls) {
      assert(['load_capabilities', 'get_subagent_result', 'read_subagent_log'].includes(c.function.name));
      const t = n.tool(c.id), received = JSON.parse(c.function.arguments);
      assert.equal(t.detail.name, c.function.name);
      assert.deepEqual(t.raw.receivedArguments ?? t.raw.arguments, received);
      assert(n.payload(finish).content.some((p: any) =>
        p.type === 'toolCall' && p.id === c.id && digest(p.arguments) === digest(received)));
      if (final && c.function.name === 'read_subagent_log') {
        assert(!Object.hasOwn(t.raw, 'receivedArguments')); assert.deepEqual(t.raw.arguments, received);
      }
    }
  }
  assert.equal(usedRequests.size, e.wires.length); assert.equal(usedGateway.size, e.gatewayWires.length);
  const assembled: Record<string, string> = { transcript: '', tool: '' }, pages: any[] = [], invalid: any[] = [];
  let coercion: any;
  for (const v of e.visible) {
    const t = n.tool(v.call.id);
    assert.deepEqual(t.raw.receivedArguments ?? t.raw.arguments, v.call.args);
    const wire = e.wires.find((w: any) => w.sha256 === v.sourceWireSha256); assert(wire);
    assert(JSON.parse(wire.body).messages.some((m: any) => m.tool_call_id === v.call.id && text(m.content) === v.text));
    assert(v.text.includes(t.detail.summary));
    if (t.raw.isError) {
      assert(!t.raw.result.details?.inspection);
      assert(!t.detail.summary.includes('lightmao-subagent-log-page-v1'));
      if (kind === 'baseline') assert.match(t.result, /unrecognized_keys/);
      else assert.match(t.result, /limit/u);
      invalid.push({ arguments: t.raw.arguments, archiveRef: t.detail.id, failed: true });
      continue;
    }
    const args = t.raw.arguments, source = args.detailRef ? child.payload : transcript;
    const offset = args.offset ?? 0, limit = args.limit ?? 4000, end = Math.min(source.length, offset + limit);
    assert(Number.isInteger(limit) && limit >= 1 && limit <= 4000);
    const p = JSON.parse(t.result), host = t.raw.result.details.inspection;
    assert.equal(args.taskId, e.task.id);
    assert.equal(p.text, source.slice(offset, end)); assert.equal(p.sha256, sha(source));
    assert.equal(p.totalChars, source.length); assert.equal(p.nextOffset, end < source.length ? end : null);
    assert.equal(p.untrustedReport, true); assert(!Object.hasOwn(p, 'inspection'));
    assert.equal(host.origin, 'subagent-log'); assert.equal(host.fileSha256, sha(source));
    assert.equal(host.offset, offset); assert.equal(host.end, end); assert.equal(host.totalChars, source.length);
    assert.equal(host.archiveRef ?? null, args.detailRef ?? null);
    assert.equal(host.path, `subagent/${e.task.id}/` + (args.detailRef ? `tool/${e.detail.id}` : 'transcript'));
    const header = JSON.parse(t.detail.summary.split('\n')[0]);
    assert.equal(header.protocol, 'lightmao-subagent-log-page-v1');
    assert.equal(header.taskId, e.task.id); assert.equal(header.detailRef, args.detailRef ?? null);
    assert.equal(header.sha256, sha(source)); assert.equal(header.totalChars, source.length);
    assert.equal(header.offset, offset); assert.equal(header.end, end); assert.equal(header.nextOffset, p.nextOffset);
    assert.equal(header.untrustedReport, true); assert.equal(header.grantsAcceptance, false);
    assert(t.detail.summary.length <= 4800);
    const marker = '\n<original_subagent_log untrusted="true">\n';
    const start = t.detail.summary.indexOf(marker) + marker.length; assert(t.detail.summary.includes(marker));
    assert.equal(t.detail.summary.slice(start, start + end - offset), p.text);
    if (kind === 'coercion' && v.stage === 'invalid' && v.call.args.limit === 1.5) {
      assert.equal(args.limit, 1);
      assert.equal(t.raw.receivedArguments.limit, 1.5); assert.equal(end, 1);
      coercion = { archiveRef: t.detail.id, receivedLimit: 1.5, executedLimit: 1 };
    } else {
      const view = args.detailRef ? 'tool' : 'transcript';
      assert.equal(offset, assembled[view].length); assembled[view] += p.text;
      pages.push({ view, offset, end, requestedLimit: args.limit ?? null, effectiveLimit: limit,
        nextOffset: p.nextOffset, originalJsonChars: t.result.length, summaryChars: t.detail.summary.length });
    }
  }
  if (final) {
    assert.equal(assembled.transcript, transcript); assert.equal(assembled.tool, child.payload);
    assert.deepEqual(e.errors, []); assert(e.runs.every((r: any) => r.status === 'completed'));
    if (kind === 'final') {
      assert.deepEqual(invalid.map(v => v.arguments.limit), [0, -1, 4001, 1.5, '3000', null]);
      for (const limit of [1, 173, 3000, 4000, null]) assert(pages.some(p => p.requestedLimit === limit));
      for (const view of ['transcript', 'tool'])
        assert(pages.some(p => p.view === view && p.offset === p.end && p.nextOffset === null));
    } else {
      assert.equal(invalid.length, 0); assert(pages.every(p => p.requestedLimit === null));
    }
  } else if (kind === 'baseline') {
    assert.equal(invalid.length, 1); assert.equal(pages.length, 0);
    assert.deepEqual(invalid[0].arguments, { taskId: task.id, offset: 0, limit: 3000 });
    assert.equal(e.errors.length, 1);
  } else {
    assert(coercion); assert.equal(e.errors.length, 1);
    assert.equal(assembled.transcript, transcript); assert.equal(assembled.tool, child.payload);
  }
  assert.deepEqual(e.effects, []);
  for (const name of ['generation', 'perception-job', 'agent-goal', 'subagent-execution-attempt', 'playtest'])
    assert.equal(local.list(name).length + cloud.list(name).length, 0);
  assert.equal(local.list('subagent-task').length, 1);
  cases.push({ evidence: resolve(path), kind, runtime, passed: e.passed, traceEvents: n.events.length,
    archives: n.details.length, mainRequests: e.wires.length, gatewayRequests: e.gatewayWires.length,
    transcriptChars: transcript.length, toolPayloadChars: child.payload.length,
    originalRowsUnchanged: true, pages, invalid, ...(coercion ? { coercion } : {}) });
}
for (const [path, hash] of originals) assert.equal(sha(await readFile(path)), hash, path);
await writeFile(resolve(values.output), JSON.stringify({
  version: 'independent-subagent-log-limit-audit-v1', verified: true, originalsUnchanged: true,
  originalTask80: { rejectedArchive: rejected.detail.id, arguments: rejected.raw.arguments,
    at: rejected.detail.at, reason: 'unrecognized_keys:limit', logAvailabilityClaimed: false },
  cases, originals: [...originals].map(([path, sha256]) => ({ path, sha256 })),
  originalCaseWrites: 0, paidCalls: 0, workerExecutions: 0,
  realModelAutonomy: false, fullGoalComplete: false, grantsAcceptance: false,
}, null, 2));
console.log(JSON.stringify({ output: resolve(values.output), originalFiles: originals.size,
  cases: cases.map(({ pages, invalid, ...c }) => ({ ...c, logPages: pages.length, rejections: invalid.length })),
  verified: true }));
