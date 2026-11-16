import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Independent system-library audit: no product services, schemas or fixture
// assertions. SQLite is opened immutable and read-only; no server is resumed.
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
    'kinds=("trace-head","trace-event","trace-payload","tool-detail","tool-payload","playtest","game-preview","run","generation","perception-job","agent-goal","goal-review-input","goal-review-response","goal-review-intent")',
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
    return { detail, raw, result: text(raw.result.content) };
  };
  for (const d of details) tool(d.id);
  return { list, get, events, details, payload, tool };
}
function wire(w: any) {
  assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
  return JSON.parse(w.body);
}
function carried(body: any) {
  for (const m of body.messages.filter((m: any) => m.role === 'system'))
    for (const line of text(m.content).split('\n')) {
      try {
        const p = JSON.parse(line);
        if (p.latestRuntimeObservation?.reuse) return p.latestRuntimeObservation.reuse;
      } catch { /* Ignore prose, never reconstruct model context. */ }
    }
}
await read(fileURLToPath(import.meta.url));
const cases: any[] = [];
let fixtureSources: unknown;
for (const [path, runtime] of [[values.source, 'source'], [values.built, 'dist']] as const) {
  const e = JSON.parse((await read(path)).toString());
  assert.equal(e.protocol, 'resumed-runtime-images-native-v1'); assert.equal(e.runtime, runtime);
  assert.equal(e.passed, true); assert.equal(e.fixtureAuthored, true); assert.deepEqual(e.errors, []);
  for (const key of ['realProviderCalls', 'generationSubmissions', 'perceptionSubmissions', 'evaluatedCaseWrites'])
    assert.equal(e[key], 0);
  assert.equal(e.grantsAcceptance, false); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const f of e.sourceAtEnd) assert.equal(sha(await read(f.path)), f.sha256);
  if (fixtureSources) assert.deepEqual(e.fixtureSources, fixtureSources); else fixtureSources = e.fixtureSources;
  const r = await records(join(e.root, 'local.sqlite'), e.owner);
  const cloud = await records(join(e.root, 'server.sqlite'), e.owner);
  assert.equal(cloud.list('generation').length, 0); assert.equal(cloud.list('perception-job').length, 0);
  assert.equal(r.details.filter(d => d.name === 'import_generated_asset').length, 0);
  const bodies = e.wires.map(wire), gateways = e.gatewayWires.map(wire);
  assert.equal(bodies.length, 8); assert.equal(gateways.length, 8);
  for (const [n, body] of bodies.entries()) {
    assert.deepEqual(body.messages, gateways[n].messages); assert.deepEqual(body.tools, gateways[n].tools);
    if (body.stream) {
      const matches = r.events.filter(ev => ev.kind === 'model.http_request' &&
        r.payload(ev).requestBody.sha256 === e.gatewayWires[n].sha256 &&
        r.payload(ev).requestBody.bytes === e.gatewayWires[n].bytes);
      assert.equal(matches.length, 1);
      assert.equal(r.events.filter(ev => ev.kind === 'model.request' && ev.spanId === matches[0].spanId).length, 1);
    } else {
      // Supervisor reviews use their own durable input/response records,
      // rather than Pi's model.http_request trace hook.
      const prompt = text(body.messages[0].content);
      const reviews = r.list('goal-review-input').filter(input => prompt.includes(input.text));
      assert.equal(reviews.length, 1);
      const input = reviews[0], response = r.get('goal-review-response', input.id);
      assert.equal(sha(input.text), input.sha256); assert.equal(Buffer.byteLength(input.text), input.bytes);
      assert.equal(sha(response.text), response.sha256); assert.equal(Buffer.byteLength(response.text), response.bytes);
      assert.equal(wire(e.wires[n].reply).choices[0].message.content, response.text);
      assert.equal(input.goalId, e.runs[0].goalId); assert.equal(input.runId, e.runs[0].id);
      assert.equal(r.get('goal-review-intent', input.id).sourceRunId, input.runId);
      assert(r.events.some(ev => ev.kind === 'goal.review.started' && ev.spanId === input.id));
      assert(r.events.some(ev => ev.kind === 'goal.review.finished' && ev.spanId === input.id));
    }
    const reply = e.wires[n].reply;
    assert.equal(sha(reply.body), reply.sha256); assert.equal(Buffer.byteLength(reply.body), reply.bytes);
    if (!reply.body.startsWith('data:')) continue;
    const calls = JSON.parse(reply.body.split('\n\n')[0].slice(6)).choices[0].delta.tool_calls ?? [];
    for (const c of calls) {
      const t = r.tool(c.id);
      assert.equal(t.detail.name, c.function.name); assert.deepEqual(t.raw.arguments, JSON.parse(c.function.arguments));
      assert(body.tools.some((t: any) => t.function.name === c.function.name));
      const next = bodies[n + 1].messages.find((m: any) => m.tool_call_id === c.id);
      assert(next && text(next.content).includes(t.detail.id));
      assert(text(next.content).includes(t.detail.summary));
    }
  }
  assert.equal(e.runs.length, 2); assert.equal(e.runs[0].goalId, e.runs[1].goalId);
  for (const run of e.runs) {
    assert.deepEqual(r.get('run', run.id), run); assert.equal(run.status, 'completed');
    assert.equal(run.workMode, 'goal'); assert.equal(run.projectId, e.project.id); assert.equal(run.sessionId, e.sessionId);
  }
  assert.notEqual(r.get('agent-goal', e.runs[0].goalId).status, 'completed');
  const job = r.list('playtest')[0]; assert.equal(r.list('playtest').length, 1);
  assert.equal(job.status, 'passed'); assert.equal(job.inputActions, 1); assert.equal(job.runId, e.runs[0].id);
  assert.equal(job.projectId, e.project.id); assert.equal(job.sessionId, e.sessionId);
  const preview = r.get('game-preview', job.previewId);
  assert.equal(job.sourceSha256, digest(preview.snapshot.files));
  for (const f of preview.snapshot.files) {
    const bytes = await read(join(preview.folder, 'project', f.path));
    assert.equal(sha(bytes), f.sha256); assert.equal(bytes.length, f.bytes);
    assert.equal(sha(await read(join(e.project.root, f.path))), f.sha256);
  }
  assert.equal((await read(join(e.project.root, 'index.html'))).toString(), e.fixtureSources.index);
  const atlasPath = 'prepared tiles/atlas-000.png', png = await read(join(e.project.root, atlasPath));
  assert.equal(sha(png), e.png.sha256); assert.equal(png.length, e.png.bytes);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), 16); assert.equal(png.readUInt32BE(20), 16);
  const resource = job.resourceLoads.entries.find((v: any) => v.path === atlasPath);
  assert.equal(resource.requests, 1); assert.equal(resource.httpStatus, 200);
  assert.equal(resource.sha256, sha(png)); assert.equal(resource.bytes, png.length);
  const folder = join(e.root, 'playtests', e.owner, job.id);
  const trace = JSON.parse((await read(join(folder, 'trace.json'))).toString());
  const actions = trace.filter((v: any) => v.executed && v.executed !== 'WAIT');
  assert.equal(actions.length, 1); assert.equal(actions[0].executed, 'PRESS_KEY');
  const effect = actions[0].after.recentActions.find((v: any) =>
    v.operation === 'PRESS_KEY' && v.afterObservationId === actions[0].after.id);
  assert(effect); assert.equal(effect.beforeGameState.presses, 0); assert.equal(effect.afterGameState.presses, 1);
  const screenshot = await read(join(folder, 'screenshot.png')); assert.equal(sha(screenshot), job.screenshotSha256);
  const receipt = job.renderingCaptures.find((v: any) => v.captureId === 'final');
  const renderingBytes = await read(join(folder, receipt.evidenceRef));
  assert.equal(sha(renderingBytes), receipt.evidenceSha256); assert.equal(renderingBytes.length, receipt.evidenceBytes);
  const rendering = JSON.parse(renderingBytes.toString());
  assert.equal(rendering.ownerId, e.owner); assert.equal(rendering.playtestId, job.id);
  assert.equal(rendering.projectId, e.project.id); assert.equal(rendering.sessionId, e.sessionId);
  assert.equal(rendering.sourceSha256, job.sourceSha256); assert.equal(rendering.pixelsSha256, job.screenshotSha256);
  assert.equal(rendering.observationId, job.lastObservation.id);
  const drawing = rendering.sample.drawCalls[0]; assert.equal(rendering.sample.drawCalls.length, 1);
  assert.equal(drawing.asset.status, 'snapshot-bound'); assert.equal(drawing.asset.path, atlasPath);
  assert.equal(drawing.asset.sha256, sha(png)); assert.equal(drawing.asset.bytes, png.length);
  assert.deepEqual(drawing.source.blobBytes, { protocol: 'observed-png-blob-bytes-v1', sha256: sha(png), bytes: png.length });
  assert(drawing.sequence <= rendering.callsBeforeCapture);
  assert(drawing.pageTimeMs <= rendering.pageTimeBeforeCapture);
  const resumed = e.wires.findIndex((w: any) => w.phase === 2 && !w.report);
  const originalProjection = carried(bodies[resumed]); assert.deepEqual(originalProjection, e.carried);
  assert.equal(originalProjection.sourceSha256, job.sourceSha256); assert.equal(originalProjection.playtestId, job.id);
  assert.equal(originalProjection.acceptance, false); assert.equal(originalProjection.drawings, undefined);
  const images = originalProjection.runtimeImages;
  assert(Buffer.byteLength(JSON.stringify(images), 'utf8') <= 4000);
  assert.equal(images.omittedSources, 0); assert.equal(images.visibility, 'unknown'); assert.equal(images.sources.length, 1);
  const image = images.sources[0];
  assert.deepEqual(image, { path: atlasPath, sha256: sha(png), bytes: png.length,
    blobBytes: drawing.source.blobBytes,
    example: { captureId: 'final', phase: job.lastObservedState.phase, evidenceRef: receipt.evidenceRef,
      evidenceSha256: receipt.evidenceSha256, sequence: drawing.sequence } });
  assert(r.events.some(ev => ev.kind === 'goal.playtest.reuse_observed' &&
    ev.traceId === e.runs[1].id && JSON.stringify(r.payload(ev)) === JSON.stringify(originalProjection)));
  const inspected = r.tool('draw-page'), page = JSON.parse(inspected.result);
  assert.equal(inspected.detail.runId, e.runs[1].id);
  assert.deepEqual(inspected.raw.arguments, { playtestId: job.id,
    captureKind: 'rendering', renderingView: 'draws', assetPath: atlasPath, limit: 8 });
  assert.deepEqual(page, e.page); assert.equal(page.evidenceSha256, receipt.evidenceSha256);
  assert.equal(page.captureId, 'final'); assert.equal(page.acceptance, false); assert.equal(page.total, 1);
  assert.equal(page.samplingWindow.callsBeforeCapture, rendering.callsBeforeCapture);
  assert.equal(page.samplingWindow.pageTimeBeforeCapture, rendering.pageTimeBeforeCapture);
  assert.deepEqual(page.rows[0].source.blobBytes, drawing.source.blobBytes);
  assert.equal(page.rows[0].source.sha256, sha(png)); assert.equal(page.rows[0].sequence, drawing.sequence);
  assert(text(bodies.at(-1).messages.find((m: any) => m.tool_call_id === 'draw-page').content).includes(inspected.result));
  const install = r.tool('prepare'), installResult = JSON.parse(install.result);
  assert.equal(installResult.protocol, 'lightmao-canvas-tiles-v1');
  assert(install.raw.result.details.sourceMutation.effects.some((v: any) =>
    v.operation === 'install_canvas_tiles' && v.outcome === 'completed' &&
    v.paths.includes(installResult.path) && v.argumentsSha256 === digest(install.raw.arguments)));
  assert.equal(sha(await read(join(e.project.root, installResult.path))), installResult.sha256);
  cases.push({ runtime, evidence: resolve(path), evidenceSha256: sha(await read(path)),
    requests: bodies.length, traceEvents: r.events.length, archives: r.details.length,
    playtestId: job.id, runIds: e.runs.map((r: any) => r.id), sourceSha256: job.sourceSha256,
    actualInputs: 1, snapshotBoundPath: image.path, sha256: image.sha256,
    finalEvidenceSha256: receipt.evidenceSha256, indexBytes: Buffer.byteLength(JSON.stringify(images), 'utf8') });
}
const originalRoot = resolve(values.original);
const receipt = JSON.parse((await read(join(originalRoot, 'receipt.json'))).toString());
assert.equal(receipt.finalSource.sha256, digest(receipt.finalSource.files));
const original = await records(join(originalRoot, 'agent/local.sqlite'), receipt.owner);
for (const f of receipt.finalSource.files) {
  const bytes = await read(join(receipt.project.root, f.path));
  assert.equal(sha(bytes), f.sha256); assert.equal(bytes.length, f.bytes);
}
const privateRoot = join(originalRoot, 'agent/collaboration', receipt.owner,
  'b190c1c9-e30d-497d-8fd9-feb0f6a8562e/project');
