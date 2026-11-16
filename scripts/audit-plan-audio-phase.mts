// Independent raw audit: no production Store, scheduler, media mapper or verifier imports.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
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
  const b = await readFile(path), row = { path, sha256: sha(b), bytes: b.length };
  if (originals.has(path)) assert.deepEqual(originals.get(path), row);
  originals.set(path, row); return b;
}
const text = (result: any) => result.content.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n');
function pcm16(b: Buffer) {
  assert.equal(b.toString('ascii', 0, 4), 'RIFF'); assert.equal(b.toString('ascii', 8, 12), 'WAVE');
  let data: Buffer | undefined, rate = 0, channels = 0;
  for (let at = 12; at + 8 <= b.length;) {
    const size = b.readUInt32LE(at + 4), tag = b.toString('ascii', at, at + 4); assert(at + 8 + size <= b.length);
    if (tag === 'fmt ') {
      assert.equal(b.readUInt16LE(at + 8), 1); channels = b.readUInt16LE(at + 10);
      rate = b.readUInt32LE(at + 12); assert.equal(b.readUInt16LE(at + 22), 16);
    }
    if (tag === 'data') data = b.subarray(at + 8, at + 8 + size);
    at += 8 + size + (size % 2);
  }
  assert(data && rate && channels); return { data, rate, channels };
}
const results: any[] = [];
for (const input of inputs) {
  const e = JSON.parse((await pin(input)).toString());
  assert.equal(e.protocol, 'native-audio-phase-v1'); assert.equal(e.passed, true);
  assert.deepEqual(e.errors, []); assert.equal(e.fixtureAuthored, true);
  assert.equal(e.realProviderCalls, 0); assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const f of e.sourceAtEnd) assert.equal(sha(await pin(f.path)), f.sha256);
  for (const [name, expected] of [['agent/local.sqlite', e.records], ['api/server.sqlite', e.apiRecords]] as const) {
    const path = join(e.root, name), db = new DatabaseSync(path, { readOnly: true });
    try {
      for (const [kind, records] of Object.entries(expected)) {
        const rows = (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
          .all(kind, e.owner) as { data: string }[]).map(r => JSON.parse(r.data));
        assert.deepEqual(rows, records, kind);
      }
    } finally { db.close(); }
    await pin(path);
  }
  const value = (event: any) => {
    const p = e.records['trace-payload'].find((p: any) => p.id === event.payloadRef); assert(p);
    assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
    return JSON.parse(p.text);
  };
  let traceEvents = 0, decisions = 0;
  for (const head of e.records['trace-head']) {
    const events = e.records['trace-event'].filter((t: any) => t.traceId === head.id).sort((a: any, b: any) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, event] of events.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
      assert.equal(digest(body), hash); previous = hash; traceEvents++;
      if (!event.payloadRef) continue;
      const p = value(event);
      if (event.kind !== 'goal.action.arbitrated') continue;
      const { executesTool, grantsAcceptance, progressGranted, ...decision } = p;
      assert.equal(executesTool, false); assert.equal(grantsAcceptance, false); assert.equal(progressGranted, false);
      const { sha256: snapshotSha, ...snapshot } = decision.snapshot;
      assert.equal(digest(snapshot), snapshotSha);
      const { sha256: decisionSha, ...decisionBody } = decision; assert.equal(digest(decisionBody), decisionSha);
      const ordered = [...snapshot.candidates].sort((a: any, b: any) => b.priority - a.priority || a.key.localeCompare(b.key));
      const first = ordered.find((c: any) => !c.reasons.length);
      assert.deepEqual(decision.selected, first && { kind: first.kind, key: first.key });
      assert.deepEqual(decision.candidates, ordered.map((c: any) => ({
        ...c, status: c.reasons.length ? 'unavailable' : c === first ? 'selected' : 'deferred',
        reason: c.reasons.length ? c.reasons.join(',') : c === first ? 'highest-ready-priority'
          : `higher-priority:${first?.kind}:${first?.key}`,
      })));
      decisions++;
    }
    assert.equal(head.sequence, events.length); assert.equal(head.lastHash, previous);
  }
  const calls: any[] = [];
  for (const w of e.wires) {
    assert.equal(sha(w.body), w.sha256); assert.equal(sha(w.reply), w.replySha256); assert.equal(JSON.parse(w.body).stream, true);
    for (const line of w.reply.split('\n').filter((s: string) => s.startsWith('data: {')))
      for (const call of JSON.parse(line.slice(6)).choices[0].delta.tool_calls || [])
        calls.push({ id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments), wire: w });
  }
  const unmatched = [...e.gateway];
  const http = e.records['trace-event'].filter((t: any) => t.kind === 'model.http_request');
  assert.equal(http.length, e.gateway.length);
  for (const event of http) {
    const p = value(event); assert.equal(new URL(p.endpoint.origin).hostname, '127.0.0.1');
    const i = unmatched.findIndex(g => g.sha256 === p.requestBody.sha256); assert(i >= 0);
    const [g] = unmatched.splice(i, 1); assert.equal(sha(g.body), g.sha256); assert.equal(Buffer.byteLength(g.body), g.bytes);
  }
  assert.equal(unmatched.length, 0);
  const returned = new Map<string, any>();
  for (const d of e.records['tool-detail']) {
    const p = e.records['tool-payload'].find((p: any) => p.id === d.id); assert(p);
    assert.equal(sha(p.text), d.sha256); assert.equal(p.text.length, d.payloadChars);
    assert.equal(d.id, sha(`${e.project.id}\0${d.runId}\0${d.toolCallId}`));
    const raw = JSON.parse(p.text), call = calls.find(c => c.id === d.toolCallId); assert(call);
    assert.equal(d.name, call.name); assert.deepEqual(raw.arguments, call.args); assert.equal(raw.isError, d.isError);
    returned.set(call.id, raw);
    if (d.name !== 'update_plan' && d.name !== 'list_references') continue;
    const native = JSON.parse(text(raw.result));
    const later = e.wires.find((w: any) => JSON.parse(w.body).messages.some((m: any) => m.tool_call_id === call.id)); assert(later);
    const delivered = JSON.parse(later.body).messages.find((m: any) => m.tool_call_id === call.id).content;
    assert(delivered.includes(d.id), 'Main must receive the original tool archive address');
    if (d.isError) assert(delivered.includes(native.error));
    if (!native.statusReceiptRef) continue;
    const status = e.records['audio-coverage-status'].find((s: any) => s.id === native.statusReceiptRef); assert(status);
    const { id, ...body } = status; assert.equal(digest(body), id);
    const { statusReceiptRef, observedAt, ...page } = native; assert.deepEqual(page, status.page);
    assert.equal(observedAt, status.observedAt); assert.equal(status.scope.goalId, e.records['agent-goal'][0].id);
    assert(delivered.includes(statusReceiptRef));
  }
  const full = e.records['audio-fidelity-coverage']; assert.equal(full.length, 1);
  const aggregate = full[0], { id: aggregateId, ...aggregateBody } = aggregate;
  assert.equal(aggregateId, e.aggregateRef); assert.equal(digest(aggregateBody), aggregateId);
  assert.equal(aggregate.version, 'audio-fidelity-coverage-v3-frame-order'); assert.equal(aggregate.reviews.length, 2);
  const [goal] = e.records['agent-goal']; assert.equal(goal.status, 'active');
  assert.deepEqual(goal.runtime.verifiedEvidence, []);
  for (const run of e.runs.filter((r: any) => r.stage !== 'changed-source'))
    assert.deepEqual(run.goal.runtime.verifiedEvidence, e.globalEvidence);
  assert(e.runs.every((r: any) => r.goal.runtime.verifiedEvidence.every((v: any) => v.kind !== 'audio-assessment')));
  assert.equal(e.records['goal-completion-candidate'].length, 0); assert.equal(e.apiRecords.generation.length, 0);
  assert.equal(e.records.playtest.length, 1); assert.equal(e.records['playtest-audio-observation-intent'].length, 2);
  const play = e.records.playtest[0]; assert.equal(play.status, 'passed'); assert.equal(play.inputActions, 1);
  assert(play.assertions.every((a: any) => a.passed)); assert(play.audioCapture.samples[0].peak > 0);
  const completion = e.completed.steps[1].completion; assert(completion);
  const step = e.completed.steps[1];
  assert.equal(completion.definitionHash, digest({ id: step.id, action: step.action, target: step.target,
    dependsOn: step.dependsOn || [], expectedEvidence: step.expectedEvidence }));
  assert.deepEqual(e.completed.steps[1].expectedEvidence, [{ kind: 'audio-assessment' }]);
  assert.equal(completion.sourceVersion, e.sourceVersion); assert.equal(completion.evidence[0].ref, aggregateId);
  assert.equal(aggregate.sourceVersion, e.sourceVersion);
  assert.equal(completion.evidence[0].assessment.scope, 'whole-reference-audio');
  assert.equal(completion.evidence[0].assessment.wholeGameVerified, false);
  assert.equal(completion.evidence[0].assessment.referenceVersion, e.original.sha256);
  assert.deepEqual(e.saved.steps[0], e.completed.steps[0]); assert.equal(e.saved.steps[2].status, 'pending');
  assert.deepEqual(e.records['agent-plan'][0].steps[0], e.saved.steps[0]);
  assert.equal(e.records['agent-plan'][0].steps[1].completion, undefined);
  assert.equal(e.completed.steps[2].status, 'in_progress'); assert.deepEqual(e.completed.steps[2].dependsOn, ['audio']);
  const successful = calls.find(c => c.name === 'update_plan' && c.args.steps[1]?.status === 'completed' &&
    !c.args.steps[1].expectedEvidence[0].ref && returned.get(c.id)?.isError === false); assert(successful);
  const dependency = calls.find(c => c.name === 'read_file' && c.wire.stage === 'positive'); assert(dependency);
  assert.deepEqual(JSON.parse(text(returned.get(successful.id).result)), e.completed);
  assert(calls.indexOf(dependency) > calls.indexOf(successful)); assert.deepEqual(dependency.args, { path: 'next.txt' });
  assert(text(returned.get(dependency.id).result).includes('native dependent input'));
  const failures = calls.filter(c => c.name === 'update_plan' && returned.get(c.id).isError);
  assert.equal(failures.length, 4); assert.deepEqual(failures.map(c => c.wire.stage), ['unknown', 'unknown', 'changed-parent', 'changed-source']);
  for (const refusal of e.refusals) assert.equal(refusal.unchangedPlan.steps[1].completion, undefined);
  assert.equal(e.effects.filter((f: any) => f.method === 'POST').length, 2);
  assert(e.effects.filter((f: any) => f.stage !== 'positive').every((f: any) => f.method === 'GET'));
  assert(e.effects.some((f: any) => f.stage === 'unknown' && f.response?.includes('"status":"unknown"')));
  assert.equal(e.perceptions.length, 2);
  const capture = play.audioCapture.samples[0], captureFolder = join(e.root, 'agent/playtests', e.owner, play.id);
  const { manifestSha256: captureManifestSha, ...captureBody } = capture;
  assert.equal(digest(captureBody), captureManifestSha);
  assert.deepEqual(JSON.parse((await pin(join(captureFolder, capture.id + '.json'))).toString()), capture);
  const capturedBytes = await pin(join(captureFolder, capture.id + '.wav'));
  assert.equal(sha(capturedBytes), capture.sha256); assert.equal(capturedBytes.length, capture.bytes);
  assert.equal(sha(await pin(join(captureFolder, capture.id + '.webm'))), capture.webm.sha256);
  const actualPcm = pcm16(capturedBytes); assert.equal(actualPcm.rate, 24000); assert.equal(actualPcm.channels, 1);
  for (const p of e.perceptions) {
    assert.equal(sha(p.body), p.sha256); assert.equal(sha(p.reply), p.replySha256);
    const b = JSON.parse(p.body), content = b.messages[1].content;
    const protocol = JSON.parse(content[0].text).audioFidelityReview;
    assert.equal(protocol.version, 'game-audio-fidelity-v2-frame-order'); assert.equal(protocol.reference.clock.segmentCount, 1);
    assert.equal(content.filter((p: any) => p.type === 'input_audio').length, 2);
    const job = e.apiRecords['perception-job'].find((j: any) =>
      j.audioFidelityReview.contextSha256 === digest(protocol)); assert(job);
    const assessment = e.records['audio-assessment'].find((a: any) => a.jobId === job.id); assert(assessment);
    const review = aggregate.reviews.find((r: any) => r.jobId === job.id); assert(review);
    assert.deepEqual(assessment.context, protocol); assert.equal(assessment.inputSha256, job.inputSha256);
    assert.equal(review.inputSha256, job.inputSha256); assert.equal(review.outputSha256, job.outputSha256);
    assert.equal(review.contextSha256, digest(protocol)); assert.equal(job.status, 'completed');
    for (const [i, part] of content.filter((p: any) => p.type === 'input_audio').entries()) {
      const bytes = Buffer.from(part.input_audio.data, 'base64');
      assert.equal(sha(bytes), job.inputManifest[i].sha256); assert.equal(bytes.length, job.inputManifest[i].bytes);
      if (i === 0) {
        const window = protocol.actualWindow.window;
        assert(pcm16(bytes).data.equals(actualPcm.data.subarray(window.startSample * 2, window.endSample * 2)));
      }
    }
  }
  const folder = join(e.root, 'agent/reference-media', sha(e.owner), e.reference.id, 'audio-container-v2');
  const original = await pin(e.original.path); assert.equal(sha(original), e.original.sha256);
  assert(original.equals(await pin(join(folder, '../original'))));
  const receipt = JSON.parse((await pin(join(folder, 'receipt.json'))).toString());
  const { manifestSha256: receiptSha, ...receiptBody } = receipt; assert.equal(digest(receiptBody), receiptSha);
  assert.equal(receipt.timeline.sourceSha256, e.original.sha256);
  assert.equal(aggregate.timelineReceiptSha256, receiptSha); assert.equal(aggregate.timelineReceiptId, receipt.id);
  const frames = JSON.parse((await pin(join(folder, 'native-frames.json'))).toString());
  assert.equal(digest(frames.frames), receipt.timeline.decodedFramesSha256);
  assert.equal(sha(await pin(e.decoder.path)), receipt.timeline.decoderSha256);
  const decoded = spawnSync(e.decoder.path, ['-v', 'info', '-copyts', '-i', e.original.path,
    '-map', '0:a:0', '-vn', '-af', 'asettb=1/sr,ashowinfo', '-f', 'null', '-'], { timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(decoded.status, 0, decoded.stderr.toString());
  let total = 0;
  const nativeFrames = decoded.stderr.toString().split('\n').flatMap(line => {
    const m = /\bn:(\d+)\s+pts:(-?\d+)\s+pts_time:\S+.*?\brate:(\d+)\s+nb_samples:(\d+)/u.exec(line);
    if (!m || !line.includes('Parsed_ashowinfo_')) return [];
    assert.equal(+m[3], receipt.timeline.native.sampleRate);
    const r = { ptsSamples: +m[2], firstSample: total, frameCount: +m[4] }; total += +m[4]; return [r];
  });
  assert.deepEqual(nativeFrames, frames.frames); assert.equal(total, aggregate.nativeFrameOrderRequired.endSample);
  const nativeCoverage = e.selectedJobs.map((id: string, i: number) => {
    const selection = e.selections[i].native, review = aggregate.reviews.find((r: any) => r.jobId === id); assert(review);
    const span = { startSample: selection.firstSample,
      endSample: selection.firstSample + selection.endPtsSample - selection.startPtsSample };
    assert.deepEqual(review.nativeFrameOrderIntervals, [span]); return span;
  });
  assert.equal(nativeCoverage[0].startSample, 0); assert.equal(nativeCoverage[1].endSample, total);
  const pcm = await pin(join(folder, 'audio.wav')), raw = spawnSync(e.decoder.path, ['-v', 'error', '-copyts',
    '-i', e.original.path, '-map', '0:a:0', '-vn',
    '-af', 'asettb=1/sr,asetpts=N,aresample=24000:async=0,aformat=sample_fmts=s16:channel_layouts=mono', '-f', 's16le', '-'],
  { timeout: 30000, maxBuffer: 16 * 1024 * 1024 }); assert.equal(raw.status, 0);
  assert(pcm16(pcm).data.equals(raw.stdout)); assert.equal(raw.stdout.length / 2, aggregate.parentPcmRequired.endSample);
  for (const request of e.perceptions) {
    const content = JSON.parse(request.body).messages[1].content;
    const protocol = JSON.parse(content[0].text).audioFidelityReview;
    const review = aggregate.reviews.find((r: any) => r.contextSha256 === digest(protocol)); assert(review);
    assert.equal(review.parentPcmIntervals.length, 1);
    const interval = review.parentPcmIntervals[0];
    const submitted = Buffer.from(content.filter((p: any) => p.type === 'input_audio')[1].input_audio.data, 'base64');
    assert(pcm16(submitted).data.equals(raw.stdout.subarray(interval.startSample * 2, interval.endSample * 2)));
  }
  const files = await Promise.all(['README.md', 'index.html', 'next.txt'].map(async path => {
    const b = await pin(join(e.project.root, path)); return { path, bytes: b.length, sha256: sha(b) };
  }));
  assert.equal(digest(files), e.sourceVersion);
  const union = (spans: any[]) => {
    const sorted = spans.map(s => ({ ...s })).sort((a, b) => a.startSample - b.startSample), out: any[] = [];
    for (const span of sorted) {
      const last = out.at(-1);
      if (last && span.startSample <= last.endSample) last.endSample = Math.max(last.endSample, span.endSample); else out.push(span);
    }
    return out;
  };
  assert.deepEqual(union(aggregate.reviews.flatMap((r: any) => r.nativeFrameOrderIntervals)), [aggregate.nativeFrameOrderRequired]);
  assert.deepEqual(union(aggregate.reviews.flatMap((r: any) => r.parentPcmIntervals)), [aggregate.parentPcmRequired]);
  results.push({ runtime: e.runtime, evidence: input, evidenceSha256: sha(await pin(input)), requests: e.wires.length,
    gatewayRequests: e.gateway.length, traceEvents, decisions, twoClipRequests: 2,
    calibratedAudioPhases: 1, releasedReadonlyDependencies: 1, rejectedNewCompletions: 4,
    requiredNativeFrameOrderSamples: total, requiredParentPcmSamples: raw.stdout.length / 2,
    independentlyDecodedReference: true, semanticJudgment: 'explicit-free-fixture-only', fullGoalComplete: false });
}
assert.deepEqual(results.map(r => r.runtime).sort(), ['built', 'source']);
const auditor = fileURLToPath(import.meta.url); await pin(auditor);
for (const p of originals.values()) assert.equal(sha(await readFile(p.path)), p.sha256);
const report = { protocol: 'independent-native-audio-phase-audit-v1', auditedAt: new Date().toISOString(),
  auditor, auditorSha256: originals.get(auditor)!.sha256, imports: 'node-system-libraries-only',
  results, originals: [...originals.values()], grantsAcceptance: false, fullGoalComplete: false,
  interpretation: 'Original clip byte delivery, structural phase calibration and dependency scheduling with explicit free fixture judgments; no real model quality, continuous game audio, event identity, synchronization or game replication proof.' };
await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output, sha256: sha(await readFile(output)), originals: originals.size, results }));
