// Independent raw-evidence audit: system libraries only, no production
// scheduler, Store, formatter, media mapper or acceptance-verifier imports.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const [output, ...inputs] = process.argv.slice(2);
assert(output && inputs.length === 2, 'Usage: audit OUTPUT SOURCE_EVIDENCE BUILT_EVIDENCE');
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function pin(path: string) {
  const bytes = await readFile(path), record = { path, sha256: sha(bytes), bytes: bytes.length };
  if (originals.has(path)) assert.deepEqual(originals.get(path), record);
  originals.set(path, record); return bytes;
}
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n') : text(v.content);
function wav(bytes: Buffer) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  let rate = 0, channels = 0, data: Buffer | undefined;
  for (let at = 12; at + 8 <= bytes.length;) {
    const n = bytes.readUInt32LE(at + 4), id = bytes.toString('ascii', at, at + 4);
    assert(at + 8 + n <= bytes.length);
    if (id === 'fmt ') {
      assert.equal(bytes.readUInt16LE(at + 8), 1); channels = bytes.readUInt16LE(at + 10);
      rate = bytes.readUInt32LE(at + 12); assert.equal(bytes.readUInt16LE(at + 22), 16);
    }
    if (id === 'data') data = bytes.subarray(at + 8, at + 8 + n);
    at += 8 + n + (n % 2);
  }
  assert(data && rate && channels);
  return { rate, channels, data, samples: data.length / 2 / channels };
}
const results: any[] = [];
for (const input of inputs) {
  const e = JSON.parse((await pin(input)).toString());
  assert.equal(e.protocol, 'structured-audio-coverage-native-v1'); assert.equal(e.passed, true);
  assert.deepEqual(e.errors, []); assert.equal(e.realProviderCalls, 0); assert.equal(e.evaluatedCaseWrites, 0);
  assert.equal(e.fixtureAuthored, true); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd); assert.deepEqual(e.scheduledPlan, e.rejectedPlan);
  for (const file of e.sourceAtEnd) assert.equal(sha(await pin(file.path)), file.sha256);
  const localPath = join(e.root, 'agent/local.sqlite'), apiPath = join(e.root, 'api/server.sqlite');
  const local = new DatabaseSync(localPath, { readOnly: true }), api = new DatabaseSync(apiPath, { readOnly: true });
  const rows = (db: DatabaseSync, kind: string) => (db.prepare(
    'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid').all(kind, e.owner) as { data: string }[])
    .map(r => JSON.parse(r.data));
  try {
    for (const [kind, records] of Object.entries(e.records)) assert.deepEqual(rows(local, kind), records, kind);
    for (const kind of ['perception-job', 'generation']) assert.equal(rows(api, kind).length, 0);
    for (const kind of ['playtest', 'audio-assessment', 'audio-fidelity-coverage', 'goal-completion-candidate',
      'video-observation-intent', 'playtest-audio-observation-intent', 'subagent-task'])
      assert.equal(rows(local, kind).length, 0);
  } finally { local.close(); api.close(); }
  await pin(localPath); await pin(apiPath);
  const [goal] = e.records['agent-goal'], [plan] = e.records['agent-plan'];
  assert.equal(goal.status, 'active'); assert.deepEqual(goal.runtime.verifiedEvidence || [], e.previousEvidence);
  assert.equal(plan.steps[1].status, 'in_progress'); assert.equal(plan.steps[1].completion, undefined);
  assert.deepEqual(plan.steps[0], e.scheduledPlan.steps[0]);
  assert.equal(plan.steps[1].action, 'assess'); assert.equal(plan.steps[1].target.kind, 'audio');
  assert.deepEqual(plan.steps[1].target, e.step.target);
  assert.deepEqual(plan.steps[1].expectedEvidence, e.step.expectedEvidence);
  assert.notEqual(plan.steps[1].id, e.step.id); assert.notEqual(plan.steps[1].text, e.step.text);
  const projectFiles = await readdir(e.project.root); assert.deepEqual(projectFiles.sort(), ['README.md', 'index.html']);
  const files = await Promise.all(projectFiles.sort().map(async path => {
    const raw = await pin(join(e.project.root, path)); return { path, bytes: raw.length, sha256: sha(raw) };
  }));
  // Snapshot serializes these three fields in this order.
  const sourceVersion = digest(files.map(f => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 })));
  assert.equal(sourceVersion, e.step.target.sourceVersion);
  const reference = e.records['reference-media'][0], receipt = e.records['reference-audio-timeline'][0];
  assert.equal(reference.id, e.referenceId); assert.equal(reference.sha256, e.original.sha256);
  const folder = join(e.root, 'agent/reference-media', sha(e.owner), reference.id);
  const original = await pin(e.original.path); assert.equal(sha(original), e.original.sha256);
  assert(original.equals(await pin(join(folder, 'original'))));
  const { manifestSha256, ...receiptBody } = receipt;
  assert.equal(digest(receiptBody), manifestSha256);
  assert.deepEqual(JSON.parse((await pin(join(folder, 'audio-container-v2/receipt.json'))).toString()), receipt);
  const timeline = receipt.timeline;
  assert.equal(timeline.sourceSha256, reference.sha256);
  assert.equal(sha(await pin(e.decoder.path)), timeline.decoderSha256);
  const frameEvidence = JSON.parse((await pin(join(folder, 'audio-container-v2/native-frames.json'))).toString());
  assert.equal(digest(frameEvidence.frames), timeline.decodedFramesSha256);
  assert.equal(digest(frameEvidence.intervals), timeline.intervalsSha256);
  const decoded = spawnSync(e.decoder.path, ['-v', 'info', '-copyts', '-i', e.original.path, '-map', '0:a:0',
    '-vn', '-af', 'asettb=1/sr,ashowinfo', '-f', 'null', '-'], { timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(decoded.status, 0, decoded.stderr.toString());
  const frames: any[] = []; let firstSample = 0;
  for (const line of decoded.stderr.toString().split('\n')) {
    if (!line.includes('Parsed_ashowinfo_')) continue;
    const m = /\bn:(\d+)\s+pts:(-?\d+)\s+pts_time:\S+.*?\brate:(\d+)\s+nb_samples:(\d+)/u.exec(line);
    if (!m) continue;
    assert.equal(Number(m[1]), frames.length); assert.equal(Number(m[3]), timeline.native.sampleRate);
    const frameCount = Number(m[4]); frames.push({ ptsSamples: Number(m[2]), firstSample, frameCount });
    firstSample += frameCount;
  }
  assert.deepEqual(frames, frameEvidence.frames); assert.equal(firstSample, timeline.native.frameCount);
  const sealed = await pin(join(folder, 'audio-container-v2/audio.wav')), pcm = wav(sealed);
  assert.equal(sha(sealed), timeline.pcmSha256); assert.equal(pcm.rate, 24000); assert.equal(pcm.channels, 1);
  assert.equal(pcm.samples, timeline.frameCount);
  const independent = spawnSync(e.decoder.path, ['-v', 'error', '-copyts', '-i', e.original.path, '-map', '0:a:0', '-vn',
    '-af', 'asettb=1/sr,asetpts=N,aresample=24000:async=0,aformat=sample_fmts=s16:channel_layouts=mono',
    '-f', 's16le', 'pipe:1'], { timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(independent.status, 0, independent.stderr.toString()); assert(independent.stdout.equals(pcm.data));
  const payloads = new Map<string, any>(e.records['trace-payload'].map((p: any) => [p.id, p]));
  let eventCount = 0, selected = 0, decisions = 0;
  const value = (event: any) => {
    const p = payloads.get(event.payloadRef); assert(p); assert.equal(sha(p.text), p.sha256);
    assert.equal(p.sha256, event.payloadSha256); return JSON.parse(p.text);
  };
  const claim = e.records['goal-execution-focus'][0]; assert(claim?.audioCoverageRead); assert.equal(claim.dispatched, true);
  assert.equal(e.records['goal-execution-focus'].length, 1);
  for (const head of e.records['trace-head']) {
    const events = e.records['trace-event'].filter((t: any) => t.traceId === head.id)
      .sort((a: any, b: any) => a.sequence - b.sequence);
    let previous = '';
    for (const [index, event] of events.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, index + 1); assert.equal(event.previousHash, previous);
      assert.equal(digest(body), hash); previous = hash; eventCount++;
      if (!event.payloadRef) continue;
      const p = value(event);
      if (event.kind !== 'goal.action.arbitrated') continue;
      const { executesTool, grantsAcceptance, progressGranted, ...decision } = p;
      assert.equal(executesTool, false); assert.equal(grantsAcceptance, false); assert.equal(progressGranted, false);
      const { sha256: snapshotSha, ...snapshot } = decision.snapshot;
      assert.equal(digest(snapshot), snapshotSha);
      const { sha256: decisionSha, ...decisionBody } = decision; assert.equal(digest(decisionBody), decisionSha);
      const ordered = [...snapshot.candidates].sort((a: any, b: any) => b.priority - a.priority || a.key.localeCompare(b.key));
      const first = ordered.find((c: any) => c.reasons.length === 0);
      assert.deepEqual(decision.selected, first && { kind: first.kind, key: first.key });
      assert.deepEqual(decision.candidates, ordered.map((c: any) => ({
        ...c, status: c.reasons.length ? 'unavailable' : c === first ? 'selected' : 'deferred',
        reason: c.reasons.length ? c.reasons.join(',') : c === first ? 'highest-ready-priority'
          : `higher-priority:${first?.kind}:${first?.key}`,
      })));
      if (decision.selected?.key === claim.id) selected++;
      decisions++;
    }
    assert.equal(head.sequence, events.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(selected, 1); assert.equal(decisions, 7);
  const calls: any[] = [];
  for (const w of e.wires) {
    assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
    assert.equal(sha(w.reply.body), w.reply.sha256); assert.equal(Buffer.byteLength(w.reply.body), w.reply.bytes);
    assert.equal(JSON.parse(w.body).stream, true);
    for (const line of w.reply.body.split('\n').filter((s: string) => s.startsWith('data: {'))) {
      const p = JSON.parse(line.slice(6));
      for (const call of p.choices[0].delta.tool_calls || [])
        calls.push({ id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments), wire: w });
    }
  }
  const http = e.records['trace-event'].filter((t: any) => t.kind === 'model.http_request');
  assert.equal(http.length, e.gateway.length);
  const unmatched = [...e.gateway];
  for (const event of http) {
    const p = value(event); assert.equal(new URL(p.endpoint.origin).hostname, '127.0.0.1');
    const i = unmatched.findIndex(g => g.sha256 === p.requestBody.sha256); assert(i >= 0);
    const [g] = unmatched.splice(i, 1); assert.equal(sha(g.body), g.sha256); assert.equal(Buffer.byteLength(g.body), g.bytes);
  }
  assert.equal(unmatched.length, 0);
  const toolPayloads = new Map<string, any>(e.records['tool-payload'].map((p: any) => [p.id, p]));
  const nativePages: any[] = [], failures: any[] = [];
  for (const d of e.records['tool-detail']) {
    const p = toolPayloads.get(d.id)!; assert(p);
    assert.equal(p.text.length, d.payloadChars); assert.equal(sha(p.text), d.sha256);
    assert.equal(d.id, sha(`${e.project.id}\0${d.runId}\0${d.toolCallId}`));
    const original = JSON.parse(p.text), call = calls.find(c => c.id === d.toolCallId); assert(call);
    assert.equal(call.name, d.name); assert.deepEqual(call.args, original.arguments);
    assert.equal(original.isError, d.isError);
    const returned = JSON.parse(text(original.result));
    if (d.isError) { assert.equal(d.name, 'update_plan'); assert(returned.error); failures.push(returned); }
    if (d.name !== 'list_references') continue;
    nativePages.push(returned);
    const status = e.records['audio-coverage-status'].find((s: any) => s.id === returned.statusReceiptRef); assert(status);
    const { id, ...body } = status; assert.equal(digest(body), id);
    const { statusReceiptRef, observedAt, ...page } = returned;
    assert.deepEqual(page, status.page); assert.equal(observedAt, status.observedAt);
    assert.equal(status.scope.projectSourceVersion, sourceVersion); assert.equal(status.scope.goalId, goal.id);
    assert.equal(page.referenceVersion, reference.sha256); assert.equal(page.timelineReceiptId, receipt.id);
    assert.equal(page.timelineReceiptSha256, receipt.manifestSha256);
    assert.equal(page.completeRecordedAudio, false); assert.equal(page.audioAssessmentRef, undefined);
    assert.equal(page.totalReviews, 0); assert.equal(page.wholeGameAcceptance, false);
    assert.deepEqual(page.missingIntervals, page.requiredIntervals);
    assert.deepEqual(page.frameOrderCoverage.native.missingIntervals, [{ startSample: 0, endSample: firstSample }]);
    assert.deepEqual(page.frameOrderCoverage.parentPcm.missingIntervals, [{ startSample: 0, endSample: pcm.samples }]);
    const later = e.wires.find((w: any) => JSON.parse(w.body).messages.some((m: any) =>
      m.role === 'tool' && m.tool_call_id === call.id)); assert(later, 'Original page must reach Main');
    const delivered = JSON.parse(JSON.parse(later.body).messages.find((m: any) => m.tool_call_id === call.id).content.split('\n')[1]);
    assert.equal(delivered.statusReceiptRef, statusReceiptRef);
    assert.deepEqual(delivered.missingIntervals, page.missingIntervals);
    assert.equal(delivered.totalMissingIntervals, page.totalMissingIntervals);
    assert.equal(delivered.frameOrderCoverage.native.totalMissingIntervals, page.frameOrderCoverage.native.totalMissingIntervals);
    assert.equal(delivered.frameOrderCoverage.parentPcm.totalMissingIntervals, page.frameOrderCoverage.parentPcm.totalMissingIntervals);
    assert.equal(delivered.completeRecordedAudio, false); assert.equal(delivered.continuousAudiovisualFidelity, false);
  }
  assert.equal(nativePages.length, 2); assert.equal(failures.length, 1);
  const focus = e.consumed.find((c: any) => c.focus).focus;
  assert.equal(focus.key, claim.id); assert.deepEqual(focus.audioCoverageRead, claim.audioCoverageRead);
  const focused = calls.find(c => JSON.parse(c.wire.body).tools.length === 1 && c.name === 'list_references'); assert(focused);
  const declared = JSON.parse(focused.wire.body), params = declared.tools[0].function.parameters;
  assert.deepEqual(declared.tool_choice, { type: 'function', function: { name: 'list_references' } });
  for (const [key, v] of Object.entries(focused.args)) assert.deepEqual(params.properties[key].enum, [v]);
  assert.deepEqual(params.required, Object.keys(focused.args)); assert.equal(params.additionalProperties, false);
  assert.equal(e.effects.filter((f: any) => f.method !== 'GET').length, 0);
  results.push({ runtime: e.runtime, evidencePath: input, evidenceSha256: sha(await pin(input)), requests: e.wires.length,
    gatewayAttempts: e.gateway.length, traceEvents: eventCount, decisions, chosenAudioReads: selected,
    nativeStatusPages: nativePages.length, rejectedPhaseCompletions: failures.length,
    requiredSamples: pcm.samples, requiredNativeFrameOrderSamples: firstSample,
    originalPcmIndependentlyDecoded: true, realProviderCalls: 0, fullGoalComplete: false });
}
assert.deepEqual(results.map(r => r.runtime).sort(), ['built', 'source']);
const auditorPath = fileURLToPath(import.meta.url); await pin(auditorPath);
for (const original of [...originals.values()]) assert.equal(sha(await readFile(original.path)), original.sha256);
const report = { protocol: 'independent-structured-audio-coverage-audit-v1', auditedAt: new Date().toISOString(),
  imports: 'node-system-libraries-only', auditorPath, auditorSha256: originals.get(auditorPath)!.sha256,
  results, originals: [...originals.values()], interpretation: 'Free original-page scheduling and phase-refusal evidence only; no real-model semantic judgment, complete track review, continuous audiovisual fidelity or whole-game acceptance.',
  grantsAcceptance: false, progressGranted: false, fullGoalComplete: false };
await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output, sha256: sha(await readFile(output)), originals: originals.size, results }));
