import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

// Independent, read-only original-evidence audit. No production Store,
// summary/provenance validator, migration, credentials or model invocation.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' }, output: { type: 'string' },
} });
assert(values.before && values.after && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const inputs = new Map<string, string>();
async function original(path: string) {
  path = resolve(path); const bytes = await readFile(path), hash = sha(bytes);
  if (inputs.has(path)) assert.equal(hash, inputs.get(path)); else inputs.set(path, hash);
  return bytes;
}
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
    for (const [i, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
      assert.equal(hash, digest(body)); previous = hash; count++;
      if (event.payloadRef) {
        const p = payloads.get(event.payloadRef); assert(p);
        assert.equal(sha(p.text), p.sha256); assert.equal(event.payloadSha256, p.sha256);
      }
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(events.length, count);
  const details = rows(db, 'tool-detail', owner);
  const archives = new Map(rows(db, 'tool-payload', owner).map(v => [v.id, v]));
  for (const d of details) {
    const p = archives.get(d.id); assert(p);
    assert.equal(d.ownerId, owner); assert.equal(sha(p.text), d.sha256);
    assert.equal(d.payloadChars, p.text.length);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    assert.equal(JSON.parse(p.text).isError, d.isError);
  }
  assert.equal(details.length, archives.size);
  return {
    count, events, details,
    payload: (e: any) => JSON.parse(payloads.get(e.payloadRef).text),
    tool: (id: string) => {
      const d = details.find(d => d.toolCallId === id); assert(d);
      const raw = JSON.parse(archives.get(d.id).text);
      return { d, raw, resultText: text(raw.result.content) };
    },
  };
}
function verifyWire(w: any) {
  assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
  assert(w.reply); assert.equal(sha(w.reply.body), w.reply.sha256);
  assert.equal(Buffer.byteLength(w.reply.body), w.reply.bytes);
  return JSON.parse(w.body);
}
function toolText(body: any, id: string) {
  const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
  assert(m, 'Missing wire tool result: ' + id); return text(m.content);
}
function wireJson(s: string, predicate: (v: any) => boolean): any {
  for (let at = s.indexOf('{'); at >= 0; at = s.indexOf('{', at + 1)) {
    for (const end of [s.length, s.indexOf('\n详情引用', at)]) {
      if (end < 0) continue;
      try { const v = JSON.parse(s.slice(at, end)); if (predicate(v)) return v; } catch {}
    }
  }
  assert.fail('Expected JSON absent from original wire');
}
await original(fileURLToPath(import.meta.url));
const cases: any[] = [];
for (const [path, enhanced] of [[values.before, false], [values.after, true]] as const) {
  const e = JSON.parse((await original(path)).toString()), owner = e.ownerId;
  assert.equal(e.protocol, 'main-image-decision-native-v1'); assert.equal(e.passed, true);
  assert.deepEqual(e.errors, []); assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false); assert.equal(e.grantsAcceptance, false);
  if (enhanced) for (const s of e.sourceAtStart) assert.equal(sha(await original(s.path)), s.sha256);
  assert.equal(sha(await original(e.decoder.path)), e.decoder.sha256);
  const localPath = join(e.root, 'local.sqlite'), cloudPath = join(e.root, 'server.sqlite');
  await original(localPath); await original(cloudPath);
  const db = new DatabaseSync(localPath, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
  try {
    db.exec('BEGIN'); cloud.exec('BEGIN');
    const n = authenticate(db, owner);
    assert.deepEqual(rows(db, 'playtest', owner), e.playtests);
    assert.deepEqual(rows(cloud, 'perception-job', owner), e.jobs);
    assert.deepEqual(rows(db, 'image-observation-intent', owner), e.intents);
    const runs = rows(db, 'run', owner);
    assert.equal(runs.length, 2); assert.deepEqual(runs, e.runs);
    assert(runs.every(r => r.status === 'completed' && r.goalId === runs[0].goalId));
    assert.equal(rows(db, 'agent-goal', owner).length, 1);
    assert.notEqual(rows(db, 'agent-goal', owner)[0].status, 'completed');
    for (const kind of ['generation', 'visual-assessment', 'goal-completion-candidate'])
      assert.equal(rows(db, kind, owner).length + rows(cloud, kind, owner).length, 0);
    const chats = e.wires.filter((w: any) => w.kind !== 'vision');
    assert.equal(chats.length, 11); assert.equal(e.gatewayWires.length, 11);
    for (const [i, w] of chats.entries()) {
      const upstream = verifyWire(w), gateway = e.gatewayWires[i];
      assert.equal(sha(gateway.body), gateway.sha256);
      assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
      const actual = JSON.parse(gateway.body);
      const { model: gm, ...g } = actual, { model: um, ...u } = upstream;
      assert.equal(gm, 'doubao'); assert.equal(um, 'deepseek-v4-1-flash-261017');
      assert.deepEqual({ ...g, thinking: g.thinking ?? {
        type: g.reasoning_effort === 'none' ? 'disabled' : 'enabled',
      } }, u);
      if (w.kind === 'review') {
        const response = rows(db, 'goal-review-response', owner)[0];
        const input = rows(db, 'goal-review-input', owner)[0];
        const intent = rows(db, 'goal-review-intent', owner)[0];
        const result = rows(db, 'goal-review-result', owner)[0];
        assert(response && input && intent && result);
        for (const v of [response, input]) {
          assert.equal(sha(v.text), v.sha256); assert.equal(Buffer.byteLength(v.text), v.bytes);
        }
        for (const v of [intent, result]) { const { sha256, ...b } = v; assert.equal(digest(b), sha256); }
        assert.equal(result.intentHash, intent.sha256);
        assert(actual.messages.some((m: any) => text(m.content).includes(input.text)));
        assert.equal(response.text, JSON.parse(w.reply.body).choices[0].message.content);
        continue;
      }
      const transports = n.events.filter(ev => ev.kind === 'model.http_request' &&
        n.payload(ev).requestBody?.sha256 === gateway.sha256);
      assert.equal(transports.length, 1); const ev = transports[0];
      assert.equal(n.payload(ev).requestBody.bytes, gateway.bytes);
      const request = n.events.find(r => r.kind === 'model.request' &&
        r.traceId === ev.traceId && r.spanId === ev.spanId); assert(request);
      const expected = structuredClone(actual);
      if ('thinking' in expected) expected.thinking = '[redacted]';
      assert.deepEqual(n.payload(request), expected);
      const attempt = n.events.find(a => a.kind === 'model.attempt.finished' &&
        a.traceId === ev.traceId && a.spanId === ev.spanId); assert(attempt);
      const deltas = w.reply.body.split('\n').filter((s: string) => s.startsWith('data: {'))
        .map((s: string) => JSON.parse(s.slice(6)));
      const delta = deltas[0].choices[0].delta;
      if (delta.tool_calls) for (const call of delta.tool_calls) {
        const t = n.tool(call.id); assert.equal(t.d.name, call.function.name);
        assert.deepEqual(t.raw.arguments, JSON.parse(call.function.arguments));
        assert(n.payload(attempt).content.some((p: any) => p.type === 'toolCall' &&
          p.id === call.id && p.name === t.d.name && digest(p.arguments) === digest(t.raw.arguments)));
      }
      else assert(n.payload(attempt).content.some((p: any) => p.type === 'text' && p.text === delta.content));
    }
    const captures: any[] = [];
    for (const play of e.playtests) {
      assert.equal(play.inputActions, 1); assert.equal(play.status, 'passed');
      assert.equal(play.lastObservedState.presses, 1); assert.equal(play.assertions[0].passed, true);
      const folder = join(e.root, 'playtests', owner, play.id);
      const trace = JSON.parse((await original(join(folder, 'trace.json'))).toString());
      const actions = trace.filter((r: any) => r.executed === 'PRESS_KEY');
      assert.equal(actions.length, 1); assert.equal(actions[0].after.gameState.presses, 1);
      assert(actions[0].after.recentActions.some((a: any) => a.operation === 'PRESS_KEY' &&
        a.beforeGameState.presses === 0 && a.afterGameState.presses === 1));
      const frame = play.captures.find((c: any) => c.id === play.stopEvidence.match.captureId);
      assert(frame); assert.equal(frame.observationId, play.stopEvidence.match.observationId);
      assert.equal(frame.sha256, play.stopEvidence.match.captureSha256);
      assert.equal(frame.sourceSha256, play.sourceSha256);
      for (const evidence of [play.stopEvidence.match, play.captureTargets[0].evidence]) {
        const bytes = await original(join(folder, evidence.evidenceRef));
        assert.equal(sha(bytes), evidence.evidenceSha256); assert.equal(bytes.length, evidence.evidenceBytes);
        const raw = JSON.parse(bytes.toString()); assert.equal(raw.observationId, frame.observationId);
        assert.equal(raw.sourceSha256, play.sourceSha256); assert.equal(raw.state.presses, 1);
        assert.equal(evidence.captureSha256, frame.sha256);
      }
      const jpg = await original(join(folder, frame.id + '.jpg')), png = await original(join(folder, 'screenshot.png'));
      assert.equal(sha(jpg), frame.sha256); assert.equal(jpg.length, frame.bytes);
      assert.equal(sha(png), play.screenshotSha256);
      captures.push({ playtestId: play.id, source: play.sourceSha256, sampleSha256: sha(jpg),
        sampleBytes: jpg.length, finalSha256: sha(png), finalBytes: png.length });
    }
    assert.equal(captures.length, 2); assert.notEqual(captures[0].source, captures[1].source);
    const jobs: any[] = [];
    for (const job of e.jobs) {
      assert.equal(job.status, 'completed'); assert.equal(job.purpose, 'vision');
      assert.equal(job.model, 'doubao-seed-evolving');
      const input = rows(cloud, 'perception-input', owner).find(v => v.id === job.id)!.input;
      assert.equal(digest({ ...input, requestId: undefined }), job.inputSha256);
      const intent = e.intents.find((i: any) => 'image-observation:' + i.id === job.requestId); assert(intent);
      assert.equal(intent.jobId, job.id); assert.equal(intent.sourceVersion, job.sourceVersion);
      const c = captures.find(c => c.source === job.sourceVersion); assert(c);
      const final = intent.sha256 === c.finalSha256;
      assert.equal(intent.sha256, final ? c.finalSha256 : c.sampleSha256);
      assert.equal(intent.transport.original.sha256, intent.sha256);
      assert.equal(intent.transport.original.bytes, final ? c.finalBytes : c.sampleBytes);
      const bytes = Buffer.from(input.frames[0].data, 'base64');
      assert.equal(sha(bytes), intent.transport.encoded.sha256);
      assert.equal(bytes.length, intent.transport.encoded.bytes);
      assert.equal(job.inputManifest[0].sha256, sha(bytes)); assert.equal(job.inputManifest[0].bytes, bytes.length);
      const request = rows(cloud, 'perception-request', owner).find(v => v.id === job.id)!;
      const response = rows(cloud, 'perception-response', owner).find(v => v.id === job.id)!;
      for (const r of [request, response]) { const { sha256, ...b } = r; assert.equal(digest(b), sha256); }
      assert.equal(response.httpStatus, 200); assert.equal(response.requestArchiveSha256, request.sha256);
      const wire = e.wires.find((w: any) => w.kind === 'vision' && w.sha256 === request.requestBodySha256);
      assert(wire); const body = verifyWire(wire); assert.equal(wire.bytes, request.requestBodyBytes);
      const image = body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : [])
        .find((p: any) => p.type === 'image_url');
      assert.equal(sha(Buffer.from(image.image_url.url.split(',')[1], 'base64')), sha(bytes));
      const output = rows(cloud, 'perception-output', owner).find(v => v.id === job.id)!;
      assert.equal(sha(output.text), job.outputSha256);
      assert.equal(output.text, JSON.parse(wire.reply.body).choices[0].message.content);
      assert.deepEqual(JSON.parse(output.text), job.result);
      const probe = spawnSync(e.decoder.path, ['-v', 'error', '-i', 'pipe:0',
        '-vf', 'scale=64:64', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
      { input: bytes, timeout: 10000 });
      assert.equal(probe.status, 0); assert.equal(probe.stdout.length, 64 * 64 * 3);
      let red = 0, green = 0;
      for (let i = 0; i < probe.stdout.length; i += 3) {
        if (probe.stdout[i] > probe.stdout[i + 1] + 30) red++;
        if (probe.stdout[i + 1] > probe.stdout[i] + 30) green++;
      }
      const color = red > green && red > 16 ? 'red' : green > red && green > 16 ? 'green' : 'unknown';
      assert.notEqual(color, 'unknown');
      assert.deepEqual(wire.pixelProbe, { encodedSha256: sha(bytes), redPixels: red, greenPixels: green, color });
      assert.equal(job.result.observations[0].text, 'fixture-visible-background=' + color);
      assert.equal(color, c.playtestId === e.baseline ? 'red' : 'green');
      jobs.push({ jobId: job.id, color, originalSha256: intent.sha256, encodedSha256: sha(bytes), final });
    }
    assert.equal(jobs.length, 4);
    assert.equal(e.archiveReads.length, enhanced ? 0 : 3);
    assert.equal(n.details.filter(d => d.name === 'read_tool_result').length, enhanced ? 0 : 3);
    const selection = e.decisions.find((d: any) => d.phase === 1 && d.turn === 4);
    const selectionBody = verifyWire(e.wires.find((w: any) => w.sha256 === selection.wireSha256));
    const repairDecision = e.decisions.find((d: any) => d.phase === 2 && d.turn === 2);
    const repairBody = verifyWire(e.wires.find((w: any) => w.sha256 === repairDecision.wireSha256));
    for (const kind of ['stop', 'target', 'final']) {
      const t = n.tool('original-' + kind), v = JSON.parse(t.resultText);
      const s = toolText(selectionBody, 'original-' + kind);
      assert(s.includes('详情引用 ' + t.d.id));
      const initial = e.initialObservations.find((v: any) => v.kind === kind);
      assert.equal(initial.hasJob, enhanced); assert.equal(initial.ref, t.d.id);
      assert.equal(e.originalJobs[kind], v.observation.id);
      let recovered;
      if (enhanced) {
        recovered = wireJson(s, v => v.observation?.id);
        assert.equal(recovered.coverage, 'single-saved-image-only'); assert.equal(recovered.grantsAcceptance, false);
        // The diagnostic must still be in the actual request that chooses the
        // repair, not just remembered by the loopback test controller.
        assert.deepEqual(wireJson(toolText(repairBody, 'original-' + kind),
          v => v.observation?.id), recovered);
      } else {
        const read = n.tool('recover-' + kind);
        assert.deepEqual(read.raw.arguments, { ref: t.d.id, view: 'result', limit: 4000 });
        const page = toolText(repairBody, 'recover-' + kind);
        assert(page.includes(t.resultText));
        recovered = wireJson(page, v => v.observation?.id);
        assert.deepEqual(recovered, v);
      }
      assert.equal(recovered.observation.id, v.observation.id);
      assert.equal(recovered.sourceVersion, v.sourceVersion);
      assert.deepEqual(recovered.observation.result.observations, v.observation.result.observations);
      assert.deepEqual(recovered.observation.result.unknowns, v.observation.result.unknowns);
    }
    const fileResult = toolText(repairBody, 'repair-read');
    const header = wireJson(fileResult.slice(0, fileResult.indexOf('\n<file_contents')), v => v.sha256);
    const code = fileResult.split('\n<file_contents untrusted="true">\n')[1].split('\n</file_contents>')[0];
    assert.equal(code, e.source); assert.equal(sha(code), header.sha256); assert.equal(header.sha256, e.fileSha);
    const repair = n.tool('repair');
    assert.deepEqual(repair.raw.arguments, { path: 'index.html', expectedSha256: header.sha256,
      oldText: '#8f2038', newText: '#208f58' });
    assert.equal((await original(join(e.project.root, 'index.html'))).toString(), code.replace('#8f2038', '#208f58'));
    const historical = n.tool('historical-get');
    assert.deepEqual(historical.raw.arguments, { jobId: e.originalJobs.stop });
    const replay = n.tool('current-play'), preview = JSON.parse(n.tool('current-preview').resultText);
    assert.deepEqual(replay.raw.arguments, { replayOf: e.baseline, expectedSourceSha256: preview.sourceSha256 });
    assert.equal(e.playtests[1].sourceSha256, preview.sourceSha256);
    for (const report of e.reports) {
      const body = verifyWire(e.wires.find((w: any) => w.kind === 'report' && w.phase === report.phase));
      assert.equal(body.tools?.length ?? 0, 0);
      const receipt = body.messages.map((m: any) => {
        try { return JSON.parse(text(m.content)); } catch { return undefined; }
      }).find((v: any) => v?.protocol === 'LIGHTMAO_MAIN_PROGRESS_RECEIPT_V1');
      assert.deepEqual(receipt, report.receipt);
      const prefix = report.phase === 1 ? 'original' : 'current';
      for (const kind of ['stop', 'target', 'final']) {
        const t = n.tool(prefix + '-' + kind), v = JSON.parse(t.resultText);
        const fact = receipt.receipt.operations.find((o: any) => o.archiveRef === t.d.id)?.visualObservation;
        assert(fact); assert.equal(fact.jobId, v.observation.id); assert.equal(fact.grantsAcceptance, false);
        assert.equal(fact.sourceRelation, 'matches_current'); assert.equal(fact.visualScore, undefined);
        assert.equal(fact.sourceVersion, receipt.currentSourceVersion);
      }
      if (report.phase === 2) {
        const fact = receipt.receipt.operations.find((o: any) => o.archiveRef === historical.d.id)?.visualObservation;
        assert(fact); assert.equal(fact.jobId, e.originalJobs.stop); assert.equal(fact.sourceRelation, 'different_source');
      }
    }
    cases.push({ evidence: resolve(path), enhanced, traceEvents: n.count, archives: n.details.length,
      authenticatedChatRequests: chats.length, recoveredArchiveReads: e.archiveReads.length,
      initialObservations: enhanced ? 3 : 0, actualInputActions: 2, reports: e.reports.length, captures, jobs });
    db.exec('COMMIT'); cloud.exec('COMMIT');
  } finally { db.close(); cloud.close(); }
}
for (const [path, hash] of inputs) assert.equal(sha(await readFile(path)), hash, path);
assert.equal(dirname(resolve(values.output)), resolve('docs'));
await writeFile(values.output, JSON.stringify({
  protocol: 'main-image-decision-independent-audit-v1', verified: true, cases,
  originalInputs: [...inputs].map(([path, sha256]) => ({ path, sha256 })),
  originalInputsUnchanged: true, paidCalls: 0, fullGoalComplete: false, grantsAcceptance: false,
  scope: 'Actual wire-derived archive recovery, source repair, saved pixels and input replay; deterministic loopback, no real-model autonomy or full-game fidelity verdict.',
}, null, 2), { flag: 'wx' });
console.log(JSON.stringify({ verified: true, cases: cases.map(c => ({
  enhanced: c.enhanced, traceEvents: c.traceEvents, archives: c.archives,
  initialObservations: c.initialObservations, archiveReads: c.recoveredArchiveReads,
})), output: values.output }));
