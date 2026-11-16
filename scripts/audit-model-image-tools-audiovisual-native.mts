import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';

// Successor check for the six-kind builtin, with the actual frozen28
// regression as control. The old five-kind audit and all old reports remain
// unchanged. No production selector or projection function is imported.
const { values } = parseArgs({ options: {
  evidence: { type: 'string', multiple: true }, control: { type: 'string', multiple: true },
  output: { type: 'string' },
} });
assert.equal(values.evidence?.length, 2); assert.equal(values.control?.length, 2); assert(values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const key = (w: any) => JSON.stringify([w.messages, w.tools, w.tool_choice,
  w.max_tokens, w.max_completion_tokens, w.parallel_tool_calls]);
const declaration = (w: any, name: string) => w.tools.find((t: any) => t.function.name === name)?.function;
const images = (w: any): Buffer[] => w.messages.flatMap((m: any) => Array.isArray(m.content)
  ? m.content.filter((p: any) => p.type === 'image_url').map((p: any) => {
    assert(p.image_url.url.startsWith('data:image/jpeg;base64,'));
    return Buffer.from(p.image_url.url.split(',')[1], 'base64');
  }) : []);
const controls = new Map<string, any>(), summaries: any[] = [];
for (const [control, paths] of [[true, values.control!], [false, values.evidence!]] as const) {
  for (const inputPath of paths) {
    const path = resolve(inputPath), bytes = await readFile(path), e = JSON.parse(bytes.toString());
    assert.equal(e.protocol, 'lightmao-model-image-tools-native-v1');
    assert.equal(e.evaluatedRuntime.mode, 'frozen-release');
    const runtime = await authenticateReferenceRuntime(e.evaluatedRuntime.root, e.evaluatedRuntime.sha256);
    assert.equal(e.exitAuthentication.sha256, runtime.sha256);
    if (control) assert.equal(runtime.sha256, '5bb0eaad38d06e37f4c493bf7ec9f805382c032a2fc60648f8fc67f1f4bcba18');
    assert.deepEqual(e.errors, []); assert.equal(e.paidCalls, 0);
    assert.equal(e.fullGoalComplete, false); assert.equal(e.grantsAcceptance, false);
    const dbPath = join(dirname(path), 'agent/local.sqlite'), cloudPath = join(dirname(path), 'api/server.sqlite');
    const dbSha = sha(await readFile(dbPath)), cloudSha = sha(await readFile(cloudPath));
    const db = new DatabaseSync(dbPath, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
    const rows = (kind: string, database = db) => (database.prepare(
      'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid').all(kind, e.owner) as { data: string }[])
      .map(r => JSON.parse(r.data));
    const get = (kind: string, id: string, database = db) => {
      const row = database.prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
        .get(kind, e.owner, id) as { data: string } | undefined;
      assert(row, 'Missing original ' + kind + ':' + id); return JSON.parse(row.data);
    };
    const blobs = new Set<string>();
    const unpack = (v: any): any => {
      if (Array.isArray(v)) return v.map(unpack);
      if (!v || typeof v !== 'object') return v;
      if ('$media' in v) {
        const b = get('trace-blob', v.$media), raw = Buffer.from(b.data, 'base64');
        assert.equal(raw.toString('base64'), b.data);
        assert.equal(sha(raw), b.sha256); assert.equal(raw.length, b.bytes);
        assert.equal(b.id, sha(`${e.owner}\0${b.sha256}`));
        for (const k of ['mime', 'bytes', 'sha256']) assert.equal(b[k], v[k]);
        blobs.add(b.id);
        assert(['data-url', 'base64'].includes(v.encoding));
        return v.encoding === 'data-url' ? `data:${b.mime};base64,${b.data}` : b.data;
      }
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unpack(x)]));
    };
    const payload = (event: any) => {
      const p = get('trace-payload', event.payloadRef);
      assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
      return unpack(JSON.parse(p.text));
    };
    try {
      for (const [field, kind] of [['traces', 'trace-event'], ['traceHeads', 'trace-head'],
        ['tracePayloads', 'trace-payload'], ['details', 'tool-detail'], ['toolPayloads', 'tool-payload']])
        assert.deepEqual(e[field], rows(kind));
      assert.deepEqual(e.final, get('run', e.final.id)); assert.equal(e.final.status, 'completed');
      const source = await readFile(e.sourceFile);
      assert.equal(sha(source), e.asset.sha256); assert.equal(source.length, e.asset.size);
      const events = rows('trace-event'), archives: any[] = [], chains: any[] = [];
      for (const h of rows('trace-head')) {
        const chain = events.filter(v => v.traceId === h.id).sort((a, b) => a.sequence - b.sequence);
        let previous = '';
        for (const [i, event] of chain.entries()) {
          const { hash, ...body } = event;
          assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
          assert.equal(sha(JSON.stringify(body)), hash); previous = hash;
          if (event.payloadRef) payload(event);
          if (event.kind === 'tool.finished' && event.toolDetailRef) {
            const d = get('tool-detail', event.toolDetailRef), p = get('tool-payload', d.id);
            assert.equal(sha(p.text), d.sha256); assert.equal(d.name, event.name);
            assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
            const value = JSON.parse(p.text); assert.equal(value.isError, d.isError);
            archives.push({ d, value, event });
          }
        }
        assert.equal(chain.length, h.sequence); assert.equal(previous, h.lastHash);
        chains.push({ traceId: h.id, events: chain.length, lastHash: previous });
      }
      assert.equal(archives.length, e.details.length);
      assert.equal(chains.reduce((n, c) => n + c.events, 0), events.length);
      const gateway = new Set<any>(e.gatewayWires), upstream = new Set<any>(e.wires), witnessed: any[] = [];
      for (const event of events.filter(v => v.kind === 'model.request')) {
        const declared = payload(event);
        const sent = events.find(v => v.kind === 'model.http_request' && v.traceId === event.traceId && v.spanId === event.spanId);
        assert(sent);
        const info = payload(sent);
        const g = [...gateway].find(w => w.sha256 === info.requestBody.sha256); assert(g); gateway.delete(g);
        assert.equal(sha(g.body), g.sha256); assert.equal(Buffer.byteLength(g.body), g.bytes);
        assert.equal(g.bytes, info.requestBody.bytes);
        const received = JSON.parse(g.body), u = [...upstream].find(w => key(JSON.parse(w.body)) === key(received));
        assert(u); upstream.delete(u); assert.equal(sha(u.body), u.sha256); assert.equal(Buffer.byteLength(u.body), u.bytes);
        const actual = JSON.parse(u.body);
        assert.equal(key(declared), key(received)); assert.equal(key(actual), key(received));
        const declarations = events.filter(v => v.kind === 'context.tools.declared' &&
          v.traceId === event.traceId && v.spanId === event.spanId);
        assert.equal(declarations.length, 1);
        assert.deepEqual(payload(declarations[0]).tools, received.tools.map((t: any) => t.function.name));
        assert.equal(events.filter(v => v.kind === 'context.budget' &&
          v.traceId === event.traceId && v.spanId === event.spanId).length, 1);
        const index = e.wires.indexOf(u), seen = e.seen[index];
        assert.equal(seen.model, actual.model); assert.deepEqual(images(actual).map(sha), seen.images);
        witnessed.push({ event, actual, seen });
      }
      assert.equal(gateway.size, 0); assert.equal(upstream.size, 0);
      const main = witnessed.filter(w => w.seen.role === 'main'), child = witnessed.filter(w => w.seen.role === 'child');
      assert.equal(main.length, 4); assert.equal(main[0].actual.model, 'deepseek-v4-1-flash-261017');
      const attachment = declaration(main[0].actual, 'analyze_attachment');
      const capture = declaration(main[0].actual, 'inspect_playtest_capture');
      assert(attachment && capture && capture.parameters.properties.timelineView);
      assert.equal(attachment.parameters.properties.view?.const, undefined);
      assert.deepEqual(capture.parameters.properties.captureKind.anyOf.map((b: any) => b.const),
        control ? ['image', 'pixels', 'audio', 'rendering', 'video', 'audiovisual'] :
          ['image', 'audio', 'rendering', 'video', 'audiovisual']);
      assert.equal(capture.description.includes('captureKind:pixels'), control);
      const reads = archives.filter(a => a.d.name === 'analyze_attachment');
      assert.deepEqual(reads.map(r => r.d.isError), e.scenario === 'hot-switch' ? [false, true] : [false]);
      for (const read of reads) {
        assert.deepEqual(read.value.arguments, { assetId: e.asset.id, view: 'pixels' });
        assert.equal(read.value.receivedArguments, undefined);
        const response = events.find(v => v.kind === 'model.attempt.finished' &&
          v.traceId === read.event.traceId && v.payloadRef && payload(v).content?.some((p: any) =>
            p.type === 'toolCall' && p.id === read.d.toolCallId));
        assert(response);
        const call = payload(response).content.find((p: any) =>
          p.type === 'toolCall' && p.id === read.d.toolCallId);
        assert.deepEqual(call.arguments, read.value.arguments);
        const imageParts = read.value.result.content.filter((p: any) => p.type === 'image');
        if (read.d.isError) {
          assert.equal(imageParts.length, 0);
          assert(JSON.stringify(read.value.result.content).includes('此次未下载图像或提交感知'));
          continue;
        }
        const receipt = read.value.result.details.directImageRead;
        assert.equal(receipt.protocol, 'direct-image-read-v1');
        assert.deepEqual(receipt.source, {
          kind: 'attachment', assetId: e.asset.id, assetSha256: sha(source),
        });
        assert.equal(receipt.sample.sourceSha256, sha(source));
        assert.equal(receipt.localRead, true); assert.equal(receipt.perceptionSubmitted, false);
        assert.equal(receipt.understanding, 'not-verified');
        assert.equal(imageParts.length, 1); assert.equal(imageParts[0].mimeType, 'image/jpeg');
        const jpeg = Buffer.from(imageParts[0].data, 'base64');
        assert.equal(sha(jpeg), receipt.sample.sampleSha256);
        assert.equal(jpeg.length, receipt.sample.bytes); assert(jpeg.length <= 48000);
        assert.equal(jpeg.readUInt16BE(0), 0xffd8); assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
        const consumer = witnessed.find(w => w.event.traceId === read.event.traceId &&
          w.actual.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === read.d.toolCallId));
        assert(consumer); assert.equal(consumer.actual.model, 'kimi-k3-1-pro-261024');
        assert(images(consumer.actual).some(bytes => sha(bytes) === receipt.sample.sampleSha256));
      }
      if (e.scenario === 'hot-switch') {
        assert.deepEqual(main.map(w => w.actual.model), [
          'deepseek-v4-1-flash-261017', 'kimi-k3-1-pro-261024', 'kimi-k3-1-pro-261024', 'deepseek-v4-1-flash-261017']);
        assert.equal(images(main[2].actual).length, 1); assert.equal(images(main[3].actual).length, 0);
        assert.equal(e.downloads, e.downloadsBeforeRejectedCall);
        assert.equal(main[3].seen.downloads, main[2].seen.downloads);
        assert(JSON.stringify(main[3].actual.messages).includes('此次未下载图像或提交感知'));
      } else {
        assert.equal(child.length, 2); assert.equal(child[0].actual.model, 'kimi-k3-1-pro-261024');
        assert.equal(images(child[1].actual).length, 1);
        assert.equal(declaration(child[0].actual, 'inspect_playtest_capture'), undefined);
        assert.deepEqual(e.tasks, rows('subagent-task'));
        assert.equal(e.tasks.length, 1); assert.equal(e.tasks[0].status, 'reported');
        const attempt = get('subagent-execution-attempt', reads[0].d.runId);
        const { sha256, ...attemptBody } = attempt;
        assert.equal(sha(JSON.stringify(attemptBody)), sha256);
        assert.equal(attempt.taskId, e.tasks[0].id); assert.equal(attempt.ownerId, e.owner);
        assert.equal(attempt.projectId, e.project.id);
        assert.equal(reads[0].d.projectId, e.tasks[0].branchProjectId);
      }
      for (const kind of ['perception-job', 'generation', 'generation-job']) assert.equal(rows(kind, cloud).length, 0);
      assert.equal(rows('playtest').length, 0);
      if (control) { assert(!controls.has(e.scenario)); controls.set(e.scenario, { capture, attachment }); }
      else {
        const original = controls.get(e.scenario); assert(original);
        assert.deepEqual(attachment, original.attachment);
        assert.deepEqual(capture.parameters, { ...original.capture.parameters, properties: {
          ...original.capture.parameters.properties, captureKind: {
            ...original.capture.parameters.properties.captureKind,
            anyOf: original.capture.parameters.properties.captureKind.anyOf.filter((b: any) => b.const !== 'pixels'),
          },
        } });
        const pixelPrefix = 'captureKind:pixels with playtestId and optional captureId reads the exact saved screenshot as a bounded JPEG for an image-capable current Agent. Local only: no perception submission, recapture or acceptance. Missing capture/target/stop never falls back. ';
        assert(original.capture.description.startsWith(pixelPrefix));
        assert.deepEqual({ ...capture, description: original.capture.description,
          parameters: original.capture.parameters }, original.capture);
        assert.equal(capture.description,
          '当前Agent只接收文本；captureKind:image可提交真实截图给独立视觉模型。' +
          original.capture.description.slice(pixelPrefix.length));
      }
      summaries.push({ evidence: path, evidenceSha256: sha(bytes), scenario: e.scenario, control, runtime,
        chains, events: events.length, archives: archives.length, requests: witnessed.length,
        traceMediaBlobsAuthenticated: blobs.size, onlyPixelsRemoved: !control, audiovisualPreserved: true,
        fullGatewayBytesAuthenticated: true, upstreamBytesAuthenticated: true,
        declarationsMatchOriginalTrace: true, actualJpegAuthenticated: true,
        liveModelRejection: e.scenario === 'hot-switch',
        exitAuthentication: await authenticateReferenceRuntime(runtime.root, runtime.sha256),
        databases: [{ path: dbPath, sha256: dbSha }, { path: cloudPath, sha256: cloudSha }] });
    } finally { db.close(); cloud.close(); }
    assert.equal(sha(await readFile(dbPath)), dbSha); assert.equal(sha(await readFile(cloudPath)), cloudSha);
  }
}
await writeFile(resolve(values.output!), JSON.stringify({
  protocol: 'lightmao-model-image-tools-audiovisual-native-audit-v1', verified: true, summaries,
  originalDatabasesReadOnly: true, originalFiveKindAuditUnchanged: true,
  paidCallsByThisAuditor: 0, evaluatedCaseWrites: 0,
  paidCalls: 0, fullGoalComplete: false, grantsAcceptance: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: values.output, cases: summaries.length, verified: true }));
