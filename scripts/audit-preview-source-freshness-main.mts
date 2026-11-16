import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, lstat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

// Builtin-only independent audit. No Store, production context/source verifier,
// credentials, migrations, model calls, or edits to the retained native cases.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' }, output: { type: 'string' },
} });
assert(values.before && values.after && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const originals = new Map<string, string>();
async function original(path: string) {
  path = resolve(path); const bytes = await readFile(path), hash = sha(bytes);
  if (originals.has(path)) assert.equal(hash, originals.get(path)); else originals.set(path, hash);
  return bytes;
}
function rows(db: DatabaseSync, owner: string, kind: string): any[] {
  return db.prepare('SELECT id,data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
    .all(kind, owner).map(r => { const v = JSON.parse(String(r.data)); assert.equal(v.id, r.id); return v; });
}
function authenticate(db: DatabaseSync, owner: string) {
  const events = rows(db, owner, 'trace-event'), heads = rows(db, owner, 'trace-head');
  const payloads = new Map(rows(db, owner, 'trace-payload').map(v => [v.id, v]));
  let eventCount = 0;
  for (const head of heads) {
    let previous = '';
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [i, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
      assert.equal(hash, digest(body)); previous = hash; eventCount++;
      if (event.payloadRef) {
        const p = payloads.get(event.payloadRef); assert(p);
        assert.equal(sha(p.text), p.sha256); assert.equal(event.payloadSha256, p.sha256);
      }
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(events.length, eventCount);
  const details = rows(db, owner, 'tool-detail');
  const archives = new Map(rows(db, owner, 'tool-payload').map(v => [v.id, v]));
  for (const d of details) {
    const p = archives.get(d.id); assert(p);
    assert.equal(d.ownerId, owner); assert.equal(sha(p.text), d.sha256);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    const raw = JSON.parse(p.text); assert.equal(raw.isError, d.isError);
    if (d.sourceMutation) {
      const r = d.sourceMutation; assert.deepEqual(r, raw.result.details.sourceMutation);
      assert.equal(r.protocol, 'project-source-mutation-v1');
      for (const k of ['ownerId', 'projectId', 'sessionId', 'runId']) assert.equal(r[k], d[k]);
      assert.equal(r.toolCallId, d.toolCallId); assert.equal(r.toolName, d.name);
      assert.equal(r.toolArgumentsSha256, digest(raw.arguments));
      assert(r.effects.length > 0 && r.effects.length <= 32);
      for (const effect of r.effects) {
        assert(['project-file-effects-v1', 'project-directory-effects-v1'].includes(effect.protocol));
        assert(['completed', 'unknown'].includes(effect.outcome));
        assert(effect.paths.length > 0 && effect.paths.length <= 270);
        assert.equal(new Set(effect.paths).size, effect.paths.length);
        assert(/^[a-f0-9]{64}$/u.test(effect.argumentsSha256));
        assert(effect.resultSha256 === null ? effect.outcome === 'unknown' : /^[a-f0-9]{64}$/u.test(effect.resultSha256));
      }
    }
  }
  assert.equal(archives.size, details.length);
  return { events, details, eventCount,
    payload: (e: any) => JSON.parse(payloads.get(e.payloadRef).text),
    tool: (id: string) => {
      const d = details.find(d => d.toolCallId === id); assert(d);
      return { d, p: JSON.parse(archives.get(d.id).text) };
    } };
}
function wires(list: any[], reply = false) {
  return list.map(w => {
    assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
    if (reply) {
      assert(w.reply); assert.equal(sha(w.reply.body), w.reply.sha256);
      assert.equal(Buffer.byteLength(w.reply.body), w.reply.bytes);
    }
    return JSON.parse(w.body);
  });
}
function pngPixel(bytes: Buffer, x: number, y: number) {
  assert(bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20), type = bytes[25];
  assert(width > 0 && width <= 4096 && height > 0 && height <= 4096);
  assert.equal(bytes[24], 8); assert([2, 6].includes(type)); assert.equal(bytes[28], 0);
  assert(x >= 0 && x < width && y >= 0 && y < height);
  const channels = type === 6 ? 4 : 3, stride = width * channels, chunks: Buffer[] = [];
  for (let offset = 8; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset), kind = bytes.toString('ascii', offset + 4, offset + 8);
    assert(offset + length + 12 <= bytes.length);
    if (kind === 'IDAT') chunks.push(bytes.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: (stride + 1) * height });
  assert.equal(raw.length, (stride + 1) * height);
  let previous = Buffer.alloc(stride);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let rowIndex = 0; rowIndex <= y; rowIndex++) {
    const offset = rowIndex * (stride + 1), filter = raw[offset], row = Buffer.alloc(stride);
    assert(filter <= 4);
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? row[i - channels] : 0, up = previous[i];
      const corner = i >= channels ? previous[i - channels] : 0;
      const predictor = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up
        : filter === 3 ? Math.floor((left + up) / 2) : paeth(left, up, corner);
      row[i] = (raw[offset + 1 + i] + predictor) & 255;
    }
    previous = row;
  }
  return [...previous.subarray(x * channels, x * channels + 3), channels === 4 ? previous[x * channels + 3] : 255];
}
function sourceSrgb(bytes: Buffer, rgba: number[]) {
  let profile: Buffer | undefined;
  for (let offset = 8; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    if (bytes.toString('ascii', offset + 4, offset + 8) === 'iCCP') {
      const chunk = bytes.subarray(offset + 8, offset + 8 + length), separator = chunk.indexOf(0);
      assert(separator >= 0); assert.equal(chunk[separator + 1], 0); assert(!profile);
      profile = inflateSync(chunk.subarray(separator + 2), { maxOutputLength: 65536 });
    }
    offset += length + 12;
  }
  assert(profile); assert.equal(profile.readUInt32BE(0), profile.length);
  assert.equal(profile.toString('ascii', 16, 24), 'RGB XYZ ');
  const tags = new Map<string, Buffer>();
  const count = profile.readUInt32BE(128); assert(count <= 64);
  for (let i = 0; i < count; i++) {
    const index = 132 + i * 12, offset = profile.readUInt32BE(index + 4), length = profile.readUInt32BE(index + 8);
    assert(offset + length <= profile.length);
    tags.set(profile.toString('ascii', index, index + 4), profile.subarray(offset, offset + length));
  }
  const columns = ['rXYZ', 'gXYZ', 'bXYZ'].map(k => {
    const tag = tags.get(k); assert(tag);
    assert.equal(tag.toString('ascii', 0, 4), 'XYZ '); assert.equal(tag.length, 20);
    return [0, 1, 2].map(i => tag.readInt32BE(8 + i * 4) / 65536);
  });
  const linear = ['rTRC', 'gTRC', 'bTRC'].map((k, i) => {
    const tag = tags.get(k); assert(tag);
    assert.equal(tag.toString('ascii', 0, 4), 'para'); assert.equal(tag.readUInt16BE(8), 4);
    assert.equal(tag.length, 40);
    const [g, a, b, c, d, e, f] = Array.from({ length: 7 }, (_, i) => tag.readInt32BE(12 + i * 4) / 65536);
    const x = rgba[i] / 255;
    return x >= d ? (a * x + b) ** g + e : c * x + f;
  });
  // ICC matrix/TRC RGB profiles map to the D50 PCS. This is the standard
  // inverse sRGB D50 matrix followed by the sRGB encoding transfer curve.
  const xyz = [0, 1, 2].map(i => linear.reduce((s, v, k) => s + v * columns[k][i], 0));
  const inverse = [[3.1338561, -1.6168667, -0.4906146], [-0.9787684, 1.9161415, 0.0334540],
    [0.0719453, -0.2289914, 1.4052427]];
  const srgb = inverse.map(row => row.reduce((s, v, i) => s + v * xyz[i], 0))
    .map(x => 255 * (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055));
  assert(srgb.every(Number.isFinite));
  return { srgb, iccSha256: sha(profile), conversion: 'original-ICC-matrix-TRC-to-sRGB-D50' };
}
await original(fileURLToPath(import.meta.url));
const cases: any[] = [];
for (const [path, repaired] of [[values.before, false], [values.after, true]] as const) {
  const bytes = await original(path), e = JSON.parse(bytes.toString()), owner = e.ownerId;
  assert.equal(e.protocol, 'preview-source-freshness-main-v1'); assert.equal(e.passed, repaired);
  assert.deepEqual(e.errors, []); assert.equal(e.run.status, 'completed');
  assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false); assert.equal(e.grantsAcceptance, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  if (repaired) for (const f of e.sourceAtStart) assert.equal(sha(await original(f.path)), f.sha256);
  const upstream = wires(e.requests, true), gateway = wires(e.gatewayRequests);
  assert.equal(upstream.length, 12); assert.equal(gateway.length, 12);
  for (const [i, body] of upstream.entries()) {
    assert.deepEqual(body.messages, gateway[i].messages); assert.deepEqual(body.tools, gateway[i].tools);
    assert.deepEqual(body.tool_choice, gateway[i].tool_choice);
  }
  const dbPath = join(e.root, 'local.sqlite'), cloudPath = join(e.root, 'server.sqlite');
  await original(dbPath); await original(cloudPath);
  const db = new DatabaseSync(dbPath, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
  try {
    db.exec('BEGIN'); cloud.exec('BEGIN'); const n = authenticate(db, owner);
    const model = n.events.filter(v => v.kind === 'model.request'), http = n.events.filter(v => v.kind === 'model.http_request');
    assert.equal(model.length, 12); assert.equal(http.length, 12);
    const consumed = new Set<number>();
    for (const ev of model) {
      const boundary = http.filter(h => h.traceId === ev.traceId && h.spanId === ev.spanId);
      assert.equal(boundary.length, 1); const sent = n.payload(boundary[0]).requestBody;
      assert.equal(sent.kind, 'utf8_string');
      const index = e.gatewayRequests.findIndex((w: any) => w.sha256 === sent.sha256 && w.bytes === sent.bytes);
      assert(index >= 0 && !consumed.has(index)); consumed.add(index);
      const declared = n.payload(ev); assert.deepEqual(declared.messages, gateway[index].messages);
      assert.deepEqual(declared.tools, gateway[index].tools);
      const chunks = e.requests[index].reply.body.split('\n').filter((line: string) => line.startsWith('data: {'))
        .map((line: string) => JSON.parse(line.slice(6)));
      const delta = chunks[0].choices[0].delta;
      const attempt = n.events.find(v => v.kind === 'model.attempt.finished' &&
        v.traceId === ev.traceId && v.spanId === ev.spanId); assert(attempt);
      const parsed = n.payload(attempt);
      if (delta.tool_calls) {
        const calls = delta.tool_calls.map((t: any) => ({
          type: 'toolCall', id: t.id, name: t.function.name, arguments: JSON.parse(t.function.arguments),
        }));
        assert.deepEqual(parsed.content, calls);
        for (const c of calls) {
          const archived = n.tool(c.id); assert.equal(archived.d.name, c.name);
          assert.deepEqual(archived.p.arguments, c.arguments);
        }
      } else assert(parsed.content.some((v: any) => v.type === 'text' && v.text === delta.content));
    }
    const message = (i: number, id: string) => upstream[i].messages.find((m: any) =>
      m.role === 'tool' && m.tool_call_id === id);
    assert(message(1, 'original-preview'));
    assert.equal(!!message(3, 'original-preview'), !repaired);
    assert.equal(!!message(4, 'original-preview-reread'), !repaired);
    for (const id of ['green-preview', 'green-reused']) assert.equal(!!message(8, id), !repaired);
    assert.equal(!!message(9, 'reused-preview-reread'), !repaired);
    assert(message(3, 'original-history')); assert(message(5, 'green-preview'));
    assert(message(6, 'green-preview')); assert(message(7, 'green-preview')); assert(message(7, 'green-reused'));
    assert(message(10, 'blue-preview')); assert(message(11, 'historical-after-replay'));
    assert.equal(e.violations.length, repaired ? 0 : 5);

    const previews = rows(db, owner, 'game-preview'), plays = rows(db, owner, 'playtest');
    // Evidence is assembled before closing the service. Settlement changes
    // only active=true to false; all original source/touch/URL fields persist.
    assert.equal(previews.length, e.storedPreviews.length);
    for (const [i, row] of previews.entries()) {
      const { active, ...settled } = row, { active: wasActive, ...captured } = e.storedPreviews[i];
      assert.deepEqual(settled, captured); assert.equal(active, false);
      assert(typeof wasActive === 'boolean');
    }
    assert.deepEqual(plays, e.playtests);
    assert.equal(previews.length, 3); assert.equal(plays.length, 2);
    assert.equal(e.green, e.original.replace('#8f2038', '#208f58'));
    assert.equal(e.blue, e.green.replace('#208f58', '#20588f'));
    const manifests: any[] = [];
    for (const [id, expected] of [['original-preview', e.original], ['green-preview', e.green],
      ['green-reused', e.green], ['blue-preview', e.blue]]) {
      const { d, p } = n.tool(id), v = JSON.parse(text(p.result.content));
      assert.equal(d.state, 'completed'); assert.equal(d.isError, false);
      assert.equal(v.projectId, e.project.id); assert.equal(v.sessionId, e.session.id);
      assert.equal(v.runId, e.run.id); assert.equal(v.entry, 'index.html'); assert.equal(v.purpose, 'agent');
      assert.deepEqual(v, e.previews[id]); assert.equal(e.refs[id], d.id);
      const native = previews.find(row => row.id === v.id); assert(native);
      assert.equal(native.ownerId, owner); assert.equal(native.sourceSha256, v.sourceSha256);
      const snapshot = native.snapshot;
      assert.equal(digest(snapshot.files), snapshot.sha256); assert.equal(snapshot.sha256, v.sourceSha256);
      assert.equal(snapshot.totalBytes, snapshot.files.reduce((s: number, f: any) => s + f.bytes, 0));
      assert.equal(new Set(snapshot.files.map((f: any) => f.path)).size, snapshot.files.length);
      assert.deepEqual(snapshot.files.map((f: any) => f.path), snapshot.files.map((f: any) => f.path).sort());
      for (const f of snapshot.files) {
        assert(!f.path.startsWith('/') && !f.path.split('/').includes('..'));
        const source = await original(join(native.folder, 'project', f.path));
        assert.equal(source.length, f.bytes); assert.equal(sha(source), f.sha256);
        if (f.path === 'index.html') assert.equal(source.toString(), expected);
      }
      const served = e.served.find((s: any) => s.callId === id); assert(served);
      assert.equal(served.previewId, v.id); assert.equal(served.url, v.url);
      assert.equal(served.status, 200); assert.equal(served.body, expected);
      assert.equal(served.sha256, sha(expected)); assert.equal(served.bytes, Buffer.byteLength(expected));
      const r = p.result.details.previewSource;
      if (repaired) {
        assert(r); assert.equal(r.protocol, 'game-preview-source-v1');
        for (const key of ['ownerId', 'projectId', 'sessionId', 'runId']) assert.equal(r[key], d[key]);
        assert.equal(r.toolCallId, d.toolCallId); assert.equal(r.previewId, v.id);
        assert.equal(r.sourceSha256, v.sourceSha256); assert.equal(r.toolArgumentsSha256, digest(p.arguments));
        assert.equal(r.resultSha256, digest(v)); assert(Date.parse(r.observedAt) <= Date.parse(d.at));
        const prior = id.startsWith('green') ? n.tool('green-edit').d.at : id === 'blue-preview' ? n.tool('blue-edit').d.at : undefined;
        if (prior) assert(Date.parse(r.observedAt) >= Date.parse(prior));
      } else assert.equal(r, undefined);
      manifests.push({ callId: id, previewId: v.id, sourceSha256: snapshot.sha256,
        files: snapshot.files.length, observedAt: r?.observedAt, servedSha256: served.sha256 });
    }
    assert.equal(e.previews['green-preview'].id, e.previews['green-reused'].id);
    const playInputs: any[] = [];
    for (const [i, job] of plays.entries()) {
      const id = i ? 'current-replay' : 'baseline-play', { d, p } = n.tool(id);
      const value = JSON.parse(text(p.result.content)), { ownerId: _owner, ...view } = job;
      const { runtimeSummary, source, logRef, priorRulePass: _prior, ...result } = value;
      assert.deepEqual(result, view); assert.equal(source, 'actual-browser-input-and-action-rules');
      assert.equal(logRef, job.id); assert.equal(job.status, 'passed'); assert.equal(d.isError, false);
      assert.equal(job.projectId, e.project.id); assert.equal(job.sessionId, e.session.id);
      assert.equal(job.runId, e.run.id); assert.equal(job.requestId, `${e.run.id}:${d.toolCallId}`);
      assert.equal(job.inputActions, 1); assert.equal(job.lastObservedState.presses, 1);
      assert.equal(job.assertions.length, 1); assert.equal(job.assertions[0].field, 'presses');
      assert.equal(job.assertions[0].op, 'eq'); assert.equal(job.assertions[0].value, 1);
      assert.equal(job.assertions[0].observed, 1); assert.equal(job.assertions[0].passed, true);
      assert.deepEqual(runtimeSummary.assertions, job.assertions);
      assert.equal(job.sourceSha256, e.previews[i ? 'blue-preview' : 'original-preview'].sourceSha256);
      assert.equal(job.completionReason, 'stop-when'); assert.equal(job.stopEvidence.satisfied, true);
      const folder = join(e.root, 'playtests', owner, job.id);
      const screenshot = await original(join(folder, 'screenshot.png'));
      assert.equal(sha(screenshot), job.screenshotSha256);
      const crop = job.renderingCaptures.find((c: any) => c.captureId === 'final').summary.canvasCrops[0];
      const viewport = runtimeSummary.runtimeDiagnostics.viewportReceipt;
      assert.equal(crop.buffer.width, 320); assert.equal(crop.buffer.height, 240);
      assert.equal(crop.bbox.width, 320); assert.equal(crop.bbox.height, 240);
      const center = {
        x: Math.floor((crop.bbox.x + crop.bbox.width / 2) * screenshot.readUInt32BE(16) / viewport.innerWidth),
        y: Math.floor((crop.bbox.y + crop.bbox.height / 2) * screenshot.readUInt32BE(20) / viewport.innerHeight),
      };
      const rgba = pngPixel(screenshot, center.x, center.y);
      const color = sourceSrgb(screenshot, rgba), expectedRgb = i ? [32, 88, 143] : [143, 32, 56];
      assert.equal(rgba[3], 255);
      const maximumChannelError = Math.max(...color.srgb.map((v, i) => Math.abs(v - expectedRgb[i])));
      // One encoded eight-bit Display P3 step plus fixed-point ICC parameters.
      // This check concerns this fixture's background pixel, not game fidelity.
      assert(maximumChannelError < 1, JSON.stringify({ rgba, color, expectedRgb, maximumChannelError }));
      const captures = job.captures;
      for (const capture of captures) {
        const bytes = await original(join(folder, capture.file || capture.id + '.jpg'));
        assert.equal(sha(bytes), capture.sha256);
      }
      const stop = job.stopEvidence.match, stopBytes = await original(join(folder, stop.evidenceRef));
      assert.equal(sha(stopBytes), stop.evidenceSha256); assert.equal(stopBytes.length, stop.evidenceBytes);
      const state = JSON.parse(stopBytes.toString()); assert.equal(state.state.presses, 1);
      const trace = JSON.parse((await original(join(folder, 'trace.json'))).toString());
      const decisions = trace.filter((v: any) => v.decision?.operation === 'PRESS_KEY');
      const executed = trace.filter((v: any) => v.executed === 'PRESS_KEY');
      assert.equal(decisions.length, 1); assert.equal(executed.length, 1);
      assert.equal(decisions[0].observation.gameState.presses, 0);
      assert.equal(decisions[0].decision.action.key, 'SPACE');
      assert.equal(decisions[0].decision.action.holdMs, 20);
      assert.equal(executed[0].after.gameState.presses, 1);
      assert.equal(executed[0].after.id, stop.observationId);
      assert.equal(executed[0].after.recentActions[0].operation, 'PRESS_KEY');
      const terminal = trace.find((v: any) => v.result); assert(terminal);
      assert.equal(terminal.result.status, 'passed'); assert.deepEqual(terminal.result.assertions, job.assertions);
      assert.deepEqual(terminal.result, runtimeSummary);
      const capture = captures.find((c: any) => c.id === stop.captureId); assert(capture);
      assert.equal(capture.sha256, stop.captureSha256);
      playInputs.push({ playtestId: job.id, sourceSha256: job.sourceSha256, actualSpaceInputs: executed.length,
        sampledActualCanvasPixel: { ...center, rgba, ...color, expectedRgb, maximumChannelError,
          permittedError: 'less-than-one-8bit-channel-unit-after-original-ICC-conversion',
          scope: 'single-fixture-background-pixel' },
        stopCaptureSha256: capture.sha256, originalTraceSha256: originals.get(resolve(folder, 'trace.json')) });
    }
    assert.notEqual(plays[0].screenshotSha256, plays[1].screenshotSha256);
    assert.deepEqual(plays[1].actionRules, plays[0].actionRules);
    assert.deepEqual(plays[1].stopWhen, plays[0].stopWhen);
    assert.equal(plays[1].replay.baselinePlaytestId, plays[0].id);
    assert.equal(plays[1].replay.baselineSourceSha256, plays[0].sourceSha256);
    assert.equal(plays[1].replay.change, 'source-changed');
    assert.equal(sha(await original(join(e.project.root, 'index.html'))), sha(e.blue));
    const edits = [
      ['green-edit', e.original, '#8f2038', '#208f58', e.green],
      ['blue-edit', e.green, '#208f58', '#20588f', e.blue],
    ];
    for (const [id, before, oldText, newText, after] of edits) {
      const { d, p } = n.tool(id); assert.equal(d.isError, false);
      assert.equal(p.arguments.expectedSha256, sha(before)); assert.equal(p.arguments.oldText, oldText);
      assert.equal(p.arguments.newText, newText); assert.equal(before.replace(oldText, newText), after);
      assert(d.sourceMutation.effects.some((effect: any) =>
        effect.protocol === 'project-file-effects-v1' && effect.paths.includes('index.html')));
    }
    const directory = n.tool('directory-only').d; assert(directory.isError);
    assert(directory.sourceMutation.effects.every((e: any) => e.protocol === 'project-directory-effects-v1'));
    assert.deepEqual(await readdir(join(e.project.root, 'scratch/nested')), []);
    assert.equal(n.tool('private-denied').d.isError, true);
    for (const id of ['original-preview-reread', 'reused-preview-reread']) {
      const { d, p } = n.tool(id); assert.equal(d.isError, false);
      const originalId = id === 'original-preview-reread' ? 'original-preview' : 'green-reused';
      assert.equal(p.arguments.ref, e.refs[originalId]);
      assert(text(p.result.content).includes(e.previews[originalId].sourceSha256));
    }
    const history = JSON.parse(text(n.tool('historical-after-replay').p.result.content));
    assert.equal(history.text, e.original); assert.equal(history.sourceRelation, 'different_source');
    assert.equal(history.referenceOnly, true); assert.equal(history.acceptance, false);
    assert.equal(history.file.sha256, sha(e.original)); assert.equal(history.verification, 'file-bytes');
    assert.equal(rows(db, owner, 'agent-goal').length, 0); assert.equal(rows(db, owner, 'engine-job').length, 0);
    assert.equal(rows(cloud, owner, 'generation').length, 0); assert.equal(rows(cloud, owner, 'perception-job').length, 0);
    assert.equal(rows(cloud, owner, 'agent-goal').length, 0);
    assert(!n.details.some(d => /generate_|analyze_|evaluate_|get_perception/.test(d.name)));
    cases.push({ evidence: resolve(path), evidenceSha256: sha(bytes), repaired,
      runId: e.run.id, verifiedTraceEvents: n.eventCount, verifiedToolArchives: n.details.length,
      gatewayRequests: gateway.length, upstreamRequests: upstream.length, originalObsoleteReceipts: e.violations.length,
      manifests, playInputs, paidCalls: 0, fullGoalComplete: false, grantsAcceptance: false });
  } finally { db.close(); cloud.close(); }
}
for (const [path, hash] of originals) assert.equal(sha(await readFile(path)), hash);
const output = resolve(values.output); assert((await lstat(dirname(output))).isDirectory());
await writeFile(output, JSON.stringify({
  protocol: 'preview-source-freshness-main-independent-audit-v1', completedAt: new Date().toISOString(),
  passed: true, builtinOnly: true, cases,
  coverage: 'ordinary Main plus actual preview HTTP/source and two native Electron inputs per case',
  limitation: 'Explicit loopback chat replies test host capability; no autonomous real-model or whole-game fidelity claim.',
  fullGoalComplete: false, grantsAcceptance: false,
  originals: [...originals].map(([path, sha256]) => ({ path, sha256 })),
}, null, 2) + '\n');
console.log(JSON.stringify({ output, cases: cases.length,
  traceEvents: cases.reduce((s, c) => s + c.verifiedTraceEvents, 0),
  archives: cases.reduce((s, c) => s + c.verifiedToolArchives, 0), verifiedOriginals: originals.size }));
