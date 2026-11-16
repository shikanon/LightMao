import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';

// Original native databases and bytes only. No Store, migrations, image model,
// engine replay, tool execution, or writes into any evaluated project.
const { values } = parseArgs({ options: {
  evidence: { type: 'string', multiple: true },
  control: { type: 'string', multiple: true },
  output: { type: 'string' },
} });
assert.equal(values.evidence?.length, 2);
assert.equal(values.control?.length, 2);
assert(values.output);
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const text = (value: any): string => typeof value === 'string' ? value :
  Array.isArray(value) ? value.map(p => text(p.text)).join('\n') : JSON.stringify(value);
const declaration = (wire: any, name: string) => wire.tools.find((t: any) => t.function.name === name)?.function;
const images = (wire: any): Buffer[] => wire.messages.flatMap((m: any) =>
  Array.isArray(m.content) ? m.content.filter((p: any) => p.type === 'image_url').map((p: any) => {
    assert(p.image_url.url.startsWith('data:image/jpeg;base64,'));
    return Buffer.from(p.image_url.url.split(',')[1], 'base64');
  }) : []);
const deepseek = 'deepseek-v4-1-flash-261017', kimi = 'kimi-k3-1-pro-261024';
const key = (wire: any) => JSON.stringify([wire.messages, wire.tools, wire.tool_choice,
  wire.max_tokens, wire.max_completion_tokens, wire.parallel_tool_calls]);
const controls = new Map<string, any>();
const summaries: any[] = [];

