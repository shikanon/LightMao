import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Independent read-only audit: builtin Node modules and SQLite in Python's
// standard library. No product Store, formatter, agent, model or acceptance.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' },
  built: { type: 'string' },
  originalCase: { type: 'string' }, output: { type: 'string' },
} });
assert(values.before && values.after && values.originalCase && values.output);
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
  // All input databases are closed and checkpointed. Refuse a live WAL rather
  // than silently ignoring it; immutable avoids creating absent WAL/SHM files.
  const wal = await readFile(path + '-wal').catch(() => Buffer.alloc(0));
  assert.equal(wal.length, 0, 'Audit requires a closed, checkpointed database');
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
  return {
    rows,
    list: (kind: string) => rows.filter(r => r.kind === kind).map(r => r.value),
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
    if (d.id !== seededDetail) assert.equal(
      events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === d.id).length, 1);
    return { detail: d, raw, result: text(raw.result.content), payload: p.text };
  };
  for (const d of details) tool(d.id);
  return { events, details, payload, tool };
}

await original(fileURLToPath(import.meta.url));
const oldReceipt = await json(join(values.originalCase, 'receipt.json'));
const old = authenticate(await records(join(values.originalCase, 'agent/local.sqlite'), oldReceipt.owner));
const oldCloud = await records(join(values.originalCase, 'api/server.sqlite'), oldReceipt.owner);
const producer = old.tool('0ad8cfa2eea8f487536d4423d03ef244882463008270b4ec30505d57579829ea');
const wrong = old.tool('285e379828f53752cab7dd89647b26e8e5d12e19d836a17368aadc8eedb0137e');
const realId = '35c90574-af81-4303-bf26-3d2e6a13a7a6';
assert.equal(producer.detail.name, 'generate_audio'); assert.equal(producer.raw.isError, false);
assert.equal(JSON.parse(producer.result).jobId, realId);
assert.equal(wrong.detail.name, 'wait_media_job'); assert.equal(wrong.raw.isError, true);
assert.equal(wrong.raw.arguments.jobId, '35c90574-1a3e-4a5c-8dc4-2ec1b7e8f6b0');
assert.match(wrong.result, /生成任务不存在/);
assert.equal(oldCloud.list('generation').filter(g => g.id === wrong.raw.arguments.jobId).length, 0);
const job = oldCloud.get('generation', realId);
assert.equal(job.ownerId, oldReceipt.owner);
assert.equal(job.projectId, producer.detail.projectId); assert.equal(job.sessionId, producer.detail.sessionId);
assert.equal(job.requestId, `${producer.detail.runId}:${producer.detail.toolCallId}`);
assert.equal(job.status, 'completed'); assert(job.assetId);
assert(Date.parse(job.updatedAt) < Date.parse(wrong.detail.at));
const oldLogPages = [
  '17164ab3e32453987108d7b2284719dc5e7357fb9b9f2ec0cd3d8a05fbdf0d49',
  '042c813c7a0693abaf6665db6ce395b19ef39358be45e10759f1f622e15db016',
].map(ref => {
  const t = old.tool(ref), p = JSON.parse(t.result);
  assert.equal(t.detail.name, 'read_subagent_log'); assert.equal(t.raw.isError, false);
  assert.equal(t.detail.summary, t.result); assert(t.result.length <= 4800);
  assert.equal(p.text.length, 4000); assert.equal(p.untrustedReport, true);
  return { archiveRef: ref, offset: t.raw.arguments.offset ?? 0, textChars: p.text.length,
    jsonChars: t.result.length, nextOffset: p.nextOffset, clipped: false };
});

