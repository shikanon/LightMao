import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Independent read-only audit using builtin Node/Python SQLite only. Do not
// import product tools, Store, context formatters or test policies.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' }, built: { type: 'string' },
  originalCase: { type: 'string' }, output: { type: 'string' },
} });
assert(values.before && values.after && values.built && values.originalCase && values.output);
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
    'Closed checkpointed databases are required; no live WAL may be ignored');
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
  return { rows,
    list: (kind: string) => rows.filter(r => r.kind === kind).map(r => r.value),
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
const oldJob = oldCloud.get('generation', realId);
assert.equal(oldJob.status, 'completed'); assert(oldJob.assetId);
assert.equal(oldJob.projectId, producer.detail.projectId);
assert.equal(oldJob.sessionId, producer.detail.sessionId);
assert.equal(oldJob.ownerId, oldReceipt.owner);
assert.equal(oldJob.requestId, producer.detail.runId + ':' + producer.detail.toolCallId);
assert.equal(oldCloud.list('generation').filter(g => g.id === wrong.raw.arguments.jobId).length, 0);
assert(Date.parse(oldJob.updatedAt) < Date.parse(wrong.detail.at));

const cases: any[] = [];
for (const [path, final, runtime] of [
  [values.before, false, 'source'], [values.after, true, 'source'], [values.built, true, 'dist'],
] as const) {
  const e = await json(path);
  assert.equal(e.protocol, 'media-job-lookup-recovery-main-native-v1');
  assert.equal(e.runtime, runtime); assert.equal(e.passed, final);
  assert.equal(e.paidCalls, 0); assert.equal(e.realModelAutonomy, false);
  assert.equal(e.fullGoalComplete, false); assert.equal(e.grantsAcceptance, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  if (final) for (const source of e.sourceAtStart)
    assert.equal(sha(await original(source.path)), source.sha256);
  const local = await records(join(e.root, 'agent/local.sqlite'), e.ownerId);
  const cloud = await records(join(e.root, 'api/server.sqlite'), e.ownerId);
  const n = authenticate(local), generation = cloud.get('generation', e.jobId);
  assert.equal(cloud.list('generation').length, 1);
  assert.equal(generation.status, 'completed'); assert.equal(generation.ownerId, e.ownerId);
  assert.equal(generation.projectId, e.project.id); assert.equal(generation.sessionId, e.session.id);
  assert.equal(generation.requestId, e.runId + ':media-lookup-1');
  assert.equal(cloud.list('generation').filter(g => g.id === e.wrongId).length, 0);
  assert.equal(e.originalRows, e.finalRows);
  assert.deepEqual(cloud.rows.filter(r => r.kind === 'generation' && r.id === e.jobId)
    .map(({ kind, id, owner, data }) => ({ kind, id, owner, data })), JSON.parse(e.originalRows));
  const cache = await original(generation.resultPath);
  assert.equal(sha(cache), generation.resultSha256); assert.equal(cache.length, 4844);
  assert.equal(cache.subarray(0, 4).toString(), 'RIFF');
  const asset = cloud.get('asset', generation.assetId);
  assert.equal(asset.sha256, sha(cache)); assert.equal(asset.size, cache.length);
  const submitted = n.tool('media-lookup-1');
  assert.deepEqual(submitted.detail, e.originalSubmission);
  assert.equal(submitted.detail.name, 'generate_audio'); assert.equal(submitted.raw.isError, false);
  assert.equal(JSON.parse(submitted.result).jobId, generation.id);
  assert.equal(JSON.parse(submitted.result).status, 'created');
  const bad = n.tool('media-lookup-2');
  assert.equal(bad.detail.name, 'wait_media_job'); assert.equal(bad.raw.isError, true);
  assert.equal(bad.raw.arguments.jobId, e.wrongId);
  assert(Date.parse(generation.updatedAt) < Date.parse(bad.detail.at));
  assert.equal(e.audioRequests.length, 1);
  const audio = e.audioRequests[0];
  assert.equal(sha(audio.body), audio.sha256); assert.equal(Buffer.byteLength(audio.body), audio.bytes);
  assert.equal(audio.requestId, generation.id);
  assert.equal(JSON.parse(audio.body).text_prompt, submitted.raw.arguments.prompt);

  const usedRequests = new Set<string>(), usedGateway = new Set<number>(), emitted: any[] = [];
  for (const w of e.wires) {
    assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
    const body = JSON.parse(w.body);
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
      assert(['load_capabilities', 'generate_audio', 'get_media_job', 'wait_media_job'].includes(c.function.name));
      const t = n.tool(c.id); assert.equal(t.detail.name, c.function.name);
      assert.deepEqual(t.raw.arguments, JSON.parse(c.function.arguments));
      assert(body.tools.some((tool: any) => tool.function.name === c.function.name));
      assert(n.payload(finish).content.some((p: any) => p.type === 'toolCall' && p.id === c.id &&
        digest(p.arguments) === digest(t.raw.arguments)));
      emitted.push({ id: c.id, name: c.function.name, parameters: t.raw.arguments });
    }
  }
  assert.equal(usedRequests.size, e.wires.length); assert.equal(usedGateway.size, e.gatewayWires.length);
  for (const v of e.visible) {
    const t = n.tool(v.call.id);
    assert.deepEqual(t.raw.arguments, v.call.args);
    const wire = e.wires.find((w: any) => w.sha256 === v.wireSha256); assert(wire);
    assert(JSON.parse(wire.body).messages.some((m: any) =>
      m.tool_call_id === v.call.id && text(m.content) === v.text));
    assert(v.text.includes(t.detail.summary));
    assert.deepEqual(JSON.parse(t.detail.summary.split('\n').find((s: string) => s.startsWith('{'))!), v.value);
  }
  assert.equal(e.effects.filter((r: any) => r.method === 'POST' && r.url === '/api/generations').length, 1);
  assert(e.effects.every((r: any) => r.method === 'GET' ||
    r.method === 'POST' && r.url === '/api/generations' && r.status === 202));
  assert(!e.effects.some((r: any) => r.url.includes('/perception') || r.url.includes('/reconcile')));
  const failedLookups = e.effects.filter((r: any) =>
    r.method === 'GET' && r.url === '/api/generations/' + e.wrongId && r.status === 404);
  assert.equal(failedLookups.length, final ? 2 : 1);
  if (final) {
    assert.deepEqual(e.errors, []); assert.equal(local.get('run', e.runId).status, 'completed');
    assert.equal(e.wires.length, 10); assert.equal(e.visible.length, 9);
    for (const id of ['media-lookup-2', 'media-lookup-4']) {
      const raw = JSON.parse(n.tool(id).result);
      assert.equal(raw.outcome, 'unknown'); assert.equal(raw.code, 'MEDIA_JOB_LOOKUP_NOT_FOUND');
      assert.deepEqual(raw.lookup, { jobId: e.wrongId, httpStatus: 404 });
      assert.equal(raw.recovery.protocol, 'media-job-lookup-recovery-v1');
      assert.equal(raw.recovery.originalReceipt.parametersFrom, 'original_jobId_or_requestId');
      assert.deepEqual(raw.recovery.history, { tool: 'get_media_job', parameters: {} });
      assert.equal(raw.recovery.resubmit, false);
    }
    assert.deepEqual(emitted.map(c => c.name), ['load_capabilities', 'generate_audio', 'wait_media_job',
      'get_media_job', 'get_media_job', 'get_media_job', 'get_media_job',
      'resolve_operation', 'resolve_operation']);
    for (const [index, failed] of [[7, 2], [8, 4]]) {
      const diagnosis = n.tool('media-lookup-' + index);
      assert.equal(diagnosis.raw.arguments.status, 'diagnosed');
      assert.equal(diagnosis.raw.arguments.evidence, n.tool('media-lookup-' + failed).detail.id);
      assert.deepEqual(JSON.parse(diagnosis.result), { status: 'diagnosed', remaining: 8 - index });
    }
    assert.deepEqual(n.tool('media-lookup-3').raw.arguments, { requestId: generation.requestId });
    assert.deepEqual(n.tool('media-lookup-5').raw.arguments, {});
    assert.deepEqual(n.tool('media-lookup-6').raw.arguments, { jobId: generation.id });
    for (const id of ['media-lookup-3', 'media-lookup-6']) {
      const raw = JSON.parse(n.tool(id).result); assert.equal(raw.jobId, generation.id);
      assert.equal(raw.status, 'completed'); assert.equal(raw.asset.sha256, sha(cache));
    }
    const history = JSON.parse(n.tool('media-lookup-5').result);
    assert.equal(history.complete, true); assert.equal(history.nextCursor, null);
    assert.equal(history.jobs.length, 1); assert.equal(history.jobs[0].jobId, generation.id);
    const system = JSON.parse(e.wires[3].body).messages.filter((m: any) => m.role === 'system')
      .map((m: any) => text(m.content)).join('\n');
    const match = /<lightmao_media_submission_inbox data_only="true">\n([\s\S]*?)\n<\/lightmao_media_submission_inbox>/u.exec(system);
    assert(match);
    const inbox = JSON.parse(match[1]), item = inbox.items.find((i: any) => i.jobId === generation.id);
    assert(item); assert.equal(inbox.grantsAcceptance, false); assert.equal(inbox.grantsGeneration, false);
    assert.equal(item.requestId, generation.requestId);
    assert.equal(item.originalSubmission.archiveRef, submitted.detail.id);
    assert.equal(item.originalSubmission.archiveSha256, submitted.detail.sha256);
    assert.equal(item.status, 'completed'); assert.equal(item.asset.sha256, sha(cache));
    assert(e.effects.some((r: any) => r.method === 'GET' &&
      r.url === '/api/generations/by-request/' + encodeURIComponent(generation.requestId) && r.status === 200));
  } else {
    assert.equal(e.wires.length, 4); assert.equal(e.errors.length, 1);
    assert.match(e.errors[0], /MEDIA_JOB_LOOKUP_NOT_FOUND/);
    assert.deepEqual(JSON.parse(bad.result), { error: '生成任务不存在', outcome: 'unknown' });
  }
  for (const kind of ['agent-goal', 'subagent-task', 'playtest', 'perception-job'])
    assert.equal(local.list(kind).length + cloud.list(kind).length, 0);
  cases.push({ evidence: resolve(path), runtime, passed: e.passed, mainRequests: e.wires.length,
    gatewayRequests: e.gatewayWires.length, traceEvents: n.events.length, archives: n.details.length,
    generationId: generation.id, requestId: generation.requestId, wrongId: e.wrongId,
    audioSha256: sha(cache), unbilledAudioRequests: 1, exact404s: failedLookups.length,
    originalGenerationUnchanged: true, originalSubmissionUnchanged: true, emitted });
}
for (const [path, hash] of originals) assert.equal(sha(await readFile(path)), hash, path);
await writeFile(resolve(values.output), JSON.stringify({
  version: 'independent-media-job-lookup-recovery-audit-v1', verified: true, originalsUnchanged: true,
  originalTask80: { producerArchive: producer.detail.id, wrongIdArchive: wrong.detail.id,
    actualJobId: realId, wrongJobId: wrong.raw.arguments.jobId,
    completedAt: oldJob.updatedAt, wrongWaitAt: wrong.detail.at },
  cases, originals: [...originals].map(([path, sha256]) => ({ path, sha256 })),
  originalCaseWrites: 0, paidCalls: 0, realModelAutonomy: false, fullGoalComplete: false, grantsAcceptance: false,
}, null, 2));
console.log(JSON.stringify({ output: resolve(values.output), originalFiles: originals.size,
  cases: cases.map(({ emitted, ...c }) => c), verified: true }));