for (const [path, expected] of [
  ['runtime/renderer.js', '71e23f07abffa798f3cb6ce1836e1849b60e23e7af062731b9a922f255c48c69'],
  ['runtime/assets.js', '443845c910d430ca5088ebb742f377bfd7389366b541d9a85cdbdf522991601a'],
] as const) {
  const bytes = await read(join(privateRoot, path)); assert.equal(sha(bytes), expected);
  await assert.rejects(lstat(join(receipt.project.root, path)), { code: 'ENOENT' });
  assert(original.details.some(d => d.name === 'write_file' && original.tool(d.id).raw.arguments.path === path &&
    original.tool(d.id).raw.arguments.content === bytes.toString('utf8')));
}
const previousAuditBytes = await read('docs/canvas-blob-main-audit-20261115.json');
assert.equal(sha(previousAuditBytes), 'bcc57eb3e4f0856ad488b7323006496884ebb5c6ddabca575e795b5ae5489e1a');
const previousAudit = JSON.parse(previousAuditBytes.toString());
for (const f of previousAudit.unchangedFiles.filter((f: any) => f.path.includes(originalRoot) ||
  /\/packages\/shared\/(?:model-budget|agent-model-routing)\.ts$/u.test(f.path)))
  assert.equal(sha(await read(f.path)), f.sha256);
