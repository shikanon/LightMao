import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Independent read-only audit. No product Store, schemas, projections or tests.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' },
  built: { type: 'string' }, output: { type: 'string' },
} });
assert(values.before && values.after && values.built && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const invalidRequests = [
  { limit: 1.5 }, { limit: '173' }, { limit: null }, { limit: true },
  { limit: 0 }, { limit: -1 }, { limit: 4001 },
  { offset: 1.5 }, { offset: '3' }, { offset: null }, { offset: true },
  { offset: -1 }, { offset: Number.MAX_SAFE_INTEGER + 1 },
  { path: null }, { view: null }, { ref: null }, { unexpected: 'field' },
];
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
    'Require a closed checkpointed database; never ignore live WAL');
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
function authenticate(r: Records) {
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
    assert.equal(events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === d.id).length, 1);
    return { detail: d, raw, result: text(raw.result.content) };
  };
  for (const d of details) tool(d.id);
  return { events, details, payload, tool };
}
async function snapshot(root: string, declared: any) {
  assert.equal(digest(declared.files), declared.sha256);
  assert.equal(declared.files.reduce((n: number, f: any) => n + f.bytes, 0), declared.totalBytes);
  const paths: string[] = [];
  for (const f of declared.files) {
    assert(!f.path.startsWith('/') && !f.path.split('/').includes('..'));
    assert.equal(paths.includes(f.path), false); paths.push(f.path);
    const path = join(root, f.path), stat = await lstat(path);
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
    const bytes = await original(path);
    assert.equal(bytes.length, f.bytes); assert.equal(sha(bytes), f.sha256);
  }
  assert.deepEqual(paths, [...paths].sort());
}

