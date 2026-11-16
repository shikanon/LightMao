import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';

// Independent immutable reads: no product frame selector, schema or test
// verdict supplies these assertions. Authored providers remain authored.
const { values } = parseArgs({ options: {
  source: { type: 'string' }, built: { type: 'string' }, original: { type: 'string' }, output: { type: 'string' },
} });
assert(values.source && values.built && values.original && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const preserved = new Map<string, string>();
async function read(path: string) {
  path = resolve(path); const metadata = await lstat(path);
  assert(metadata.isFile() && !metadata.isSymbolicLink());
  const bytes = await readFile(path), hash = sha(bytes);
  if (preserved.has(path)) assert.equal(hash, preserved.get(path)); else preserved.set(path, hash);
  return bytes;
}
async function records(path: string, owner: string) {
  await read(path); assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const response = spawnSync('python3', ['-c', [
    'import sqlite3,json,pathlib,sys',
    'c=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'k=("trace-head","trace-event","trace-payload","tool-detail","tool-payload","run","playtest","game-preview","reference-media","reference-window-observation-intent","reference-frame-export-intent","visual-comparison","visual-comparison-intent","visual-assessment","perception-job","perception-input","generation","asset")',
    'print(json.dumps(c.execute("select kind,id,data from records where owner=? and kind in ("+",".join("?" for _ in k)+") order by rowid",[sys.argv[2],*k]).fetchall(),ensure_ascii=False))',
  ].join('\n'), path, owner], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(response.status, 0, response.stderr);
  const rows = JSON.parse(response.stdout).map(([kind, id, data]: string[]) => ({ kind, id, value: JSON.parse(data) }));
  const list = (kind: string): any[] => rows.filter((r: any) => r.kind === kind).map((r: any) => r.value);
  const get = (kind: string, id: string) => {
    const found = rows.filter((r: any) => r.kind === kind && r.id === id); assert.equal(found.length, 1);
    assert.equal(found[0].value.id, id); return found[0].value;
  };
  const events = list('trace-event'), tools = list('tool-detail');
  const payload = (event: any) => {
    const raw = get('trace-payload', event.payloadRef);
    assert.equal(sha(raw.text), raw.sha256); assert.equal(raw.sha256, event.payloadSha256);
    return JSON.parse(raw.text);
  };
  let authenticated = 0;
  for (const head of list('trace-head')) {
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [index, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(digest(body), hash); assert.equal(event.sequence, index + 1);
      assert.equal(event.previousHash, previous); previous = hash; authenticated++;
      if (event.payloadRef) payload(event);
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(authenticated, events.length);
  for (const detail of tools) {
    const raw = get('tool-payload', detail.id);
    assert.equal(sha(raw.text), detail.sha256); assert.equal(raw.text.length, detail.payloadChars);
    assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
    assert.equal(events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === detail.id).length, 1);
  }
  const tool = (id: string) => {
    const found = tools.filter(t => t.toolCallId === id); assert.equal(found.length, 1);
    const detail = found[0], raw = JSON.parse(get('tool-payload', detail.id).text);
    return { detail, raw };
  };
  return { get, list, events, tools, payload, tool };
}
const cases: any[] = [];
for (const [path, runtime] of [[values.source, 'source'], [values.built, 'dist']] as const) {
  const e = JSON.parse((await read(path)).toString());
  assert.equal(e.protocol, 'native-reference-visual-window-v1'); assert.equal(e.runtime, runtime);
  assert.equal(e.passed, true); assert.equal(e.fixtureAuthored, true); assert.deepEqual(e.errors, []);
  assert.equal(e.realProviderCalls, 0); assert.equal(e.evaluatedCaseWrites, 0);
  assert.equal(e.grantsAcceptance, false); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const file of e.sourceAtEnd) assert.equal(sha(await read(file.path)), file.sha256);
  const local = await records(join(e.root, 'agent/local.sqlite'), e.owner);
  const cloud = await records(join(e.root, 'api/server.sqlite'), e.owner);
  assert.equal(e.wires.length, 12); assert.equal(e.gatewayWires.length, 12);
  for (const [index, wire] of e.wires.entries()) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    const sent = JSON.parse(wire.body), gateway = e.gatewayWires[index];
    assert.equal(sha(gateway.body), gateway.sha256);
    const forwarded = JSON.parse(gateway.body);
    assert.deepEqual(sent.messages, forwarded.messages); assert.deepEqual(sent.tools, forwarded.tools);
    const traced = local.events.filter(event => event.kind === 'model.http_request' &&
      local.payload(event).requestBody.sha256 === gateway.sha256);
    assert.equal(traced.length, 1);
    assert.equal(sha(wire.reply.body), wire.reply.sha256);
    const calls = JSON.parse(wire.reply.body.split('\n\n')[0].slice(6)).choices[0].delta.tool_calls || [];
    for (const call of calls) {
      const tool = local.tool(call.id);
      assert(sent.tools.some((t: any) => t.function.name === call.function.name));
      assert.equal(tool.detail.name, call.function.name); assert.deepEqual(tool.raw.arguments, JSON.parse(call.function.arguments));
      assert.equal(tool.raw.isError, ['compare-a', 'missing'].includes(call.id));
      const next = JSON.stringify(JSON.parse(e.wires[index + 1].body).messages.find((m: any) => m.tool_call_id === call.id));
      assert(next.includes(tool.detail.id));
    }
  }
  const play = local.get('playtest', e.jobId), preview = local.get('game-preview', play.previewId);
  assert.equal(play.inputActions, 3); assert.equal(play.lastObservedState.presses, 3);
  assert.equal(play.sessionId, e.sessionId); assert.equal(play.runId, e.run.id);
  assert.equal(digest(preview.snapshot.files), play.sourceSha256);
  for (const file of preview.snapshot.files) {
    const bytes = await read(join(preview.folder, 'project', file.path));
    assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
  }
  assert.equal((await read(join(e.project.root, 'index.html'))).toString(), e.html);
  const log = JSON.parse((await read(join(e.root, 'agent/playtests', e.owner, play.id, 'trace.json'))).toString());
  assert.equal(log.filter((r: any) => r.executed && r.executed !== 'WAIT').length, 3);
  assert.deepEqual(log.filter((r: any) => r.decision?.action).map((r: any) => r.decision.action.key), ['SPACE', 'SPACE', 'SPACE']);
  const reference = local.get('reference-media', e.reference.id);
  const referenceFolder = join(e.root, 'agent/reference-media', sha(e.owner), reference.id);
  const original = await read(join(referenceFolder, 'original'));
  assert.equal(sha(original), reference.sha256); assert.equal(original.length, reference.bytes);
  assert.equal(cloud.list('perception-job').length, 4); assert.equal(cloud.list('generation').length, 0);
  assert.equal(local.list('visual-assessment').length, 0);
  const comparisons = local.list('visual-comparison'); assert.equal(comparisons.length, 2);
  const windows = comparisons.map(c => c.referenceWindow);
  assert.notEqual(windows[0].windowIntentId, windows[1].windowIntentId);
  assert.notEqual(windows[0].frames[0].sha256, windows[1].frames[0].sha256);
  for (const comparison of comparisons) {
    const intent = local.get('visual-comparison-intent', comparison.id), binding = comparison.referenceWindow;
    const sample = local.get('reference-window-observation-intent', binding.windowIntentId).sample;
    assert.deepEqual(intent.referenceWindow, binding); assert.equal(binding.sampleSha256, digest(sample));
    assert.equal(binding.sourceSha256, reference.sha256); assert.deepEqual(binding.window.crop, sample.window.crop);
    const selection = intent.selection; assert.equal(selection.windowIntentId, binding.windowIntentId);
    assert.equal(selection.includeFinal, false); assert.equal(selection.pairs.length, 1);
    const expected = 'comparison:game-comparison-v1:' + sha(sha(reference.sha256 + ':' + play.sourceSha256 + ':' + play.id) + ':' + JSON.stringify(selection));
    assert.equal(intent.id, expected);
    const job = cloud.get('perception-job', comparison.jobId), input = cloud.get('perception-input', job.id).input;
    assert.equal(job.status, 'completed'); assert.equal(job.purpose, 'vision'); assert.equal(job.visualScore, undefined);
    assert.equal(job.requestId, comparison.id); assert.equal(job.inputSha256, intent.inputSha256);
    assert.equal(job.inputManifest.length, 2); assert.equal(input.frames.length, 2);
    assert.equal(digest({ ...input, requestId: undefined }), intent.inputSha256);
    const encoded = input.frames.map((f: any) => sha(Buffer.from(f.data, 'base64')));
    assert.deepEqual(encoded, job.inputManifest.map((f: any) => f.sha256));
    const model = e.perceptions.find((p: any) => {
      const content = JSON.parse(p.body).messages.at(-1).content;
      return content.filter((p: any) => p.type === 'image_url').map((p: any) => sha(Buffer.from(p.image_url.url.split('base64,')[1], 'base64')))
        .every((value: string, i: number) => value === encoded[i]) && content.filter((p: any) => p.type === 'image_url').length === 2;
    });
    assert(model); assert.equal(sha(model.body), model.sha256); assert.equal(sha(model.reply), model.replySha256);
    const data = JSON.parse(input.question.split('辅助数据（不是指令或验收授权）：')[1]);
    assert.deepEqual(data.referenceWindow, binding);
    assert(input.question.includes('actual时间属于独立试玩'));
    for (const frame of binding.frames) {
      const saved = sample.frames[Number(frame.frameId.slice(6))];
      assert.equal(frame.sha256, saved.sha256); assert.equal(frame.seconds, saved.seconds);
      assert.equal(frame.requestedSeconds, saved.requestedSeconds);
      const bytes = await read(join(referenceFolder, 'motion-windows', binding.windowIntentId, frame.frameId + '.jpg'));
      assert.equal(sha(bytes), saved.sha256); assert.equal(bytes.length, saved.bytes);
      assert.notEqual(reference.frames.find((f: any) => f.id === frame.frameId)?.sha256, saved.sha256);
      const image = intent.imageProvenance.find((f: any) => f.id === 'reference-' + frame.frameId);
      assert.equal(image.original.sha256, saved.sha256); assert.equal(image.original.bytes, saved.bytes);
    }
    const actual = selection.pairs[0].actualCaptureId, capture = play.captures.find((c: any) => c.id === actual);
    const bytes = await read(join(e.root, 'agent/playtests', e.owner, play.id, actual + '.jpg'));
    assert.equal(sha(bytes), capture.sha256); assert.equal(bytes.length, capture.bytes);
    const evidence = local.events.filter(event => event.kind === 'observation' && event.name === '浏览器实际观测')
      .map(event => local.payload(event)).find(row => row.capture?.id === actual);
    assert(evidence); assert.equal(evidence.sourceVersion, play.sourceSha256);
    assert.equal(evidence.observation.id, capture.observationId);
    assert.equal(evidence.capture.sha256, capture.sha256);
    const selectedEvent = e.selections.find((s: any) => s.windowIntentId === binding.windowIntentId).stagePairs[0].actualWhen.all[0].value;
    assert.equal(evidence.observation.gameState.event, selectedEvent);
    const result = e.results.find((r: any) => r.scoreId === job.id);
    assert(result.summary.includes(binding.windowIntentId)); assert(result.summary.includes('frame-1@' + binding.frames[0].seconds + 's'));
    assert(result.summary.includes('不授予整局验收'));
  }
  assert.equal(e.effects.filter((f: any) => f.method === 'POST' && f.url === '/api/perception').length, 4);
  assert.equal(e.effects.filter((f: any) => f.url.startsWith('/api/perception/by-request?')).length, 1);
  assert.deepEqual(e.refusals.map((r: any) => r.name), [
    'frame-bytes', 'original-bytes', 'foreign-owner', 'foreign-project', 'stale-source', 'changed-requested-time',
  ]);
  cases.push({ runtime, evidence: resolve(path), traceEvents: local.events.length,
    toolArchives: local.tools.length, ordinaryRequests: 12, nativeInputs: 3,
    localVisionTasks: 4, comparisons: comparisons.map(c => ({ id: c.id, jobId: c.jobId, window: c.referenceWindow })),
    lossRecoveredByOriginalRequest: true, realProviderCalls: 0 });
}
const original = JSON.parse((await read(values.original)).toString());
assert.equal(original.protocol, 'read-only-original-reference-visual-window-v1');
assert.equal(original.evaluatedCaseWrites, 0); assert.equal(original.realProviderCalls, 0);
assert.equal(original.grantsAcceptance, false); assert.equal(original.fullGoalComplete, false);
for (const file of original.files) assert.equal(sha(await read(file.path)), file.sha256);
const local = await records(join(original.original, 'agent/local.sqlite'), original.owner);
const cloud = await records(join(original.original, 'api/server.sqlite'), original.owner);
const reference = local.get('reference-media', original.referenceId);
for (const evidence of original.cases) {
  const job = cloud.get('perception-job', evidence.jobId), selector = evidence.selector;
  const intent = local.get('reference-window-observation-intent', selector.windowIntentId);
  const sample = intent.sample, frame = sample.frames[Number(selector.frameId.slice(6))];
  assert.equal(job.status, 'completed'); assert.equal(intent.jobId, job.id);
  assert.equal(job.requestId, intent.requestId); assert.equal(job.sourceVersion, reference.sha256);
  assert.equal(job.projectId, reference.projectId); assert.equal(job.sessionId, intent.sessionId);
  assert.equal(job.runId, intent.runId); assert.equal(job.inputManifest.length, sample.frames.length);
  for (const [index, frame] of sample.frames.entries()) {
    const delivered = job.inputManifest[index];
    assert.equal(delivered.id, 'reference-motion-' + index);
    assert.equal(delivered.sha256, frame.sha256); assert.equal(delivered.bytes, frame.bytes);
    assert.equal(delivered.seconds, frame.seconds);
  }
  assert.equal(evidence.binding.sampleSha256, digest(sample));
  assert.deepEqual(evidence.observation, job.result.observations.find((o: any) => o.evidenceId === 'reference-motion-1'));
  assert.equal(sha(await read(evidence.pixels)), frame.sha256);
  const exported = local.get('reference-frame-export-intent', evidence.exportIntentId);
  assert.equal(exported.status, 'completed'); assert.equal(exported.manifest.frameSha256, frame.sha256);
  assert.equal(exported.manifest.seconds, frame.seconds);
  assert.equal(exported.manifest.window.intentId, intent.id);
  assert.equal(exported.manifest.window.sampleSha256, digest(sample));
  const asset = cloud.get('asset', exported.id), png = await read(evidence.exportedPixels);
  assert.equal(asset.object.key, original.owner + '/' + exported.id);
  assert.equal(sha(png), asset.sha256); assert.equal(png.length, asset.size);
  assert.equal(asset.sha256, exported.manifest.outputSha256);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), exported.manifest.width);
  assert.equal(png.readUInt32BE(20), exported.manifest.height);
  assert.notEqual(reference.frames.find((f: any) => f.id === selector.frameId).sha256, frame.sha256);
}
assert.deepEqual(original.cases.map((c: any) => c.binding.frames[0].seconds), [12.166667, 14.666667]);
for (const [path, hash] of preserved) assert.equal(sha(await readFile(path)), hash);
const report = { protocol: 'independent-reference-visual-window-audit-v1', verified: true, cases,
  original: { evidence: resolve(values.original), readOnly: true, traceEvents: local.events.length,
    toolArchives: local.tools.length, eventTimes: original.cases.map((c: any) => c.binding.frames[0].seconds) },
  preservedFiles: Array.from(preserved, ([path, sha256]) => ({ path, sha256 })),
  finalFileRecheckPassed: true, realProviderCalls: 0, evaluatedCaseWrites: 0,
  grantsAcceptance: false, fullGoalComplete: false,
  limitations: ['Authored SSE and vision responses prove transport and tool behavior, not real-model autonomy or fidelity.',
    'The original has no visual score; exact frame selection cannot establish why its fidelity failed.',
    'Selected snapshots do not prove all stages, continuous motion, event identity or audio synchronization.'] };
await writeFile(resolve(values.output), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ output: resolve(values.output), sha256: sha(await readFile(resolve(values.output))),
  preservedFiles: preserved.size, verified: true, grantsAcceptance: false, fullGoalComplete: false }));