const cases: any[] = [];
const inputs: Array<[string, boolean, string]> = [
  [values.before, false, 'source'], [values.after, true, 'source'],
  ...(values.built ? [[values.built, true, 'dist'] as [string, boolean, string]] : []),
];
for (const [path, final, runtime] of inputs) {
  const e = await json(path);
  assert.equal(e.runtime ?? 'source', runtime);
  assert.equal(e.protocol, 'subagent-log-pages-main-native-v1'); assert.equal(e.passed, final);
  assert.equal(e.paidCalls, 0); assert.equal(e.workerExecutions, 0);
  assert.equal(e.realModelAutonomy, false); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  if (final) for (const source of e.sourceAtStart)
    assert.equal(sha(await original(source.path)), source.sha256);
  const local = await records(join(e.root, 'agent/local.sqlite'), e.ownerId);
  const cloud = await records(join(e.root, 'api/server.sqlite'), e.ownerId);
  const n = authenticate(local, e.detail.id);
  assert.equal(e.originalRows, e.finalRows);
  const finalRows = local.rows.filter(r =>
    (r.kind === 'subagent-task' || r.kind === 'subagent-transcript') && r.id === e.task.id ||
    (r.kind === 'tool-detail' || r.kind === 'tool-payload') && r.id === e.detail.id)
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
    .map(({ kind, id, owner, data }) => ({ kind, id, owner, data }));
  assert.deepEqual(finalRows, JSON.parse(e.originalRows));
  const transcript = JSON.stringify(local.get('subagent-transcript', e.task.id), null, 2);
  const child = n.tool(e.detail.id);
  assert.equal(child.detail.projectId, e.task.id); assert.equal(child.detail.sessionId, e.task.id);
  assert.equal(child.detail.runId, e.task.id); assert.equal(child.payload, e.payloadText);
  assert.equal(transcript, e.transcriptText);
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
      const index = e.gatewayWires.findIndex((g: any, i: number) =>
        !usedGateway.has(i) && g.sha256 === receipt.sha256);
      assert(index >= 0); usedGateway.add(index);
      const g = e.gatewayWires[index], actual = JSON.parse(g.body);
      assert.equal(sha(g.body), g.sha256); assert.equal(g.bytes, receipt.bytes);
      assert.equal(g.bytes, Buffer.byteLength(g.body));
      assert.equal(digest([actual.messages, actual.tools]), digest([body.messages, body.tools]));
    }
    if (!w.reply) { assert(!final); continue; }
    assert.equal(sha(w.reply.body), w.reply.sha256);
    assert.equal(Buffer.byteLength(w.reply.body), w.reply.bytes);
    const frames = w.reply.body.split('\n').filter((s: string) => s.startsWith('data: {'))
      .map((s: string) => JSON.parse(s.slice(6)));
    assert.equal(frames.length, 2); assert(w.reply.body.endsWith('data: [DONE]\n\n'));
    const calls = frames[0].choices[0].delta.tool_calls ?? [];
    assert.equal(frames[1].choices[0].finish_reason, calls.length ? 'tool_calls' : 'stop');
    const finish = n.events.find(ev => ev.kind === 'model.attempt.finished' &&
      ev.spanId === request.spanId && ev.traceId === request.traceId); assert(finish);
    for (const c of calls) {
      assert(['load_capabilities', 'get_subagent_result', 'read_subagent_log'].includes(c.function.name));
      const t = n.tool(c.id); assert.equal(t.detail.name, c.function.name);
      assert.deepEqual(t.raw.arguments, JSON.parse(c.function.arguments));
      assert(n.payload(finish).content.some((p: any) => p.type === 'toolCall' && p.id === c.id &&
        digest(p.arguments) === digest(t.raw.arguments)));
    }
  }
  assert.equal(usedRequests.size, e.wires.length); assert.equal(usedGateway.size, e.gatewayWires.length);
  const assembled: Record<string, string> = { transcript: '', tool: '' }, pages: any[] = [];
  for (const v of e.visible) {
    const t = n.tool(v.call.id), raw = JSON.parse(t.result);
    assert.deepEqual(t.raw.arguments, v.call.args);
    const source = v.call.args.detailRef ? child.payload : transcript;
    const offset = v.call.args.offset ?? 0, end = Math.min(source.length, offset + 4000);
    assert.equal(raw.text, source.slice(offset, end));
    assert.equal(raw.sha256, sha(source)); assert.equal(raw.totalChars, source.length);
    assert.equal(raw.nextOffset, end < source.length ? end : null); assert.equal(raw.untrustedReport, true);
    const host = t.raw.result.details.inspection;
    assert.equal(host.origin, 'subagent-log'); assert.equal(host.fileSha256, sha(source));
    assert.equal(host.offset, offset); assert.equal(host.end, end); assert.equal(host.totalChars, source.length);
    assert.equal(host.archiveRef ?? null, v.call.args.detailRef ?? null);
    assert.equal(host.path, `subagent/${e.task.id}/` +
      (v.call.args.detailRef ? `tool/${e.detail.id}` : 'transcript'));
    assert.equal(v.call.args.taskId, e.task.id);
    const wire = e.wires.find((w: any) => w.sha256 === v.sourceWireSha256); assert(wire);
    assert(JSON.parse(wire.body).messages.some((m: any) => m.tool_call_id === v.call.id &&
      text(m.content) === v.text));
    if (final) {
      const header = JSON.parse(t.detail.summary.split('\n')[0]);
      assert.equal(header.protocol, 'lightmao-subagent-log-page-v1'); assert(v.text.includes(t.detail.summary));
      assert.equal(header.taskId, e.task.id); assert.equal(header.detailRef, v.call.args.detailRef ?? null);
      assert.equal(header.sha256, sha(source)); assert.equal(header.totalChars, source.length);
      assert.equal(header.offset, offset); assert.equal(header.end, end);
      assert.equal(header.nextOffset, raw.nextOffset);
      assert.equal(header.untrustedReport, true); assert.equal(header.grantsAcceptance, false);
      assert(t.detail.summary.length <= 4800);
      const marker = '\n<original_subagent_log untrusted="true">\n';
      const start = t.detail.summary.indexOf(marker) + marker.length;
      assert(t.detail.summary.includes(marker));
      assert.equal(t.detail.summary.slice(start, start + end - offset), raw.text);
      const kind = v.call.args.detailRef ? 'tool' : 'transcript';
      assert.equal(offset, assembled[kind].length); assembled[kind] += raw.text;
      pages.push({ kind, offset, end, nextOffset: header.nextOffset, sha256: header.sha256,
        originalJsonChars: t.result.length, deliveredSummaryChars: t.detail.summary.length });
    } else {
      assert.equal(t.detail.summary.length, 4800); assert(t.result.length > 4800);
      assert.equal(t.detail.summary, t.result.slice(0, 4799) + '…');
      assert(!t.detail.summary.includes('"nextOffset"'));
      pages.push({ kind: 'transcript', offset, end, originalNextOffset: raw.nextOffset,
        originalJsonChars: t.result.length, deliveredSummaryChars: t.detail.summary.length, clipped: true });
    }
  }
  if (final) {
    assert.equal(assembled.transcript, transcript); assert.equal(assembled.tool, child.payload);
    assert.deepEqual(e.errors, []); assert(e.runs.every((r: any) => r.status === 'completed'));
  } else { assert.equal(e.visible.length, 1); assert.equal(e.errors.length, 1); }
  assert.deepEqual(e.effects, []);
  for (const kind of ['generation', 'perception-job', 'agent-goal', 'subagent-execution-attempt'])
    assert.equal(local.list(kind).length + cloud.list(kind).length, 0);
  assert.equal(local.list('subagent-task').length, 1);
  cases.push({ evidence: resolve(path), runtime, passed: e.passed, traceEvents: n.events.length,
    archives: n.details.length, mainRequests: e.wires.length, gatewayRequests: e.gatewayWires.length,
    transcriptChars: transcript.length, toolPayloadChars: child.payload.length, originalRowsUnchanged: true, pages });
}
for (const [path, hash] of originals) assert.equal(sha(await readFile(path)), hash, path);
await writeFile(resolve(values.output), JSON.stringify({
  version: 'independent-subagent-log-pages-audit-v1', verified: true, originalsUnchanged: true,
  originalTask80: { producerArchive: producer.detail.id, wrongIdArchive: wrong.detail.id,
    actualJobId: realId, wrongJobId: wrong.raw.arguments.jobId,
    completedAt: job.updatedAt, wrongWaitAt: wrong.detail.at, oldLogPages },
  cases, originals: [...originals].map(([path, sha256]) => ({ path, sha256 })),
  originalCaseWrites: 0, paidCalls: 0, workerExecutions: 0,
  realModelAutonomy: false, fullGoalComplete: false, grantsAcceptance: false,
}, null, 2));
console.log(JSON.stringify({ output: resolve(values.output), originalFiles: originals.size,
  cases: cases.map(({ pages, ...c }) => ({ ...c, logPages: pages.length })), verified: true }));
