import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

// Builtin-only read-only audit: no production verifier, Store, models, secrets,
// migrations or modifications to original native evidence.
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
  const details = rows(db, 'tool-detail', owner), archives = new Map(rows(db, 'tool-payload', owner).map(v => [v.id, v]));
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
      return { d, raw, value: JSON.parse(text(raw.result.content)) };
    },
  };
}
function verifyWire(w: any) {
  assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
  if (w.reply) {
    assert.equal(sha(w.reply.body), w.reply.sha256);
    assert.equal(Buffer.byteLength(w.reply.body), w.reply.bytes);
  }
  return JSON.parse(w.body);
}
await original(fileURLToPath(import.meta.url));
const cases: any[] = [];
for (const [path, repaired] of [[values.before, false], [values.after, true]] as const) {
  const e = JSON.parse((await original(path)).toString()), owner = e.ownerId;
  assert.equal(e.protocol, 'main-saved-image-handoff-native-v1');
  assert.equal(e.passed, repaired); assert.deepEqual(e.errors, []);
  assert.equal(e.violations.length, repaired ? 0 : 6);
  assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false); assert.equal(e.grantsAcceptance, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  if (repaired) for (const s of e.sourceAtStart) assert.equal(sha(await original(s.path)), s.sha256);
  const localPath = join(e.root, 'local.sqlite'), cloudPath = join(e.root, 'server.sqlite');
  await original(localPath); await original(cloudPath);
  const db = new DatabaseSync(localPath, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
  try {
    db.exec('BEGIN'); cloud.exec('BEGIN');
    const n = authenticate(db, owner);
    assert.equal(rows(db, 'run', owner).length, 2);
    assert(e.runs.every((r: any) => r.status === 'completed' && r.goalId === e.runs[0].goalId));
    assert.equal(rows(db, 'agent-goal', owner).length, 1);
    assert.notEqual(rows(db, 'agent-goal', owner)[0].status, 'completed');
    assert.deepEqual(rows(db, 'playtest', owner), e.playtests);
    assert.deepEqual(rows(cloud, 'perception-job', owner), e.jobs);
    assert.deepEqual(rows(db, 'image-observation-intent', owner), e.intents);
    for (const kind of ['generation', 'visual-assessment', 'goal-completion-candidate'])
      assert.equal(rows(db, kind, owner).length + rows(cloud, kind, owner).length, 0);
    const chat = e.wires.filter((w: any) => w.kind !== 'vision'), gateway = e.gatewayWires;
    assert.equal(chat.length, 11); assert.equal(gateway.length, 11);
    const consumed = new Set<string>();
    for (const [index, w] of gateway.entries()) {
      const actual = verifyWire(w), upstream = verifyWire(chat[index]);
      const { model: gatewayModel, ...g } = actual, { model: upstreamModel, ...u } = upstream;
      assert.equal(gatewayModel, 'doubao'); assert.equal(upstreamModel, 'deepseek-v4-1-flash-261017');
      assert.deepEqual({ ...g, thinking: g.thinking ?? {
        type: g.reasoning_effort === 'none' ? 'disabled' : 'enabled',
      } }, u);
      if (chat[index].kind === 'review') {
        // Supervisor uses its own durable submission archive rather than the
        // ordinary Main model.http_request event.
        assert.equal(actual.stream, false);
        const r = rows(db, 'goal-review-response', owner)[0];
        const input = rows(db, 'goal-review-input', owner)[0];
        const intent = rows(db, 'goal-review-intent', owner)[0];
        const result = rows(db, 'goal-review-result', owner)[0];
        assert(r && input && intent && result);
        for (const v of [r, input]) {
          assert.equal(sha(v.text), v.sha256); assert.equal(Buffer.byteLength(v.text), v.bytes);
        }
        for (const v of [intent, result]) {
          const { sha256, ...body } = v; assert.equal(digest(body), sha256);
        }
        assert.equal(result.intentHash, intent.sha256);
        assert.equal(r.text, JSON.parse(chat[index].reply.body).choices[0].message.content);
        assert(actual.messages.some((m: any) => text(m.content).includes(input.text)));
        assert.equal(input.sourceVersion, e.playtests[0].sourceSha256);
        continue;
      }
      const transports = n.events.filter(ev => ev.kind === 'model.http_request' &&
        n.payload(ev).requestBody?.sha256 === w.sha256);
      assert.equal(transports.length, 1);
      const ev = transports[0]; assert.equal(n.payload(ev).requestBody.bytes, w.bytes);
      assert(!consumed.has(ev.id)); consumed.add(ev.id);
      const request = n.events.find(r => r.kind === 'model.request' && r.traceId === ev.traceId && r.spanId === ev.spanId);
      assert(request);
      const expected = structuredClone(actual);
      if ('thinking' in expected) expected.thinking = '[redacted]';
      assert.deepEqual(n.payload(request), expected);
      if (chat[index].kind !== 'review') {
        const deltas = chat[index].reply.body.split('\n').filter((line: string) => line.startsWith('data: {'))
          .map((line: string) => JSON.parse(line.slice(6)));
        const delta = deltas[0].choices[0].delta;
        const attempt = n.events.find(a => a.kind === 'model.attempt.finished' && a.traceId === ev.traceId && a.spanId === ev.spanId);
        assert(attempt);
        if (delta.tool_calls) for (const call of delta.tool_calls) {
          const a = n.tool(call.id); assert.equal(a.d.name, call.function.name);
          assert.deepEqual(a.raw.arguments, JSON.parse(call.function.arguments));
          assert(n.payload(attempt).content.some((p: any) => p.type === 'toolCall' && p.id === call.id &&
            p.name === call.function.name && digest(p.arguments) === digest(a.raw.arguments)));
        } else assert(n.payload(attempt).content.some((p: any) => p.type === 'text' && p.text === delta.content));
      }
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
        assert.equal(raw.sourceSha256, play.sourceSha256);
        assert.equal(raw.state.presses, 1); assert.equal(evidence.captureSha256, frame.sha256);
      }
      const jpg = await original(join(folder, frame.id + '.jpg')), png = await original(join(folder, 'screenshot.png'));
      assert.equal(sha(jpg), frame.sha256); assert.equal(jpg.length, frame.bytes);
      assert.equal(sha(png), play.screenshotSha256);
      assert(jpg[0] === 255 && jpg[1] === 216 && png.subarray(1, 4).toString() === 'PNG');
      captures.push({ playtestId: play.id, source: play.sourceSha256, frameId: frame.id,
        sampleSha256: sha(jpg), sampleBytes: jpg.length, finalSha256: sha(png), finalBytes: png.length });
    }
    assert.notEqual(e.playtests[0].sourceSha256, e.playtests[1].sourceSha256);
    assert.equal((await original(join(e.project.root, 'index.html'))).toString(), e.repaired);
    assert.equal(e.repaired, e.original.replace('#8f2038', '#208f58'));
    const jobs: any[] = [];
    for (const job of e.jobs) {
      assert.equal(job.status, 'completed'); assert.equal(job.purpose, 'vision');
      assert.equal(job.model, 'doubao-seed-evolving');
      const input = rows(cloud, 'perception-input', owner).find(v => v.id === job.id)!.input;
      assert.equal(digest({ ...input, requestId: undefined }), job.inputSha256);
      const intent = e.intents.find((i: any) => 'image-observation:' + i.id === job.requestId);
      assert(intent); assert.equal(intent.jobId, job.id);
      assert.equal(intent.sourceVersion, job.sourceVersion);
      const capture = captures.find(c => c.source === job.sourceVersion); assert(capture);
      const final = intent.sha256 === capture.finalSha256;
      assert.equal(intent.sha256, final ? capture.finalSha256 : capture.sampleSha256);
      assert.equal(intent.transport.original.sha256, intent.sha256);
      assert.equal(intent.transport.original.bytes, final ? capture.finalBytes : capture.sampleBytes);
      const bytes = Buffer.from(input.frames[0].data, 'base64');
      assert.equal(sha(bytes), intent.transport.encoded.sha256);
      assert.equal(bytes.length, intent.transport.encoded.bytes);
      assert.equal(job.inputManifest[0].sha256, sha(bytes));
      assert.equal(job.inputManifest[0].bytes, bytes.length);
      const request = rows(cloud, 'perception-request', owner).find(v => v.id === job.id)!;
      const response = rows(cloud, 'perception-response', owner).find(v => v.id === job.id)!;
      for (const r of [request, response]) {
        const { sha256, ...body } = r; assert.equal(digest(body), sha256);
      }
      const wire = e.wires.find((w: any) => w.kind === 'vision' && w.sha256 === request.requestBodySha256);
      assert(wire); const body = verifyWire(wire);
      assert.equal(wire.bytes, request.requestBodyBytes); assert.equal(response.httpStatus, 200);
      assert.equal(response.requestArchiveSha256, request.sha256);
      const image = body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : [])
        .find((p: any) => p.type === 'image_url');
      assert.equal(sha(Buffer.from(image.image_url.url.split(',')[1], 'base64')), sha(bytes));
      const output = rows(cloud, 'perception-output', owner).find(v => v.id === job.id)!;
      assert.equal(sha(output.text), job.outputSha256);
      assert.equal(output.text, JSON.parse(wire.reply.body).choices[0].message.content);
      assert.deepEqual(JSON.parse(output.text), job.result);
      jobs.push({ jobId: job.id, originalBytes: intent.transport.original.bytes,
        encodedBytes: bytes.length, originalSha256: intent.sha256, encodedSha256: sha(bytes),
        outputSha256: job.outputSha256, final });
    }
    assert.equal(jobs.length, 4);
    assert(jobs.filter(j => j.final).every(j => j.originalBytes !== j.encodedBytes));
    for (const report of e.reports) {
      const wire = e.wires.find((w: any) => w.kind === 'report' && w.phase === report.phase);
      const body = verifyWire(wire); assert.equal(body.tools?.length ?? 0, 0);
      const receipt = body.messages.map((m: any) => {
        try { return JSON.parse(text(m.content)); } catch { return undefined; }
      }).find((v: any) => v?.protocol === 'LIGHTMAO_MAIN_PROGRESS_RECEIPT_V1');
      assert.deepEqual(receipt, report.receipt);
      const prefix = report.phase === 1 ? 'original' : 'current';
      for (const kind of ['stop', 'target', 'final']) {
        const tool = n.tool(prefix + '-' + kind);
        const op = receipt.receipt.operations.find((o: any) => o.archiveRef === tool.d.id); assert(op);
        const fact = op.visualObservation;
        assert.equal(!!fact, repaired);
        if (fact) {
          assert.equal(fact.jobId, tool.value.observation.id); assert.equal(fact.grantsAcceptance, false);
          assert.equal(fact.visualScore, undefined); assert.equal(fact.sourceRelation, 'matches_current');
          assert.equal(fact.sourceVersion, receipt.currentSourceVersion);
          const play = e.playtests.find((p: any) => p.id === fact.capture.playtestId);
          assert(play); assert.equal(fact.capture.id, kind === 'final' ? 'final' : play.stopEvidence.match.captureId);
          assert.equal(fact.capture.sha256, kind === 'final' ? play.screenshotSha256 : play.stopEvidence.match.captureSha256);
          assert.equal(fact.capture.seconds, kind === 'final' ? play.finalCaptureSeconds :
            play.captures.find((c: any) => c.id === fact.capture.id).seconds);
          assert.equal(fact.capture.phaseProvenance, 'game-declared-untrusted');
          assert.equal(tool.value.imageBytes, jobs.find(j => j.jobId === fact.jobId).originalBytes);
        }
      }
      if (report.phase === 2) for (const kind of ['stop', 'final']) {
        const tool = n.tool('original-get-2-' + kind);
        const fact = receipt.receipt.operations.find((o: any) => o.archiveRef === tool.d.id).visualObservation;
        assert(fact); assert.equal(fact.jobId, e.originals[kind]);
        assert.equal(fact.sourceRelation, 'different_source'); assert.equal(fact.capture, undefined);
      }
      assert.equal(receipt.currentVisualState.scoreStatus, 'current_score_not_established_in_this_receipt');
    }
    cases.push({ evidence: resolve(path), evidenceSha256: sha(await original(path)), repaired,
      traceEvents: n.count, archives: n.details.length, authenticatedChatRequests: chat.length,
      actualInputActions: 2, reportCount: e.reports.length, jobs, captures,
      nativeMissingFacts: repaired ? 0 : 6 });
    db.exec('COMMIT'); cloud.exec('COMMIT');
  } finally { db.close(); cloud.close(); }
}
for (const [path, hash] of inputs) assert.equal(sha(await readFile(path)), hash, path);
assert.equal(dirname(resolve(values.output)), resolve('docs'));
await writeFile(values.output, JSON.stringify({
  protocol: 'main-saved-image-handoff-independent-audit-v1', verified: true, cases,
  originalInputs: [...inputs].map(([path, sha256]) => ({ path, sha256 })),
  originalInputsUnchanged: true, paidCalls: 0, fullGoalComplete: false, grantsAcceptance: false,
  scope: 'Native input, screenshot transport and ordinary Main reporting; explicit loopback model content, no real-model fidelity verdict.',
}, null, 2), { flag: 'wx' });
console.log(JSON.stringify({ verified: true, cases: cases.map(c => ({
  repaired: c.repaired, traceEvents: c.traceEvents, archives: c.archives, missingFacts: c.nativeMissingFacts,
})), output: values.output }));
