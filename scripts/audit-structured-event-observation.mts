// Independent original-evidence audit. No production formatter, mapper,
// scheduler, Store or verifier imports; only system libraries.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const [output, ...inputs] = process.argv.slice(2);
assert(output && inputs.length === 2, 'Usage: audit OUTPUT SOURCE_EVIDENCE BUILT_EVIDENCE');
const results: unknown[] = [];
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function pin(path: string) {
  const raw = await readFile(path), entry = { path, sha256: sha(raw), bytes: raw.length };
  const old = originals.get(path); if (old) assert.deepEqual(old, entry);
  originals.set(path, entry); return raw;
}
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n')
  : text(v.content);
for (const path of inputs) {
  const raw = await pin(path), e = JSON.parse(raw.toString());
  assert.equal(e.protocol, 'structured-event-observation-main-native-v1');
  assert.equal(e.structured, true); assert.equal(e.passed, true); assert.deepEqual(e.errors, []);
  assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd); assert.deepEqual(e.savedBefore, e.savedAfter);
  assert.deepEqual(e.readExecutions, []); assert.equal(e.perceptions.length, 2);
  for (const file of [...e.sourceAtEnd, ...e.savedBefore.files])
    assert.equal(sha(await pin(file.path)), file.sha256, file.path);
  const dbPath = join(e.root, 'agent', 'local.sqlite');
  // Original native fixtures use the main Store filename. Resolve it from the
  // recorded root rather than copying JSON claims into a new database.
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    for (const [kind, values] of Object.entries(e.records) as [string, any[]][]) {
      const current = (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY id')
        .all(kind, e.owner) as { data: string }[]).map(r => JSON.parse(r.data));
      assert.deepEqual(current, [...values].sort((a, b) => a.id.localeCompare(b.id)), kind);
    }
  } finally { db.close(); }
  await pin(dbPath);
  const apiPath = join(e.root, 'api', 'server.sqlite'), api = new DatabaseSync(apiPath, { readOnly: true });
  const jobs: any[] = [];
  try {
    for (const id of [e.selection.video.jobId, e.selection.audio.jobId]) {
      const row = api.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
        .get('perception-job', id, e.owner) as { data: string } | undefined;
      assert(row); jobs.push(JSON.parse(row.data));
    }
  } finally { api.close(); }
  await pin(apiPath);
  const payloads = new Map<string, any>(e.records['trace-payload'].map((p: any) => [p.id, p]));
  let eventCount = 0, decisions = 0, selected = 0;
  for (const head of e.records['trace-head']) {
    let previous = '';
    const events = e.records['trace-event'].filter((t: any) => t.traceId === head.id)
      .sort((a: any, b: any) => a.sequence - b.sequence);
    for (const [index, event] of events.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, index + 1); assert.equal(event.previousHash, previous);
      assert.equal(digest(body), hash); previous = hash; eventCount++;
      if (!event.payloadRef) continue;
      const p = payloads.get(event.payloadRef)!; assert(p);
      assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
      const value = JSON.parse(p.text);
      if (event.kind !== 'goal.action.arbitrated') continue;
      const { executesTool, grantsAcceptance, progressGranted, ...decision } = value;
      assert.equal(executesTool, false); assert.equal(grantsAcceptance, false); assert.equal(progressGranted, false);
      const { sha256: snapshotSha, ...snapshot } = decision.snapshot;
      assert.equal(digest(snapshot), snapshotSha);
      const { sha256: decisionSha, ...decisionBody } = decision;
      assert.equal(digest(decisionBody), decisionSha);
      const ordered = [...snapshot.candidates].sort((a: any, b: any) => b.priority - a.priority || a.key.localeCompare(b.key));
      const first = ordered.find((c: any) => c.reasons.length === 0);
      assert.deepEqual(decision.selected, first && { kind: first.kind, key: first.key });
      assert.deepEqual(decision.candidates, ordered.map((c: any) => ({
        ...c, status: c.reasons.length ? 'unavailable' : c === first ? 'selected' : 'deferred',
        reason: c.reasons.length ? c.reasons.join(',') : c === first ? 'highest-ready-priority'
          : `higher-priority:${first?.kind}:${first?.key}`,
      })));
      if (decision.selected?.key === e.eventFocus.key) selected++;
      decisions++;
    }
    assert.equal(head.sequence, events.length); assert.equal(head.lastHash, previous);
  }
  assert(decisions > 0 && selected === 1);
  const http = e.records['trace-event'].filter((t: any) => t.kind === 'model.http_request');
  assert.equal(http.length, e.gatewayWires.length);
  const requestCounts = new Map<string, number>();
  for (const t of http) {
    const p = JSON.parse(payloads.get(t.payloadRef).text);
    assert.equal(new URL(p.endpoint.origin).hostname, '127.0.0.1');
    requestCounts.set(p.requestBody.sha256, (requestCounts.get(p.requestBody.sha256) || 0) + 1);
  }
  for (const w of e.gatewayWires) {
    assert.equal(Buffer.byteLength(w.body), w.bytes);
    const count = requestCounts.get(w.sha256) || 0; assert(count > 0);
    requestCounts.set(w.sha256, count - 1);
  }
  assert([...requestCounts.values()].every(count => count === 0));
  const calls: any[] = [];
  for (const wire of e.wires) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply.body), wire.reply.sha256);
    for (const line of wire.reply.body.split('\n').filter((s: string) => s.startsWith('data: {'))) {
      const response = JSON.parse(line.slice(6));
      for (const call of response.choices[0].delta.tool_calls || [])
        calls.push({ id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments), wire });
    }
  }
  for (const wire of [...e.perceptions, ...e.gatewayWires]) {
    assert.equal(sha(wire.body), wire.sha256);
    if (wire.reply) assert.equal(sha(wire.reply.body), wire.reply.sha256);
  }
  const packet = e.packet, { inventorySha256, ...packetBody } = packet;
  assert.equal(digest(packetBody), inventorySha256);
  assert.equal(packet.acceptance, false); assert.equal(packet.eventIdentity, 'unknown');
  assert.equal(packet.onsetAccuracy, 'unknown'); assert.equal(packet.clockAlignment, 'unverified');
  assert.equal(packet.semanticSynchronization, 'unverified');
  for (const kind of ['actualVideo', 'referenceVideo', 'actualAudio', 'referenceAudio']) {
    const binding = packet.observations[kind], pages = packet.mappingPages[kind];
    const job = jobs.find(j => j.id === binding.jobId)!; assert(job);
    assert.equal(job.status, 'completed'); assert.equal(job.projectId, e.project.id);
    assert.equal(job.sessionId, e.session.id); assert.equal(job.sourceVersion, packet.parent.sourceSha256);
    assert.equal(job.referenceVersion, packet.reference.sourceSha256);
    assert.equal(job.inputSha256, binding.inputSha256); assert.equal(job.outputSha256, binding.outputSha256);
    assert.deepEqual(job.result.observations[binding.observationIndex], binding.observation);
    assert.equal(binding.mappingPagesSha256, digest(pages)); assert.equal(binding.status, 'mapped');
    assert.equal(binding.observationSha256, digest(binding.observation));
    assert.equal(binding.rowCount, pages.flatMap((p: any) => p.rows).length);
    assert.deepEqual(binding.unknowns, pages[0].unknowns);
    assert.deepEqual(binding.normalizationNotes, pages[0].normalizationNotes);
    let offset = 0;
    for (const p of pages) {
      assert.equal(p.offset, offset);
      for (const row of p.rows) assert.equal(row.index, offset++);
      assert.equal(p.nextOffset, offset < p.total ? offset : null);
    }
    assert.equal(offset, binding.rowCount);
  }
  const claims = e.records['goal-execution-focus'].filter((c: any) => c.id === e.eventFocus.key);
  assert.equal(claims.length, 1); assert(claims[0].dispatched);
  assert.deepEqual(claims[0].eventRead, e.eventFocus.eventRead);
  const readCalls = calls.filter(c => c.name === 'inspect_playtest_capture' && c.args.eventEvidence);
  assert.equal(readCalls.length, 2); assert.deepEqual(readCalls[0].args, readCalls[1].args);
  const focusedWire = JSON.parse(readCalls[1].wire.body);
  assert.equal(focusedWire.tools.length, 1);
  assert.deepEqual(focusedWire.tool_choice, { type: 'function', function: { name: 'inspect_playtest_capture' } });
  assert.equal(focusedWire.tools[0].function.parameters.properties.eventEvidence.type, 'object');
  assert.deepEqual(focusedWire.tools[0].function.parameters.properties.eventEvidence.enum, [e.selection]);
  const missingWire = e.wires.find((w: any) => w.sha256 === e.missingPages.requestSha256); assert(missingWire);
  const missingTools = JSON.parse(missingWire.body).tools.map((t: any) => t.function.name);
  assert.deepEqual(missingTools, e.missingPages.declaredTools);
  assert(!missingTools.includes('update_plan')); assert.equal(e.missingPages.declarationUnavailable, true);
  const before = e.observationPlan.steps.find((s: any) => s.id === 'event');
  const after = e.observationReceipt.steps.find((s: any) => s.id === 'event');
  const definition = (s: any) => ({ id: s.id, action: s.action, target: s.target,
    dependsOn: s.dependsOn || [], expectedEvidence: s.expectedEvidence });
  assert.notEqual(before.text, after.text); assert.deepEqual(definition(before), definition(after));
  assert.equal(after.completion.definitionHash, digest(definition(after)));
  const evidence = after.completion.evidence[0], receipt = evidence.eventObservation;
  assert.equal(evidence.kind, 'event-observation'); assert.equal(evidence.ref, inventorySha256);
  const { receiptSha256, ...receiptBody } = receipt;
  assert.equal(receiptSha256, digest(receiptBody)); assert.equal(receipt.acceptance, false);
  assert.equal(receipt.progressGranted, false); assert.equal(receipt.wholeGameVerified, false);
  assert.equal(receipt.sourceVersion, packet.parent.sourceSha256);
  assert.equal(receipt.packet.inventorySha256, inventorySha256);
  const original = e.records['tool-detail'].find((d: any) => d.id === receipt.archiveRef); assert(original);
  const originalPayload = e.records['tool-payload'].find((p: any) => p.id === original.id)!;
  assert.equal(sha(originalPayload.text), original.sha256);
  const full = text(JSON.parse(originalPayload.text).result);
  assert.deepEqual(JSON.parse(full), packet); assert.equal(sha(full), receipt.resultSha256);
  assert.equal(full.length, receipt.deliveredChars);
  const resultReadArgs = { playtestId: packet.parent.playtestId, captureKind: 'audiovisual',
    videoClipId: packet.parent.videoClipId, eventEvidence: e.selection };
  assert.deepEqual(JSON.parse(originalPayload.text).arguments, resultReadArgs);
  assert.equal(original.name, 'inspect_playtest_capture');
  const ranges: [number, number][] = [];
  for (const call of calls.filter(c => c.name === 'read_tool_result' && c.args.ref === receipt.archiveRef)) {
    const d = e.records['tool-detail'].find((d: any) => d.toolCallId === call.id)!; assert(d);
    const payload = e.records['tool-payload'].find((p: any) => p.id === d.id)!;
    assert.equal(sha(payload.text), d.sha256);
    const a = JSON.parse(payload.text); assert.deepEqual(a.arguments, call.args);
    const delivered = text(a.result), match = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(delivered); assert(match);
    const header = JSON.parse(match[0]), fragment = delivered.slice(match.index + match[0].length + 1);
    assert.equal(header.ref, receipt.archiveRef); assert.equal(header.textSha256, sha(full));
    const inspection = a.result.details.inspection;
    assert.equal(inspection.origin, 'tool-archive'); assert.equal(inspection.archiveRef, receipt.archiveRef);
    assert.equal(inspection.path, `archive/${receipt.archiveRef}/result`);
    assert.equal(inspection.fileSha256, sha(full)); assert.equal(inspection.offset, header.offset);
    assert.equal(inspection.end, header.offset + fragment.length); assert.equal(inspection.totalChars, full.length);
    assert.equal(a.isError, false); assert.equal(d.isError, false); assert.equal(d.state, 'completed');
    assert(Date.parse(d.at) >= Date.parse(original.at));
    assert.equal(fragment, full.slice(header.offset, header.offset + fragment.length));
    assert.equal(fragment.length, (header.nextOffset ?? header.totalChars) - header.offset);
    ranges.push([header.offset, header.offset + fragment.length]);
  }
  let delivered = 0;
  for (const [a, b] of ranges.sort((a, b) => a[0] - b[0])) { assert(a <= delivered); delivered = Math.max(delivered, b); }
  assert.equal(delivered, full.length); assert(e.missingPages);
  assert.equal(e.records['agent-goal'][0].status, 'active');
  assert(e.records['agent-goal'][0].runtime.verifiedEvidence.every((v: any) =>
    v.kind === 'playtest' && v.ref === e.played.id && v.sha256 === e.played.sourceSha256));
  assert(e.boundaries.every((b: any) => b.effects.every((f: any) => f.method === 'GET')));
  assert.deepEqual(e.effects.slice(e.readOffset, e.effects.length - e.boundaries.flatMap((b: any) => b.effects).length)
    .filter((f: any) => f.url.startsWith('/api/perception/')),
    [e.videoJob.id, e.audioJob.id, e.videoJob.id, e.audioJob.id, e.audioJob.id, e.videoJob.id, e.videoJob.id, e.audioJob.id]
      .map(id => ({ method: 'GET', url: '/api/perception/' + id })));
  results.push({ path, runtime: e.runtime, sha256: sha(raw), requests: e.wires.length,
    gatewayRequests: e.gatewayWires.length, traceEvents: eventCount, decisions, selectedEventCandidates: selected,
    originalJobs: 2, readCalls: readCalls.length, deliveredChars: full.length, receiptSha256 });
}
const report = { protocol: 'structured-event-observation-original-audit-v1', at: new Date().toISOString(),
  auditor: { path: fileURLToPath(import.meta.url), sha256: sha(await readFile(fileURLToPath(import.meta.url))) },
  passed: true, results, originals: [...originals.values()], productionImports: false,
  scope: 'Original-page delivery and host scheduling only; no semantic correspondence, onset, sync or whole-game acceptance',
  realModelAutonomy: 'unverified', fullGoalComplete: false };
await writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ output, passed: true, originals: originals.size, results }));
