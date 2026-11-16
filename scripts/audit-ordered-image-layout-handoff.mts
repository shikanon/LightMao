import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { inflateSync } from 'node:zlib';

// System libraries only. Original databases are immutable, read-only and
// closed. No product validators, task resumption or model requests.
const { values } = parseArgs({ options: { source: { type: 'string' }, built: { type: 'string' },
  original: { type: 'string' }, output: { type: 'string' } } });
assert(values.source && values.built && values.original && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const preserved = new Map<string, string>();
async function read(path: string) {
  path = resolve(path);
  const stat = await lstat(path); assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
  const bytes = await readFile(path), hash = sha(bytes);
  if (preserved.has(path)) assert.equal(hash, preserved.get(path));
  else preserved.set(path, hash);
  return bytes;
}
async function records(path: string, owner: string) {
  await read(path);
  assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const p = spawnSync('python3', ['-c', [
    'import json,sqlite3,pathlib,sys',
    'db=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'kinds=("trace-head","trace-event","trace-payload","tool-detail","tool-payload","playtest","run","agent-goal","project","subagent-task","generation","perception-job")',
    'q="SELECT kind,id,data FROM records WHERE owner=? AND kind IN ("+",".join("?" for _ in kinds)+") ORDER BY rowid"',
    'print(json.dumps(db.execute(q,(sys.argv[2],*kinds)).fetchall(),ensure_ascii=False))',
    'db.close()',
  ].join('\n'), path, owner], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(p.status, 0, p.stderr);
  const rows = JSON.parse(p.stdout).map(([kind, id, data]: string[]) => ({ kind, id, value: JSON.parse(data) }));
  const list = (kind: string): any[] => rows.filter((r: any) => r.kind === kind).map((r: any) => r.value);
  const get = (kind: string, id: string): any => {
    const found = rows.filter((r: any) => r.kind === kind && r.id === id); assert.equal(found.length, 1);
    assert.equal(found[0].value.id, id); return found[0].value;
  };
  const events = list('trace-event'), details = list('tool-detail');
  const payload = (e: any) => {
    const p = get('trace-payload', e.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(e.payloadSha256, p.sha256);
    return JSON.parse(p.text);
  };
  let authenticated = 0;
  for (const head of list('trace-head')) {
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [n, e] of chain.entries()) {
      const { hash, ...body } = e;
      assert.equal(digest(body), hash); assert.equal(e.previousHash, previous);
      assert.equal(e.sequence, n + 1); previous = hash; authenticated++;
      if (e.payloadRef) payload(e);
    }
    assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
  }
  assert.equal(authenticated, events.length);
  const tool = (id: string) => {
    const found = details.filter(d => d.id === id || d.toolCallId === id); assert.equal(found.length, 1);
    const detail = found[0], p = get('tool-payload', detail.id);
    assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
    assert.equal(sha(p.text), detail.sha256); assert.equal(p.text.length, detail.payloadChars);
    const raw = JSON.parse(p.text); assert.equal(raw.isError, detail.isError);
    assert.equal(events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === detail.id).length, 1);
    return { detail, raw };
  };
  for (const d of details) tool(d.id);
  return { list, get, events, details, payload, tool };
}
function wire(w: any) {
  assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
  return JSON.parse(w.body);
}
function rgba(bytes: Buffer) {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  assert.equal(bytes[24], 8); assert.equal(bytes[25], 6); assert.equal(bytes[28], 0);
  const chunks: Buffer[] = [];
  for (let at = 8; at < bytes.length;) {
    const length = bytes.readUInt32BE(at), kind = bytes.toString('ascii', at + 4, at + 8);
    assert(at + length + 12 <= bytes.length);
    if (kind === 'IDAT') chunks.push(bytes.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks)), stride = width * 4;
  assert.equal(raw.length, height * (stride + 1));
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    assert.equal(raw[y * (stride + 1)], 0, 'The authored native fixture uses unfiltered RGBA rows');
    raw.copy(data, y * stride, y * (stride + 1) + 1, (y + 1) * (stride + 1));
  }
  return { width, height, data };
}
await read(fileURLToPath(import.meta.url));
const names = ['windup-z', 'impact-a'];
const grid = { columns: 2, rows: 1, count: 2, margin: 0, spacing: 0 };
const cases: any[] = [];
for (const [path, runtime] of [[values.source, 'source'], [values.built, 'dist']] as const) {
  const evidenceBytes = await read(path), e = JSON.parse(evidenceBytes.toString());
  assert.equal(e.protocol, 'lightmao-ordered-image-layout-native-v1'); assert.equal(e.runtime, runtime);
  assert.deepEqual(e.errors, []); assert.deepEqual(e.before, e.after);
  assert.equal(e.paidCalls, 0); assert.equal(e.syntheticBackendCandidate, true);
  assert.equal(e.syntheticReferenceAndReview, true); assert.equal(e.grantsAcceptance, false);
  assert.equal(e.fullGoalComplete, false);
  for (const file of e.after) {
    const bytes = await read(file.path); assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
  }
  const r = await records(join(e.dir, 'agent/local.sqlite'), e.owner);
  const cloud = await records(join(e.dir, 'api/server.sqlite'), e.owner);
  const bodies = e.wires.map(wire), gateways = e.gatewayBodies.map(wire);
  assert.equal(bodies.length, 8); assert.equal(gateways.length, bodies.length);
  assert.equal(e.wires.filter((w: any) => w.phase === 'child').length, 2);
  assert.equal(e.wires.filter((w: any) => w.phase === 'main').length, 4);
  for (const [n, body] of bodies.entries()) {
    assert.deepEqual(body.messages, gateways[n].messages); assert.deepEqual(body.tools, gateways[n].tools);
    const matches = r.events.filter(ev => ev.kind === 'model.http_request' &&
      r.payload(ev).requestBody.sha256 === e.gatewayBodies[n].sha256 &&
      r.payload(ev).requestBody.bytes === e.gatewayBodies[n].bytes);
    assert.equal(matches.length, 1);
    assert.equal(r.events.filter(ev => ev.kind === 'model.request' && ev.spanId === matches[0].spanId).length, 1);
    const reply = e.wires[n].reply;
    assert.equal(sha(reply.body), reply.sha256); assert.equal(Buffer.byteLength(reply.body), reply.bytes);
    const parts = reply.body.split('\n\n').filter((p: string) => p.startsWith('data: {'))
      .map((p: string) => JSON.parse(p.slice(6)));
    const calls = parts.flatMap((p: any) => p.choices[0].delta.tool_calls ?? []);
    for (const c of calls) {
      const t = r.tool(c.id);
      assert.equal(t.detail.isError, false); assert.equal(t.detail.name, c.function.name);
      const requested = JSON.parse(c.function.arguments);
      if (c.function.name === 'import_generated_asset') {
        assert.deepEqual(requested, {});
        const sections = text(body.messages.find((m: any) => m.role === 'system').content)
          .split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
        const focus = sections.find((v: any) => v.protocol === 'LIGHTMAO_GAME_ASSET_HANDOFF_FOCUS_V4');
        assert.equal(focus.candidates.length, 1);
        assert.deepEqual(t.raw.arguments, focus.candidates[0].importArgs);
        assert.equal(body.tool_choice.function.name, c.function.name);
        assert.deepEqual(body.tools[0].function.parameters,
          { type: 'object', properties: {}, additionalProperties: false });
      } else assert.deepEqual(t.raw.arguments, requested);
      assert(body.tools.some((v: any) => v.function.name === c.function.name));
      if (c.id !== 'child-handoff') {
        const next = bodies[n + 1].messages.find((m: any) => m.tool_call_id === c.id);
        assert(next && text(next.content).includes(t.detail.id));
        assert(text(next.content).includes(t.detail.summary));
      }
    }
  }
  assert.equal(r.details.length, 6);
  assert(r.details.every(d => !/^generate_|^analyze_/u.test(d.name)));
  assert.equal(r.list('playtest').length, 0);
  const task = r.get('subagent-task', e.taskId), project = r.get('project', e.taskId);
  assert.equal(task.status, 'reported'); assert.equal(task.changes.length, 1);
  assert.equal(task.goalBinding.goalId, e.runs[0].goalId);
  const child = r.tool('child-inspect'), handoff = r.tool('child-handoff');
  assert.equal(child.raw.arguments.usage, 'animation'); assert.deepEqual(child.raw.arguments.names, names);
  const childPixels = JSON.parse(text(child.raw.result.content));
  assert.deepEqual(childPixels.qa.tiles.map((v: any) => v.name), names);
  const manifestBytes = await read(join(project.root, e.childManifest.path));
  assert.equal(sha(manifestBytes), e.childManifest.sha256);
  assert.equal(manifestBytes.length, e.childManifest.bytes);
  assert.equal(task.changes[0].after, sha(manifestBytes));
  const manifest = JSON.parse(manifestBytes.toString());
  assert.deepEqual(manifest, e.childManifest.data); assert.equal(manifest.grantsAcceptance, false);
  const entry = manifest.assets[0];
  assert.deepEqual(entry.layout, { ...grid, animation: true, names });
  assert.equal(entry.qa.pixelVisibility.inspectionRef, child.detail.id);
  assert.equal(entry.qa.pixelVisibility.archiveSha256, child.detail.sha256);
  const handoffResult = JSON.parse(text(handoff.raw.result.content));
  assert.equal(handoffResult.path, e.childManifest.path); assert.equal(handoffResult.sha256, sha(manifestBytes));
  assert.equal(handoffResult.readyToYield, true);
  const generation = cloud.get('generation', entry.backend.jobId);
  assert.equal(generation.sessionId, task.id); assert.equal(generation.projectId, e.projectId);
  assert.equal(generation.status, 'completed'); assert.equal(generation.asset.sha256, entry.backend.sha256);
  assert.equal(generation.asset.id, entry.backend.assetId);
  const review = cloud.get('perception-job', entry.qa.referenceComparison.jobId);
  assert.equal(review.sessionId, task.id); assert.equal(review.status, 'completed');
  assert.equal(review.sourceVersion, entry.backend.sha256);
  assert.equal(review.referenceVersion, entry.source.referenceSha256);
  assert.equal(review.outputSha256, entry.qa.referenceComparison.outputSha256);
  const mainWire = e.wires.find((w: any) => w.phase === 'main');
  const system = text(wire(mainWire).messages.find((m: any) => m.role === 'system').content);
  const sections = system.split('\n').flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const collaboration = sections.find((v: any) => v.sourceDeliveries);
  const delivered = collaboration.sourceDeliveries.find((v: any) => v.taskId === task.id).gameAssetHandoffs[0];
  assert.equal(delivered.sha256, sha(manifestBytes));
  assert.deepEqual(delivered.candidates[0].reportedLayout, { usage: 'animation', grid, names, omittedNames: 0 });
  assert.equal(delivered.read.taskId, task.id); assert.equal(delivered.read.path, e.childManifest.path);
  assert.equal(delivered.read.view, 'after');
  const focus = sections.find((v: any) => v.protocol === 'LIGHTMAO_GAME_ASSET_HANDOFF_FOCUS_V4');
  assert.deepEqual(focus.candidates[0].reportedLayout, delivered.candidates[0].reportedLayout);
  assert.equal(focus.grantsAcceptance, false);
  const imported = r.tool('main-import'), inspection = r.tool('main-inspect'), preparation = r.tool('main-prepare');
  assert.deepEqual(JSON.parse(text(imported.raw.result.content)), e.imported);
  assert.equal(inspection.raw.arguments.path, e.imported.path);
  assert.deepEqual(inspection.raw.arguments.names, names);
  const inspected = JSON.parse(text(inspection.raw.result.content));
  assert.deepEqual(inspected.qa.tiles.map((v: any) => v.name), names);
  assert.equal(inspected.source.sha256, entry.backend.sha256);
  assert.equal(inspected.source.binding.projectId, e.projectId);
  assert.equal(preparation.raw.arguments.inspectionRef, inspection.detail.id);
  const prepared = JSON.parse(text(preparation.raw.result.content)); assert.deepEqual(prepared, e.prepared);
  assert.equal(prepared.frameBinding.inspectionArchiveSha256, inspection.detail.sha256);
  assert.deepEqual(prepared.frameBinding.names, names); assert.equal(prepared.technicalPassed, true);
  const png = await read(join(e.projectRoot, e.imported.path));
  assert.equal(sha(png), entry.backend.sha256); assert.equal(png.length, generation.asset.size);
  const sheet = rgba(png); assert.equal(sheet.width, 16); assert.equal(sheet.height, 8);
  for (const file of prepared.committedFiles) {
    const bytes = await read(join(e.projectRoot, file.path));
    assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
  }
  const output = JSON.parse((await read(join(e.projectRoot, prepared.manifestPath))).toString());
  assert.deepEqual(output.frames.map((v: any) => v.name), names);
  for (const [index, name] of names.entries()) {
    const frame = rgba(await read(join(e.projectRoot, prepared.outputDir, name + '.png')));
    assert.equal(frame.width, 8); assert.equal(frame.height, 8);
    for (let y = 0; y < 8; y++)
      assert.deepEqual(frame.data.subarray(y * 32, (y + 1) * 32),
        sheet.data.subarray(y * 64 + index * 32, y * 64 + index * 32 + 32));
  }
  await assert.rejects(lstat(join(e.projectRoot, e.childManifest.path)), { code: 'ENOENT' });
  for (const run of e.runs) {
    assert.deepEqual(r.get('run', run.id), run); assert.equal(run.workMode, 'goal');
    assert.equal(run.status, 'completed'); assert.equal(run.projectId, e.projectId);
  }
  assert.notEqual(r.get('agent-goal', e.runs[0].goalId).status, 'completed');
  cases.push({ runtime, evidence: resolve(path), evidenceSha256: sha(evidenceBytes), requests: bodies.length,
    traceEvents: r.events.length, archives: r.details.length, orderedNames: names,
    imageSha256: sha(png), manifestSha256: prepared.manifestSha256,
    taskId: task.id, mainInspectionRef: inspection.detail.id, sourceAndPreparedPixelsMatch: true });
}
const originalRoot = resolve(values.original);
const receipt = JSON.parse((await read(join(originalRoot, 'receipt.json'))).toString());
assert.equal(receipt.finalSource.sha256, digest(receipt.finalSource.files));
const original = await records(join(originalRoot, 'agent/local.sqlite'), receipt.owner);
for (const file of receipt.finalSource.files) {
  const bytes = await read(join(receipt.project.root, file.path));
  assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
}
const originalAssetTask = original.get('subagent-task', '3bdec4e2-a6b7-47b1-8f10-1faf86e7b65a');
const originalAssetProject = original.get('project', originalAssetTask.id);
const originalManifest = await read(join(originalAssetProject.root, originalAssetTask.changes[0].path));
assert.equal(sha(originalManifest), originalAssetTask.changes[0].after);
assert.deepEqual(JSON.parse(originalManifest.toString()).assets[0].layout.names, ['enemy-monk-fat']);
const originalHandoff = original.details.filter(d => d.name === 'write_game_asset_handoff')
  .map(d => original.tool(d.id)).find(t => JSON.parse(text(t.raw.result.content)).sha256 === sha(originalManifest));
