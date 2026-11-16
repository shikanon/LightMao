import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

// Independent immutable reads. No production selector, schema, context helper
// or test verdict supplies the frame inventory or wire assertions.
const { values } = parseArgs({ options: {
  source: { type: 'string' }, built: { type: 'string' },
  original: { type: 'string' }, output: { type: 'string' },
} });
assert(values.source && values.built && values.original && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const preserved = new Map<string, string>();
async function read(path: string) {
  path = resolve(path); const metadata = await lstat(path); assert(metadata.isFile() && !metadata.isSymbolicLink());
  const bytes = await readFile(path), hash = sha(bytes);
  if (preserved.has(path)) assert.equal(hash, preserved.get(path)); else preserved.set(path, hash);
  return bytes;
}
async function records(path: string, owner: string) {
  await read(path); assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const response = spawnSync('python3', ['-c', [
    'import sqlite3,json,pathlib,sys',
    'c=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'k=("trace-head","trace-event","trace-payload","tool-detail","tool-payload","run","reference-media","reference-window-observation-intent","video-observation-intent","reference-frame-export-intent","reference-derived-asset-grant","perception-job","perception-input","asset","generation")',
    'print(json.dumps([{"kind":k,"id":i,"value":json.loads(d)} for k,i,d in c.execute("select kind,id,data from records where owner=? and kind in ("+",".join("?" for _ in k)+") order by rowid",[sys.argv[2],*k])],ensure_ascii=False))',
  ].join('\n'), path, owner], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(response.status, 0, response.stderr);
  const rows: any[] = JSON.parse(response.stdout);
  const list = (kind: string) => rows.filter(r => r.kind === kind).map(r => r.value);
  const get = (kind: string, id: string) => {
    const found = rows.filter(r => r.kind === kind && r.id === id); assert.equal(found.length, 1);
    assert.equal(found[0].value.id, id); return found[0].value;
  };
  const events = list('trace-event'), tools = list('tool-detail');
  const payload = (event: any) => {
    const raw = get('trace-payload', event.payloadRef);
    assert.equal(sha(raw.text), raw.sha256); assert.equal(raw.sha256, event.payloadSha256); return JSON.parse(raw.text);
  };
  let authenticated = 0;
  for (const head of list('trace-head')) {
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [index, event] of chain.entries()) {
      const { hash, ...body } = event; assert.equal(digest(body), hash);
      assert.equal(event.sequence, index + 1); assert.equal(event.previousHash, previous);
      previous = hash; authenticated++; if (event.payloadRef) payload(event);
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
    return { detail: found[0], raw: JSON.parse(get('tool-payload', found[0].id).text) };
  };
  return { get, list, events, tools, tool, payload };
}
const contentText = (result: any) => result.content.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('');
async function auditFrames(db: Awaited<ReturnType<typeof records>>, root: string, owner: string, reference: any) {
  const folder = join(root, 'agent/reference-media', sha(owner), reference.id);
  const source = await read(join(folder, 'original')); assert.equal(sha(source), reference.sha256);
  assert.equal(source.length, reference.bytes);
  const intents = db.list('reference-window-observation-intent').filter(w => w.purpose === 'vision' &&
    w.ownerId === owner && w.projectId === reference.projectId && w.referenceId === reference.id &&
    w.sourceVersion === reference.sha256);
  const frames: any[] = [];
  for (const intent of intents) {
    assert.equal(intent.requestId, 'reference-window:' + intent.id);
    assert.equal(intent.sample.sourceSha256, reference.sha256);
    for (const [index, saved] of intent.sample.frames.entries()) {
      const frameId = 'frame-' + index;
      const bytes = await read(join(folder, 'motion-windows', intent.id, frameId + '.jpg'));
      assert.equal(sha(bytes), saved.sha256); assert.equal(bytes.length, saved.bytes);
      assert.equal(bytes.subarray(0, 2).toString('hex'), 'ffd8');
      frames.push({
        frameSelection: { referenceId: reference.id, windowIntentId: intent.id, frameId },
        sourceSha256: intent.sourceVersion, sampleSha256: digest(intent.sample), decoderSha256: intent.sample.decoderSha256,
        sourceDimensions: { width: intent.sample.width, height: intent.sample.height },
        window: { startSeconds: intent.sample.window.startSeconds,
          durationSeconds: intent.sample.window.durationSeconds, crop: intent.sample.window.crop || null },
        requestedSeconds: saved.requestedSeconds, seconds: saved.seconds, sha256: saved.sha256, bytes: saved.bytes,
        ...(intent.jobId ? { observationRead: { tool: 'list_references', parameters: { view: 'still_observations',
          referenceId: reference.id, stillObservation: { jobId: intent.jobId } } } } : {}),
      });
    }
  }
  frames.sort((a, b) => a.seconds - b.seconds ||
    a.frameSelection.windowIntentId.localeCompare(b.frameSelection.windowIntentId) ||
    a.frameSelection.frameId.localeCompare(b.frameSelection.frameId));
  return { frames, intents, inventorySha256: digest({ referenceId: reference.id, sourceSha256: reference.sha256, frames }) };
}
const cases: any[] = [];
for (const [path, runtime] of [[values.source, 'source'], [values.built, 'dist']] as const) {
  const e = JSON.parse((await read(path)).toString());
  assert.equal(e.protocol, 'native-saved-still-discovery-v1'); assert.equal(e.runtime, runtime);
  assert.equal(e.fixtureAuthored, true); assert.equal(e.passed, true); assert.deepEqual(e.errors, []);
  assert.equal(e.realProviderCalls, 0); assert.equal(e.evaluatedCaseWrites, 0);
  assert.equal(e.grantsAcceptance, false); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const f of e.sourceAtEnd) assert.equal(sha(await read(f.path)), f.sha256);
  assert.notEqual(e.sessions[0], e.sessions[1]); assert.deepEqual(e.savedBefore, e.savedAfter);
  assert.deepEqual(e.assetsBefore, e.assetsAfter);
  const local = await records(join(e.root, 'agent/local.sqlite'), e.owner);
  const cloud = await records(join(e.root, 'api/server.sqlite'), e.owner);
  assert.equal(e.wires.length, 14); assert.equal(e.gatewayWires.length, 14); assert.equal(e.perceptions.length, 2);
  assert.equal(cloud.list('perception-job').length, 2); assert.equal(cloud.list('generation').length, 0);
  assert.equal(local.list('reference-frame-export-intent').length, 0);
  assert.equal(e.effects.filter((r: any) => r.method === 'POST' && r.url === '/api/perception').length, 2);
  assert(e.effects.slice(e.restartEffectOffset).every((r: any) => r.method === 'GET'));
  for (const [index, wire] of e.wires.entries()) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
    const sent = JSON.parse(wire.body), gateway = e.gatewayWires[index];
    assert.equal(sha(gateway.body), gateway.sha256);
    const forwarded = JSON.parse(gateway.body);
    assert.deepEqual(sent.messages, forwarded.messages); assert.deepEqual(sent.tools, forwarded.tools);
    assert.equal(local.events.filter(event => event.kind === 'model.http_request' &&
      local.payload(event).requestBody.sha256 === gateway.sha256).length, 1);
    const calls = JSON.parse(wire.reply.split('\n\n')[0].slice(6)).choices[0].delta.tool_calls || [];
    for (const call of calls) {
      const tool = local.tool(call.id); assert.equal(tool.detail.name, call.function.name);
      assert.deepEqual(tool.raw.arguments, JSON.parse(call.function.arguments)); assert.equal(tool.raw.isError, false);
      assert(sent.tools.some((t: any) => t.function.name === call.function.name));
      assert(JSON.stringify(JSON.parse(e.wires[index + 1].body).messages.find((m: any) =>
        m.tool_call_id === call.id)).includes(tool.detail.id));
    }
  }
  for (const p of e.perceptions) { assert.equal(sha(p.body), p.sha256); assert.equal(sha(p.reply), p.replySha256); }
  const firstFresh = JSON.parse(e.wires.find((w: any) => w.phase === 'discover-load').body);
  for (const token of ['reference-window:', 'windowIntentId=', 'seed-a', 'seed-b'])
    assert(!JSON.stringify(firstFresh.messages).includes(token));
  const reference = local.get('reference-media', e.reference.id), inventory = await auditFrames(local, e.root, e.owner, reference);
  assert.equal(inventory.frames.length, 6); assert.equal(inventory.intents.length, 2);
  const shown: any[] = [];
  for (const v of e.visible) {
    const archived = JSON.parse(contentText(local.tool(v.toolCallId).raw.result));
    assert.equal(archived.inventorySha256, inventory.inventorySha256); assert.equal(archived.total, 6);
    assert.equal(archived.acceptance, false); assert.equal(v.page.offset, shown.length);
    assert.deepEqual(v.page.frames, archived.frames.slice(0, v.page.frames.length));
    const expected = inventory.frames.slice(archived.offset, archived.offset + archived.frames.length)
      .map((f, i) => ({ ...f, index: archived.offset + i }));
    assert.deepEqual(archived.frames, expected); shown.push(...v.page.frames);
    assert.equal(v.page.nextOffset, shown.length < 6 ? shown.length : null);
    assert.equal(v.page.contextOmittedRows, archived.frames.length - v.page.frames.length);
    assert.equal(v.page.inventorySha256, inventory.inventorySha256);
    const wire = e.wires.find((w: any) => w.sha256 === v.sourceWireSha256); assert(wire);
    const toolMessage = JSON.parse(wire.body).messages.find((m: any) => m.tool_call_id === v.toolCallId);
    assert(toolMessage && toolMessage.content.includes(JSON.stringify(v.page)));
  }
  assert.equal(shown.length, 6); assert.equal(e.visible.length, 6);
  assert(shown.some(f => f.frameSelection.windowIntentId !== e.chosen.frameSelection.windowIntentId));
  assert(shown.some(f => JSON.stringify(f) === JSON.stringify(e.chosen)));
  assert.deepEqual(local.tool('read-original-job').raw.arguments, e.chosen.observationRead.parameters);
  const readResult = JSON.parse(contentText(local.tool('read-original-job').raw.result));
  assert.equal(readResult.jobId, e.chosen.observationRead.parameters.stillObservation.jobId);
  assert.equal(readResult.jobStatus, 'completed');
  assert.equal(readResult.intentId, e.chosen.frameSelection.windowIntentId);
  cases.push({ runtime, evidence: resolve(path), requests: e.wires.length,
    authenticatedEvents: local.events.length, archives: local.tools.length, windows: 2, frames: 6, pages: 6 });
}
const original = JSON.parse((await read(values.original)).toString());
assert.equal(original.protocol, 'read-only-original-still-discovery-v1');
assert.equal(original.evaluatedCaseWrites, 0); assert.equal(original.realProviderCalls, 0);
for (const f of original.files) assert.equal(sha(await read(f.path)), f.sha256);
const originalDb = await records(join(original.original, 'agent/local.sqlite'), original.owner);
const reference = originalDb.get('reference-media', original.referenceId);
assert.equal(reference.analyses?.length || 0, 0);
const inventory = await auditFrames(originalDb, original.original, original.owner, reference);
assert.equal(inventory.intents.length, 4); assert.equal(inventory.frames.length, 20);
assert.deepEqual(original.frames.map(({ index, ...f }: any) => f), inventory.frames);
assert(original.visible.every((v: any) => v.compact.inventorySha256 === inventory.inventorySha256));
assert.deepEqual(original.visible.flatMap((v: any) => v.compact.frames), original.frames);
for (const [path, hash] of preserved) assert.equal(sha(await readFile(path)), hash);
const output = {
  protocol: 'independent-saved-still-discovery-audit-v1', cases,
  original: { evidence: resolve(values.original), windows: 4, frames: 20,
    authenticatedEvents: originalDb.events.length, archives: originalDb.tools.length },
  preservedFiles: Array.from(preserved, ([path, sha256]) => ({ path, sha256 })), finalByteRecheck: 'passed',
  importsProductionHelpers: false, fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0,
  grantsAcceptance: false, fullGoalComplete: false,
};
await writeFile(values.output, JSON.stringify(output, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), cases, original: output.original,
  files: preserved.size, sha256: sha(await readFile(values.output)) }));
