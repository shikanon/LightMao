// Independent auditor: Node builtins only; never imports the Agent, producer
// fixture or its receipt readers. Requires two completed source/dist captures.
import assert from 'node:assert/strict';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { inflateSync } from 'node:zlib';
import { join, resolve } from 'node:path';

const [source, dist, output] = process.argv.slice(2);
assert(source && dist && output, 'Usage: audit source-capture-dir dist-capture-dir output.json');
const workspace = resolve(import.meta.dirname, '..');
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => p.text ?? '').join('\n') : JSON.stringify(v);
const taskBinding = (owner: string, task: any) => hash({
  owner, id: task.id, projectId: task.projectId, sessionId: task.sessionId,
  role: task.role, objective: task.objective, acceptance: task.acceptance,
  writePaths: task.writePaths, dependsOn: task.dependsOn, goalBinding: task.goalBinding,
  sourceBinding: task.sourceBinding, baseSha256: task.baseSha256, upstreamDeliveries: task.upstreamDeliveries,
  ...(task.dependencyPreparation ? { dependencyPreparation: task.dependencyPreparation } : {}),
});
function rows(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return (db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as any[])
    .map(r => ({ ...r, value: JSON.parse(r.data) })); } finally { db.close(); }
}
function redPixels(bytes: Buffer) {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  let width = 0, height = 0, channels = 0, offset = 8; const chunks: Buffer[] = [];
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset), type = bytes.toString('ascii', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      assert.equal(data[8], 8); assert([2, 6].includes(data[9])); assert.equal(data[12], 0);
      channels = data[9] === 6 ? 4 : 3;
    } else if (type === 'IDAT') chunks.push(data);
    offset += length + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks)), stride = width * channels;
  assert.equal(raw.length, (stride + 1) * height);
  let previous = Buffer.alloc(stride), reds = 0, cssExactReds = 0;
  let left = width, top = height, right = -1, bottom = -1;
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], row = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    assert(filter <= 4);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? row[x - channels] : 0, b = previous[x], c = x >= channels ? previous[x - channels] : 0;
      row[x] = (row[x] + (filter === 1 ? a : filter === 2 ? b : filter === 3 ? Math.floor((a + b) / 2) :
        filter === 4 ? paeth(a, b, c) : 0)) & 255;
    }
    for (let x = 0; x < stride; x += channels) {
      if (row[x] === 255 && row[x + 1] === 34 && row[x + 2] === 68) cssExactReds++;
      // Native screenshots are resized/color managed. Check the actual red
      // rectangle's pixels and geometry rather than assuming raw CSS RGB.
      if (row[x] > 180 && row[x + 1] < 110 && row[x + 2] < 140 && (channels === 3 || row[x + 3] > 240)) {
        reds++; left = Math.min(left, x / channels); right = Math.max(right, x / channels);
        top = Math.min(top, y); bottom = Math.max(bottom, y);
      }
    }
    previous = row;
  }
  return { width, height, reds, cssExactReds,
    region: right < 0 ? null : { left, top, width: right - left + 1, height: bottom - top + 1 } };
}
const reports: any[] = [];
for (const [runtime, root] of [['source', source], ['dist', dist]]) {
  const rawEvidence = await readFile(join(root, 'evidence.private.json')), e = JSON.parse(rawEvidence.toString());
  assert.equal(e.runtime, runtime); assert.equal(e.fullGameAcceptance, false);
  assert.equal(e.autonomousMainSDK, false); assert.equal(e.paidGenerations, 0);
  for (const identity of e.identities) {
    const bytes = await readFile(join(workspace, identity.path));
    assert.equal(bytes.length, identity.bytes); assert.equal(sha(bytes), identity.sha256, identity.path);
  }
  if (runtime === 'dist') {
    const adapter = await readFile(join(root, 'runtime-export-adapter.mjs')), server = await readFile(join(workspace, 'dist/agent/server.js'));
    assert.deepEqual(adapter.subarray(0, server.length), server);
    assert.equal(adapter.subarray(server.length).toString(),
      '\nexport {GameCollaborationOrchestrator,ProjectService,IsolatedExecutor,createProjectTools,ToolContextArchive,BrowserDriver};\n');
  }
  const databasePath = join(root, 'agent/local.sqlite');
  assert((await lstat(databasePath)).isFile());
  const database = rows(databasePath), consumerRow = database.find(r => r.kind === 'subagent-task' && r.id === e.consumer.id)!;
  assert(consumerRow);
  const owner = consumerRow.owner;
  const list = (kind: string) => database.filter(r => r.kind === kind && r.owner === owner).map(r => r.value);
  const record = (kind: string, id: string): any => {
    const found = list(kind).filter(v => v.id === id); assert.equal(found.length, 1, kind + ':' + id); return found[0];
  };
  const sealed = (v: any) => {
    const { id, sha256, ...body } = v;
    assert.equal(hash(body), sha256); assert.equal(id, hash([v.protocol, owner, sha256]));
    assert.equal(v.ownerId, owner); assert.equal(v.grantsAcceptance, false);
  };
  const producer = record('subagent-task', e.producer.id), consumer = consumerRow.value;
  for (const task of [producer, consumer]) {
    assert.equal(task.status, 'merged');
    const attempt = record('subagent-execution-attempt', task.runtimeAttempt.id);
    const { sha256, ...attemptBody } = attempt;
    assert.equal(hash(attemptBody), sha256); assert.equal(attempt.taskId, task.id);
    assert.deepEqual(attempt.attempt, task.runtimeAttempt); assert.equal(attempt.sourceSha256, task.baseSha256);
    assert.deepEqual(attempt.goalBinding, task.goalBinding);
    const delivery = record('subagent-integrated-delivery-v1', task.integratedDelivery.ref); sealed(delivery);
    assert.equal(delivery.taskBindingSha256, taskBinding(owner, task));
    const submission = record('subagent-source-submission', task.sourceSubmission.ref);
    const { id: submissionId, sha256: submissionSha, ...submissionBody } = submission;
    assert.equal(hash(submissionBody), submissionSha);
    assert.equal(submissionId, hash(['subagent-source-submission-v1', owner, submissionSha]));
    assert.equal(submission.sha256, task.sourceSubmission.sha256);
    assert.equal(submission.taskId, task.id); assert.equal(submission.attemptId, attempt.id);
    assert.equal(submission.acceptanceSha256, sha(task.acceptance));
    assert.equal(submission.sourceSha256, task.branchSha256);
    assert.equal(submission.baseSha256, task.baseSha256);
    assert.deepEqual(submission.writePaths, task.writePaths);
    assert.equal(submission.grantsAcceptance, false);
    const context = record('subagent-task-context-v1', task.contextPackage.ref);
    const { id: contextId, sha256: contextSha, ...contextBody } = context;
    assert.equal(hash(contextBody), contextSha); assert.equal(contextId, contextSha);
    assert.equal(context.sha256, task.contextPackage.sha256);
    assert.equal(context.binding.sourceSha256, task.baseSha256);
    const checkpoint = record('shared-checkpoint', delivery.checkpointId);
    assert.equal(checkpoint.status, 'applied'); assert.equal(checkpoint.taskId, task.id);
    assert.equal(delivery.sha256, task.integratedDelivery.sha256);
    assert.equal(delivery.attemptId, task.runtimeAttempt.id);
    const branch = record('project', task.id).root;
    for (const file of delivery.files) {
      const bytes = await readFile(join(branch, file.path)); assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
      assert.equal(sha(await readFile(join(record('project', task.projectId).root, file.path))), file.sha256);
      const original = checkpoint.files.find((f: any) => f.path === file.path);
      assert.equal(original.afterSha256, file.sha256); assert.equal(original.beforeSha256, file.beforeSha256);
    }
  }
  const preparation = record('game-dependency-preparation-v1', consumer.dependencyPreparation.ref); sealed(preparation);
  const wait = record('game-dependency-wait-v1', preparation.wait.ref); sealed(wait);
  const intent = record('game-collaboration-dispatch', wait.orchestrationId);
  assert.equal(list('game-dependency-preparation-v1').length, 1);
  assert.equal(wait.taskId, consumer.id); assert.equal(wait.originalSourceSha256, intent.sourceSha256);
  assert.equal(wait.goalId, consumer.goalBinding.goalId); assert.equal(wait.goalContractHash, consumer.goalBinding.contractHash);
  assert.equal(wait.contractSha256, consumer.sourceBinding.contractSha256);
  assert.equal(preparation.sha256, consumer.dependencyPreparation.sha256);
  assert.deepEqual(preparation.dependsOn, [producer.id]); assert.deepEqual(consumer.dependsOn, preparation.dependsOn);
  assert.deepEqual(consumer.upstreamDeliveries, preparation.upstreamDeliveries);
  assert.notEqual(consumer.sourceBinding.sourceSha256, intent.sourceSha256);
  const pointer = e.initial.functionalSlices.originalContract;
  const sliceContract = record('game-functional-slice-contract-v1', pointer.ref); sealed(sliceContract);
  assert.equal(sliceContract.sha256, pointer.sha256);
  assert.equal(sliceContract.orchestrationId, intent.id);
  assert.equal(sliceContract.projectId, producer.projectId);
  assert.equal(sliceContract.sessionId, producer.sessionId);
  assert.equal(sliceContract.goalId, producer.goalBinding.goalId);
  assert.equal(sliceContract.goalContractHash, producer.goalBinding.contractHash);
  assert.equal(sliceContract.contractSha256, intent.contractSha256);
  assert.equal(sliceContract.originalSourceSha256, intent.sourceSha256);
  assert.equal(sliceContract.engine, 'web'); assert.equal(sliceContract.entry, 'index.html');
  assert.equal(sliceContract.grantsPermissions, false);
  assert.deepEqual(sliceContract.mainPaths, intent.mainWriteScope.mainPaths);
  const rawContract = await readFile(join(intent.baselineRoot, 'docs/game-contract.json'));
  assert.equal(sha(rawContract), intent.contractSha256);
  const contract = JSON.parse(rawContract.toString());
  const definitions = sliceContract.definitions;
  assert.equal(definitions.protocol, 'game-functional-slices-v1');
  assert.equal(definitions.coverage, 'declared-only');
  assert.equal(definitions.wholeGameVerified, false); assert.equal(definitions.grantsAcceptance, false);
  assert.equal(definitions.grantsPermissions, false);
  assert.equal(definitions.slices.length, contract.functionalSlices.length);
  for (const [index, slice] of definitions.slices.entries()) {
    assert.deepEqual(slice.declaration, contract.functionalSlices[index]);
    assert.equal(slice.sha256, hash(slice.declaration));
    assert.deepEqual(slice.modules.map((module: any) => module.id), slice.declaration.moduleIds);
    assert.deepEqual(slice.events.map((event: any) => event.id), slice.declaration.eventIds);
    for (const module of slice.modules) {
      assert.deepEqual(module.interface, contract.modules[module.id]);
      assert.equal(module.sha256, hash(module.interface));
      assert.deepEqual(module.paths, [module.interface.path]);
      assert.equal(module.owner, module.interface.owner);
      if (module.owner === 'main') assert(sliceContract.mainPaths.includes(module.interface.path));
      else assert(sliceContract.roles.find((role: any) => role.id === module.owner)
        ?.writePaths.includes(module.interface.path));
    }
    for (const event of slice.events) {
      assert.deepEqual(event.interface, contract.events[event.id]);
      assert.equal(event.sha256, hash(event.interface));
    }
  }
  let authenticatedSlicePages = 0;
  for (const task of [producer, consumer]) {
    const context = record('subagent-task-context-v1', task.contextPackage.ref);
    for (const fieldId of ['functional-slices', ...definitions.slices.map((slice: any) =>
      'functional-slice:' + slice.declaration.id)]) {
      const field = context.fields.find((field: any) => field.id === fieldId); assert(field);
      assert.equal(field.sha256, sha(field.text));
      assert.equal(field.provenance.kind, 'original-functional-slice-contract');
      assert.equal(field.provenance.ref, sliceContract.id);
      assert.equal(field.provenance.sha256, sliceContract.sha256);
      const pages = e.pages.filter((page: any) => page.taskId === task.id && page.page.field === fieldId);
      let offset = 0;
      for (const { page, detail } of pages) {
        assert.equal(page.taskId, task.id); assert.equal(page.packageRef, context.id);
        assert.equal(page.offset, offset); assert.equal(page.sha256, field.sha256);
        assert.equal(page.totalChars, field.text.length);
        assert.equal(page.text, field.text.slice(offset, page.nextOffset));
        assert.equal(page.nextOffset, offset + page.text.length);
        assert.equal(page.complete, page.nextOffset === page.totalChars);
        assert.equal(page.grantsAcceptance, false); assert.equal(page.grantsPermissions, false);
        assert.deepEqual(detail, record('tool-detail', detail.id));
        assert.equal(detail.projectId, task.id); assert.equal(detail.name, 'read_subagent_task_context');
        assert.equal(detail.isError, false);
        const original = record('tool-payload', detail.id);
        assert.equal(sha(original.text), detail.sha256);
        assert.deepEqual(JSON.parse(text(JSON.parse(original.text).result.content)), page);
        assert(e.wires.some((wire: any) => wire.taskId === task.id &&
          JSON.parse(wire.body).messages.some((message: any) => message.role === 'tool' &&
            message.tool_call_id === detail.toolCallId && text(message.content).includes(page.text))));
        offset = page.nextOffset; authenticatedSlicePages++;
      }
      assert.equal(offset, field.text.length); assert(pages.at(-1)?.page.complete);
      const original = JSON.parse(field.text);
      if (fieldId === 'functional-slices') {
        assert.equal(original.originalContract.ref, sliceContract.id);
        assert.equal(original.originalContract.sourceSha256, intent.sourceSha256);
        assert.equal(original.wholeGameVerified, false);
        assert(original.slices.every((slice: any) => slice.checks.every((check: any) =>
          check.status === 'unknown')));
      } else assert.deepEqual(original, definitions.slices.find((slice: any) =>
        'functional-slice:' + slice.declaration.id === fieldId));
    }
  }
  const snapshot = record('subagent-base', consumer.id).snapshot;
  assert.deepEqual(snapshot, preparation.snapshot); assert.equal(hash(snapshot.files), snapshot.sha256);
  assert.equal(snapshot.sha256, consumer.sourceBinding.sourceSha256);
  for (const file of snapshot.files) {
    const bytes = await readFile(join(root, 'agent/collaboration-baselines', encodeURIComponent(owner),
      intent.id, 'dependencies', wait.id, preparation.baselineId, 'project', file.path));
    assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
  }
  const consumed = record('subagent-consumed-dependencies-v1', consumer.consumedDependencies.ref); sealed(consumed);
  assert.equal(consumed.taskBindingSha256, taskBinding(owner, consumer));
  assert.equal(consumed.baselineSha256, snapshot.sha256);
  assert.deepEqual(consumed.deliveries, [record('subagent-integrated-delivery-v1', producer.integratedDelivery.ref)]);
  for (const field of ['dependency-preparation', 'consumed-dependencies']) {
    const pages = e.pages.filter((p: any) => p.taskId === consumer.id && p.page.field === field);
    const expected = record('subagent-task-context-v1', consumer.contextPackage.ref).fields.find((f: any) => f.id === field).text;
    let offset = 0;
    for (const { page, detail } of pages) {
      assert.equal(page.offset, offset); assert.equal(page.text, expected.slice(offset, page.nextOffset));
      assert.equal(page.sha256, sha(expected)); assert.deepEqual(detail, record('tool-detail', detail.id));
      const original = JSON.parse(record('tool-payload', detail.id).text);
      assert.deepEqual(JSON.parse(text(original.result.content)), page);
      assert(e.wires.some((w: any) => JSON.parse(w.body).messages.some((m: any) =>
        m.role === 'tool' && m.tool_call_id === detail.toolCallId && text(m.content).includes(page.text))));
      offset = page.nextOffset;
    }
    assert.equal(offset, expected.length); assert(pages.at(-1).page.complete);
  }
  const payload = (ev: any) => {
    const p = record('trace-payload', ev.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(ev.payloadSha256, p.sha256); return JSON.parse(p.text);
  };
  const events = list('trace-event');
  for (const head of list('trace-head')) {
    let previous = '';
    const chain = events.filter(ev => ev.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [i, event] of chain.entries()) {
      const { hash: eventHash, ...body } = event;
      assert.equal(hash(body), eventHash); assert.equal(event.sequence, i + 1);
      assert.equal(event.previousHash, previous); if (event.payloadRef) payload(event); previous = eventHash;
    }
    assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
  }
  const transport = (v: any) => JSON.stringify([v.messages, v.tools, v.tool_choice,
    v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls]);
  const native = new Set(events.filter(ev => ev.kind === 'model.request').map(payload));
  const wires = new Set<any>(e.wires), fetches = events.filter(ev => ev.kind === 'model.http_request').map(payload);
  for (const gateway of e.gateway) {
    assert.equal(sha(gateway.body), gateway.sha256); assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
    assert(fetches.some(p => p.requestBody?.sha256 === gateway.sha256 && p.requestBody.bytes === gateway.bytes));
    const identity = transport(JSON.parse(gateway.body));
    const wire = [...wires].find(w => transport(JSON.parse(w.body)) === identity), request = [...native].find(r => transport(r) === identity);
    assert(wire && request); assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
    wires.delete(wire); native.delete(request);
  }
  assert.equal(wires.size, 0); assert.equal(native.size, 0);
  const before = await readFile(join(root, 'before.png')), after = await readFile(join(root, 'after.png'));
  assert.equal(sha(before), e.images.before); assert.equal(sha(after), e.images.after);
  const beforePixels = redPixels(before), afterPixels = redPixels(after);
  assert.equal(beforePixels.reds, 0); assert(afterPixels.reds >= 320, 'Actual canvas pixels must show the fixture HP bar');
  assert(afterPixels.region);
  const ratio = afterPixels.region.width / afterPixels.region.height;
  assert(ratio >= 4.5 && ratio <= 5.5, 'Rendered 40×8 HP bar geometry must match the actual post-input state');
  assert(afterPixels.reds >= afterPixels.region.width * afterPixels.region.height * 0.8);
  const wav = await readFile(join(root, 'audio.wav'));
  assert.equal(sha(wav), e.audioCapture.wavSha256); assert.equal(wav.length, e.audioCapture.wavBytes);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  let data: Buffer | undefined, format: Buffer | undefined;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const length = wav.readUInt32LE(offset + 4), part = wav.subarray(offset + 8, offset + 8 + length);
    if (wav.toString('ascii', offset, offset + 4) === 'data') data = part;
    if (wav.toString('ascii', offset, offset + 4) === 'fmt ') format = part;
    offset += 8 + length + (length & 1);
  }
  assert(data && format); assert.equal(format.readUInt16LE(0), 1); assert.equal(format.readUInt16LE(14), 16);
  let peak = 0, energy = 0;
  for (let i = 0; i < data.length; i += 2) { const v = data.readInt16LE(i) / 32768; peak = Math.max(peak, Math.abs(v)); energy += v * v; }
  const rms = Math.sqrt(energy / (data.length / 2)); assert(peak > 0.01 && rms > 0.005);
  assert(Math.abs(peak - e.audioCapture.peak) < 1e-5); assert.equal(e.audioCapture.silent, false);
  assert.equal(e.audioCapture.sourceWebContentsId, e.inputReceipt.receipt.sourceWebContentsId);
  assert(BigInt(e.audioCapture.startedMonotonicNs) <= BigInt(e.inputReceipt.receipt.startedMonotonicNs));
  assert(BigInt(e.inputReceipt.receipt.endedMonotonicNs) < BigInt(e.audioCapture.endedMonotonicNs));
  const action = e.inputReceipt.observation.recentActions.find((a: any) => a.operation === 'CLICK');
  assert.equal(action.beforeGameState.hp, 6); assert.equal(action.afterGameState.hp, 4);
  assert.equal(record('agent-goal', wait.goalId).status, 'active');
  assert.equal(rows(join(root, 'api/server.sqlite')).filter(r => ['generation', 'perception-job'].includes(r.kind)).length, 0);
  reports.push({ runtime, evidencePath: join(root, 'evidence.private.json'), evidenceSha256: sha(rawEvidence),
    databaseSha256: sha(await readFile(databasePath)), sdkRequests: e.wires.length, pages: e.pages.length,
    traceEvents: events.length, preparations: 1, sourceIdentities: e.identities.length,
    authenticatedSlicePages, authenticatedOriginalSliceContracts: 1,
    pixels: { before: beforePixels, after: afterPixels }, audio: { peak, rms, sha256: sha(wav) },
    actualHostInput: true, fullGameAcceptance: false, autonomousMainSDK: false });
}
const report = { protocol: 'game-dependency-wait-native-audit-v1', passed: true, captures: reports,
  auditorSha256: sha(await readFile(import.meta.filename)), paidGenerations: 0,
  scope: 'Host dependency release, original native Child SDK transport, actual fixture canvas/input/audio; not benchmark fidelity or autonomous Main orchestration.' };
await writeFile(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify({ output, sha256: sha(await readFile(output)), captures: reports.length,
  sdkRequests: reports.reduce((n, r) => n + r.sdkRequests, 0), pages: reports.reduce((n, r) => n + r.pages, 0),
  traceEvents: reports.reduce((n, r) => n + r.traceEvents, 0), passed: true }));