assert(originalHandoff);
for (const [path, expected] of [
  ['runtime/renderer.js', '71e23f07abffa798f3cb6ce1836e1849b60e23e7af062731b9a922f255c48c69'],
  ['runtime/assets.js', '443845c910d430ca5088ebb742f377bfd7389366b541d9a85cdbdf522991601a'],
] as const) {
  const bytes = await read(join(originalRoot, 'agent/collaboration', receipt.owner,
    'b190c1c9-e30d-497d-8fd9-feb0f6a8562e/project', path));
  assert.equal(sha(bytes), expected);
  assert(original.details.some(d => d.name === 'write_file' &&
    original.tool(d.id).raw.arguments.path === path &&
    original.tool(d.id).raw.arguments.content === bytes.toString()));
  await assert.rejects(lstat(join(receipt.project.root, path)), { code: 'ENOENT' });
}
const recording = await read('examples/游戏录屏.mp4');
assert.equal(sha(recording), '5f6dc41f09315012bdfa5db7ebf7b60297c342e3c871215a23d92ff3b9ca5b29');
for (const [path, expected] of preserved) assert.equal(sha(await readFile(path)), expected);
const result = { protocol: 'independent-ordered-image-layout-handoff-audit-v1', verified: true, cases,
  originalCase: { root: originalRoot, finalSourceSha256: receipt.finalSource.sha256,
    files: receipt.finalSource.files.length, originalOrderedName: 'enemy-monk-fat',
    privateRendererAndAssetsUnmerged: true, recordingSha256: sha(recording) },
  traceEvents: original.events.length + cases.reduce((n, c) => n + c.traceEvents, 0),
  archives: original.details.length + cases.reduce((n, c) => n + c.archives, 0),
  unchangedFiles: [...preserved].map(([path, sha256]) => ({ path, sha256 })),
  paidCalls: 0, evaluatedCaseWrites: 0, productionBudgetsChanged: false,
  grantsAcceptance: false, fullGoalComplete: false,
  limitations: ['Authored local SSE/reference/review receipts prove native transport and image processing, not real-model autonomy.',
    'Reported tile/frame names are not role or motion acceptance; Main inspection certifies technical pixels only.',
    'No gameplay, reference pixel comparison, continuous motion, full audio or synchronization acceptance.'] };
const output = JSON.stringify(result, null, 2) + '\n';
await writeFile(resolve(values.output), output, { mode: 0o600, flag: 'wx' });
console.log(JSON.stringify({ output: resolve(values.output), sha256: sha(output),
  traceEvents: result.traceEvents, archives: result.archives, unchangedFiles: preserved.size, fullGoalComplete: false }));