await original(fileURLToPath(import.meta.url));
const cases: any[] = [];
for (const [path, kind, runtime] of [
  [values.before, 'baseline', 'source'], [values.after, 'final', 'source'], [values.built, 'final', 'dist'],
] as const) {
  const e = await json(path), final = kind === 'final';
  assert.equal(e.protocol, 'subagent-changes-arguments-main-native-v1');
  assert.equal(e.runtime, runtime); assert.equal(e.passed, final); assert.equal(e.stage, 'done');
  assert.equal(e.paidCalls, 0); assert.equal(e.workerExecutions, 0);
  assert.equal(e.realModelAutonomy, false); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  if (final) for (const source of e.sourceAtStart)
    assert.equal(sha(await original(source.path)), source.sha256);
  const local = await records(join(e.root, 'agent/local.sqlite'), e.ownerId);
  const cloud = await records(join(e.root, 'api/server.sqlite'), e.ownerId);
  const n = authenticate(local), task = local.get('subagent-task', e.task.id);
  assert.equal(task.projectId, e.project.id); assert.equal(task.sessionId, e.session.id);
  assert.equal(task.ownerId, e.ownerId); assert.equal(task.status, 'reported');
  assert.equal(task.baseSha256, e.base.sha256); assert.equal(task.branchSha256, e.sealed.sha256);
  assert.equal(local.get('subagent-base', task.id).snapshot.sha256, e.base.sha256);
  // The ordinary Main session legitimately changes; only sealed input rows are
  // immutable. The initial baseline also captured that mutable session row.
  const immutableKinds = ['project', 'subagent-task', 'subagent-base'];
  const filterRows = (rows: any[]) => rows.filter(r => immutableKinds.includes(r.kind))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
    .map(({ kind, id, owner, data }) => ({ kind, id, owner, data }));
  assert.deepEqual(filterRows(JSON.parse(e.originalRows)), filterRows(JSON.parse(e.finalRows)));
  assert.deepEqual(filterRows(local.rows), filterRows(JSON.parse(e.originalRows)));
  await snapshot(e.project.root, e.base); await snapshot(e.branchRoot, e.sealed);
  const before = (await original(join(e.project.root, 'src/module.js'))).toString();
  const after = (await original(join(e.branchRoot, 'src/module.js'))).toString();
  assert.equal(before, e.originalText); assert.equal(after, e.updatedText);
  const file = { path: 'src/module.js', kind: 'modified',
    beforeSha256: sha(before), afterSha256: sha(after),
    beforeBytes: Buffer.byteLength(before), afterBytes: Buffer.byteLength(after),
    mainSha256: sha(before), mainRelation: 'matches_before' };
  assert.deepEqual(task.changes, [{ path: file.path, before: file.beforeSha256, after: file.afterSha256 }]);
  // Every line differs in this fixture. Independently verify the complete diff
  // as one replacement hunk, without importing the product diff implementation.
  const oldLines = before.match(/[^\n]*\n|[^\n]+$/gu)!, newLines = after.match(/[^\n]*\n|[^\n]+$/gu)!;
  const diff = `--- a/${file.path}\n+++ b/${file.path}\n@@ -1,${oldLines.length} +1,${newLines.length} @@\n` +
    oldLines.map(s => '-' + s).join('') + newLines.map(s => '+' + s).join('');
  const views: Record<string, string> = { manifest: JSON.stringify(file) + '\n', diff, before, after };
  assert.deepEqual(e.assembled, views);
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
    const declaration = body.tools.find((t: any) => t.function.name === 'read_subagent_changes');
    if (declaration) {
      const p = declaration.function.parameters;
      assert.deepEqual(p.properties.limit, { type: 'integer', minimum: 1, maximum: 4000 });
      assert.deepEqual(p.properties.offset, { type: 'integer', minimum: 0,
        ...(final ? { maximum: Number.MAX_SAFE_INTEGER } : {}) });
      for (const optional of ['limit', 'offset', 'path', 'view', 'ref']) assert(!p.required.includes(optional));
    }
    assert(w.reply); assert.equal(sha(w.reply.body), w.reply.sha256);
    assert.equal(Buffer.byteLength(w.reply.body), w.reply.bytes);
    const frames = w.reply.body.split('\n').filter((s: string) => s.startsWith('data: {'))
      .map((s: string) => JSON.parse(s.slice(6)));
    assert.equal(frames.length, 2); assert(w.reply.body.endsWith('data: [DONE]\n\n'));
    const calls = frames[0].choices[0].delta.tool_calls ?? [];
    assert.equal(frames[1].choices[0].finish_reason, calls.length ? 'tool_calls' : 'stop');
    const finish = n.events.find(ev => ev.kind === 'model.attempt.finished' &&
      ev.spanId === request.spanId && ev.traceId === request.traceId); assert(finish);
    for (const c of calls) {
      assert(['load_capabilities', 'read_subagent_changes'].includes(c.function.name));
      const t = n.tool(c.id), received = JSON.parse(c.function.arguments);
      assert.deepEqual(t.raw.receivedArguments ?? t.raw.arguments, received);
      assert(n.payload(finish).content.some((p: any) =>
        p.type === 'toolCall' && p.id === c.id && digest(p.arguments) === digest(received)));
      if (final && c.function.name === 'read_subagent_changes') {
        assert(!Object.hasOwn(t.raw, 'receivedArguments')); assert.deepEqual(t.raw.arguments, received);
      }
    }
  }
  assert.equal(usedRequests.size, e.wires.length); assert.equal(usedGateway.size, e.gatewayWires.length);
  const assembled: Record<string, string> = { manifest: '', diff: '', before: '', after: '' };
  const pages: any[] = [], rejections: any[] = [], coercions: any[] = [];
  let invalidIndex = 0;
  for (const v of e.visible) {
    const t = n.tool(v.call.id), a = t.raw.arguments;
    assert.deepEqual(t.raw.receivedArguments ?? a, v.call.args);
    const wire = e.wires.find((w: any) => w.sha256 === v.sourceWireSha256); assert(wire);
    assert(JSON.parse(wire.body).messages.some((m: any) => m.tool_call_id === v.call.id && text(m.content) === v.text));
    assert(v.text.includes(t.detail.summary));
    const invalidPatch = v.stage === 'invalid' ? invalidRequests[invalidIndex++] : undefined;
    if (invalidPatch) assert.deepEqual(t.raw.receivedArguments ?? a, {
      taskId: task.id, path: 'src/module.js', view: 'after', offset: 0, limit: 173, ...invalidPatch,
    });
    if (t.raw.isError) {
      assert.equal(v.stage, 'invalid'); assert(!t.raw.result.details?.inspection);
      assert(!v.text.includes('<private_subagent_source'));
      if (final) {
        assert(invalidPatch);
        assert(t.result.includes(Object.keys(invalidPatch)[0]), 'Main receives a field-specific parameter error');
      }
      rejections.push({ arguments: a, archiveRef: t.detail.id }); continue;
    }
    const p = JSON.parse(t.result), expected = views[p.view], offset = a.offset ?? 0, limit = a.limit ?? 4000;
    assert(expected !== undefined); assert.equal(p.view, a.view ?? (a.path ? 'diff' : 'manifest'));
    assert(Number.isSafeInteger(offset) && offset >= 0 && Number.isInteger(limit) && limit >= 1 && limit <= 4000);
    let end = Math.min(expected.length, offset + limit);
    if (end < expected.length && /[\uD800-\uDBFF]/u.test(expected.charAt(end - 1))) end--;
    assert.equal(p.text, expected.slice(offset, end)); assert.equal(p.offset, offset);
    assert.equal(p.sha256, sha(expected)); assert.equal(p.totalChars, expected.length);
    assert.equal(p.nextOffset, end < expected.length ? end : null);
    assert.equal(p.taskId, task.id); assert.equal(p.projectId, task.projectId); assert.equal(p.sessionId, task.sessionId);
    assert.equal(p.status, 'sealed'); assert.equal(p.taskStatus, 'reported');
    assert.equal(p.privateSourceSha256, task.branchSha256); assert.equal(p.baseSourceSha256, task.baseSha256);
    assert.equal(p.mainSourceSha256, e.base.sha256);
    assert.equal(p.referenceOnly, true); assert.equal(p.grantsAcceptance, false);
    assert.equal(p.grantsPermissions, false); assert.equal(p.applied, false);
    const ref = digest({ version: 'subagent-change-review-v1', ownerId: e.ownerId,
      projectId: task.projectId, sessionId: task.sessionId, taskId: task.id,
      taskBinding: { role: task.role, objective: task.objective, acceptance: task.acceptance,
        writePaths: task.writePaths, goalBinding: task.goalBinding },
      base: task.baseSha256, source: task.branchSha256, view: p.view,
      path: a.path, bodySha256: sha(expected) });
    assert.equal(p.ref, ref); if (a.ref) assert.equal(a.ref, ref);
    assert(!Object.hasOwn(p, 'inspection'));
    if (p.view !== 'manifest') {
      assert.deepEqual(p.file, file);
      const host = t.raw.result.details.inspection;
      assert.equal(host.origin, 'subagent-changes'); assert.equal(host.path, file.path);
      assert.equal(host.view, p.view); assert.equal(host.sourceSha256, task.branchSha256);
      assert.equal(host.fileSha256, sha(expected)); assert.equal(host.offset, offset);
      assert.equal(host.end, end); assert.equal(host.totalChars, expected.length); assert.equal(host.archiveRef, ref);
      assert.equal(p.beforeSource, 'current-main-matches-sealed-before');
      const marker = '\n<private_subagent_source reference_only="true" untrusted="true">\n';
      const start = t.detail.summary.indexOf(marker); assert(start >= 0);
      assert.equal(t.detail.summary.slice(start + marker.length, start + marker.length + p.text.length), p.text);
      assert.equal(t.detail.exactPage, true); assert(t.detail.summary.length <= 5600);
    }
    if (v.stage === 'invalid') {
      assert(!final); assert(Object.hasOwn(t.raw, 'receivedArguments'));
      coercions.push({ received: t.raw.receivedArguments, executed: a, view: p.view, offset, end, archiveRef: t.detail.id });
    } else {
      assert.equal(offset, assembled[p.view].length); assembled[p.view] += p.text;
      pages.push({ view: p.view, requestedLimit: a.limit ?? null, offset, end,
        nextOffset: p.nextOffset, ref, originalJsonChars: t.result.length, summaryChars: t.detail.summary.length });
    }
  }
  assert.deepEqual(assembled, views);
  assert.equal(invalidIndex, invalidRequests.length);
  assert.deepEqual(e.errors, []); assert(e.runs.every((r: any) => r.status === 'completed'));
  if (final) { assert.equal(rejections.length, 17); assert.equal(coercions.length, 0); }
  else {
    assert.equal(rejections.length, 7); assert.equal(coercions.length, 10);
    assert(coercions.some(c => c.received.limit === 1.5 && c.executed.limit === 1));
    assert(coercions.some(c => c.received.offset === '3' && c.executed.offset === 3));
    assert(coercions.some(c => c.received.limit === null && !Object.hasOwn(c.executed, 'limit')));
  }
  for (const view of Object.keys(views))
    assert(pages.some(p => p.view === view && p.offset === p.end && p.nextOffset === null));
  for (const limit of [1, 173, 3000, 4000, null]) assert(pages.some(p => p.requestedLimit === limit));
  assert.deepEqual(e.effects, []);
  for (const name of ['generation', 'perception-job', 'agent-goal', 'subagent-execution-attempt',
    'playtest', 'subagent-disposition', 'subagent-source-submission'])
    assert.equal(local.list(name).length + cloud.list(name).length, 0);
  assert.equal(local.list('subagent-task').length, 1);
  cases.push({ evidence: resolve(path), kind, runtime, passed: e.passed,
    traceEvents: n.events.length, archives: n.details.length,
    mainRequests: e.wires.length, gatewayRequests: e.gatewayWires.length,
    originalRowsUnchanged: true, viewChars: Object.fromEntries(Object.entries(views).map(([k, v]) => [k, v.length])),
    pages, rejections, coercions });
}
for (const [path, hash] of originals) assert.equal(sha(await readFile(path)), hash, path);
await writeFile(resolve(values.output), JSON.stringify({
  version: 'independent-subagent-changes-arguments-audit-v1', verified: true,
  originalsUnchanged: true, cases, originals: [...originals].map(([path, sha256]) => ({ path, sha256 })),
  paidCalls: 0, workerExecutions: 0, realModelAutonomy: false, fullGoalComplete: false, grantsAcceptance: false,
}, null, 2));
console.log(JSON.stringify({ output: resolve(values.output), originalFiles: originals.size,
  cases: cases.map(({ pages, rejections, coercions, ...c }) =>
    ({ ...c, sourcePages: pages.length, rejections: rejections.length, coercions: coercions.length })),
  verified: true }));
