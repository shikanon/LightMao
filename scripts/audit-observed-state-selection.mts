import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';

// Independent assertions use system libraries and immutable SQLite. No
// product selector, schema, trace service or test helper supplies the verdict.
const { values } = parseArgs({ options: {
  source: { type: 'string' }, built: { type: 'string' }, original: { type: 'string' },
  output: { type: 'string' },
} });
assert(values.source && values.built && values.original && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const preserved = new Map<string, string>();
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
async function read(path: string) {
  path = resolve(path); const stat = await lstat(path);
  assert(stat.isFile() && !stat.isSymbolicLink());
  const bytes = await readFile(path), hash = sha(bytes);
  if (preserved.has(path)) assert.equal(hash, preserved.get(path)); else preserved.set(path, hash);
  return bytes;
}
async function records(path: string, owner?: string) {
  await read(path); assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const response = spawnSync('python3', ['-c', [
    'import sqlite3,json,pathlib,sys',
    'c=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'k=("trace-head","trace-event","trace-payload","tool-detail","tool-payload","playtest","game-preview","run","reference-media","visual-comparison","visual-comparison-intent","visual-assessment","perception-job","perception-input","generation")',
    'q="select kind,id,data from records where kind in ("+",".join("?" for _ in k)+")";args=list(k)',
    'if len(sys.argv)>2:q+=" and owner=?";args.append(sys.argv[2])',
    'print(json.dumps(c.execute(q+" order by rowid",args).fetchall(),ensure_ascii=False))',
  ].join('\n'), path, ...(owner ? [owner] : [])], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(response.status, 0, response.stderr);
  const rows = JSON.parse(response.stdout).map(([kind, id, data]: string[]) => ({ kind, id, value: JSON.parse(data) }));
  const list = (kind: string): any[] => rows.filter((r: any) => r.kind === kind).map((r: any) => r.value);
  const get = (kind: string, id: string) => {
    const found = rows.filter((r: any) => r.kind === kind && r.id === id); assert.equal(found.length, 1);
    assert.equal(found[0].value.id, id); return found[0].value;
  };
  const events = list('trace-event'), tools = list('tool-detail');
  const payload = (event: any) => {
    const value = get('trace-payload', event.payloadRef);
    assert.equal(sha(value.text), value.sha256); assert.equal(event.payloadSha256, value.sha256);
    return JSON.parse(value.text);
  };
  let authenticated = 0;
  for (const head of list('trace-head')) {
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [index, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(digest(body), hash); assert.equal(event.sequence, index + 1);
      assert.equal(event.previousHash, previous); previous = hash; authenticated++;
      if (event.payloadRef) payload(event);
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(authenticated, events.length);
  for (const detail of tools) {
    const raw = get('tool-payload', detail.id);
    assert.equal(sha(raw.text), detail.sha256); assert.equal(raw.text.length, detail.payloadChars);
    assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
    assert.equal(events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === detail.id).length, 1);
  }
  const tool = (id: string) => {
    const found = tools.filter(t => t.toolCallId === id); assert.equal(found.length, 1);
    const detail = found[0], raw = JSON.parse(get('tool-payload', detail.id).text);
    const resultText = text(raw.result.content);
    let result: any; try { result = JSON.parse(resultText); } catch { /* Plain text previews. */ }
    return { detail, raw, result, resultText };
  };
  return { list, get, events, tools, payload, tool };
}
async function snapshot(preview: any, expected: string) {
  assert.equal(digest(preview.snapshot.files), expected); assert.equal(preview.sourceSha256, expected);
  let total = 0;
  for (const file of preview.snapshot.files) {
    const bytes = await read(join(preview.folder, 'project', file.path));
    assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes); total += bytes.length;
  }
  assert.equal(total, preview.snapshot.totalBytes);
}
function field(state: any, path: string) {
  assert(/^[A-Za-z_]\w*(\.(?:[A-Za-z_]\w*|0|[1-9]\d*)){0,5}$/u.test(path));
  for (const key of path.split('.')) {
    assert(!['constructor', 'prototype', '__proto__'].includes(key));
    if (!state || typeof state !== 'object' || !Object.hasOwn(state, key)) return;
    state = state[key];
  }
  return state;
}
function matches(state: any, condition: any) {
  const actual = field(state, condition.field);
  if (actual === undefined || (actual !== null && !['string', 'boolean', 'number'].includes(typeof actual)))
    return false;
  if (condition.op === 'truthy') return !!actual;
  if (condition.op === 'eq') return actual === condition.value;
  if (condition.op === 'ne') return actual !== condition.value;
  assert(['gte', 'lte'].includes(condition.op));
  return typeof actual === 'number' && Number.isFinite(actual) &&
    typeof condition.value === 'number' && (condition.op === 'gte' ? actual >= condition.value : actual <= condition.value);
}
function independentlySelect(r: Awaited<ReturnType<typeof records>>, job: any, selection: any[]) {
  const byId = new Map<string, { state: any; hash: string }>(), conflicts = new Set<string>();
  const captures = new Map<string, any>(job.captures.map((c: any) => [c.id, c]));
  for (const event of r.events.filter(e => e.traceId === job.runId && e.kind === 'observation' &&
    ['浏览器实际观测', 'Godot实际观测'].includes(e.name))) {
    const row = r.payload(event), capture = captures.get(row.capture?.id);
    if (!capture || conflicts.has(capture.id) || row.playtestId !== job.id ||
      row.sourceVersion !== job.sourceSha256 || capture.sourceSha256 !== job.sourceSha256 ||
      row.capture.sourceSha256 !== job.sourceSha256 ||
      !capture.observationId || capture.observationId !== row.observation?.id ||
      capture.observationId !== row.capture.observationId) continue;
    for (const key of ['sha256', 'bytes', 'seconds', 'phase', 'observedAt', 'capturedAt'])
      assert.equal(row.capture[key], capture[key]);
    const state = row.observation.gameState, hash = digest(state), previous = byId.get(capture.id);
    if (previous && previous.hash !== hash) { byId.delete(capture.id); conflicts.add(capture.id); }
    else byId.set(capture.id, { state, hash });
  }
  const ordered = job.captures.slice().sort((a: any, b: any) => a.seconds - b.seconds || a.id.localeCompare(b.id));
  return selection.map(pair => {
    const found = ordered.filter((c: any) => byId.has(c.id) &&
      pair.actualWhen.all.every((condition: any) => matches(byId.get(c.id)!.state, condition)));
    assert(found.length); const actual = found[Math.floor(found.length / 2)];
    return { referenceFrameId: pair.referenceFrameId, actualCaptureId: actual.id };
  });
}

const cases: any[] = [];
for (const [path, runtime] of [[values.source, 'source'], [values.built, 'dist']] as const) {
  const e = JSON.parse((await read(path)).toString());
  assert.equal(e.protocol, 'native-observed-state-selection-v1'); assert.equal(e.runtime, runtime);
  assert.equal(e.passed, true); assert.equal(e.fixtureAuthored, true); assert.deepEqual(e.errors, []);
  assert.equal(e.realProviderCalls, 0); assert.equal(e.evaluatedCaseWrites, 0);
  assert.equal(e.grantsAcceptance, false); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const file of e.sourceAtEnd) assert.equal(sha(await read(file.path)), file.sha256);
  const r = await records(join(e.root, 'agent/local.sqlite'), e.owner);
  const cloud = await records(join(e.root, 'api/server.sqlite'), e.owner);
  const wire = (v: any) => {
    assert.equal(sha(v.body), v.sha256); assert.equal(Buffer.byteLength(v.body), v.bytes); return JSON.parse(v.body);
  };
  const bodies = e.wires.map(wire), gateway = e.gatewayWires.map(wire);
  assert.equal(bodies.length, 10); assert.equal(gateway.length, bodies.length);
  for (const [index, body] of bodies.entries()) {
    assert.deepEqual(body.messages, gateway[index].messages); assert.deepEqual(body.tools, gateway[index].tools);
    const traced = r.events.filter(event => event.kind === 'model.http_request' &&
      r.payload(event).requestBody.sha256 === e.gatewayWires[index].sha256);
    assert.equal(traced.length, 1);
    assert.equal(sha(e.wires[index].reply.body), e.wires[index].reply.sha256);
    const calls = JSON.parse(e.wires[index].reply.body.split('\n\n')[0].slice(6)).choices[0].delta.tool_calls || [];
    for (const call of calls) {
      assert(body.tools.some((t: any) => t.function.name === call.function.name));
      const t = r.tool(call.id);
      assert.equal(t.detail.name, call.function.name);
      assert.deepEqual(t.raw.arguments, JSON.parse(call.function.arguments));
      assert.equal(t.raw.isError, call.id === 'missing');
      const next = bodies[index + 1].messages.find((m: any) => m.tool_call_id === call.id);
      assert(next); assert(text(next.content).includes(t.detail.summary));
      assert(text(next.content).includes(t.detail.id));
    }
  }
  const job = r.get('playtest', e.jobId), preview = r.get('game-preview', job.previewId);
  assert.equal(job.status, 'passed'); assert.equal(job.inputActions, 3); assert.equal(job.lastObservedState.presses, 3);
  assert.equal(job.sessionId, e.sessionId); assert.equal(job.runId, e.run.id);
  await snapshot(preview, job.sourceSha256);
  assert.equal((await read(join(e.project.root, 'index.html'))).toString(), e.html);
  const folder = join(e.root, 'agent/playtests', e.owner, job.id);
  const log = JSON.parse((await read(join(folder, 'trace.json'))).toString());
  const inputs = log.filter((row: any) => row.executed && row.executed !== 'WAIT');
  assert.equal(inputs.length, 3);
  assert.deepEqual(log.filter((row: any) => row.decision?.action).map((row: any) => row.decision.action.key),
    ['SPACE', '1', 'ENTER']);
  for (const page of e.pages) {
    const archived = r.tools.map(t => r.tool(t.toolCallId)).find(t => t.result?.view === 'actions' &&
      t.result.offset === page.offset);
    assert(archived); assert.deepEqual(archived.result, page);
    assert.equal(archived.detail.summary, JSON.stringify(page)); assert.equal(archived.detail.exactPage, true);
    const raw = (await read(join(folder, 'trace.json'))).toString();
    assert.equal(page.snapshot, sha(raw));
    for (const row of page.rows) {
      const entry = JSON.parse(raw.slice(row.record.offset, row.record.end));
      assert.deepEqual(row.before.state.value, entry.observation.gameState);
      assert.equal(row.before.observationId.value, entry.observation.id);
    }
  }
  const selected = r.tool('select'), reuse = r.tool('reuse'), missing = r.tool('missing');
  assert.deepEqual(selected.raw.arguments, e.selections[0]);
  const resolved = independentlySelect(r, job, selected.raw.arguments.stagePairs);
  assert.deepEqual(resolved, e.resolved); assert.deepEqual(reuse.raw.arguments.pairs, resolved);
  assert.equal(selected.result.id, e.scoreId); assert.equal(reuse.result.id, e.scoreId);
  assert.equal(selected.result.assessmentScope, 'selected-frames-diagnostic-only');
  assert.equal(selected.result.wholeGameAcceptance, false);
  assert(selected.detail.summary.includes('不授予整局验收')); assert(missing.resultText.includes('未回退'));
  assert.equal(r.list('visual-comparison-intent').length, 1); assert.equal(r.list('visual-comparison').length, 1);
  assert.equal(r.list('visual-assessment').length, 0); assert.equal(cloud.list('perception-job').length, 1);
  assert.equal(cloud.list('generation').length, 0); assert.equal(e.perceptions.length, 1);
  const native = cloud.get('perception-job', e.scoreId);
  assert.equal(native.status, 'completed'); assert.equal(native.purpose, 'vision'); assert.equal(native.visualScore, undefined);
  const input = cloud.get('perception-input', e.scoreId).input;
  const receipt = r.list('visual-comparison')[0];
  assert.deepEqual(receipt.selection.pairs, resolved);
  assert.equal(receipt.sourceSha256, job.sourceSha256);
  const ref = r.get('reference-media', e.referenceId);
  for (const pair of resolved) {
    const capture = job.captures.find((c: any) => c.id === pair.actualCaptureId);
    const bytes = await read(join(folder, capture.id + '.jpg'));
    assert.equal(sha(bytes), capture.sha256); assert.equal(bytes.length, capture.bytes);
    const reference = ref.frames.find((f: any) => f.id === pair.referenceFrameId);
    assert.equal(sha(await read(join(e.root, 'agent/reference-media', sha(e.owner), ref.id, reference.id + '.jpg'))),
      reference.sha256);
  }
  for (const frame of input.frames) {
    const image = receipt.imageProvenance.find((p: any) => p.id === frame.id);
    assert(image); assert.equal(sha(Buffer.from(frame.data, 'base64')), image.encoded.sha256);
    assert.equal(Buffer.from(frame.data, 'base64').length, image.encoded.bytes);
    const original = frame.id.startsWith('actual-')
      ? job.captures.find((c: any) => 'actual-' + c.id === frame.id)
      : ref.frames.find((f: any) => 'reference-' + f.id === frame.id);
    assert.equal(image.original.sha256, original.sha256); assert.equal(image.original.bytes, original.bytes);
  }
  const perception = e.perceptions[0]; assert.equal(sha(perception.body), perception.sha256);
  assert.equal(sha(perception.reply), perception.replySha256);
  const model = JSON.parse(perception.body);
  const submitted = model.messages.at(-1).content.filter((p: any) => p.type === 'image_url')
    .map((p: any) => sha(Buffer.from(p.image_url.url.split(',')[1], 'base64')));
  assert.deepEqual(submitted, input.frames.map((f: any) => sha(Buffer.from(f.data, 'base64'))));
  cases.push({ runtime, evidence: resolve(path), evidenceSha256: sha(await read(path)), requests: bodies.length,
    traceEvents: r.events.length, archives: r.tools.length, trustedInputs: inputs.length,
    pages: e.pages.length, resolved, nativePerceptionTasks: 1, realProviderCalls: 0 });
}

const original = JSON.parse((await read(values.original)).toString());
assert.equal(original.protocol, 'read-only-original-state-selection-v1');
assert.equal(original.evaluatedCaseWrites, 0); assert.equal(original.stageLabelsRewritten, false);
for (const file of original.files) assert.equal(sha(await read(file.path)), file.sha256);
const r = await records(join(original.original, 'agent/local.sqlite'));
const job = r.get('playtest', original.jobId);
await snapshot(r.get('game-preview', job.previewId), original.sourceSha256);
assert.deepEqual(independentlySelect(r, job, original.selection), original.pairs);
assert.deepEqual(original.pairs.map((p: any) => p.actualCaptureId), ['capture-2', 'capture-7', 'capture-8']);
const prior = await read('docs/playtest-action-pages-audit-20261115.json');
assert.equal(sha(prior), '6f564d5bd550fcd184018b2909df24c848ed8ea169d29f0a7cda966877ce3669');
for (const file of JSON.parse(prior.toString()).unchangedFiles.filter((f: any) =>
  f.path.includes('lightmao-reference-task80-full-game-20261113') ||
  /\/packages\/shared\/(?:model-budget|agent-model-routing)\.ts$/u.test(f.path)))
  assert.equal(sha(await read(file.path)), file.sha256);
assert.equal(sha(await read('examples/游戏录屏.mp4')),
  '5f6dc41f09315012bdfa5db7ebf7b60297c342e3c871215a23d92ff3b9ca5b29');
for (const [path, hash] of preserved) assert.equal(sha(await readFile(path)), hash);
const output = JSON.stringify({
  protocol: 'independent-observed-state-selection-audit-v1', verified: true, cases,
  original: { evidence: resolve(values.original), playtestId: job.id, proposedPairs: original.pairs,
    traceEvents: r.events.length, archives: r.tools.length },
  unchangedFiles: [...preserved].map(([path, sha256]) => ({ path, sha256 })),
  realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  limitations: ['Authored SSE and vision replies verify local transport, not real-model autonomy or fidelity.',
    'Game states locate captures only; observation and screenshot collection are not atomic.',
    'Full game stages, pixels, continuous motion, complete audio and synchronization remain unverified.'],
}, null, 2) + '\n';
await writeFile(resolve(values.output), output, { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), sha256: sha(output),
  unchangedFiles: preserved.size, cases, fullGoalComplete: false }));
