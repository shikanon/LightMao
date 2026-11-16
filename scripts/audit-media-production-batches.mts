import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent builtin-only verification of actual tool archives, file bytes,
// trace chains and both HTTP layers. No runtime verifier or provider is called.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' }, boundaries: { type: 'string' },
  many: { type: 'string' }, lifecycle: { type: 'string' }, output: { type: 'string' },
} });
assert(values.before && values.after && values.boundaries && values.many && values.lifecycle && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
async function input(path: string) {
  const bytes = await readFile(path);
  return { path: resolve(path), sha256: sha(bytes), data: JSON.parse(bytes.toString()) };
}
const rows = (db: DatabaseSync, kind: string): any[] =>
  db.prepare('SELECT data FROM records WHERE kind=? ORDER BY rowid').all(kind).map(r => JSON.parse(String(r.data)));
function authenticate(db: DatabaseSync) {
  const events = rows(db, 'trace-event'), payloads = new Map(rows(db, 'trace-payload').map(p => [p.id, p]));
  let verifiedEvents = 0;
  for (const head of rows(db, 'trace-head')) {
    let previous = '';
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [index, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, index + 1); assert.equal(event.previousHash, previous);
      assert.equal(hash, digest(body)); previous = hash; verifiedEvents++;
      if (event.payloadRef) {
        const payload = payloads.get(event.payloadRef); assert(payload);
        assert.equal(sha(payload.text), payload.sha256); assert.equal(payload.sha256, event.payloadSha256);
      }
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  const details = rows(db, 'tool-detail'), archived = new Map(rows(db, 'tool-payload').map(p => [p.id, p]));
  for (const detail of details) {
    const payload = archived.get(detail.id); assert(payload);
    assert.equal(sha(payload.text), detail.sha256);
    assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
  }
  const tool = (id: string) => {
    const detail = details.find(d => d.toolCallId === id); assert(detail);
    return { detail, raw: JSON.parse(archived.get(detail.id).text) };
  };
  return { verifiedEvents, verifiedArchives: details.length, tool };
}
const before = await input(values.before!);
assert.equal(before.data.checks.length, 1);
const red = before.data.checks[0].details;
assert.equal(red.result.submitted, false); assert.match(red.result.error, /没有原始检查交接回执/u);
const oldDb = new DatabaseSync(join(red.dir, 'local.sqlite'), { readOnly: true });
let original;
try {
  const checked = authenticate(oldDb);
  const query = checked.tool('authored-original-audio-query');
  assert.equal(query.detail.state, 'completed');
  assert.deepEqual(JSON.parse(query.raw.result.content[0].text), red.query);
  assert.equal(red.query.status, 'completed'); assert.equal(red.query.asset.id, red.media.assetId);
  const task = rows(oldDb, 'subagent-task').find(t => t.role.id === 'assets'); assert(task);
  assert.equal(task.assetProduction, undefined); assert.equal(rows(oldDb, 'subagent-asset-production').length, 0);
  const branch = rows(oldDb, 'project').find(p => p.id === task.id); assert(branch);
  assert.equal(sha(await readFile(join(branch.root, red.manifestPath))), red.manifestSha256);
  original = { path: before.path, sha256: before.sha256, verifiedArchives: checked.verifiedArchives,
    completedAudioReceipt: query.detail.id, productionRejected: true };
} finally { oldDb.close(); }

const after = await input(values.after!), e = after.data;
assert.equal(e.evidenceMode, 'incremental-art-audio'); assert.deepEqual(e.errors, []);
assert(e.artSubmitted && e.mainReadProduction); assert.equal(e.artRequests, 7); assert.equal(e.mainCalls, 10);
assert.equal(e.realProviderCalls, 0); assert.equal(e.paidSubmissions, 0);
assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.productionBudgetsChanged, false);
assert.deepEqual(e.productionSourceAtStart, e.productionSourceAtEnd);
assert(e.productionSourceAtStart.length >= 10);
for (const file of e.productionSourceAtStart) assert.equal(sha(await readFile(file.path)), file.sha256);
const bodies = (wires: any[]) => wires.map(w => {
  assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
  return JSON.parse(w.body);
});
const upstream = bodies(e.wires), gateway = bodies(e.gatewayWires);
const system = (body: any) => body.messages.filter((m: any) => m.role === 'system').map((m: any) => m.content).join('\n');
const artBodies = upstream.filter(body => system(body).includes('你是 LightMao 的独立子 Agent，用中文') &&
  JSON.stringify(body.messages.findLast((m: any) => m.role === 'user')?.content).includes('\\"id\\":\\"assets\\"'));
assert.equal(artBodies.length, 7);
for (const body of artBodies) assert(gateway.some(w => digest(w.messages) === digest(body.messages)));
const dir = resolve(after.path, '..'), db = new DatabaseSync(join(dir, 'local.sqlite'), { readOnly: true });
const cloud = new DatabaseSync(join(dir, 'server.sqlite'), { readOnly: true });
let native;
try {
  const checked = authenticate(db), task = rows(db, 'subagent-task').find(t => t.role.id === 'assets'); assert(task);
  const record = rows(db, 'subagent-asset-production').find(r => r.id === task.assetProduction.ref); assert(record);
  const { id, sha256, ...body } = record;
  assert.equal(sha256, digest(body)); assert.equal(id, digest(['subagent-asset-production', e.owner, sha256]));
  assert.equal(record.ownerId, e.owner); assert.equal(record.taskId, task.id);
  assert.equal(record.projectId, task.projectId); assert.equal(record.sessionId, task.sessionId);
  assert.equal(record.attemptId, task.runtimeAttempt.id); assert.equal(record.sourceSha256, task.branchSha256);
  assert.equal(record.contractSha256, task.sourceBinding.contractSha256);
  assert.equal(record.document.sha256, task.assetProduction.fileSha256);
  assert.equal(sha(e.productionText), record.document.sha256); assert.deepEqual(JSON.parse(e.productionText), record.report);
  assert.equal(record.report.scopeReview, 'pending'); assert.equal(record.report.status, 'needs_parent');
  assert.equal(record.report.grantsAcceptance, false); assert.equal(record.report.packs.length, 2);
  assert.equal(record.report.objective, task.objective); assert.equal(record.report.acceptance, task.acceptance);
  assert.deepEqual(record.report.goalBinding, task.goalBinding);
  assert(record.report.references.some((r: any) => r.id === e.reference.id && r.sha256 === e.reference.sha256));
  const submitted = checked.tool('art-explicit-production-report');
  assert.equal(submitted.detail.state, 'completed');
  assert.deepEqual(submitted.raw.result.details.assetProduction, task.assetProduction);
  assert.equal(record.report.mediaBatches.length, 1);
  assert.equal(record.report.slots.find((s: any) => s.slot === 'hero.motion').status, 'unknown');
  assert.equal(record.report.slots.find((s: any) => s.slot === 'combat.sound').candidateEvidence, 'audio-receipt-only');
  const branch = rows(db, 'project').find(p => p.id === task.id); assert(branch);
  assert.equal(sha(await readFile(join(branch.root, task.sourceBinding.contractPath))), record.contractSha256);
  for (const file of record.files) {
    const source = await readFile(join(branch.root, file.path));
    assert.equal(sha(source), file.sha256); assert.equal(source.length, file.bytes);
  }
  const base = rows(db, 'subagent-base').find(b => b.id === task.id).snapshot;
  assert.equal(digest(base.files), task.baseSha256);
  const files = new Map(base.files.map((f: any) => [f.path, f]));
  for (const file of record.files) files.set(file.path, file);
  assert.equal(digest([...files.values()].sort((a: any, b: any) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), task.branchSha256);
  assert(task.changes.length <= 16);
  for (const [index, pack] of record.report.packs.entries()) {
    const handed = checked.tool('art-real-handoff-' + index), pixels = checked.tool('art-real-pixels-' + index);
    assert.equal(handed.detail.state, 'completed'); assert.equal(pixels.detail.state, 'completed');
    assert.equal(JSON.parse(pixels.raw.result.content[0].text).qa.visibilityPassed, true);
    assert.equal(pack.toolDetailRef, handed.detail.id); assert.equal(pack.toolDetailSha256, handed.detail.sha256);
    assert.equal(pack.sha256, handed.raw.result.details.sha256);
    assert.equal(JSON.parse(handed.raw.result.content[0].text).readyToYield, false);
  }
  const audio = record.report.mediaBatches[0], material = audio.materials[0];
  assert.equal(audio.version, 'game-media-production-batch-v1'); assert.equal(audio.grantsAcceptance, false);
  assert.equal(material.kind, 'audio'); assert.equal(material.status, 'completed');
  assert.equal(material.verification, 'receipt-only'); assert.equal(material.assetId, e.audioPair.assetId);
  assert.equal(material.sha256, e.audioPair.sha256); assert(material.remaining.length);
  const query = checked.tool('art-original-audio-query'), receipt = JSON.parse(query.raw.result.content[0].text);
  assert.equal(query.detail.projectId, task.id); assert.equal(query.detail.sessionId, task.id);
  assert.equal(query.detail.runId, task.runtimeAttempt.id); assert.equal(query.raw.arguments.jobId, material.jobId);
  assert.equal(material.toolDetailRef, query.detail.id); assert.equal(material.toolDetailSha256, query.detail.sha256);
  assert.equal(receipt.jobId, material.jobId); assert.equal(receipt.asset.id, material.assetId);
  assert.equal(receipt.asset.sha256, material.sha256); assert.equal(receipt.source, material.source);
  const written = checked.tool('art-write-audio-batch');
  assert.equal(written.raw.arguments.path, audio.path); assert.equal(sha(written.raw.arguments.content), audio.sha256);
  assert.equal(sha(await readFile(join(branch.root, audio.path))), audio.sha256);
  const job = rows(cloud, 'generation').find(j => j.id === material.jobId); assert(job);
  assert.equal(job.ownerId, e.owner);
  assert.equal(job.kind, 'audio'); assert.equal(job.status, 'completed');
  assert.equal(job.projectId, task.projectId); assert.equal(job.sessionId, task.id);
  assert.equal(job.requestId.split(':')[0], task.runtimeAttempt.id);
  const asset = rows(cloud, 'asset').find(a => a.id === material.assetId); assert(asset);
  assert.equal(cloud.prepare("SELECT owner FROM records WHERE kind='asset' AND id=?").get(asset.id)?.owner, e.owner);
  assert.equal(asset.sha256, material.sha256); assert.equal(asset.mime, 'audio/wav');
  const bytes = await readFile(join(dir, 'objects', asset.object?.key ?? asset.id));
  assert.equal(sha(bytes), material.sha256); assert.equal(bytes.length, asset.size);
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  let offset: number | null = 0, reproduced = '';
  const pages = [];
  for (let turn = 7; offset !== null; turn++) {
    assert(turn <= 10);
    const read = checked.tool('main-read-production-page-' + turn);
    const page = JSON.parse(read.raw.result.content[0].text);
    assert.equal(page.offset, offset); assert.equal(page.file.afterSha256, record.document.sha256);
    const next = upstream.find(b => b.stream && b.messages.findLast((m: any) => m.role === 'tool')?.tool_call_id === read.detail.toolCallId);
    assert(next); assert(next.messages.findLast((m: any) => m.role === 'tool').content.includes(page.text));
    assert(gateway.some(w => digest(w.messages) === digest(next.messages)));
    assert(system(next).includes('"assetProductionObligations"')); assert(system(next).includes(material.jobId));
    reproduced += page.text; offset = page.nextOffset;
    pages.push({ offset: page.offset, nextOffset: offset, toolDetailRef: read.detail.id, toolDetailSha256: read.detail.sha256 });
  }
  assert.equal(reproduced, e.productionText); assert.equal(pages.length, 3);
  native = { path: after.path, sha256: after.sha256, verifiedEvents: checked.verifiedEvents,
    verifiedArchives: checked.verifiedArchives, artHttpRequests: artBodies.length,
    upstreamRequests: upstream.length, gatewayRequests: gateway.length,
    report: { ref: id, sha256, sourceSha256: task.branchSha256, fileSha256: record.document.sha256 },
    checkedVisualBatches: 2, receiptOnlyAudioBatches: 1, audioBytesSha256: material.sha256, pages,
  };
} finally { db.close(); cloud.close(); }
const boundaryInputs = await Promise.all([values.boundaries!, values.many!, values.lifecycle!].map(input));
for (const source of boundaryInputs) {
  assert.equal(source.data.realProviderCalls, 0); assert.equal(source.data.generationSubmissions, 0);
  assert.equal(source.data.perceptionSubmissions, 0); assert.equal(source.data.capsChanged, false);
  assert.equal(source.data.grantsAcceptance, false);
  for (const file of source.data.files) assert.equal(sha(await readFile(file.path)), file.sha256);
}
assert(boundaryInputs[0].data.checks.some((c: any) => c.name.startsWith('empty remaining and all declared')));
assert(boundaryInputs[1].data.checks.some((c: any) => c.name.startsWith('seventeen-file submission refused')));
assert(boundaryInputs[1].data.checks.at(-1).details.contextBytes <= 6000);
assert.equal(boundaryInputs[1].data.checks.at(-1).details.omittedMediaBatches, 14);
assert.equal(boundaryInputs[2].data.checks.length, 26);
const output = { kind: 'independent-media-production-batch-audit-v1', original, native,
  sources: e.productionSourceAtStart,
  relatedScopePolicy: { path: 'apps/agent/subagent-delivery-scope.ts',
    sha256: sha(await readFile('apps/agent/subagent-delivery-scope.ts')),
    interpretation: 'Static inspector, documentation reads and offline JS setup are known source tools; setup alone cannot authorize source-only settlement; media scopes remain excluded.' },
  boundaries: boundaryInputs.map(v => ({ path: v.path, sha256: v.sha256, checks: v.data.checks })),
  realProviderCalls: 0, generationSubmissions: 0, perceptionSubmissions: 0,
  capsChanged: false, grantsAcceptance: false,
  limitations: ['Authored local protocol inputs; no real-model game, visual identity, continuous motion, full audio or synchronization acceptance.'],
};
await writeFile(values.output!, JSON.stringify(output, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: values.output, sha256: sha(await readFile(values.output!)),
  verifiedEvents: native.verifiedEvents, boundaryChecks: boundaryInputs.map(v => v.data.checks.length),
  grantsAcceptance: false }));
