import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { inflateSync } from 'node:zlib';

// Independent system-library audit. No product services, fixture helpers or
// schemas are imported; original SQLite files remain immutable and read-only.
const { values } = parseArgs({ options: { source: { type: 'string' }, built: { type: 'string' },
  original: { type: 'string' }, output: { type: 'string' } } });
assert(values.source && values.built && values.original && values.output);
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => sha(JSON.stringify(value));
const text = (value: any): string => typeof value === 'string' ? value : Array.isArray(value)
  ? value.filter(part => part.type === 'text').map(part => text(part.text)).join('\n') : '';
const preserved = new Map<string, string>();
async function read(path: string) {
  path = resolve(path);
  const stat = await lstat(path); assert(stat.isFile() && !stat.isSymbolicLink());
  const bytes = await readFile(path), hash = sha(bytes);
  if (preserved.has(path)) assert.equal(hash, preserved.get(path)); else preserved.set(path, hash);
  return bytes;
}
async function records(path: string, owner?: string) {
  await read(path); assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const result = spawnSync('python3', ['-c', [
    'import sqlite3,json,pathlib,sys',
    'c=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'k=("trace-head","trace-event","trace-payload","tool-detail","tool-payload","playtest","game-preview","run","project","generation","perception-job")',
    'q="select kind,id,data from records where kind in ("+",".join("?" for _ in k)+")"',
    'args=list(k)',
    'if len(sys.argv)>2:q+=" and owner=?";args.append(sys.argv[2])',
    'print(json.dumps(c.execute(q+" order by rowid",args).fetchall(),ensure_ascii=False));c.close()',
  ].join('\n'), path, ...(owner ? [owner] : [])], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  const rows = JSON.parse(result.stdout).map(([kind, id, value]: string[]) => ({ kind, id, value: JSON.parse(value) }));
  const list = (kind: string): any[] => rows.filter((row: any) => row.kind === kind).map((row: any) => row.value);
  const get = (kind: string, id: string): any => {
    const selected = rows.filter((row: any) => row.kind === kind && row.id === id); assert.equal(selected.length, 1);
    assert.equal(selected[0].value.id, id); return selected[0].value;
  };
  const events = list('trace-event'), details = list('tool-detail');
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef); assert.equal(sha(p.text), p.sha256);
    assert.equal(event.payloadSha256, p.sha256); return JSON.parse(p.text);
  };
  let authenticated = 0;
  for (const head of list('trace-head')) {
    const chain = events.filter(event => event.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [index, event] of chain.entries()) {
      const { hash, ...body } = event; assert.equal(digest(body), hash);
      assert.equal(event.sequence, index + 1); assert.equal(event.previousHash, previous);
      previous = hash; authenticated++; if (event.payloadRef) payload(event);
    }
    assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
  }
  assert.equal(authenticated, events.length);
  const tool = (id: string) => {
    const selected = details.filter(detail => detail.id === id || detail.toolCallId === id); assert.equal(selected.length, 1);
    const detail = selected[0], p = get('tool-payload', detail.id);
    assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
    assert.equal(sha(p.text), detail.sha256); assert.equal(p.text.length, detail.payloadChars);
    const raw = JSON.parse(p.text); assert.equal(raw.isError, detail.isError);
    assert.equal(events.filter(event => event.kind === 'tool.finished' && event.toolDetailRef === detail.id).length, 1);
    return { detail, raw, result: text(raw.result.content) };
  };
  for (const detail of details) tool(detail.id);
  return { list, get, events, details, payload, tool };
}
function wire(value: any) {
  assert.equal(sha(value.body), value.sha256); assert.equal(Buffer.byteLength(value.body), value.bytes);
  return JSON.parse(value.body);
}
function png(bytes: Buffer) {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20), kind = bytes[25], bpp = kind === 6 ? 4 : 3;
  assert.equal(bytes[24], 8); assert([2, 6].includes(kind)); assert.equal(bytes[28], 0);
  const chunks: Buffer[] = [];
  for (let at = 8; at < bytes.length;) {
    const length = bytes.readUInt32BE(at), type = bytes.toString('ascii', at + 4, at + 8);
    if (type === 'IDAT') chunks.push(bytes.subarray(at + 8, at + 8 + length)); at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(chunks)), stride = width * bpp;
  assert.equal(raw.length, (stride + 1) * height);
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]; assert(filter <= 4);
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x, left = x >= bpp ? pixels[at - bpp] : 0,
        up = y ? pixels[at - stride] : 0, corner = y && x >= bpp ? pixels[at - stride - bpp] : 0;
      const p = left + up - corner, a = Math.abs(p - left), b = Math.abs(p - up), c = Math.abs(p - corner);
      const predictor = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up :
        filter === 3 ? Math.floor((left + up) / 2) : a <= b && a <= c ? left : b <= c ? up : corner;
      pixels[at] = (raw[y * (stride + 1) + x + 1] + predictor) & 255;
    }
  }
  if (bpp === 4) return { width, height, bpp, pixels };
  const rgba = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index++) {
    pixels.copy(rgba, index * 4, index * 3, index * 3 + 3); rgba[index * 4 + 3] = 255;
  }
  return { width, height, bpp: 4, pixels: rgba };
}
const cases: any[] = [];
let fixture: unknown;
for (const [path, runtime] of [[values.source, 'source'], [values.built, 'dist']] as const) {
  const e = JSON.parse((await read(path)).toString());
  assert.equal(e.protocol, 'native-draw-consumer-source-v1'); assert.equal(e.runtime, runtime); assert.equal(e.passed, true);
  assert.equal(e.fixtureAuthored, true); assert.deepEqual(e.errors, []); assert.equal(e.fullGoalComplete, false);
  for (const key of ['realProviderCalls', 'generationSubmissions', 'perceptionSubmissions', 'evaluatedCaseWrites'])
    assert.equal(e[key], 0);
  assert.equal(e.grantsAcceptance, false); assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const file of e.sourceAtEnd) assert.equal(sha(await read(file.path)), file.sha256);
  if (fixture) assert.deepEqual(e.fixtureSources, fixture); else fixture = e.fixtureSources;
  const r = await records(join(e.root, 'local.sqlite'), e.owner), cloud = await records(join(e.root, 'server.sqlite'), e.owner);
  assert.equal(cloud.list('generation').length, 0); assert.equal(cloud.list('perception-job').length, 0);
  const bodies = e.wires.map(wire), gateways = e.gatewayWires.map(wire);
  assert.equal(bodies.length, 11); assert.equal(gateways.length, bodies.length);
  for (const [index, body] of bodies.entries()) {
    assert.deepEqual(body.messages, gateways[index].messages); assert.deepEqual(body.tools, gateways[index].tools);
    const matches = r.events.filter(event => event.kind === 'model.http_request' &&
      r.payload(event).requestBody.sha256 === e.gatewayWires[index].sha256);
    assert.equal(matches.length, 1);
    assert.equal(r.payload(matches[0]).requestBody.bytes, e.gatewayWires[index].bytes);
    const reply = e.wires[index].reply; assert.equal(sha(reply.body), reply.sha256);
    assert.equal(Buffer.byteLength(reply.body), reply.bytes);
    const calls = JSON.parse(reply.body.split('\n\n')[0].slice(6)).choices[0].delta.tool_calls ?? [];
    for (const call of calls) {
      const t = r.tool(call.id); assert.equal(t.detail.name, call.function.name);
      assert.deepEqual(t.raw.arguments, JSON.parse(call.function.arguments));
      assert(body.tools.some((tool: any) => tool.function.name === call.function.name));
      const next = bodies[index + 1].messages.find((message: any) => message.tool_call_id === call.id);
      assert(next);
      const delivered = text(next.content);
      if (call.function.name === 'read_tool_result') {
        assert.equal(t.raw.arguments.ref, e.oldRef);
        assert(delivered.includes(e.oldPage.sourceSha256));
        assert(delivered.includes(sha(e.fixtureSources.renderer)));
      } else {
        assert(delivered.includes(t.detail.id));
        if (call.function.name === 'read_file') {
          const original = call.id === 'read-consumer' ? e.fixtureSources.renderer : e.fixtureSources.fixed;
          assert(delivered.includes(sha(original))); assert(delivered.includes(original.trim()));
        } else if (call.function.name === 'run_browser_playtest') {
          const result = JSON.parse(t.result);
          assert(delivered.includes(result.id)); assert(delivered.includes(result.status));
          assert(delivered.includes(result.sourceSha256));
        } else assert(delivered.includes(t.detail.summary));
      }
    }
  }
  assert.deepEqual(r.get('run', e.run.id), e.run); assert.equal(e.run.status, 'completed');
  assert.equal(e.run.workMode, 'act'); assert.equal(e.run.projectId, e.project.id);
  const jobs = r.list('playtest'); assert.equal(jobs.length, 2);
  const screens: ReturnType<typeof png>[] = [];
  for (const id of [e.oldId, e.newId]) {
    const job = r.get('playtest', id), old = id === e.oldId;
    assert.equal(job.status, old ? 'failed' : 'passed'); assert.equal(job.inputActions, 1);
    assert.equal(job.projectId, e.project.id); assert.equal(job.sessionId, e.sessionId); assert.equal(job.runId, e.run.id);
    const preview = r.get('game-preview', job.previewId); assert.equal(job.sourceSha256, digest(preview.snapshot.files));
    for (const file of preview.snapshot.files) {
      const bytes = await read(join(preview.folder, 'project', file.path));
      assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
      if (file.path === 'src/renderer.js') assert.equal(bytes.toString(), old ? e.fixtureSources.renderer : e.fixtureSources.fixed);
    }
    const folder = join(e.root, 'playtests', e.owner, id);
    const trace = JSON.parse((await read(join(folder, 'trace.json'))).toString());
    const inputs = trace.filter((row: any) => row.executed && row.executed !== 'WAIT');
    assert.equal(inputs.length, 1); assert.equal(inputs[0].executed, 'PRESS_KEY');
    const effect = inputs[0].after.recentActions.find((row: any) => row.operation === 'PRESS_KEY' &&
      row.afterObservationId === inputs[0].after.id);
    assert(effect); assert.equal(effect.beforeGameState.presses, 0); assert.equal(effect.afterGameState.presses, 1);
    assert.equal(effect.afterGameState.correctRole, !old);
    const shot = await read(join(folder, 'screenshot.png')); assert.equal(sha(shot), job.screenshotSha256); screens.push(png(shot));
    const receipt = job.renderingCaptures.find((row: any) => row.captureId === 'final');
    const bytes = await read(join(folder, receipt.evidenceRef)); assert.equal(sha(bytes), receipt.evidenceSha256);
    assert.equal(bytes.length, receipt.evidenceBytes);
    const archive = JSON.parse(bytes.toString()); assert.equal(archive.sourceSha256, job.sourceSha256);
    assert.equal(archive.pixelsSha256, job.screenshotSha256); assert.equal(archive.ownerId, e.owner);
    assert.equal(archive.playtestId, id); assert.equal(archive.observationId, job.lastObservation.id);
    const draw = archive.sample.drawCalls[0]; assert.equal(archive.sample.drawCalls.length, 1);
    assert(!Object.hasOwn(draw, 'site')); assert.equal(draw.script.path, 'src/renderer.js');
    const code = old ? e.fixtureSources.renderer : e.fixtureSources.fixed;
    assert.equal(draw.script.sha256, sha(code)); assert.equal(draw.script.line, 4);
    assert.equal(code.split('\n')[draw.script.line - 1].slice(draw.script.column - 1, draw.script.column + 8), 'drawImage');
    assert.equal(draw.asset.sha256, e.image.sha256); assert.equal(draw.asset.bytes, e.image.bytes);
    assert.equal(draw.sourceRect.x, old ? 16 : 0); assert(draw.sequence <= archive.callsBeforeCapture);
    assert(draw.pageTimeMs <= archive.pageTimeBeforeCapture);
    const inspected = JSON.parse(r.tool(old ? 'old-draw' : 'new-draw').result);
    assert.deepEqual(inspected, old ? e.oldPage : e.newPage); assert.equal(inspected.acceptance, false);
    assert.deepEqual(inspected.rows[0].script, draw.script); assert.equal(inspected.evidenceSha256, receipt.evidenceSha256);
    assert.equal(inspected.sourceSha256, job.sourceSha256);
  }
  assert.deepEqual(JSON.parse(r.tool('sealed-old').result), e.oldPage);
  assert.equal(r.tool('old-draw').detail.id, e.oldRef);
  assert(r.tool('read-consumer').result.includes(sha(e.fixtureSources.renderer)));
  assert(r.tool('read-current').result.includes(sha(e.fixtureSources.fixed)));
  const repair = r.tool('repair'); assert.deepEqual(repair.raw.arguments, {
    path: 'src/renderer.js', expectedSha256: sha(e.fixtureSources.renderer),
    oldText: 'frames[actor.slot]', newText: 'frames[actor.role]',
  });
  const written = JSON.parse(repair.result);
  assert.equal(written.previousSha256, sha(e.fixtureSources.renderer));
  assert.equal(written.sha256, sha(e.fixtureSources.fixed));
  assert.equal(written.bytes, Buffer.byteLength(e.fixtureSources.fixed));
  assert(repair.raw.result.details.sourceMutation.effects.some((effect: any) =>
    effect.operation === 'edit_file' && effect.outcome === 'completed' &&
    effect.argumentsSha256 === digest(repair.raw.arguments)));
  const current = await read(join(e.project.root, 'src/renderer.js'));
  assert.equal(current.toString(), e.fixtureSources.fixed);
  const sheet = await read(join(e.project.root, 'art/sheet.png')); assert.equal(sha(sheet), e.image.sha256);
  const atlas = png(sheet); assert.equal(atlas.width, 32); assert.equal(atlas.height, 16);
  assert.deepEqual([...atlas.pixels.subarray(0, 4)], [255, 255, 255, 255]);
  assert.deepEqual([...atlas.pixels.subarray(16 * 4, 17 * 4)], [0, 0, 0, 255]);
  const [old, next] = screens; assert.equal(old.width, next.width); assert.equal(old.height, next.height);
  assert.equal(old.bpp, 4); assert.equal(next.bpp, 4);
  const dpr = jobs[0].runtimeDiagnostics.viewportReceipt.devicePixelRatio; assert.equal(dpr, 2);
  let unchanged = 0;
  for (let y = 0; y < old.height; y++) for (let x = 0; x < old.width; x++) {
    const at = (y * old.width + x) * 4;
    // Native DPR capture interpolation affects one captured pixel around the
    // Canvas draw boundary. Compare all other pixels exactly, not just a score.
    if (x >= 88 * dpr - 1 && x < 120 * dpr + 1 && y >= 78 * dpr - 1 && y < 110 * dpr + 1) {
      if (x >= 96 * dpr && x < 112 * dpr && y >= 86 * dpr && y < 102 * dpr) {
        assert.deepEqual([...old.pixels.subarray(at, at + 4)], [0, 0, 0, 255]);
        assert.deepEqual([...next.pixels.subarray(at, at + 4)], [255, 255, 255, 255]);
      }
    } else { assert.equal(old.pixels.readUInt32BE(at), next.pixels.readUInt32BE(at)); unchanged++; }
  }
  cases.push({ runtime, evidence: resolve(path), evidenceSha256: sha(await read(path)), requests: bodies.length,
    traceEvents: r.events.length, archives: r.details.length, actualInputs: 2,
    playtestIds: [e.oldId, e.newId], oldScriptSha256: sha(e.fixtureSources.renderer),
    newScriptSha256: sha(e.fixtureSources.fixed), unchangedOutsideActorPlusOnePixel: unchanged });
}
const original = resolve(values.original), r = await records(join(original, 'agent/local.sqlite'));
const jobs = r.list('playtest'); assert.equal(jobs.length, 1);
const job = jobs[0]; assert.equal(job.id, 'fa623d44-b201-4dc3-ac3c-60c29fa47b0a'); assert.equal(job.inputActions, 4);
assert.equal(job.sourceSha256, '87ed1cdbf779baf5dea255a6bb53cba9c232a3718c97205b58ca83fa8b6f504e');
const preview = r.get('game-preview', job.previewId); assert.equal(digest(preview.snapshot.files), job.sourceSha256);
for (const file of preview.snapshot.files) {
  const bytes = await read(join(preview.folder, 'project', file.path));
  assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
}
const owner = '528cc52f-06e2-42c8-b955-6353716e7884';
let draws = 0;
for (const receipt of job.renderingCaptures) {
  const bytes = await read(join(original, 'agent/playtests', owner, job.id, receipt.evidenceRef));
  assert.equal(sha(bytes), receipt.evidenceSha256); assert.equal(bytes.length, receipt.evidenceBytes);
  const archive = JSON.parse(bytes.toString()); assert.equal(archive.sourceSha256, job.sourceSha256);
  for (const draw of archive.sample.drawCalls) if (draw.asset.status === 'snapshot-bound' && draw.source.kind === 'image') {
    assert(!draw.site && !draw.script); draws++;
  }
}
assert.equal(draws, 1280);
const prior = await read('docs/ordered-image-layout-handoff-audit-20261115.json');
assert.equal(sha(prior), 'e3e6296a8dcd31f3534ac90a446b0c6e4f255894a90bb263237845e233f76d12');
for (const file of JSON.parse(prior.toString()).unchangedFiles.filter((file: any) =>
  file.path.includes('lightmao-reference-task80-full-game-20261113') ||
  /\/packages\/shared\/(?:model-budget|agent-model-routing)\.ts$/u.test(file.path)))
  assert.equal(sha(await read(file.path)), file.sha256);
