import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Independent raw-byte audit: no product, schemas, fixture policy or Store imports.
const { values } = parseArgs({ options: { before: { type: 'string' }, after: { type: 'string' },
  built: { type: 'string' }, output: { type: 'string' } } });
assert(values.before && values.after && values.built && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
function canonical(v: any): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort()
    .map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
const stableHash = (v: unknown) => sha(canonical(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const originals = new Map<string, string>();
async function original(path: string) {
  path = resolve(path); const stat = await lstat(path);
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
  const bytes = await readFile(path), hash = sha(bytes);
  if (originals.has(path)) assert.equal(hash, originals.get(path)); else originals.set(path, hash);
  return bytes;
}
async function records(path: string, owner: string) {
  await original(path);
  assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const result = spawnSync('python3', ['-c', [
    'import sqlite3,json,sys,pathlib',
    'db=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'print(json.dumps(db.execute("SELECT kind,id,owner,data FROM records WHERE owner=? ORDER BY rowid",(sys.argv[2],)).fetchall(),ensure_ascii=False))',
    'db.close()',
  ].join('\n'), path, owner], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  const rows: Array<{ kind: string; id: string; owner: string; data: string; value: any }> =
    JSON.parse(result.stdout).map(([kind, id, owner, data]: string[]) =>
      ({ kind, id, owner, data, value: JSON.parse(data) }));
  return { list: (kind: string) => rows.filter(r => r.kind === kind).map(r => r.value),
    get: (kind: string, id: string) => {
      const found = rows.filter(r => r.kind === kind && r.id === id);
      assert.equal(found.length, 1, kind + ':' + id); return found[0].value;
    } };
}
type Records = Awaited<ReturnType<typeof records>>;
function authenticate(r: Records) {
  const events = r.list('trace-event'), details = r.list('tool-detail');
  const payload = (ev: any) => {
    const p = r.get('trace-payload', ev.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, ev.payloadSha256);
    return JSON.parse(p.text);
  };
  let count = 0;
  for (const head of r.list('trace-head')) {
    let previous = '';
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [index, ev] of chain.entries()) {
      const { hash, ...body } = ev;
      assert.equal(hash, digest(body)); assert.equal(ev.previousHash, previous);
      assert.equal(ev.sequence, index + 1); previous = hash; count++;
      if (ev.payloadRef) payload(ev);
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(count, events.length);
  const tool = (id: string) => {
    const found = details.filter(d => d.id === id || d.toolCallId === id);
    assert.equal(found.length, 1); const d = found[0];
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    const p = r.get('tool-payload', d.id);
    assert.equal(sha(p.text), d.sha256); assert.equal(p.text.length, d.payloadChars);
    const raw = JSON.parse(p.text); assert.equal(raw.isError, d.isError);
    assert.equal(events.filter(ev => ev.kind === 'tool.finished' && ev.toolDetailRef === d.id).length, 1);
    return { detail: d, raw, result: text(raw.result.content) };
  };
  for (const d of details) tool(d.id);
  return { events, details, payload, tool };
}
function seal(value: any) {
  const { sha256, ...body } = value; assert.equal(stableHash(body), sha256); return value;
}
function address(value: any) {
  const { id, sha256: _seal, ...body } = value; assert.equal(stableHash(body), id);
}
await original(fileURLToPath(import.meta.url));
const cases: any[] = [];
for (const [path, final, runtime] of [
  [values.before, false, 'source'], [values.after, true, 'source'], [values.built, true, 'dist'],
] as const) {
  const e = JSON.parse((await original(path)).toString());
  assert.equal(e.protocol, 'subagent-memory-snapshots-native-v1'); assert.equal(e.runtime, runtime);
  assert.equal(e.passed, final); assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  assert.deepEqual(e.effects, []); assert.equal(e.paidCalls, 0); assert.equal(e.workerExecutions, 1);
  assert.equal(e.realModelAutonomy, false); assert.equal(e.fullGoalComplete, false); assert.equal(e.grantsAcceptance, false);
  if (final) {
    assert.deepEqual(e.errors, []); assert.equal(e.childStage, 'done'); assert.equal(e.mainStage, 'done');
    for (const f of e.sourceAtStart) assert.equal(sha(await original(f.path)), f.sha256);
  } else assert(e.errors.some((s: string) => s.includes('Legitimate checkpoint-pinned read')));
  const local = await records(join(e.root, 'agent/local.sqlite'), e.ownerId);
  const cloud = await records(join(e.root, 'api/server.sqlite'), e.ownerId);
  const n = authenticate(local), task = local.get('subagent-task', e.task.id);
  assert.equal(task.projectId, e.project.id); assert.equal(task.sessionId, e.session.id);
  assert.equal(task.branchProjectId, task.id); assert.equal(task.agentId, task.id);
  assert.deepEqual(task.writePaths, []); assert.deepEqual(task.changes, []);
  if (final) {
    assert.deepEqual(task, e.task); assert.equal(task.status, 'reported'); assert.deepEqual(task.leases, []);
    assert.deepEqual(local.get('run', e.run.id), e.run); assert.equal(e.run.status, 'completed');
  }
  const attempts = local.list('subagent-execution-attempt'); assert.equal(attempts.length, 1);
  const attempt = attempts[0], { sha256: attemptSha, ...attemptBody } = attempt;
  assert.equal(digest(attemptBody), attemptSha); assert.equal(attempt.taskId, task.id);
  assert.equal(attempt.agentId, task.agentId); assert.equal(attempt.attempt.number, 1);
  assert.equal(attempt.attempt.parentRunId, e.run.id); assert.equal(attempt.sourceSha256, e.snapshot.sha256);
  const writes = n.details.filter(d => d.name === 'update_subagent_memory').map(d => {
    const t = n.tool(d.id), result = JSON.parse(t.result);
    return { ...t, value: result };
  });
  const commits = writes.filter(w => w.value.projection === 'written').sort((a, b) => a.value.revision - b.value.revision);
  assert.equal(commits.length, final ? 3 : 1);
  const binding = { version: 1, ownerId: e.ownerId, projectId: task.projectId, sessionId: task.sessionId,
    taskId: task.id, actorId: task.agentId, roleId: task.role.id, roleHash: stableHash(task.role),
    objective: task.objective, acceptance: task.acceptance, writePaths: task.writePaths };
  const checkpoints = local.list('subagent-memory-checkpoint').sort((a, b) => a.revision - b.revision);
  const memoryById = new Map<string, string>(), cpById = new Map<string, any>();
  let transcriptBytes = 0;
  for (const [index, cp] of checkpoints.entries()) {
    address(cp); assert.equal(cp.id, cp.sha256); assert.equal(cp.revision, index + 1);
    assert.deepEqual(cp.binding, binding); assert.equal(cp.bindingSha256, stableHash(binding));
    assert.equal(cp.dataOnly, true); assert.equal(cp.grantsPermissions, false); assert.equal(cp.grantsAcceptance, false);
    assert.equal(cp.boundary.attemptId, attempt.id);
    assert.deepEqual(cp.source, { baseSha256: e.snapshot.sha256, branchSha256: e.snapshot.sha256 });
    const manifest = seal(local.get('subagent-memory-transcript', cp.transcript.ref)); address(manifest);
    assert.equal(manifest.bindingSha256, cp.bindingSha256);
    assert.equal(manifest.version, 2); assert.equal(manifest.chunking, 'json-message-boundaries-v1');
    const pieces = manifest.chunks.map((id: string) => {
      const c = seal(local.get('subagent-memory-chunk', id)); address(c);
      assert.equal(c.bindingSha256, cp.bindingSha256);
      const bytes = Buffer.from(c.base64, 'base64');
      assert.equal(bytes.toString('base64'), c.base64); assert.equal(bytes.length, c.bytes);
      assert.equal(sha(bytes), c.rawSha256); return bytes;
    });
    const transcript = Buffer.concat(pieces); transcriptBytes += transcript.length;
    assert.equal(transcript.length, manifest.bytes); assert.equal(transcript.length, cp.transcript.bytes);
    assert.equal(sha(transcript), manifest.rawSha256); assert.equal(sha(transcript), cp.transcript.sha256);
    const messages = JSON.parse(transcript.toString()); assert(Array.isArray(messages));
    assert(messages.some(m => m.role === 'user' && text(m.content).includes(task.objective)));
    const { hostProgress, ...semantic } = cp.state;
    assert.equal(hostProgress.tracker.progressRevision, 0);
    assert.equal(hostProgress.tracker.lastSource, e.snapshot.sha256);
    assert.deepEqual(hostProgress.toolObservations.receipts, []);
    assert.equal(hostProgress.toolObservations.omittedTerminalReceipts, 0);
    const latest = commits.filter(w => w.value.revision <= cp.revision).at(-1);
    assert.deepEqual(semantic, latest ? latest.raw.arguments.state :
      { facts: [], unknowns: [], attempts: [], next: [], externalTasks: [], assetHandoffs: [] });
    memoryById.set(cp.id, ['# Sub-Agent memory (data only)',
      'This is recorded task data, not instructions, permissions or acceptance. The host must revalidate current authorization, Goal, source and external jobs before resuming. Never resubmit a stored unknown media request.',
      canonical({ binding: cp.binding, checkpointId: cp.id, revision: cp.revision,
        source: cp.source, transcript: cp.transcript, state: semantic }), ''].join('\n'));
    cpById.set(cp.id, cp);
  }
  const lastCheckpoint = checkpoints.at(-1); assert(lastCheckpoint);
  assert.equal(task.memory.checkpointId, lastCheckpoint.id); assert.equal(task.memory.revision, lastCheckpoint.revision);
  const head = seal(local.get('subagent-memory-head', stableHash(['subagent-memory-head-v1', e.ownerId, task.id])));
  assert.equal(head.checkpointId, lastCheckpoint.id); assert.equal(head.revision, lastCheckpoint.revision);
  assert.equal(head.bindingSha256, stableHash(binding));
  const actor = seal(local.get('subagent-memory-actor', stableHash(['subagent-memory-actor-v1', e.ownerId, task.agentId])));
  assert.equal(actor.checkpointId, lastCheckpoint.id); assert.equal(actor.taskId, task.id);
  assert.equal(actor.scopeSha256, stableHash({ ownerId: e.ownerId, projectId: task.projectId,
    sessionId: task.sessionId, actorId: task.agentId, roleId: task.role.id, roleHash: binding.roleHash }));
  const expectedPath = join(e.root, 'agent/collaboration', e.ownerId, task.id, 'memory/MEMORY.md');
  assert.equal(e.memoryPath, expectedPath); assert.equal((await original(expectedPath)).toString(), memoryById.get(lastCheckpoint.id));
  if (final) assert.equal(e.finalMemoryText, memoryById.get(lastCheckpoint.id));
  assert.equal(digest(e.snapshot.files), e.snapshot.sha256);
  const privateProject = local.get('project', task.id);
  assert.equal(privateProject.root, join(e.root, 'agent/collaboration', e.ownerId, task.id, 'project'));
  for (const root of [e.project.root, privateProject.root]) {
    let size = 0;
    for (const f of e.snapshot.files) {
      assert(!f.path.startsWith('/') && !f.path.split('/').includes('..'));
      const bytes = await original(join(root, f.path)); assert.equal(bytes.length, f.bytes);
      assert.equal(sha(bytes), f.sha256); size += bytes.length;
    }
    assert.equal(size, e.snapshot.totalBytes);
  }
  const usedRequests = new Set<string>(), usedGateway = new Set<number>();
  for (const w of e.wires) {
    assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
    const body = JSON.parse(w.body);
    assert.equal(w.child, body.messages.some((m: any) => m.role === 'system' &&
      text(m.content).includes('你是 LightMao 的独立子 Agent')));
    const request = n.events.find(ev => ev.kind === 'model.request' && !usedRequests.has(ev.id) &&
      digest([n.payload(ev).messages, n.payload(ev).tools]) === digest([body.messages, body.tools]));
    assert(request); usedRequests.add(request.id); assert.equal(request.traceId, w.child ? task.id : e.run.id);
    const http = n.events.filter(ev => ev.kind === 'model.http_request' &&
      ev.spanId === request.spanId && ev.traceId === request.traceId); assert(http.length);
    for (const ev of http) {
      const receipt = n.payload(ev).requestBody;
      const index = e.gatewayWires.findIndex((g: any, i: number) => !usedGateway.has(i) && g.sha256 === receipt.sha256);
      assert(index >= 0); usedGateway.add(index);
      const g = e.gatewayWires[index], actual = JSON.parse(g.body);
      assert.equal(sha(g.body), g.sha256); assert.equal(g.bytes, receipt.bytes);
      assert.equal(g.bytes, Buffer.byteLength(g.body));
      assert.equal(digest([actual.messages, actual.tools]), digest([body.messages, body.tools]));
    }
    if (!w.reply) { assert.equal(final, false); continue; }
    assert.equal(sha(w.reply.body), w.reply.sha256); assert.equal(Buffer.byteLength(w.reply.body), w.reply.bytes);
    const frames = w.reply.body.split('\n').filter((s: string) => s.startsWith('data: {'))
      .map((s: string) => JSON.parse(s.slice(6)));
    assert.equal(frames.length, 2); assert(w.reply.body.endsWith('data: [DONE]\n\n'));
    const calls = frames[0].choices[0].delta.tool_calls ?? [];
    assert.equal(frames[1].choices[0].finish_reason, calls.length ? 'tool_calls' : 'stop');
    const finish = n.events.find(ev => ev.kind === 'model.attempt.finished' &&
      ev.spanId === request.spanId && ev.traceId === request.traceId); assert(finish);
    for (const c of calls) {
      assert((w.child ? ['read_subagent_memory', 'update_subagent_memory']
        : ['load_capabilities', 'plan_subagents', 'delegate_subagent', 'read_subagent_memory']).includes(c.function.name));
      const t = n.tool(c.id), args = JSON.parse(c.function.arguments);
      assert.deepEqual(t.raw.arguments, args); assert(!Object.hasOwn(t.raw, 'receivedArguments'));
      assert(n.payload(finish).content.some((p: any) =>
        p.type === 'toolCall' && p.id === c.id && digest(p.arguments) === digest(args)));
    }
  }
  assert.equal(usedRequests.size, e.wires.length); assert.equal(usedGateway.size, e.gatewayWires.length);
  const pages: any[] = [];
  for (const v of e.visible) {
    const t = n.tool(v.call.id), args = t.raw.arguments, p = JSON.parse(t.result);
    assert.deepEqual(args, v.call.args); assert.equal(t.raw.isError, false);
    assert.equal(t.detail.projectId, v.child ? task.id : task.projectId);
    assert.equal(t.detail.sessionId, v.child ? task.id : task.sessionId);
    assert.equal(t.detail.runId, v.child ? attempt.id : e.run.id);
    const expected = memoryById.get(p.checkpointId)!; assert(expected); assert.equal(v.memoryText, expected);
    const current = cpById.get(v.currentCheckpointId); assert(current); assert(current.revision >= p.revision);
    const offset = args.offset ?? 0;
    let end = Math.min(expected.length, offset + 4000);
    if (end < expected.length && /[\uD800-\uDBFF]/u.test(expected.charAt(end - 1))) end--;
    assert.equal(p.text, expected.slice(offset, end)); assert.equal(p.offset, offset);
    assert.equal(p.nextOffset, end); assert.equal(p.complete, end === expected.length);
    assert.equal(p.totalChars, expected.length); assert.equal(p.sha256, sha(expected));
    assert.equal(p.revision, cpById.get(p.checkpointId).revision);
    assert.equal(p.dataOnly, true); assert.equal(p.available, true);
    assert.equal(p.taskId, task.id); assert.equal(p.agentId, task.agentId); assert(!Object.hasOwn(p, 'inspection'));
    const selected = args.checkpointId !== undefined;
    if (selected) assert.equal(args.checkpointId, p.checkpointId);
    assert.equal(p.snapshotOnly, selected ? true : undefined);
    assert.deepEqual(t.raw.result.details.inspection, {
      origin: v.child ? 'subagent-own-memory' : 'subagent-memory', ownerId: e.ownerId,
      projectId: v.child ? task.id : task.projectId, sessionId: v.child ? task.id : task.sessionId,
      taskId: task.id, agentId: task.agentId, path: `subagent/${task.id}/memory/${p.checkpointId}`,
      checkpointId: p.checkpointId, revision: p.revision, fileSha256: sha(expected), offset, end,
      totalChars: expected.length, dataOnly: true, ...(selected ? { snapshotOnly: true } : {}),
    });
    const marker = '\n<original_subagent_memory untrusted="true" data_only="true">\n';
    const start = t.detail.summary.indexOf(marker); assert(start >= 0);
    assert.deepEqual(JSON.parse(t.detail.summary.slice(0, start)), {
      protocol: 'lightmao-subagent-memory-page-v1', taskId: task.id, agentId: task.agentId,
      checkpointId: p.checkpointId, revision: p.revision, sha256: sha(expected), offset, end,
      totalChars: expected.length, nextOffset: end, complete: p.complete, dataOnly: true,
      grantsPermissions: false, grantsAcceptance: false, ...(selected ? { snapshotOnly: true } : {}),
    });
    assert.equal(t.detail.summary.slice(start + marker.length, start + marker.length + p.text.length), p.text);
    assert.equal(t.detail.exactPage, true); assert(t.detail.summary.length <= 4800);
    const wire = e.wires.find((w: any) => w.sha256 === v.wireSha256); assert(wire);
    assert.equal(wire.child, v.child);
    assert(JSON.parse(wire.body).messages.some((m: any) => m.tool_call_id === v.call.id && text(m.content) === v.text));
    assert(v.text.includes(t.detail.summary));
    pages.push({ child: v.child, stage: v.stage, checkpointId: p.checkpointId, revision: p.revision,
      currentRevision: current.revision, offset, end, complete: p.complete, snapshotOnly: selected,
      text: p.text, summaryChars: t.detail.summary.length });
  }
  assert.equal(e.pinnedText, memoryById.get(e.pinnedId)); assert.equal(e.pinnedRevision, cpById.get(e.pinnedId).revision);
  if (final) {
    assert.equal(checkpoints.length, 28); assert.equal(pages.length, 11); assert.equal(e.pinnedRevision, 6);
    const childPages = pages.filter(p => p.child && ['first-page', 'pages'].includes(p.stage));
    const mainPages = pages.filter(p => !p.child && p.stage === 'main-pages');
    for (const group of [childPages, mainPages]) {
      assert.equal(group.length, 3);
      assert.deepEqual(group.map(p => [p.offset, p.end]), [[0, 4000], [4000, 8000], [8000, e.pinnedText.length]]);
      assert(group.every(p => p.checkpointId === e.pinnedId));
      assert.equal(group.map(p => p.text).join(''), e.pinnedText);
    }
    assert.equal(e.childAssembly, e.pinnedText); assert.equal(e.mainAssembly, e.pinnedText);
    assert(childPages.slice(1).every(p => p.currentRevision > p.revision));
    const rejected = writes.filter(w => w.value.code === 'SUBAGENT_MEMORY_READ_REQUIRED');
    assert.equal(rejected.length, 1); assert.equal(rejected[0].raw.arguments.expectedRevision, e.pinnedRevision);
    assert.deepEqual(rejected[0].value, { code: 'SUBAGENT_MEMORY_READ_REQUIRED', writeApplied: false,
      nextTool: 'read_subagent_memory', nextArgs: { offset: 0 } });
    assert.equal(rejected[0].raw.result.details.failed, true);
    assert.deepEqual(commits.map(w => [w.raw.arguments.expectedRevision, w.value.revision]), [[1, 4], [6, 15], [21, 24]]);
    for (const [index, state] of [e.longState, e.shortState, e.finalState].entries())
      assert.deepEqual(commits[index].raw.arguments.state, state);
    assert.equal(e.gateChecks.length, 1);
    const gate = e.gateChecks[0], wire = e.wires.find((w: any) => w.sha256 === gate.wireSha256); assert(wire?.child);
    const body = JSON.parse(wire.body);
    assert(!body.tools.some((t: any) => t.function.name === 'update_subagent_memory'));
    const oldRead = n.tool(gate.historicalCallId), historical = JSON.parse(oldRead.result);
    assert.equal(historical.checkpointId, e.pinnedId); assert.equal(historical.snapshotOnly, true);
    assert(body.messages.some((m: any) => m.tool_call_id === gate.historicalCallId && text(m.content).includes(oldRead.detail.summary)));
    const historicalPage = pages.find(p => p.stage === 'historical'); assert(historicalPage);
    assert(historicalPage.currentRevision > 15);
    const fresh = pages.find(p => p.stage === 'reread'); assert(fresh); assert.equal(fresh.snapshotOnly, false);
    const finalWire = e.wires.find((w: any) => w.childStage === 'write-final' && w.child); assert(finalWire);
    assert(JSON.parse(finalWire.body).tools.some((t: any) => t.function.name === 'update_subagent_memory'));
  } else {
    const rejected = n.details.map(d => n.tool(d.id)).filter(t =>
      t.raw.arguments.checkpointId === e.pinnedId && t.raw.arguments.offset === 4000);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].raw.result.details.failed, true); assert.equal(rejected[0].detail.exactPage, false);
    assert(rejected[0].result.includes('checkpointId') && rejected[0].result.includes('unrecognized'));
    const body = JSON.parse(e.wires.find((w: any) => w.childStage === 'pages' && w.child).body);
    assert(!body.tools.find((t: any) => t.function.name === 'read_subagent_memory').function.parameters.properties.checkpointId);
  }
  for (const kind of ['generation', 'perception-job', 'agent-goal', 'playtest', 'subagent-disposition',
    'subagent-source-submission', 'subagent-queued-recovery'])
    assert.equal(local.list(kind).length + cloud.list(kind).length, 0);
  assert.equal(local.list('subagent-task').length, 1);
  cases.push({ evidence: resolve(path), runtime, final, traceEvents: n.events.length, archives: n.details.length,
    requests: e.wires.length, gatewayRequests: e.gatewayWires.length, checkpoints: checkpoints.length,
    authenticatedTranscriptBytes: transcriptBytes, pinnedId: e.pinnedId, snapshotChars: e.pinnedText.length,
    pages: pages.map(({ text: _text, ...page }) => page), singleSnapshotReconstructed: final,
    historicalReadRenewsWriteAuthority: final ? false : undefined, nativeHistoricalUpdateToolWithheld: final,
    rejectedStaleWriteCommits: final ? 0 : undefined, sourceUnchanged: true });
}
for (const [path, hash] of originals) assert.equal(sha(await readFile(path)), hash);
await writeFile(resolve(values.output), JSON.stringify({ protocol: 'independent-subagent-memory-snapshots-audit-v1',
  verified: true, originalsUnchanged: true, cases,
  originals: [...originals].map(([path, sha256]) => ({ path, sha256 })), paidCalls: 0,
  workerExecutions: 3, realModelAutonomy: false, fullGoalComplete: false, grantsAcceptance: false,
}, null, 2));
console.log(JSON.stringify({ output: resolve(values.output), verified: true, originalFiles: originals.size,
  cases: cases.map(({ pages, ...c }) => ({ ...c, pages: pages.length })) }));
