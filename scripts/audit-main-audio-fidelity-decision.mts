import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

// Independent original-evidence audit. No production Store, context builder,
// acoustic reviewer, credential, model call or acceptance verifier is used.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' }, decoder: { type: 'string' }, output: { type: 'string' },
} });
assert(values.before && values.after && values.decoder && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, string>();
async function original(path: string) {
  path = resolve(path); const bytes = await readFile(path), hash = sha(bytes);
  if (originals.has(path)) assert.equal(hash, originals.get(path)); else originals.set(path, hash);
  return bytes;
}
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
function rows(db: DatabaseSync, kind: string, owner: string): any[] {
  return db.prepare('SELECT id,data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
    .all(kind, owner).map(r => { const v = JSON.parse(String(r.data)); assert.equal(v.id, r.id); return v; });
}
function authenticate(db: DatabaseSync, owner: string) {
  const events = rows(db, 'trace-event', owner), heads = rows(db, 'trace-head', owner);
  const payloads = new Map(rows(db, 'trace-payload', owner).map(v => [v.id, v]));
  let count = 0;
  for (const head of heads) {
    let previous = '';
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [i, e] of chain.entries()) {
      const { hash, ...body } = e;
      assert.equal(e.sequence, i + 1); assert.equal(e.previousHash, previous);
      assert.equal(hash, digest(body)); previous = hash; count++;
      if (e.payloadRef) {
        const p = payloads.get(e.payloadRef); assert(p);
        assert.equal(sha(p.text), p.sha256); assert.equal(e.payloadSha256, p.sha256);
      }
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(events.length, count);
  const details = rows(db, 'tool-detail', owner);
  const archives = new Map(rows(db, 'tool-payload', owner).map(v => [v.id, v]));
  for (const d of details) {
    const p = archives.get(d.id); assert(p);
    assert.equal(d.ownerId, owner); assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    assert.equal(sha(p.text), d.sha256); assert.equal(p.text.length, d.payloadChars);
    assert.equal(JSON.parse(p.text).isError, d.isError);
  }
  assert.equal(details.length, archives.size);
  return { events, details, count, payload: (e: any) => JSON.parse(payloads.get(e.payloadRef).text),
    tool: (id: string) => {
      const d = details.find(d => d.toolCallId === id); assert(d);
      const raw = JSON.parse(archives.get(d.id).text);
      return { d, raw, result: text(raw.result.content) };
    } };
}
function wire(w: any) {
  assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
  assert.equal(sha(w.reply.body), w.reply.sha256); assert.equal(Buffer.byteLength(w.reply.body), w.reply.bytes);
  return JSON.parse(w.body);
}
function toolText(body: any, id: string) {
  const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id); assert(m);
  return text(m.content);
}
function wireJson(s: string): any {
  for (const line of s.split('\n')) {
    try { const v = JSON.parse(line); if (v && typeof v === 'object') return v; } catch {}
  }
}
function wave(bytes: Buffer) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  let fmt: Buffer | undefined, data: Buffer | undefined;
  for (let at = 12; at + 8 <= bytes.length;) {
    const length = bytes.readUInt32LE(at + 4), chunk = bytes.subarray(at + 8, at + 8 + length);
    assert.equal(chunk.length, length);
    if (bytes.toString('ascii', at, at + 4) === 'fmt ') fmt = chunk;
    if (bytes.toString('ascii', at, at + 4) === 'data') data = chunk;
    at += 8 + length + length % 2;
  }
  assert(fmt && data); assert.equal(fmt.readUInt16LE(0), 1); assert.equal(fmt.readUInt16LE(14), 16);
  const rate = fmt.readUInt32LE(4), channels = fmt.readUInt16LE(2);
  assert.equal(data.length % (channels * 2), 0);
  return { data, rate, channels, frames: data.length / (channels * 2) };
}
function decode(input: Buffer, args: string[]) {
  const r = spawnSync(values.decoder!, ['-v', 'error', '-i', 'pipe:0', ...args, '-f', 's16le', 'pipe:1'],
    { input, timeout: 20000, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr.toString()); return r.stdout;
}
function measuredTone(pcm: Buffer) {
  const crossings: number[] = [];
  for (let i = 2; i < pcm.length; i += 2)
    if (pcm.readInt16LE(i - 2) <= 0 && pcm.readInt16LE(i) > 0) crossings.push(i / 2);
  assert(crossings.length > 100);
  return Math.round(24000 * (crossings.length - 1) / (crossings.at(-1)! - crossings[0]));
}
await original(fileURLToPath(import.meta.url));
const decoderSha256 = sha(await original(values.decoder!)), cases: any[] = [];
for (const [path, enhanced] of [[values.before, false], [values.after, true]] as const) {
  const e = JSON.parse((await original(path)).toString()), owner = e.ownerId;
  assert.equal(e.protocol, 'main-audio-fidelity-decision-native-v1'); assert.equal(e.passed, true);
  assert.deepEqual(e.errors, []); assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false); assert.equal(e.grantsAcceptance, false);
  assert.equal(e.semanticSynchronization, 'unverified');
  if (enhanced) for (const s of e.sourceAtStart) assert.equal(sha(await original(s.path)), s.sha256);
  const localPath = join(e.root, 'local.sqlite'), cloudPath = join(e.root, 'server.sqlite');
  await original(localPath); await original(cloudPath);
  const local = new DatabaseSync(localPath, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
  try {
    local.exec('BEGIN'); cloud.exec('BEGIN');
    const n = authenticate(local, owner), cloudRows = (kind: string) => rows(cloud, kind, owner);
    assert.deepEqual(rows(local, 'run', owner), e.runs); assert(e.runs.every((r: any) => r.status === 'completed'));
    assert.deepEqual(rows(local, 'playtest', owner), e.playtests);
    assert.deepEqual(cloudRows('perception-job'), e.jobs);
    assert.deepEqual(rows(local, 'playtest-audio-observation-intent', owner), e.intents);
    for (const kind of ['generation', 'visual-assessment', 'goal-completion-candidate', 'agent-goal'])
      assert.equal(rows(local, kind, owner).length + cloudRows(kind).length, 0);
    const usedGateway = new Set<number>(), usedRequests = new Set<string>();
    const chats = e.wires.filter((w: any) => w.kind === 'main');
    assert.equal(chats.length + 2, e.wires.length);
    for (const w of e.wires) wire(w);
    for (const w of chats) {
      const body = wire(w);
      const request = n.events.find(ev => ev.kind === 'model.request' && !usedRequests.has(ev.id) &&
        digest([n.payload(ev).messages, n.payload(ev).tools]) === digest([body.messages, body.tools]));
      assert(request); usedRequests.add(request.id);
      const attempts = n.events.filter(ev => ev.kind === 'model.http_request' &&
        ev.traceId === request.traceId && ev.spanId === request.spanId); assert(attempts.length);
      for (const ev of attempts) {
        const h = n.payload(ev).requestBody;
        const i = e.gatewayWires.findIndex((g: any, i: number) => !usedGateway.has(i) && g.sha256 === h.sha256);
        assert(i >= 0); usedGateway.add(i);
        const g = e.gatewayWires[i]; assert.equal(sha(g.body), g.sha256);
        assert.equal(Buffer.byteLength(g.body), g.bytes); assert.equal(g.bytes, h.bytes);
        const actual = JSON.parse(g.body);
        assert.equal(digest([actual.messages, actual.tools]), digest([body.messages, body.tools]));
      }
      const delta = JSON.parse(w.reply.body.split('\n').find((s: string) => s.startsWith('data: {')).slice(6)).choices[0].delta;
      const finished = n.events.find(ev => ev.kind === 'model.attempt.finished' &&
        ev.traceId === request.traceId && ev.spanId === request.spanId); assert(finished);
      for (const call of delta.tool_calls ?? []) {
        const t = n.tool(call.id); assert.equal(t.d.name, call.function.name);
        assert.deepEqual(t.raw.arguments, JSON.parse(call.function.arguments));
        assert(n.payload(finished).content.some((p: any) => p.type === 'toolCall' && p.id === call.id &&
          digest(p.arguments) === digest(t.raw.arguments)));
      }
    }
    assert.equal(usedGateway.size, e.gatewayWires.length); assert.equal(usedRequests.size, chats.length);
    const bodyFor = (hash: string) => wire(e.wires.find((w: any) => w.sha256 === hash));
    for (const d of e.decisions) {
      const body = bodyFor(d.wireSha256);
      for (const i of d.inputs) assert.equal(sha(toolText(body, i.callId)), i.textSha256);
      if (d.call) assert.deepEqual(n.tool(d.call.id).raw.arguments, d.call.args);
    }
    const archiveAssemblies = new Map<string, string>();
    for (const read of e.archiveReads) {
      const body = bodyFor(read.wireSha256), s = toolText(body, read.callId);
      const m = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); assert(m);
      const h = JSON.parse(m[0]), fragment = s.slice(m.index + m[0].length + 1);
      assert.deepEqual(h, read.header); assert.equal(h.ref, read.ref); assert.equal(sha(fragment), read.fragmentSha256);
      const previous = archiveAssemblies.get(h.ref) ?? '';
      assert.equal(h.offset, previous.length); const assembled = previous + fragment; archiveAssemblies.set(h.ref, assembled);
      if (h.nextOffset === null) {
        const detail = n.details.find(d => d.id === h.ref); assert(detail);
        assert.equal(assembled, n.tool(detail.toolCallId).result);
        assert.equal(sha(assembled), h.textSha256);
      }
    }
    const media: any[] = [];
    for (const play of e.playtests) {
      assert.equal(play.status, 'passed'); assert.equal(play.inputActions, 1); assert.equal(play.assertions[0].passed, true);
      const folder = join(e.root, 'playtests', owner, play.id), a = play.audioCapture.samples[0], v = play.videoCapture.samples[0];
      for (const m of [a, v]) {
        const { manifestSha256, ...body } = m; assert.equal(digest(body), manifestSha256);
        assert.deepEqual(JSON.parse((await original(join(folder, m.id + '.json'))).toString()), m);
      }
      const captured = await original(join(folder, a.id + '.wav')), pcm = wave(captured);
      assert.equal(sha(captured), a.sha256); assert.equal(captured.length, a.bytes);
      assert.equal(pcm.rate, 24000); assert.equal(pcm.channels, 1); assert.equal(pcm.frames, a.frameCount);
      const webm = await original(join(folder, v.id + '.webm'));
      assert.equal(sha(webm), v.webm.sha256); assert.equal(webm.length, v.webm.bytes);
      const raw = await original(join(folder, v.id + '.audio-source.wav'));
      assert.equal(sha(raw), a.audiovisualParent.rawPcmSha256); assert.equal(raw.length, a.audiovisualParent.rawPcmBytes);
      assert(decode(webm, ['-map', '0:a:0', '-vn']).equals(wave(raw).data));
      assert(decode(raw, ['-ac', '1', '-ar', '24000']).equals(pcm.data));
      const trace = JSON.parse((await original(join(folder, 'trace.json'))).toString());
      const actions = trace.filter((r: any) => r.executed === 'PRESS_KEY'); assert.equal(actions.length, 1);
      assert.equal(actions[0].after.gameState.inputs, 1);
      assert(actions[0].after.recentActions.some((a: any) => a.operation === 'PRESS_KEY' &&
        a.beforeGameState.inputs === 0 && a.afterGameState.inputs === 1));
      media.push({ playtestId: play.id, sourceVersion: play.sourceSha256, wavSha256: a.sha256,
        frameCount: pcm.frames, selectedPcm: pcm.data.subarray(e.actualWindow.startSample * 2, e.actualWindow.endSample * 2) });
    }
    assert.equal(media.length, 2); assert.notEqual(media[0].sourceVersion, media[1].sourceVersion);
    const referenceBytes = await original(e.reference.path); assert.equal(sha(referenceBytes), e.reference.sha256);
    const referenceFolder = join(e.root, 'reference-media', sha(owner), e.initial[0].page.referenceAudio.referenceId);
    assert((await original(join(referenceFolder, 'original'))).equals(referenceBytes));
    const referencePcm = wave(await original(join(referenceFolder, 'audio-container-v2/audio.wav')));
    assert(wave(referenceBytes).data.equals(referencePcm.data));
    const reviewed: any[] = [];
    for (const job of e.jobs) {
      assert.equal(job.status, 'completed'); assert.equal(job.purpose, 'audio');
      const input = cloudRows('perception-input').find(v => v.id === job.id)!.input;
      assert.equal(digest({ ...input, requestId: undefined }), job.inputSha256);
      const request = cloudRows('perception-request').find(v => v.id === job.id)!;
      const response = cloudRows('perception-response').find(v => v.id === job.id)!;
      for (const r of [request, response]) { const { sha256, ...body } = r; assert.equal(digest(body), sha256); }
      assert.equal(response.requestArchiveSha256, request.sha256); assert.equal(response.httpStatus, 200);
      const audioWire = e.wires.find((w: any) => w.kind === 'audio' && w.sha256 === request.requestBodySha256); assert(audioWire);
      const parts = wire(audioWire).messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : []);
      const supplied = parts.filter((p: any) => p.type === 'input_audio'); assert.equal(supplied.length, 2);
      const context = input.audioFidelityReview;
      assert.equal(digest(context), job.audioFidelityReview.contextSha256);
      assert.equal(context.sourceVersion, job.sourceVersion); assert.equal(context.referenceVersion, job.referenceVersion);
      const actual = media.find(m => m.sourceVersion === job.sourceVersion); assert(actual);
      const measured: number[] = [];
      for (const [i, a] of input.audios.entries()) {
        const bytes = Buffer.from(a.data, 'base64'), pcm = wave(bytes);
        assert(bytes.equals(Buffer.from(supplied[i].input_audio.data, 'base64')));
        assert.equal(sha(bytes), job.inputManifest[i].sha256); assert.equal(bytes.length, job.inputManifest[i].bytes);
        assert.equal(pcm.rate, 24000); assert.equal(pcm.channels, 1); assert.equal(pcm.frames / pcm.rate, a.durationSeconds);
        assert(pcm.data.equals(i ? referencePcm.data : actual.selectedPcm));
        const tone = measuredTone(pcm.data); measured.push(tone);
        assert(Math.abs(tone - (i || job.id !== e.originalJob ? 880 : 440)) < 8);
      }
      const output = cloudRows('perception-output').find(v => v.id === job.id)!;
      assert.equal(sha(output.text), job.outputSha256);
      assert.equal(output.text, JSON.parse(audioWire.reply.body).choices[0].message.content);
      const parsedOutput = JSON.parse(output.text);
      // The public independent-review schema trims its description and
      // uncertainty strings. Original response bytes above remain unchanged.
      for (const c of parsedOutput.audioFidelityReview.criteria)
        for (const side of ['actual', 'reference']) c[side].description = c[side].description.trim();
      parsedOutput.audioFidelityReview.uncertainties = parsedOutput.audioFidelityReview.uncertainties.map((s: string) => s.trim());
      assert.deepEqual(parsedOutput, job.result);
      const review = job.result.audioFidelityReview;
      assert.equal(review.criteria.length, 5); assert.equal(new Set(review.criteria.map((c: any) => c.criterion)).size, 5);
      for (const c of review.criteria) for (const [side, i] of [['actual', 0], ['reference', 1]] as const) {
        assert.equal(c[side].evidenceId, input.audios[i].id);
        assert.equal(c[side].startSeconds, input.audios[i].offsetSeconds);
        assert.equal(c[side].endSeconds, input.audios[i].offsetSeconds + input.audios[i].durationSeconds);
      }
      assert.equal(review.decision, job.id === e.originalJob ? 'revise' : 'faithful');
      reviewed.push({ jobId: job.id, sourceVersion: job.sourceVersion, contextSha256: job.audioFidelityReview.contextSha256,
        decision: review.decision, measuredHz: measured, submittedSha256: job.inputManifest.map((m: any) => m.sha256) });
    }
    const first = e.initial[0], inspect = n.tool(first.callId), originalValue = JSON.parse(inspect.result);
    assert.equal(originalValue.observation.id, e.originalJob);
    assert.deepEqual(inspect.raw.arguments.audioWindow, e.actualWindow);
    assert.deepEqual(inspect.raw.arguments.referenceAudio.window, e.selection);
    const selectionDecision = e.decisions.find((d: any) => d.call?.name === 'run_browser_playtest' && !d.call.args.replayOf);
    assert(bodyFor(selectionDecision.wireSha256).messages.some((m: any) => m.role === 'tool' &&
      wireJson(text(m.content))?.selections?.some((s: any) => digest(s) === digest(e.selection))));
    const firstWire = bodyFor(first.wireSha256);
    assert.deepEqual(wireJson(toolText(firstWire, first.callId)), first.page);
    assert.equal(first.hasMismatch, enhanced);
    const editDecision = e.decisions.find((d: any) => d.call?.name === 'edit_file');
    const editBody = bodyFor(editDecision.wireSha256);
    const fileMessage = editBody.messages.find((m: any) => m.role === 'tool' && text(m.content).includes('<file_contents'));
    assert(fileMessage); const fileResult = text(fileMessage.content), header = wireJson(fileResult);
    const code = fileResult.split('\n<file_contents untrusted="true">\n')[1].split('\n</file_contents>')[0];
    assert.equal(code, e.source); assert.equal(sha(code), header.sha256); assert.equal(header.sha256, e.fileSha);
    assert.deepEqual(editDecision.call.args, { path: 'index.html', expectedSha256: header.sha256,
      oldText: 'o.frequency.value=440', newText: 'o.frequency.value=880' });
    if (enhanced) {
      assert.deepEqual(wireJson(toolText(editBody, first.callId)), first.page);
      const diagnostic = first.page.fidelityDiagnostics.criteria.find((c: any) => c.criterion === 'effects'); assert(diagnostic);
      const originalCriterion = originalValue.fidelityVerdict.criteria[diagnostic.index];
      assert.equal(diagnostic.actual.description, originalCriterion.actual.description);
      assert.equal(diagnostic.reference.description, originalCriterion.reference.description);
      for (const side of ['actual', 'reference'])
        assert.deepEqual(diagnostic[side].range, [originalCriterion[side].startSeconds, originalCriterion[side].endSeconds]);
      assert.equal(e.review.fromInitial, true);
      assert.equal(e.archiveReads.filter((r: any) => r.kind === 'review').length, 0);
    } else {
      assert.equal(e.review.fromInitial, false);
      assert.deepEqual(JSON.parse(archiveAssemblies.get(inspect.d.id)!), originalValue);
      assert(editBody.messages.some((m: any) => m.role === 'tool' &&
        text(m.content).includes(originalValue.fidelityVerdict.criteria[1].actual.description)));
    }
    assert.equal((await original(join(e.project.root, 'index.html'))).toString(),
      code.replace('o.frequency.value=440', 'o.frequency.value=880'));
    const previewDecision = e.decisions.find((d: any) => d.call?.name === 'start_game_preview');
    const preview = JSON.parse(n.tool(previewDecision.call.id).result);
    const replayDecision = e.decisions.find((d: any) => d.call?.name === 'run_browser_playtest' && d.call.args.replayOf);
    assert.deepEqual(replayDecision.call.args, { replayOf: e.baseline, expectedSourceSha256: preview.sourceSha256 });
    assert.equal(e.playtests[1].sourceSha256, preview.sourceSha256);
    const historicalRead = e.decisions.find((d: any) => d.call?.name === 'get_perception_result');
    assert.deepEqual(historicalRead.call.args, { jobId: e.originalJob });
    const historical = n.tool(historicalRead.call.id);
    const { ownerId, key, ...publicJob } = cloudRows('perception-job').find(j => j.id === e.originalJob);
    assert.equal(ownerId, owner);
    assert.deepEqual(JSON.parse(archiveAssemblies.get(historical.d.id)!), publicJob);
    assert.equal(e.apiWires.filter((w: any) => w.method === 'POST' && w.url === '/api/perception').length, 2);
    cases.push({ evidence: resolve(path), enhanced, traceEvents: n.count, archives: n.details.length,
      mainRequests: chats.length, gatewayAttempts: usedGateway.size, actualInputActions: 2,
      initialSummaryChars: JSON.stringify(first.page).length,
      repairReviewArchivePages: e.archiveReads.filter((r: any) => r.kind === 'review').length,
      sourceAtStart: e.sourceAtStart, media: media.map(({ selectedPcm, ...m }) => m), reviewed });
    local.exec('COMMIT'); cloud.exec('COMMIT');
  } finally { local.close(); cloud.close(); }
}
for (const [path, hash] of originals) assert.equal(sha(await readFile(path)), hash, path);
assert.equal(dirname(resolve(values.output)), resolve('docs'));
await writeFile(values.output, JSON.stringify({
  protocol: 'main-audio-fidelity-decision-independent-audit-v1', verified: true, cases,
  decoder: { path: resolve(values.decoder!), sha256: decoderSha256 },
  originalInputs: [...originals].map(([path, sha256]) => ({ path, sha256 })), originalInputsUnchanged: true,
  paidCalls: 0, fullGoalComplete: false, semanticSynchronization: 'unverified', grantsAcceptance: false,
  scope: 'Raw HTTP, Trace, archive recovery, original and submitted PCM, source SHA repair and real input replay. Deterministic loopback; no real-model autonomy, semantic sound judgment or whole-game fidelity.',
}, null, 2), { flag: 'wx' });
console.log(JSON.stringify({ verified: true, cases: cases.map(c => ({
  enhanced: c.enhanced, traceEvents: c.traceEvents, archives: c.archives,
  repairArchivePages: c.repairReviewArchivePages, summaryChars: c.initialSummaryChars,
})), output: values.output }));
