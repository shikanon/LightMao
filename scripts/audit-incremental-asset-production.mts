import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' }, output: { type: 'string' },
  boundaries: { type: 'string' },
} });
assert(values.before && values.after && values.output);
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => sha(JSON.stringify(value));
const system = (body: any) => body.messages.filter((m: any) => m.role === 'system')
  .map((m: any) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
const art = (body: any) => system(body).includes('你是 LightMao 的独立子 Agent，用中文') &&
  JSON.stringify(body.messages.findLast((m: any) => m.role === 'user')?.content).includes('\\"id\\":\\"assets\\"');
const rows = (db: DatabaseSync, kind: string): any[] =>
  (db.prepare('SELECT data FROM records WHERE kind=? ORDER BY rowid').all(kind) as { data: string }[])
    .map(row => JSON.parse(row.data));

function authenticate(db: DatabaseSync) {
  const payloads = new Map(rows(db, 'trace-payload').map(row => [row.id, row]));
  const events = rows(db, 'trace-event');
  let count = 0;
  for (const head of rows(db, 'trace-head')) {
    let previous = '';
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [index, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, index + 1); assert.equal(event.previousHash, previous);
      assert.equal(hash, digest(body)); previous = hash; count++;
      if (event.payloadRef) {
        const p = payloads.get(event.payloadRef); assert(p);
        assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
      }
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  const archived = new Map(rows(db, 'tool-payload').map(row => [row.id, row]));
  const details = rows(db, 'tool-detail');
  let verifiedArchives = 0;
  for (const detail of details) {
    const payload = archived.get(detail.id); assert(payload);
    assert.equal(sha(payload.text), detail.sha256);
    assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
    verifiedArchives++;
  }
  const tool = (callId: string) => {
    const detail = details.find(d => d.toolCallId === callId); assert(detail);
    return { detail, raw: JSON.parse(archived.get(detail.id).text) };
  };
  return { events, verifiedEvents: count, verifiedArchives, tool };
}

async function inspect(path: string, improved: boolean) {
  const bytes = await readFile(path), evidence = JSON.parse(bytes.toString());
  assert.equal(evidence.evidenceMode, 'incremental-art');
  assert.equal(evidence.realProviderCalls, 0); assert.equal(evidence.paidSubmissions, 0);
  assert.equal(evidence.evaluatedCaseWrites, 0); assert.equal(evidence.productionBudgetsChanged, false);
  assert.equal(evidence.grantsAcceptance, false);
  const dir = resolve(path, '..'), db = new DatabaseSync(join(dir, 'local.sqlite'), { readOnly: true });
  try {
    const checked = authenticate(db);
    const tasks = rows(db, 'subagent-task'), task = tasks.find(t => t.role.id === 'assets'); assert(task);
    const bodies: any[] = evidence.wires.map((wire: any) => {
      assert.equal(sha(wire.body), wire.sha256);
      assert.equal(Buffer.byteLength(wire.body), wire.bytes); return JSON.parse(wire.body);
    });
    const gateway: any[] = evidence.gatewayWires.map((wire: any) => {
      assert.equal(sha(wire.body), wire.sha256);
      assert.equal(Buffer.byteLength(wire.body), wire.bytes); return JSON.parse(wire.body);
    });
    const artBodies = bodies.filter(art);
    assert.equal(artBodies.length, improved ? 5 : 2);
    for (const body of artBodies)
      assert(gateway.some(wire => digest(wire.messages) === digest(body.messages)),
        'the same actual art context must exist at both HTTP layers');
    const firstPixels = checked.tool('art-real-pixels-0'), firstHandoff = checked.tool('art-real-handoff-0');
    assert.equal(firstPixels.detail.state, 'completed'); assert.equal(firstHandoff.detail.state, 'completed');
    const pixels = JSON.parse(firstPixels.raw.result.content[0].text);
    assert.equal(pixels.qa.visibilityPassed, true);
    const first = JSON.parse(firstHandoff.raw.result.content[0].text);
    assert.equal(first.assets, 1); assert.equal(first.readyToYield, !improved);
    assert.equal(first.grantsAcceptance, false);
    let production: any, pages: any[] = [];
    if (improved) {
      assert.deepEqual(evidence.errors, []); assert.equal(evidence.artSubmitted, true);
      assert.equal(evidence.mainReadProduction, true);
      assert.equal(task.assetHandoffProtocol, 'incremental-production-v1');
      const second = checked.tool('art-real-handoff-1');
      assert.equal(second.detail.state, 'completed');
      assert.equal(JSON.parse(second.raw.result.content[0].text).readyToYield, false);
      const submit = checked.tool('art-explicit-production-report');
      assert.equal(submit.detail.state, 'completed');
      assert.deepEqual(submit.raw.result.details.assetProduction, task.assetProduction);
      const record = rows(db, 'subagent-asset-production').find(row => row.id === task.assetProduction.ref);
      assert(record);
      const { id, sha256, ...body } = record;
      assert.equal(sha256, digest(body)); assert.equal(id, digest(['subagent-asset-production', record.ownerId, sha256]));
      assert.equal(record.taskId, task.id); assert.equal(record.attemptId, task.runtimeAttempt.id);
      assert.equal(record.contractSha256, task.sourceBinding.contractSha256);
      assert.equal(record.sourceSha256, task.branchSha256);
      assert.equal(record.document.sha256, task.assetProduction.fileSha256);
      assert.equal(sha(evidence.productionText), record.document.sha256);
      assert.deepEqual(JSON.parse(evidence.productionText), record.report);
      assert.equal(record.report.packs.length, 2);
      const unknown = record.report.slots.find((slot: any) => slot.slot === 'hero.motion');
      assert.equal(unknown.status, 'unknown'); assert.equal(unknown.requirement, 'optional');
      assert.equal(record.report.status, 'needs_parent'); assert.equal(record.report.scopeReview, 'pending');
      assert.equal(record.report.grantsAcceptance, false);
      assert.equal(record.report.origin, 'explicit_submission');
      assert.deepEqual(record.report.remaining, submit.raw.arguments.remaining);
      assert.equal(record.report.objective, task.objective);
      assert.equal(record.report.acceptance, task.acceptance);
      const branch = rows(db, 'project').find(project => project.id === task.id); assert(branch);
      for (const file of record.files) {
        const source = await readFile(join(branch.root, file.path));
        assert.equal(sha(source), file.sha256); assert.equal(source.length, file.bytes);
      }
      const base = rows(db, 'subagent-base').find(base => base.id === task.id).snapshot;
      const files = new Map(base.files.map((file: any) => [file.path, file]));
      for (const file of record.files) files.set(file.path, file);
      assert.equal(digest([...files.values()].sort((a: any, b: any) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), task.branchSha256);
      for (const [index, pack] of record.report.packs.entries()) {
        const original = checked.tool('art-real-handoff-' + index);
        assert.equal(pack.toolDetailRef, original.detail.id);
        assert.equal(pack.toolDetailSha256, original.detail.sha256);
        assert.equal(pack.sha256, original.raw.result.details.sha256);
        const manifest = await readFile(join(branch.root, pack.path));
        assert.equal(sha(manifest), pack.sha256);
        assert.equal(JSON.parse(manifest.toString()).assets[0].backend.assetId, evidence.artPairs[index].assetId);
      }
      let offset = 0, reproduced = '';
      for (const pageNumber of [7, 8, 9, 10]) {
        if (offset === null) break;
        const read = checked.tool('main-read-production-page-' + pageNumber);
        assert.equal(read.detail.state, 'completed');
        const page = JSON.parse(read.raw.result.content[0].text);
        assert.equal(page.offset, offset); assert.equal(page.file.afterSha256, record.document.sha256);
        const nextBody = bodies.find(body => body.stream &&
          body.messages.findLast((message: any) => message.role === 'tool')?.tool_call_id === read.detail.toolCallId);
        assert(nextBody);
        assert(nextBody.messages.findLast((message: any) => message.role === 'tool').content.includes(page.text));
        assert(gateway.some(wire => digest(wire.messages) === digest(nextBody.messages)));
        assert(system(nextBody).includes('"assetProductionObligations"'));
        assert(system(nextBody).includes('"hero.motion"'));
        reproduced += page.text; offset = page.nextOffset;
        pages.push({ ref: page.ref, offset: page.offset, nextOffset: page.nextOffset,
          toolDetailRef: read.detail.id, toolDetailSha256: read.detail.sha256,
          upstreamMessagesSha256: digest(nextBody.messages) });
      }
      assert.equal(offset, null); assert.equal(reproduced, evidence.productionText);
      production = { ref: id, sha256, path: record.document.path, fileSha256: record.document.sha256,
        sourceSha256: task.branchSha256, packs: record.report.packs.map((p: any) => ({ path: p.path, sha256: p.sha256 })),
        slots: record.report.slots, scopeReview: record.report.scopeReview, grantsAcceptance: false };
    } else {
      assert(evidence.errors.some((error: string) => error.includes('first checked PNG must not terminate')));
      assert.equal(task.assetHandoffProtocol, undefined); assert.equal(task.assetProduction, undefined);
      assert.equal(rows(db, 'subagent-asset-production').length, 0);
      assert(!checked.events.some(e => e.traceId === task.id && e.kind === 'tool.started' &&
        e.payloadRef && JSON.stringify(rows(db, 'trace-payload').find(p => p.id === e.payloadRef))
          .includes('art-real-handoff-1')));
    }
    return { path, sha256: sha(bytes), verifiedEvents: checked.verifiedEvents,
      verifiedArchives: checked.verifiedArchives, artHttpRequests: artBodies.length,
      upstreamRequests: bodies.length, gatewayRequests: gateway.length,
      firstHandoff: { path: first.path, sha256: first.sha256, readyToYield: first.readyToYield },
      production, pages, realProviderCalls: 0, paidSubmissions: 0, grantsAcceptance: false };
  } finally { db.close(); }
}

const before = await inspect(resolve(values.before!), false);
const after = await inspect(resolve(values.after!), true);
const priorPath = '/tmp/lm-parent-prompt-review-original-audit-20261114.json';
const priorBytes = await readFile(priorPath), prior = JSON.parse(priorBytes.toString());
assert.equal(sha(priorBytes), '3d7794bb00b1a939d303ae754875df2380446e6164d70d8013be1122c6556abb');
for (const file of prior.guarded) assert.equal(sha(await readFile(file.path)), file.sha256);
const originalDb = new DatabaseSync(join(prior.originalDirectory, 'agent/local.sqlite'), { readOnly: true });
let original;
try {
  const checked = authenticate(originalDb), task = rows(originalDb, 'subagent-task')
    .find(task => task.id === prior.artistTaskId); assert(task);
  assert.equal(checked.verifiedEvents, 2762);
  assert.equal(task.assetHandoffRequirement, undefined); assert.equal(task.assetHandoffProtocol, undefined);
  assert.equal(task.assetProduction, undefined);
  const allDetails = rows(originalDb, 'tool-detail').filter(d => d.sessionId === task.id);
  const handoff = allDetails.find(d => d.name === 'write_game_asset_handoff'); assert(handoff);
  const raw = JSON.parse(rows(originalDb, 'tool-payload').find(p => p.id === handoff.id).text);
  const result = JSON.parse(raw.result.content[0].text);
  assert.deepEqual(result, prior.finalHandoff);
  assert.equal(result.assets, 1); assert.equal(result.readyToYield, true);
  const project = rows(originalDb, 'project').find(p => p.id === task.projectId); assert(project);
  const contractBytes = await readFile(join(project.root, 'docs/game-contract.json'));
  assert.equal(sha(contractBytes), task.sourceBinding.contractSha256);
  const contract = JSON.parse(contractBytes.toString());
  original = { directory: prior.originalDirectory, taskId: task.id, taskStatus: task.status,
    responsibility: task.role.responsibility, objectiveSha256: sha(task.objective),
    contractSha256: sha(contractBytes), slots: contract.assets?.slots ?? contract.assetSlots,
    handoff: result, handoffToolDetailRef: handoff.id, handoffToolDetailSha256: handoff.sha256,
    verifiedEvents: checked.verifiedEvents, verifiedArchives: checked.verifiedArchives,
    actualMainImports: prior.mainImports, structuredProductionReceipt: false, guarded: prior.guarded };
} finally { originalDb.close(); }
const files = await Promise.all([
  'apps/agent/game-asset-production.ts', 'apps/agent/game-asset-handoff-tool.ts', 'apps/agent/server.ts',
  'apps/agent/collaboration.ts', 'apps/agent/collaboration-tools.ts', 'apps/agent/subagent-changes.ts',
  'apps/agent/game-collaboration-orchestrator.ts', 'packages/shared/collaboration.ts',
  'tests/game-contract-gate-agent.test.ts', 'tests/native-asset-production-fixture.ts',
].map(async path => ({ path, sha256: sha(await readFile(path)) })));
let boundaries;
if (values.boundaries) {
  const bytes = await readFile(values.boundaries), evidence = JSON.parse(bytes.toString());
  assert.equal(evidence.kind, 'authored-native-asset-production-boundaries-v1');
  assert.equal(evidence.checks.length, 26);
  assert.equal(evidence.realProviderCalls, 0); assert.equal(evidence.generationSubmissions, 0);
  assert.equal(evidence.perceptionSubmissions, 0); assert.equal(evidence.evaluatedCaseWrites, 0);
  assert.equal(evidence.capsChanged, false); assert.equal(evidence.grantsAcceptance, false);
  for (const file of evidence.files) {
    assert.equal(sha(await readFile(file.path)), file.sha256,
      'Boundary execution source differs from current file: ' + file.path);
    const shared = files.find(row => row.path === file.path);
    if (shared) assert.equal(shared.sha256, file.sha256);
  }
  boundaries = { path: resolve(values.boundaries), sha256: sha(bytes), checks: evidence.checks,
    files: evidence.files, coverage: 'authored-native-service-and-file-boundaries-only' };
}
await writeFile(resolve(values.output!), JSON.stringify({
  protocol: 'lightmao-incremental-asset-production-audit-v1', original, before, after, files, boundaries,
  realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false,
  limitations: ['Authored unbilled protocol inputs; no real-model production quality or full-game acceptance.',
    'The original early yield and missing structured duty handoff are proven; they are not the sole established cause of the whole-game failure.'],
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output!), sha256: sha(await readFile(values.output!)),
  beforeArtRequests: before.artHttpRequests, afterArtRequests: after.artHttpRequests,
  verifiedNativeEvents: before.verifiedEvents + after.verifiedEvents,
  originalEvents: original.verifiedEvents, realProviderCalls: 0, grantsAcceptance: false }));