async function audit(path: string, control: boolean) {
  path = resolve(path);
  const raw = await readFile(path), e = JSON.parse(raw.toString());
  assert.equal(e.protocol, 'lightmao-model-image-tools-native-v1');
  const runtime = e.evaluatedRuntime?.mode === 'frozen-release'
    ? await authenticateReferenceRuntime(e.evaluatedRuntime.root, e.evaluatedRuntime.sha256) : undefined;
  if (runtime) {
    assert.equal(runtime.fileCount, e.evaluatedRuntime.fileCount);
    assert.equal(e.exitAuthentication.sha256, runtime.sha256);
  }
  assert(['hot-switch', 'smart-art-child'].includes(e.scenario));
  assert.deepEqual(e.errors, []);
  assert.equal(e.paidCalls, 0); assert.equal(e.evaluatedCaseWrites, 0);
  assert.equal(e.grantsAcceptance, false); assert.equal(e.fullGoalComplete, false);
  const db = new DatabaseSync(join(dirname(path), 'agent/local.sqlite'), { readOnly: true });
  const cloud = new DatabaseSync(join(dirname(path), 'api/server.sqlite'), { readOnly: true });
  db.exec('BEGIN'); cloud.exec('BEGIN');
  const rows = (kind: string, database = db) => (database.prepare(
    'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
  ).all(kind, e.owner) as { data: string }[]).map(r => JSON.parse(r.data));
  const get = (kind: string, id: string, database = db) => {
    const row = database.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, e.owner) as { data: string } | undefined;
    assert(row, `Missing original ${kind}:${id}`);
    return JSON.parse(row.data);
  };
  const media = new Set<string>();
  const unpack = (value: any): any => {
    if (Array.isArray(value)) return value.map(unpack);
    if (!value || typeof value !== 'object') return value;
    if ('$media' in value) {
      const blob = get('trace-blob', value.$media), bytes = Buffer.from(blob.data, 'base64');
      assert.equal(bytes.toString('base64'), blob.data);
      assert.equal(sha(bytes), blob.sha256); assert.equal(bytes.length, blob.bytes);
      assert.equal(blob.id, sha(`${e.owner}\0${blob.sha256}`));
      for (const field of ['mime', 'bytes', 'sha256']) assert.equal(blob[field], value[field]);
      assert(['data-url', 'base64'].includes(value.encoding));
      media.add(blob.id);
      return value.encoding === 'data-url' ? `data:${blob.mime};base64,${blob.data}` : blob.data;
    }
    return Object.fromEntries(Object.entries(value).map(([field, child]) => [field, unpack(child)]));
  };
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256);
    assert.equal(event.payloadSha256, p.sha256);
    return unpack(JSON.parse(p.text));
  };
  try {
    for (const [field, kind] of [['traces', 'trace-event'], ['traceHeads', 'trace-head'],
      ['tracePayloads', 'trace-payload'], ['details', 'tool-detail'], ['toolPayloads', 'tool-payload']])
      assert.deepEqual(e[field], rows(kind));
    assert.deepEqual(e.final, get('run', e.final.id));
    assert.equal(e.final.status, 'completed');
    assert.equal(e.final.sessionId, e.sessionId);
    const { object: storedObject, ...publicAsset } = get('asset', e.asset.id, cloud);
    assert.deepEqual(e.asset, publicAsset);
    assert.deepEqual(storedObject, { driver: 'oss', key: `${e.owner}/${e.asset.id}` });
    const source = await readFile(e.sourceFile);
    assert.equal(sha(source), e.asset.sha256); assert.equal(source.length, e.asset.size);
    const session = get('session', e.sessionId);
    assert(session.projectId === e.project.id);
    const events = rows('trace-event'), heads = rows('trace-head'), linked = new Set<string>();
    const archives: any[] = [], chains: any[] = [];
    for (const head of heads) {
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(sha(JSON.stringify(body)), hash); previous = hash;
        if (event.payloadRef) payload(event);
        if (event.kind === 'tool.finished' && event.toolDetailRef) {
          assert(!linked.has(event.toolDetailRef)); linked.add(event.toolDetailRef);
          const detail = get('tool-detail', event.toolDetailRef), p = get('tool-payload', detail.id);
          assert.equal(sha(p.text), detail.sha256);
          assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
          assert.equal(detail.name, event.name);
          const value = JSON.parse(p.text);
          assert.equal(value.isError, detail.isError);
          archives.push({ detail, value, event });
        }
      }
      assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
      chains.push({ traceId: head.id, kind: head.kind, events: chain.length, lastHash: previous });
    }
    assert.equal(chains.reduce((n, chain) => n + chain.events, 0), events.length);
    assert.deepEqual(linked, new Set(e.details.map((d: any) => d.id)));
    const requests = events.filter(v => v.kind === 'model.request');
    assert.equal(requests.length, e.gatewayWires.length); assert.equal(requests.length, e.wires.length);
    const remainingGateway = new Set(e.gatewayWires), remainingUpstream = new Set(e.wires);
    const wires: any[] = [];
    for (const event of requests) {
      const http = events.filter(v => v.kind === 'model.http_request' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(http.length, 1);
      const sent = payload(http[0]), declared = payload(event);
      assert.match(sent.endpoint.origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
      const gateway: any = [...remainingGateway].find((g: any) => g.sha256 === sent.requestBody.sha256);
      assert(gateway); remainingGateway.delete(gateway);
      assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
      assert.equal(sha(gateway.body), gateway.sha256);
      assert.equal(sent.requestBody.bytes, gateway.bytes);
      const received = JSON.parse(gateway.body);
      const upstream: any = [...remainingUpstream].find((u: any) => key(JSON.parse(u.body)) === key(received));
      assert(upstream); remainingUpstream.delete(upstream);
      assert.equal(Buffer.byteLength(upstream.body), upstream.bytes); assert.equal(sha(upstream.body), upstream.sha256);
      const actual = JSON.parse(upstream.body);
      assert.equal(key(declared), key(received)); assert.equal(key(actual), key(received));
      const toolNames = received.tools.map((t: any) => t.function.name);
      const toolsEvent = events.filter(v => v.kind === 'context.tools.declared' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(toolsEvent.length, 1);
      assert.deepEqual(payload(toolsEvent[0]).tools, toolNames);
      const budget = events.filter(v => v.kind === 'context.budget' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(budget.length, 1);
      const index = e.wires.indexOf(upstream);
      assert.equal(e.seen[index].model, actual.model);
      assert.deepEqual(images(actual).map(sha), e.seen[index].images);
      wires.push({ event, actual, seen: e.seen[index] });
    }
    assert.equal(remainingGateway.size, 0); assert.equal(remainingUpstream.size, 0);
    const main = wires.filter(w => w.seen.role === 'main'), child = wires.filter(w => w.seen.role === 'child');
    assert.equal(main.length, 4);
    const first = main[0].actual;
    assert.equal(first.model, deepseek);
    const attachment = declaration(first, 'analyze_attachment'), capture = declaration(first, 'inspect_playtest_capture');
    assert(attachment && capture);
    assert.equal(attachment.parameters.properties.view?.const, control ? 'pixels' : undefined);
    assert.deepEqual(capture.parameters.properties.captureKind.anyOf.map((v: any) => v.const),
      control ? ['image', 'pixels', 'audio', 'rendering', 'video'] : ['image', 'audio', 'rendering', 'video']);
    assert.equal(attachment.description.includes('view:"pixels"'), control);
    assert.equal(capture.description.includes('captureKind:pixels'), control);
    const reads = archives.filter(a => a.detail.name === 'analyze_attachment');
    assert.equal(reads.length, e.scenario === 'hot-switch' ? 2 : 1);
    for (const read of reads) {
      assert.deepEqual(read.value.arguments, { assetId: e.asset.id, view: 'pixels' });
      assert.equal(read.value.receivedArguments, undefined);
      const originalResponse = events.find(v => v.kind === 'model.attempt.finished' &&
        v.traceId === read.event.traceId && v.payloadRef && payload(v).content?.some((p: any) =>
          p.type === 'toolCall' && p.id === read.detail.toolCallId));
      assert(originalResponse);
      const call = payload(originalResponse).content.find((p: any) => p.type === 'toolCall' &&
        p.id === read.detail.toolCallId);
      assert.deepEqual(call.arguments, read.value.arguments);
      if (read.detail.isError) {
        assert.equal(read.value.result.content.some((p: any) => p.type === 'image'), false);
        assert(text(read.value.result.content).includes('此次未下载图像或提交感知'));
        continue;
      }
      const receipt = read.value.result.details.directImageRead;
      assert.equal(receipt.protocol, 'direct-image-read-v1');
      assert.deepEqual(receipt.source, { kind: 'attachment', assetId: e.asset.id, assetSha256: sha(source) });
      assert.equal(receipt.sample.sourceSha256, sha(source));
      assert.equal(receipt.localRead, true); assert.equal(receipt.perceptionSubmitted, false);
      assert.equal(receipt.understanding, 'not-verified');
      const content = read.value.result.content.filter((p: any) => p.type === 'image');
      assert.equal(content.length, 1); assert.equal(content[0].mimeType, 'image/jpeg');
      const jpeg = Buffer.from(content[0].data, 'base64');
      assert.equal(sha(jpeg), receipt.sample.sampleSha256);
      assert.equal(jpeg.length, receipt.sample.bytes); assert(jpeg.length <= 48000);
      assert.equal(jpeg.readUInt16BE(0), 0xffd8); assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
      const consumed = wires.find(w => w.event.traceId === read.event.traceId &&
        w.actual.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === read.detail.toolCallId));
      assert(consumed); assert.equal(consumed.actual.model, kimi);
      assert(images(consumed.actual).some(bytes => sha(bytes) === receipt.sample.sampleSha256));
      assert(JSON.stringify(consumed.actual.messages).includes(receipt.sample.sampleSha256));
    }
    if (e.scenario === 'hot-switch') {
      assert.equal(child.length, 0);
      assert.deepEqual(main.map(w => w.actual.model), [deepseek, kimi, kimi, deepseek]);
      assert.deepEqual(reads.map(r => r.detail.isError), [false, true]);
      assert.equal(images(main[2].actual).length, 1); assert.equal(images(main[3].actual).length, 0);
      assert.equal(e.downloads, e.downloadsBeforeRejectedCall);
      assert.equal(main[3].seen.downloads, main[2].seen.downloads);
      assert(JSON.stringify(main[3].actual.messages).includes('此次未下载图像或提交感知'));
      assert.equal(declaration(main[1].actual, 'analyze_attachment').parameters.properties.view.const, 'pixels');
      assert.equal(declaration(main[3].actual, 'analyze_attachment').parameters.properties.view?.const,
        control ? 'pixels' : undefined);
    } else {
      assert.equal(child.length, 2); assert(main.every(w => w.actual.model === deepseek));
      assert(child.every(w => w.actual.model === kimi));
      assert.equal(declaration(child[0].actual, 'analyze_attachment').parameters.properties.view.const, 'pixels');
      assert.equal(declaration(child[0].actual, 'inspect_playtest_capture'), undefined);
      assert.equal(reads[0].detail.isError, false);
      assert.equal(images(child[1].actual).length, 1);
      assert.deepEqual(e.tasks, rows('subagent-task'));
      assert.equal(e.tasks.length, 1); assert.equal(e.tasks[0].status, 'reported');
      const attempt = get('subagent-execution-attempt', reads[0].detail.runId);
      const { sha256, ...attemptBody } = attempt;
      assert.equal(sha(JSON.stringify(attemptBody)), sha256);
      assert.equal(attempt.taskId, e.tasks[0].id);
      assert.equal(attempt.ownerId, e.owner); assert.equal(attempt.projectId, e.project.id);
      assert.equal(reads[0].detail.projectId, e.tasks[0].branchProjectId);
      const childHead = heads.find(h => h.id === reads[0].event.traceId);
      assert(childHead); assert.equal(childHead.kind, 'subagent');
      assert.equal(childHead.parentTraceId, e.final.id);
    }
    for (const kind of ['perception-job', 'generation', 'generation-job', 'attachment-perception-intent'])
      assert.equal(rows(kind, cloud).length, 0);
    assert.equal(rows('playtest').length, 0);
    if (control) {
      assert(!controls.has(e.scenario)); controls.set(e.scenario, { attachment, capture });
    } else {
      const original = controls.get(e.scenario); assert(original);
      const { view: _view, ...properties } = original.attachment.parameters.properties;
      assert.deepEqual(attachment.parameters, { ...original.attachment.parameters, properties });
      assert.deepEqual(capture.parameters, { ...original.capture.parameters,
        properties: { ...original.capture.parameters.properties, captureKind: {
          ...original.capture.parameters.properties.captureKind,
          anyOf: original.capture.parameters.properties.captureKind.anyOf.filter((b: any) => b.const !== 'pixels'),
        } } });
      const imageWire = e.scenario === 'hot-switch' ? main[1].actual : child[0].actual;
      assert.deepEqual(declaration(imageWire, 'analyze_attachment'), original.attachment);
    }
    summaries.push({ evidence: path, evidenceSha256: sha(raw), scenario: e.scenario, control,
      runtime, exitAuthentication: runtime
        ? await authenticateReferenceRuntime(runtime.root, runtime.sha256) : undefined,
      chains, events: events.length, archives: archives.length, requests: requests.length,
      fullGatewayBytesAuthenticated: true, upstreamBytesAuthenticated: true,
      declarationsMatchOriginalTrace: true, actualJpegAuthenticated: true,
      traceMediaBlobsAuthenticated: media.size,
      liveModelRejection: e.scenario === 'hot-switch', declarationsOnly: true,
      grantsAcceptance: false });
    db.exec('COMMIT'); cloud.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); cloud.exec('ROLLBACK'); throw error; }
  finally { db.close(); cloud.close(); }
}
for (const path of values.control!) await audit(path, true);
for (const path of values.evidence!) await audit(path, false);
assert.equal(controls.size, 2);
await writeFile(values.output!, JSON.stringify({
  protocol: 'lightmao-model-image-tools-native-audit-v1', summaries,
  originalDatabasesReadOnly: true, paidCallsByThisAuditor: 0,
  grantsAcceptance: false, fullGoalComplete: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: values.output, cases: summaries.length,
  requests: summaries.reduce((n, s) => n + s.requests, 0) }));
