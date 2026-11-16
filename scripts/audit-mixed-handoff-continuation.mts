import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { auditAutomaticMotionPlan } from './audit-motion-assembly-native.mts';

const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' }, output: { type: 'string' },
} });
assert(values.before && values.after && values.output);
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

// Authenticate the original failed prefix independently with built-in SQLite,
// hashing and file reads. Do not ask the production selector to explain itself.
const path = resolve(values.before), raw = await readFile(path), e = JSON.parse(raw.toString());
assert.equal(e.protocol, 'lightmao-native-automatic-motion-plan-v1');
assert.equal(e.boundary, 'mixed-batch');
assert.equal(e.syntheticBackendCandidates, true); assert.equal(e.paidCalls, 0);
assert.equal(e.grantsAcceptance, false); assert.equal(e.errors.length, 1);
assert(e.errors[0].includes('import_generated_asset') && e.errors[0].includes('undefined'));
const root = dirname(path), paths = ['agent/local.sqlite', 'api/server.sqlite'].map(p => join(root, p));
const originalDatabaseHashes = await Promise.all(paths.map(async p => sha(await readFile(p))));
const db = new DatabaseSync(paths[0], { readOnly: true }), api = new DatabaseSync(paths[1], { readOnly: true });
db.exec('BEGIN'); api.exec('BEGIN');
let before: any;
try {
  const rows = (kind: string, database = db) => (database.prepare(
    'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
  ).all(kind, e.owner) as { data: string }[]).map(r => JSON.parse(r.data));
  const get = (kind: string, id: string, database = db) => {
    const row = rows(kind, database).find(r => r.id === id); assert(row, kind + ':' + id); return row;
  };
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
    return JSON.parse(p.text);
  };
  const events = rows('trace-event'), heads = rows('trace-head'), details = rows('tool-detail');
  for (const detail of details) {
    const p = get('tool-payload', detail.id);
    assert.equal(sha(p.text), detail.sha256);
    assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
    const archive = JSON.parse(p.text);
    assert.equal(archive.isError, detail.isError);
    const finished = events.find(v => v.kind === 'tool.finished' && v.toolDetailRef === detail.id);
    assert(finished); assert.equal(finished.name, detail.name);
  }
  for (const head of heads) {
    const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
      assert.equal(sha(JSON.stringify(body)), hash); previous = hash;
      if (event.payloadRef) payload(event);
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  const operation = (id: string) => {
    const detail = details.find(d => d.toolCallId === id); assert(detail);
    const p = get('tool-payload', detail.id); assert.equal(sha(p.text), detail.sha256);
    const archive = JSON.parse(p.text); assert.equal(archive.isError, false);
    return { detail, archive, result: JSON.parse(archive.result.content[0].text) };
  };
  const handoff = operation('child-anchor'), imported = operation('import-anchor');
  assert.equal(handoff.detail.name, 'write_game_asset_handoff'); assert.equal(handoff.result.assets, 2);
  const task = get('subagent-task', e.taskId);
  assert.equal(task.changes.length, 1); assert.equal(task.goalBinding.goalId, e.goal.id);
  assert.equal(task.goalBinding.contractHash, e.goal.contractHash);
  const branchRoot = join(root, 'agent/collaboration', e.owner, task.id, 'project');
  const manifestBytes = await readFile(join(branchRoot, handoff.result.path));
  assert.equal(sha(manifestBytes), handoff.result.sha256);
  const manifest = JSON.parse(manifestBytes.toString());
  assert.equal(manifest.version, 'game-media-handoff-v1');
  assert.equal(manifest.grantsAcceptance, false); assert.equal(manifest.assets.length, 2);
  const image = manifest.assets.find((v: any) => v.mediaKind !== 'video');
  const video = manifest.assets.find((v: any) => v.mediaKind === 'video');
  assert(image && video);
  for (const item of [image, video]) {
    const job = get('generation', item.backend.jobId, api), asset = get('asset', item.backend.assetId, api);
    assert.equal(job.status, 'completed'); assert.equal(job.sessionId, task.id);
    assert.equal(job.projectId, e.projectId); assert.equal(asset.sha256, item.backend.sha256);
    assert.equal(job.sourceReferenceAssetId, item.source.referenceAssetId);
    assert.equal(job.sourceReferenceSha256, item.source.referenceSha256);
    const bytes = await readFile(join(root, 'api/objects', asset.object.key));
    assert.equal(sha(bytes), asset.sha256); assert.equal(bytes.length, asset.size);
  }
  assert.equal(video.source.referenceAssetId, image.backend.assetId);
  assert.equal(video.source.referenceSha256, image.backend.sha256);
  assert.deepEqual(imported.archive.receivedArguments, { assetId: image.backend.assetId });
  assert.equal(imported.archive.arguments.jobId, image.backend.jobId);
  const importedBytes = await readFile(join(e.projectRoot, imported.result.path));
  assert.equal(sha(importedBytes), imported.result.sha256);
  assert.equal(imported.result.sha256, image.backend.sha256);
  assert(!details.some(d => d.toolCallId === 'import-video'));
  await assert.rejects(readFile(join(e.projectRoot,
    `assets/generated/handoff/${video.backend.sha256}.mp4`)), { code: 'ENOENT' });
  const selections = events.filter(v => v.kind === 'goal.asset_handoff_focus.selected').map(payload);
  assert.equal(selections.filter(v => v.mode === 'import').length, 1);
  assert(!selections.some(v => v.batchContinuation));
  const requests = events.filter(v => v.kind === 'model.request');
  assert.equal(requests.length, e.upstreamBodies.length); assert.equal(requests.length, e.gatewayBodies.length);
  for (const [i, event] of requests.entries()) {
    const upstream = e.upstreamBodies[i], gateway = e.gatewayBodies[i];
    for (const body of [upstream, gateway]) {
      assert.equal(sha(body.body), body.sha256); assert.equal(Buffer.byteLength(body.body), body.bytes);
    }
    const recorded = payload(event), sent = JSON.parse(upstream.body), received = JSON.parse(gateway.body);
    for (const key of ['messages', 'tools', 'tool_choice', 'max_tokens', 'parallel_tool_calls']) {
      assert.deepEqual(recorded[key], sent[key]); assert.deepEqual(sent[key], received[key]);
    }
  }
  const media = e.upstreamBodies.filter((v: any) => v.phase === 'media');
  assert.equal(media.length, 1);
  const actual = JSON.parse(media[0].body);
  assert.equal(actual.tool_choice?.function?.name, undefined);
  assert(actual.tools.some((v: any) => v.function.name === 'import_generated_asset'),
    'General import permission still exists; the missing evidence is automatic continuation.');
  assert.notEqual(get('agent-goal', e.goal.id).status, 'completed');
  before = { evidencePath: path, evidenceSha256: sha(raw), events: events.length,
    requests: requests.length, archiveCount: details.length, sealedCandidates: 2,
    importedCandidates: 1, generalImportPermissionRetained: true,
    automaticVideoContinuationMissing: true, sourceVersionCapture: 'not-recorded-in-original-failed-fixture',
    grantsAcceptance: false };
  db.exec('COMMIT'); api.exec('COMMIT');
} finally { db.close(); api.close(); }
assert.deepEqual(await Promise.all(paths.map(async p => sha(await readFile(p)))), originalDatabaseHashes);
const afterPath = resolve(values.after), afterRaw = await readFile(afterPath);
const current = JSON.parse(afterRaw.toString());
assert.equal(current.boundary, 'mixed-batch');
assert.equal(current.sourceFiles.length, 18); assert.deepEqual(current.exitSourceFiles, current.sourceFiles);
for (const file of current.sourceFiles) assert.equal(sha(await readFile(resolve(file.path))), file.sha256);
const after = await auditAutomaticMotionPlan(afterPath);
assert.equal(after.mixedBatchContinuationAuthenticated, true);
const auditorFiles = await Promise.all([
  'scripts/audit-mixed-handoff-continuation.mts', 'scripts/audit-motion-assembly-native.mts',
  'tests/game-handoff-batch-continuation.test.ts',
].map(async path => ({ path, sha256: sha(await readFile(resolve(path))) })));
await writeFile(resolve(values.output), JSON.stringify({
  protocol: 'lightmao-mixed-handoff-continuation-audit-v1', at: new Date().toISOString(),
  before, after, auditorFiles, verified: true, readOnlyDatabases: true, paidCalls: 0, evaluatedCaseWrites: 0,
  grantsAcceptance: false, limits: [
    'Authored local candidates and responses, not real-model generation or original game fidelity.',
    'The failed original fixture did not capture loaded source-file hashes.',
    'Prepared motion and installed runtime do not prove in-game animation playback, identity or synchronization.',
    'Original Godot-11 delivered no video; this defect is not attributed to that original case.',
  ],
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), beforeRequests: before.requests,
  afterRequests: after.requests, grantsAcceptance: false }));