const recording = await read('examples/游戏录屏.mp4');
assert.equal(sha(recording), '5f6dc41f09315012bdfa5db7ebf7b60297c342e3c871215a23d92ff3b9ca5b29');
for (const [path, expected] of preserved) assert.equal(sha(await readFile(path)), expected);
const result = { protocol: 'independent-resumed-runtime-images-audit-v1', verified: true, cases,
  originalCase: { root: originalRoot, finalSourceSha256: receipt.finalSource.sha256,
    files: receipt.finalSource.files.length, privateRendererAndAssetsUnmerged: true, recordingSha256: sha(recording) },
  traceEvents: original.events.length + cases.reduce((n, c) => n + c.traceEvents, 0),
  archives: original.details.length + cases.reduce((n, c) => n + c.archives, 0),
  unchangedFiles: [...preserved].map(([path, sha256]) => ({ path, sha256 })),
  realProviderCalls: 0, evaluatedCaseWrites: 0, productionBudgetsChanged: false,
  grantsAcceptance: false, fullGoalComplete: false,
  limitations: ['Fixture-authored SSE proves native execution and context transport, not real-model autonomous decisions.',
    'Runtime image identities are bounded source diagnostics; they establish neither imports nor final visibility.',
    'No recording pixel comparison, full gameplay, continuous motion, complete audio or synchronization acceptance.'] };
const resultText = JSON.stringify(result, null, 2) + '\n';
await writeFile(resolve(values.output), resultText, { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), sha256: sha(resultText),
  traceEvents: result.traceEvents, archives: result.archives, unchangedFiles: preserved.size, fullGoalComplete: false }));