const recording = await read('examples/游戏录屏.mp4');
assert.equal(sha(recording), '5f6dc41f09315012bdfa5db7ebf7b60297c342e3c871215a23d92ff3b9ca5b29');
for (const [path, hash] of preserved) assert.equal(sha(await readFile(path)), hash);
const output = JSON.stringify({ protocol: 'independent-draw-consumer-source-audit-v1', verified: true, cases,
  originalCase: { root: original, playtestId: job.id, originalSnapshotSha256: job.sourceSha256,
    recordedImageDraws: draws, recordedDrawsWithoutConsumerSite: draws, actualInputs: 4 },
  unchangedFiles: [...preserved].map(([path, sha256]) => ({ path, sha256 })),
  traceEvents: r.events.length + cases.reduce((n, c) => n + c.traceEvents, 0),
  archives: r.details.length + cases.reduce((n, c) => n + c.archives, 0),
  realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  limitations: ['Authored SSE decisions establish transport and native repair execution, not real-model autonomy.',
    'Stack text is game-influenceable; byte-matched positions establish only candidate source associations.',
    'No full gameplay, recording pixel, continuous motion, complete audio or synchronization acceptance.'],
}, null, 2) + '\n';
await writeFile(resolve(values.output), output, { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), sha256: sha(output), unchangedFiles: preserved.size,
  cases: cases.map(c => ({ runtime: c.runtime, requests: c.requests, traceEvents: c.traceEvents,
    archives: c.archives })), fullGoalComplete: false }));
