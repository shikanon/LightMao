import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { unzipSync } from 'fflate';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { decodePng } from '../apps/agent/game-asset-pixels.ts';

const { values } = parseArgs({ options: { input: { type: 'string' }, output: { type: 'string' } } });
assert(values.input && values.output);
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const root = await realpath(values.input);
const agentBytes = await readFile(join(root, 'agent-receipt.json'));
const renderBytes = await readFile(join(root, 'render-receipt.json'));
const a = JSON.parse(agentBytes.toString()), r = JSON.parse(renderBytes.toString());
assert(a.syntheticFixture && r.syntheticFixture);
assert.equal(a.fidelityAcceptance, false); assert.equal(r.fidelityAcceptance, false);
const databasePath = join(await realpath(a.dir), 'agent/local.sqlite');
const dbBefore = hash(await readFile(databasePath));
const db = new DatabaseSync(databasePath, { readOnly: true });
const get = (kind: string, id: string) => {
  const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?').get(kind, id, a.owner) as { data: string };
  assert(row, kind + ': ' + id); return JSON.parse(row.data);
};
const payload = (event: any) => JSON.parse(get('trace-payload', event.payloadRef).text);
let eventCount = 0, archiveCount = 0;
try {
  db.exec('BEGIN');
  const run = get('run', a.runId);
  assert.equal(run.projectId, a.projectId); assert.equal(run.sessionId, a.sessionId);
  assert.equal(run.status, 'completed'); assert.equal(run.endedAt, a.final.endedAt);
  const events = (db.prepare('SELECT data FROM records WHERE kind=? AND owner=?').all('trace-event', a.owner) as { data: string }[])
    .map(row => JSON.parse(row.data)).filter(event => event.traceId === a.runId).sort((x,y) => x.sequence-y.sequence);
  const head = get('trace-head', a.runId);
  let previous = '';
  for (const [index, event] of events.entries()) {
    const { hash: seal, ...body } = event;
    assert.equal(event.sequence, index + 1);
    assert.equal(event.previousHash, previous);
    assert.equal(hash(JSON.stringify(body)), seal);
    previous = seal;
    if (event.payloadRef) {
      const record = get('trace-payload', event.payloadRef);
      assert.equal(hash(record.text), record.sha256);
      assert.equal(event.payloadSha256, record.sha256);
    }
    if (event.kind === 'tool.finished') {
      const detail = get('tool-detail', event.toolDetailRef), raw = get('tool-payload', detail.id);
      assert.equal(detail.id, hash(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
      assert.equal(detail.runId, a.runId); assert.equal(detail.projectId, a.projectId);
      assert.equal(detail.sessionId, a.sessionId); assert.equal(detail.name, event.name);
      assert.equal(detail.state, 'completed'); assert.equal(detail.isError, false);
      assert.equal(hash(raw.text), detail.sha256);
      const archived = JSON.parse(raw.text);
      if (detail.name === 'prepare_game_asset') {
        const value = JSON.parse(archived.result.content[0].text);
        assert.deepEqual(value, a.module);
        assert.equal(archived.arguments.mode, 'three-runtime');
        assert.equal(value.manifestSha256, a.manifestSha256);
      }
      archiveCount++;
    }
  }
  eventCount = events.length;
  assert.equal(head.sequence, events.length); assert.equal(head.lastHash, previous);
  assert.equal(archiveCount, 4);
  const requests = events.filter(event => event.kind === 'model.request');
  assert.equal(requests.length, 5); assert.equal(a.gateway.length, 5); assert.equal(a.upstream.length, 5);
  for (const [index, event] of requests.entries()) {
    const gateway = a.gateway[index], upstream = a.upstream[index];
    assert.equal(hash(gateway.body), gateway.sha256);
    assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
    assert.equal(hash(upstream.body), upstream.sha256);
    const actual = JSON.parse(upstream.body), received = JSON.parse(gateway.body), declared = payload(event);
    assert.deepEqual(actual.messages, received.messages); assert.deepEqual(actual.tools, received.tools);
    assert.deepEqual(actual.messages, declared.messages); assert.deepEqual(actual.tools, declared.tools);
    const http = events.filter(item => item.kind === 'model.http_request' && item.spanId === event.spanId);
    assert.equal(http.length, 1);
    assert.equal(payload(http[0]).requestBody.sha256, gateway.sha256);
    assert.equal(payload(http[0]).requestBody.bytes, gateway.bytes);
  }
  assert(a.upstream[4].body.includes(a.module.sha256));
  assert(a.upstream[4].body.includes('atlas.createSprite'));
  assert(a.upstream[3].body.includes('旧版passed不证明最终版本'));
  assert.equal(hash(await readFile(join(a.projectRoot, a.module.path))), a.module.sha256);
  assert.equal(hash(await readFile(join(a.projectRoot, a.module.manifestPath))), a.module.manifestSha256);
  for (const file of a.module.atlasFiles)
    assert.equal(hash(await readFile(join(a.projectRoot, file.path))), file.sha256);
  db.exec('COMMIT');
} catch (error) { db.exec('ROLLBACK'); throw error; }
finally { db.close(); }
assert.equal(hash(await readFile(databasePath)), dbBefore, 'Original DB bytes must remain unchanged');

const source = await snapshotEngineProject(await realpath(r.snapshotRoot), false, false);
assert.equal(source.sha256, r.sourceSha256);
const originalSource = await snapshotEngineProject(await realpath(r.projectRoot), false, false);
assert.equal(originalSource.sha256, source.sha256);
assert.equal(r.module.grantsAcceptance, false);
const zip = unzipSync(await readFile(r.zipPath));
for (const file of [r.module, r.library, ...r.module.atlasFiles]) {
  assert.equal(hash(await readFile(join(r.snapshotRoot, file.path))), file.sha256);
  assert.equal(hash(Buffer.from(zip[file.path])), file.sha256);
}
const images: Record<string, Buffer> = {};
for (const [name, sha256] of Object.entries(r.images)) {
  const bytes = await readFile(join(root, name + '.png'));
  assert.equal(hash(bytes), sha256); images[name] = bytes;
}
const viewport = r.viewportReceipt;
assert(viewport.capture.matchesViewport);
const initial = await decodePng(images.initial), restarted = await decodePng(images.restart);
const sx = initial.width / viewport.innerWidth, sy = initial.height / viewport.innerHeight;
function canvasDigest(image: typeof initial) {
  const width = Math.round(640*sx), height = Math.round(480*sy);
  return hash(Buffer.concat(Array.from({length:height}, (_,y) =>
    image.data.slice(y*image.width*4,(y*image.width+width)*4))));
}
assert.equal(canvasDigest(initial), r.canvas.initialSha256);
assert.equal(canvasDigest(restarted), r.canvas.restartSha256);
assert.equal(r.canvas.initialSha256, r.canvas.restartSha256);
const counts = { red: 0, blue: 0, green: 0 };
for (let i = 0; i < initial.data.length; i += 4) {
  const [red,green,blue] = initial.data.slice(i,i+3);
  if (red>180 && green<80 && blue<80) counts.red++;
  if (blue>180 && red<80 && green<80) counts.blue++;
  if (green>180 && red<150 && blue<130) counts.green++;
}
assert.deepEqual(counts, r.pixelCounts);
assert.equal(r.nativeInputs, 3);
assert.match(r.state.renderer, /WebGL/);
assert.match(r.state.dimensionError, /dimensions changed/);
assert.match(r.state.shaError, /SHA changed/);
assert.match(r.state.staticError, /Static tiles/);
await writeFile(values.output, JSON.stringify({
  protocol: 'lightmao-three-media-native-audit-v1',
  input: root, inputSha256: { agent: hash(agentBytes), rendering: hash(renderBytes) },
  readOnlyDatabaseAuthenticated: true, databaseUnchanged: true,
  events: eventCount, toolArchives: archiveCount, gatewayRequests: 5, upstreamRequests: 5,
  currentModuleSha256: a.module.sha256,
  rendering: { sourceSha256: source.sha256, moduleSha256: r.module.sha256,
    viewport, pixelCounts: counts, nativeInputs: 3,
    images: r.images, canvas: r.canvas, exportOriginalBytesAuthenticated: true },
  fixtureScope: 'Deterministic unpaid utility request and synthetic transparent WebGL atlas; no autonomous recording or Godot comparison.',
  grantsAcceptance: false, fidelityAcceptance: false,
}, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ events: eventCount, toolArchives: archiveCount, httpBodies: 10, renderingSource: source.sha256, acceptance: false }));
