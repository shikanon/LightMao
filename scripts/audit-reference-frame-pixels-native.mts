import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { generationImageDimensions } from '../packages/shared/generation-layers.ts';
import { referenceWindowIntentSchema } from '../apps/agent/reference-window-contract.ts';

// Audit existing raw databases and request bytes. No Store/migration, tool
// execution, media decode, provider call, or evaluated-project mutation.
const { values } = parseArgs({ options: {
  evidence: { type: 'string', multiple: true }, output: { type: 'string' },
} });
assert.equal(values.evidence?.length, 4); assert(values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const key = (w: any) => JSON.stringify([w.messages, w.tools, w.tool_choice,
  w.max_tokens, w.max_completion_tokens, w.parallel_tool_calls]);
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const images = (body: any): Buffer[] => body.messages.flatMap((m: any) => Array.isArray(m.content)
  ? m.content.filter((p: any) => p.type === 'image_url').map((p: any) => {
    assert(p.image_url.url.startsWith('data:image/jpeg;base64,'));
    const encoded = p.image_url.url.split(',')[1], bytes = Buffer.from(encoded, 'base64');
    assert.equal(bytes.toString('base64'), encoded); return bytes;
  }) : []);
const summaries: any[] = [], seen = new Set<string>();
for (const input of values.evidence!) {
  const path = resolve(input), raw = await readFile(path), e = JSON.parse(raw.toString());
  assert.equal(e.protocol, 'native-reference-frame-pixels-v1');
  assert(['source', 'dist'].includes(e.runtime)); assert(['image-main', 'smart-art-child'].includes(e.scenario));
  assert(!seen.has(e.runtime + '/' + e.scenario)); seen.add(e.runtime + '/' + e.scenario);
  assert.equal(e.passed, true); assert.deepEqual(e.errors, []);
  assert.equal(e.fixtureAuthored, true); assert.equal(e.realProviderCalls, 0);
  assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.grantsAcceptance, false); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const file of e.sourceAtEnd) assert.equal(sha(await readFile(file.path)), file.sha256);
  const dbPath = join(dirname(path), 'agent/local.sqlite'), cloudPath = join(dirname(path), 'api/server.sqlite');
  const dbBefore = sha(await readFile(dbPath)), cloudBefore = sha(await readFile(cloudPath));
  const db = new DatabaseSync(dbPath, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
  db.exec('BEGIN'); cloud.exec('BEGIN');
  const rows = (kind: string, database = db): any[] => (database.prepare(
    'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid').all(kind, e.owner) as { data: string }[])
    .map(r => JSON.parse(r.data));
  const get = (kind: string, id: string, database = db) => {
    const r = database.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?').get(kind, id, e.owner) as any;
    assert(r, `${kind}:${id}`); return JSON.parse(r.data);
  };
  const unpack = (v: any): any => {
    if (Array.isArray(v)) return v.map(unpack);
    if (!v || typeof v !== 'object') return v;
    if ('$media' in v) {
      const blob = get('trace-blob', v.$media), bytes = Buffer.from(blob.data, 'base64');
      assert.equal(bytes.toString('base64'), blob.data); assert.equal(sha(bytes), blob.sha256);
      assert.equal(bytes.length, blob.bytes); assert.equal(blob.id, sha(`${e.owner}\0${blob.sha256}`));
      for (const f of ['mime', 'bytes', 'sha256']) assert.equal(blob[f], v[f]);
      assert(['base64', 'data-url'].includes(v.encoding));
      return v.encoding === 'base64' ? blob.data : `data:${blob.mime};base64,${blob.data}`;
    }
    return Object.fromEntries(Object.entries(v).map(([k, value]) => [k, unpack(value)]));
  };
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
    return unpack(JSON.parse(p.text));
  };
  try {
    for (const [kind, expected] of Object.entries(e.nativeRecords)) assert.deepEqual(rows(kind), expected);
    assert.deepEqual(get('run', e.final.id), e.final); assert.equal(e.final.status, 'completed');
    assert.equal(e.final.sessionId, e.session.id);
    assert.deepEqual(e.snapshotAfter, e.snapshotBefore);
    assert.deepEqual(e.assetsAfter, e.assetsBefore); assert.deepEqual(e.effects, []);
    for (const snapshot of e.snapshotAfter) assert.deepEqual(rows(snapshot.kind), snapshot.records);
    assert.deepEqual(rows('asset', cloud), e.assetsAfter);
    assert.equal(rows('perception-job', cloud).length, 0); assert.equal(rows('generation', cloud).length, 0);
    assert.equal(rows('playtest').length, 0);
    const { ownerId: _owner, ...reference } = get('reference-media', e.reference.id);
    assert.deepEqual(reference, e.reference);
    const intent = get('reference-window-observation-intent', e.seed.id);
    assert.deepEqual(intent, e.seed); assert.equal(intent.jobId, undefined);
    const folder = join(dirname(path), 'agent/reference-media', sha(e.owner), reference.id);
    const original = await readFile(join(folder, 'original'));
    assert.equal(sha(original), reference.sha256); assert.equal(original.length, reference.bytes);
    assert.equal(sha(await readFile('examples/游戏录屏.mp4')), reference.sha256);
    const manifestBytes = await readFile(join(folder, 'motion-windows', intent.id, 'video-sample.json'));
    const sample = referenceWindowIntentSchema.shape.sample.parse(JSON.parse(manifestBytes.toString()));
    assert.deepEqual(sample, intent.sample);
    for (const file of e.files) {
      const bytes = await readFile(file.path); assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
    }
    const events = rows('trace-event'), heads = rows('trace-head'), archives: any[] = [], links = new Set<string>();
    for (const head of heads) {
      let previous = '';
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      for (const [i, event] of chain.entries()) {
        const { hash, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(digest(body), hash); previous = hash;
        if (event.payloadRef) payload(event);
        if (event.kind === 'tool.finished' && event.toolDetailRef) {
          assert(!links.has(event.toolDetailRef)); links.add(event.toolDetailRef);
          const detail = get('tool-detail', event.toolDetailRef), p = get('tool-payload', detail.id);
          assert.equal(sha(p.text), detail.sha256);
          assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
          assert.equal(detail.name, event.name);
          const value = JSON.parse(p.text); assert.equal(value.isError, detail.isError);
          archives.push({ detail, value, event });
        }
      }
      assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
    }
    assert.equal(heads.reduce((n, h) => n + h.sequence, 0), events.length);
    assert.deepEqual(links, new Set(rows('tool-detail').map(d => d.id)));
    const requests = events.filter(v => v.kind === 'model.request'), gatewayRemaining = new Set(e.gatewayWires);
    const upstreamRemaining = new Set(e.wires), wires: any[] = [];
    assert.equal(requests.length, e.wires.length); assert.equal(requests.length, e.gatewayWires.length);
    for (const event of requests) {
      const http = events.filter(v => v.kind === 'model.http_request' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(http.length, 1);
      const sent = payload(http[0]), declared = payload(event);
      assert.match(sent.endpoint.origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
      const gateway: any = [...gatewayRemaining].find((v: any) => v.sha256 === sent.requestBody.sha256);
      assert(gateway); gatewayRemaining.delete(gateway);
      assert.equal(sha(gateway.body), gateway.sha256); assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
      assert.equal(sent.requestBody.bytes, gateway.bytes);
      const received = JSON.parse(gateway.body);
      const upstream: any = [...upstreamRemaining].find((v: any) => key(JSON.parse(v.body)) === key(received));
      assert(upstream); upstreamRemaining.delete(upstream);
      assert.equal(sha(upstream.body), upstream.sha256); assert.equal(Buffer.byteLength(upstream.body), upstream.bytes);
      assert.equal(sha(upstream.reply), upstream.replySha256);
      const actual = JSON.parse(upstream.body);
      assert.equal(key(received), key(declared)); assert.equal(key(actual), key(received));
      const tools = events.filter(v => v.kind === 'context.tools.declared' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(tools.length, 1); assert.deepEqual(payload(tools[0]).tools, received.tools.map((t: any) => t.function.name));
      const budget = events.filter(v => v.kind === 'context.budget' && v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(budget.length, 1);
      const pixelFn = received.tools.find((t: any) => t.function.name === 'inspect_reference_frame')?.function;
      const imageRole = upstream.role === 'child' || e.scenario === 'image-main';
      assert.equal(!!pixelFn, imageRole);
      assert.equal(actual.model, imageRole ? 'kimi-k3-1-pro-261024' : 'deepseek-v4-1-flash-261017');
      if (pixelFn) assert.deepEqual(pixelFn.parameters.required, ['referenceId', 'frameId']);
      assert(images(actual).length <= 2);
      wires.push({ event, actual, upstream });
    }
    assert.equal(gatewayRemaining.size, 0); assert.equal(upstreamRemaining.size, 0);
    const reads = archives.filter(a => a.detail.name === 'inspect_reference_frame'), decoded: any[] = [];
    assert.equal(reads.length, e.scenario === 'image-main' ? 2 : 3);
    assert.equal(reads.filter(r => !r.detail.isError).length, 2);
    for (const read of reads) {
      const a = read.value.arguments;
      assert.deepEqual(Object.keys(a).sort(), ['frameId', 'referenceId', 'windowIntentId']);
      assert.equal(a.referenceId, reference.id); assert.equal(a.windowIntentId, intent.id);
      const response = events.filter(v => v.kind === 'model.attempt.finished' &&
        v.traceId === read.event.traceId && v.payloadRef).map(payload)
        .find(v => v.content?.some((p: any) => p.type === 'toolCall' && p.id === read.detail.toolCallId));
      assert(response);
      assert.deepEqual(response.content.find((p: any) => p.type === 'toolCall' && p.id === read.detail.toolCallId).arguments, a);
      if (read.detail.isError) {
        assert.equal(e.scenario, 'smart-art-child'); assert(!read.value.result.content.some((p: any) => p.type === 'image'));
        assert(JSON.stringify(read.value.result).includes('未声明图像输入')); continue;
      }
      const receipt = read.value.result.details.directImageRead, source = receipt.source;
      assert.equal(receipt.protocol, 'direct-image-read-v1'); assert.equal(source.kind, 'reference-frame');
      assert.equal(receipt.perceptionSubmitted, false); assert.equal(receipt.understanding, 'not-verified');
      assert.equal(receipt.coverage, 'one-normalized-still-image'); assert.equal(receipt.localRead, true);
      assert.equal(source.sourceSha256, reference.sha256); assert.equal(source.referenceMetadataSha256, digest(reference));
      assert.deepEqual(source.sourceDimensions, { width: reference.width, height: reference.height });
      assert.equal(source.frameId, a.frameId); assert.equal(source.referenceId, a.referenceId);
      const frame = sample.frames[Number(a.frameId.slice(6))], saved = await readFile(
        join(folder, 'motion-windows', intent.id, a.frameId + '.jpg'));
      assert.equal(sha(saved), frame.sha256); assert.equal(saved.length, frame.bytes);
      const dimensions = generationImageDimensions(saved);
      assert.deepEqual(source.savedDimensions, { width: dimensions.width, height: dimensions.height });
      assert.equal(source.pixelsSha256, frame.sha256); assert.equal(source.pixelsBytes, frame.bytes);
      assert.equal(source.seconds, frame.seconds); assert.equal(source.requestedSeconds, frame.requestedSeconds);
      assert.equal(source.timeEvidence, 'saved-window-decoder-record');
      assert.deepEqual(source.window, {
        intentId: intent.id, intentSha256: digest(intent), sampleSha256: digest(sample),
        manifestSha256: sha(manifestBytes), decoderSha256: sample.decoderSha256,
        startSeconds: sample.window.startSeconds, durationSeconds: sample.window.durationSeconds,
        crop: sample.window.crop || null,
      });
      assert.equal(receipt.sample.sourceSha256, frame.sha256);
      const content = read.value.result.content.filter((p: any) => p.type === 'image');
      assert.equal(content.length, 1); assert.equal(content[0].mimeType, 'image/jpeg');
      const jpeg = Buffer.from(content[0].data, 'base64'), d = generationImageDimensions(jpeg);
      assert.equal(jpeg.toString('base64'), content[0].data); assert.equal(sha(jpeg), receipt.sample.sampleSha256);
      assert.equal(jpeg.length, receipt.sample.bytes); assert(jpeg.length <= 48000);
      assert.equal(d.width, receipt.sample.width); assert.equal(d.height, receipt.sample.height);
      const consumed = wires.find(w => w.event.traceId === read.event.traceId &&
        w.actual.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === read.detail.toolCallId));
      assert(consumed); assert(images(consumed.actual).some(b => sha(b) === receipt.sample.sampleSha256));
      const consumedMessage = consumed.actual.messages.find((m: any) =>
        m.role === 'tool' && m.tool_call_id === read.detail.toolCallId);
      assert(text(consumedMessage.content).includes(JSON.stringify(receipt)),
        'The next model request must retain the entire source/sample receipt, including coordinates and times');
      assert(JSON.stringify(consumed.actual.messages).includes(source.pixelsSha256));
      assert(JSON.stringify(consumed.actual.messages).includes(source.window.manifestSha256));
      if (e.scenario === 'smart-art-child') {
        const task = rows('subagent-task')[0], attempt = get('subagent-execution-attempt', read.detail.runId);
        const { sha256, ...attemptBody } = attempt;
        assert.equal(digest(attemptBody), sha256); assert.equal(attempt.taskId, task.id);
        assert.equal(task.status, 'reported'); assert.equal(task.projectId, reference.projectId);
        assert.equal(read.detail.projectId, task.branchProjectId);
        const head = heads.find(h => h.id === read.event.traceId); assert(head);
        assert.equal(head.kind, 'subagent'); assert.equal(head.parentTraceId, e.final.id);
      }
      decoded.push({ source, sample: receipt.sample, consumedRequestSha256: consumed.upstream.sha256 });
    }
    assert.equal(e.frameReads, 4);
    assert(e.visible.every((v: any) => v.page.frames.some((f: any) => f.frameSelection.referenceId === reference.id)));
    const lastImageWire = wires.filter(w => w.upstream.role === (e.scenario === 'image-main' ? 'main' : 'child'))
      .sort((a, b) => a.upstream.count - b.upstream.count).at(-1);
    assert.equal(images(lastImageWire.actual).length, 2);
    summaries.push({ runtime: e.runtime, scenario: e.scenario, evidenceSha256: sha(raw), evidencePath: path,
      sourceAtEnd: e.sourceAtEnd, requests: requests.length, events: events.length, archives: archives.length,
      traceChains: heads.map(h => ({ id: h.id, events: h.sequence, lastHash: h.lastHash })),
      authenticatedReads: decoded, defaultTextMainStaleCallRejected: e.scenario === 'smart-art-child',
      traceAndFullHttpBodiesMatch: true, actualJpegBytesMatch: true,
      originalReferenceAndManifestsUnchanged: true, noReadMediaHttpEffects: true,
      fixtureAuthored: true, realProviderCalls: 0, grantsAcceptance: false });
    db.exec('COMMIT'); cloud.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); cloud.exec('ROLLBACK'); throw err; }
  finally { db.close(); cloud.close(); }
  assert.equal(sha(await readFile(dbPath)), dbBefore); assert.equal(sha(await readFile(cloudPath)), cloudBefore);
}
await writeFile(values.output!, JSON.stringify({
  protocol: 'native-reference-frame-pixels-audit-v1', summaries,
  originalDatabasesReadOnly: true, paidCallsByThisAuditor: 0,
  grantsAcceptance: false, fullGoalComplete: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: values.output, cases: summaries.length,
  requests: summaries.reduce((n, s) => n + s.requests, 0), events: summaries.reduce((n, s) => n + s.events, 0) }));
