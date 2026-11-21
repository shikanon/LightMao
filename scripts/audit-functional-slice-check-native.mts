// Independent original-byte audit: Node/SQLite only, no Agent or fixture imports.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => p.text ?? '').join('\n') : JSON.stringify(v);
const roots = process.argv.slice(2);
assert(roots.length, 'Supply completed source/dist free native capture directories');
const results: unknown[] = [];
for (const selected of roots) {
  const root = await realpath(selected);
  assert(/^\/(?:private\/)?tmp\/lm-wait-sdk-native-[\w-]+$/u.test(root));
  const e = JSON.parse(await readFile(join(root, 'evidence.private.json'), 'utf8'));
  assert.equal(e.autonomousMainSDK, false); assert.equal(e.fullGameAcceptance, false);
  assert.equal(e.paidGenerations, 0); assert(e.checks?.length === 3);
  for (const identity of e.identities) {
    const bytes = await readFile(resolve(identity.path));
    assert.equal(bytes.length, identity.bytes); assert.equal(sha(bytes), identity.sha256);
  }
  if (e.runtime === 'dist') {
    const adapter = await readFile(join(root, 'runtime-export-adapter.mjs'));
    const original = await readFile(resolve('dist/agent/server.js'));
    assert(adapter.subarray(0, original.length).equals(original));
    assert.equal(adapter.subarray(original.length).toString(),
      '\nexport {GameCollaborationOrchestrator,ProjectService,IsolatedExecutor,createProjectTools,ToolContextArchive,BrowserDriver,createPlaytestTools,gamePlaytestExecutionContext,playtestTraceContext};\n');
    assert(adapter.equals(await readFile(join(root, 'installation/dist/agent/wait-native.mjs'))));
  }
  const db = new DatabaseSync(join(root, 'agent/local.sqlite'), { readOnly: true });
  try {
    const all = (db.prepare('SELECT kind,id,owner,data FROM records').all() as any[])
      .map(row => ({ ...row, value: JSON.parse(row.data) }));
    const jobRows = all.filter(row => row.kind === 'playtest' && row.id === e.playtest.id);
    assert.equal(jobRows.length, 1);
    const owner = jobRows[0].owner;
    const get = (kind: string, id: string) => {
      const values = all.filter(row => row.kind === kind && row.id === id && row.owner === owner);
      assert.equal(values.length, 1, kind + '/' + id); return values[0].value;
    };
    const sealed = (kind: string, pointer: { ref: string; sha256: string }, identityKind = kind) => {
      const value = get(kind, pointer.ref), { id, sha256, ...body } = value;
      assert.equal(hash(body), sha256); assert.equal(pointer.sha256, sha256);
      assert.equal(id, hash([identityKind, owner, sha256])); return value;
    };
    const job = get('playtest', e.playtest.id);
    assert.deepEqual(job, { ...e.playtest, ownerId: owner });
    assert.equal(job.status, 'passed'); assert.equal(job.inputActions, 1);
    const start = sealed('playtest-execution-start-v1', job.executionBoundary.start);
    const finish = sealed('playtest-execution-finish-v1', job.executionBoundary.finish);
    assert.equal(finish.status, 'stable'); assert.equal(finish.outcome, 'passed');
    assert.deepEqual(finish.start, job.executionBoundary.start);
    assert.deepEqual(start.capture.source, finish.capture.source);
    assert.deepEqual(start.capture.source, finish.runtimeSnapshot);
    assert.deepEqual(start.capture.context, finish.capture.context);
    const scope = { ownerId: owner, projectId: job.projectId, sessionId: job.sessionId,
      runId: job.runId, playtestId: job.id };
    assert.deepEqual(start.scope, scope); assert.deepEqual(finish.scope, scope);
    for (const value of [start, finish]) {
      assert.equal(value.grantsAcceptance, false); assert.equal(value.grantsPermissions, false);
    }
    const context = start.capture.context;
    assert.equal(context.protocol, 'game-playtest-host-context-v1');
    assert.equal(context.environmentSha256, hash(context.environment));
    assert.equal(context.sliceCoverage, 'original-declarations'); assert.equal(context.slices.length, 1);
    for (const normative of context.lineage.contracts) {
      assert.deepEqual(get('goal-contract', normative.id), normative);
      const { sha256, ...body } = normative; assert.equal(hash(body), sha256);
    }
    const slice = context.slices[0].record;
    assert.deepEqual(sealed('game-functional-slice-contract-v1', { ref: slice.id, sha256: slice.sha256 }), slice);
    const contract = JSON.parse(context.contractText), declared = slice.definitions.slices[0];
    assert.equal(sha(context.contractText), slice.contractSha256);
    assert.deepEqual(declared.declaration, contract.functionalSlices[0]);
    assert.equal(hash(declared.declaration), declared.sha256);
    const preview = get('game-preview', job.previewId);
    assert.deepEqual(preview.snapshot, finish.runtimeSnapshot);
    const physical = async (path: string, metadata: { bytes: number; sha256: string }) => {
      const info = await lstat(path);
      assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size === metadata.bytes);
      const bytes = await readFile(path); assert.equal(sha(bytes), metadata.sha256); return bytes;
    };
    const source = finish.runtimeSnapshot;
    assert.equal(hash(source.files), source.sha256); assert.equal(source.excludedCount, 0);
    assert.deepEqual(source.excluded, []);
    assert.equal(source.totalBytes, source.files.reduce((sum: number, file: any) => sum + file.bytes, 0));
    for (const file of source.files) {
      assert(!file.path.startsWith('/') && !/password|credential|secret/iu.test(file.path));
      await physical(join(preview.folder, 'project', file.path), file);
    }
    for (const dependency of context.slices[0].dependencies) {
      const task = get('subagent-task', dependency.assignment.id);
      assert.equal(task.status, 'merged');
      const delivery = sealed('subagent-integrated-delivery-v1', task.integratedDelivery);
      assert.deepEqual(delivery, dependency.delivery);
      const point = get('shared-checkpoint', delivery.checkpointId);
      assert.equal(point.taskId, task.id); assert.equal(point.status, 'applied');
      assert.equal(delivery.verifier.runId, job.runId);
      for (const file of delivery.files) await physical(join(preview.folder, 'project', file.path), file);
      const submission = sealed('subagent-source-submission', task.sourceSubmission, 'subagent-source-submission-v1');
      assert.equal(submission.taskId, task.id); assert.equal(submission.attemptId, task.runtimeAttempt.id);
      if (dependency.consumption) {
        const consumed = sealed('subagent-consumed-dependencies-v1', task.consumedDependencies);
        assert.deepEqual(consumed, dependency.consumption);
        assert(consumed.deliveries.every((value: any) => context.slices[0].dependencies
          .some((other: any) => hash(other.delivery) === hash(value))));
        const preparation = sealed('game-dependency-preparation-v1', task.dependencyPreparation);
        assert.equal(preparation.taskId, task.id);
      }
    }
    const directory = join(root, 'agent/playtests', owner, job.id);
    const request = get('browser-playtest-request', job.id);
    assert.equal(hash(request.request), request.sha256);
    assert.equal(request.sha256, finish.artifacts.requestSha256);
    const rawTrace = await physical(join(directory, 'trace.json'),
      { bytes: finish.artifacts.traceBytes, sha256: finish.artifacts.traceSha256 });
    const trace = JSON.parse(rawTrace.toString());
    const archive = JSON.parse((await physical(join(directory, 'browser-inputs.json'), job.browserInputLog)).toString());
    assert.equal(archive.playtestId, job.id); assert.equal(archive.sourceSha256, source.sha256);
    const executed = trace.filter((row: any) => row.executed);
    assert.equal(executed.length, archive.receipts.length);
    for (const [index, receipt] of archive.receipts.entries()) {
      assert.deepEqual(receipt, executed[index].receipt); assert.equal(receipt.commandIndex, index + 1);
      assert.equal(receipt.command.actionId, 'game:attack'); assert.equal(receipt.command.operation, 'PRESS_KEY');
      assert.equal(receipt.command.key, 'Space'); assert.equal(receipt.provenance, 'host-browser-rpc');
      assert(BigInt(receipt.endedMonotonicNs) >= BigInt(receipt.startedMonotonicNs));
    }
    let pages = 0;
    for (const check of e.checks) {
      const selectedPages = e.slicePages.filter((page: any) => page.selection.checkId === check.check.id);
      let full = '', offset = 0;
      for (const page of selectedPages) {
        assert.equal(page.protocol, 'game-functional-slice-check-page-v1');
        assert.equal(page.status, 'unknown'); assert.equal(page.grantsAcceptance, false);
        assert.equal(page.offset, offset); assert(page.text.length <= 3000);
        assert.equal(page.snapshot, hash(check)); full += page.text; offset += page.text.length;
        assert.equal(page.nextOffset, page.complete ? null : offset); pages++;
      }
      assert.equal(offset, selectedPages[0].totalChars); assert.deepEqual(JSON.parse(full), check);
      assert.equal(check.wholeGameVerified, false); assert.equal(check.eventIdentity, 'unknown');
      assert.equal(check.semanticSynchronization, 'unverified');
      assert.equal(check.initialObservation.state.hp, 6); assert.equal(check.initialConditionsObserved, true);
      assert.deepEqual(check.check, declared.declaration.checks.find((c: any) => c.id === check.check.id));
      assert.deepEqual(check.declaration, declared.declaration);
      assert.deepEqual(check.dependencies, context.slices[0].dependencies);
      const input = check.inputs[0].firstOriginalOccurrence;
      assert.deepEqual(input.receipt, archive.receipts[input.index]);
      assert.equal(input.before.id, input.receipt.observationId);
      assert.equal(input.after.id, input.receipt.afterObservationId);
      assert.equal(input.before.state.hp, 6); assert.equal(input.after.state.hp, 4);
      if (check.check.kind === 'behavior' || check.check.kind === 'render') {
        const state = check.check.kind === 'behavior' ? check.evidence : check.evidence.state;
        assert.equal(state.archive.state.hp, 4);
        assert.equal(sha(await readFile(join(directory, state.pages[0].original.ref))), state.pages[0].snapshot);
      }
      if (check.check.kind === 'render') await physical(join(directory,
        check.evidence.pixels.captureId + '.jpg'), check.evidence.pixels);
      if (check.check.kind === 'audio') {
        assert(check.evidence.candidates.length);
        for (const candidate of check.evidence.candidates) {
          const metadata = candidate.metadata;
          const wav = await physical(join(directory, metadata.id + '.wav'), metadata);
          await physical(join(directory, metadata.id + '.webm'), metadata.webm);
          const { manifestSha256, ...body } = metadata;
          assert.equal(hash(body), manifestSha256);
          assert.deepEqual(metadata, JSON.parse(await readFile(join(directory, metadata.id + '.json'), 'utf8')));
          let at = 12, pcm: Buffer | undefined;
          assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
          while (at + 8 <= wav.length) {
            const size = wav.readUInt32LE(at + 4);
            if (wav.toString('ascii', at, at + 4) === 'data') pcm = wav.subarray(at + 8, at + 8 + size);
            at += 8 + size + size % 2;
          }
          assert(pcm);
          let peak = 0, square = 0;
          for (let i = 0; i < pcm.length; i += 2) {
            const sample = pcm.readInt16LE(i) / 32768; peak = Math.max(peak, Math.abs(sample)); square += sample * sample;
          }
          assert(Math.abs(peak - candidate.pcm.peak) < 1e-10);
          assert(Math.abs(Math.sqrt(square / (pcm.length / 2)) - candidate.pcm.rms) < 1e-10);
        }
      }
    }
    assert.equal(e.missing.reason, 'original-execution-boundary-not-stable');
    assert.equal(e.unbound.reason, 'authenticated-host-context-unavailable');
    assert.equal(e.currentSourceChangedRefused, true);
    const project = get('project', job.projectId);
    assert((await lstat(join(project.root, 'new-unverified-note.md'))).isFile());
    assert(!source.files.some((file: any) => file.path === 'new-unverified-note.md'));
    // Verify original Child SDK pages physically, plus delivery in actual HTTP
    // model requests. This does not claim autonomous Main SDK organization.
    for (const page of e.pages) {
      const payload = get('tool-payload', page.detail.id);
      assert.equal(sha(payload.text), page.detail.sha256);
      assert(e.wires.some((wire: any) => JSON.parse(wire.body).messages.some((message: any) =>
        message.role === 'tool' && message.tool_call_id === page.detail.toolCallId &&
        text(message.content).includes(page.page.text))));
    }
    const events = all.filter(row => row.kind === 'trace-event' && row.owner === owner).map(row => row.value);
    const payload = (event: any) => {
      const original = get('trace-payload', event.payloadRef);
      assert.equal(sha(original.text), original.sha256); assert.equal(event.payloadSha256, original.sha256);
      return JSON.parse(original.text);
    };
    for (const head of all.filter(row => row.kind === 'trace-head' && row.owner === owner).map(row => row.value)) {
      const chain = events.filter(event => event.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [index, event] of chain.entries()) {
        const { hash: eventHash, ...body } = event;
        assert.equal(hash(body), eventHash); assert.equal(event.sequence, index + 1);
        assert.equal(event.previousHash, previous); if (event.payloadRef) payload(event); previous = eventHash;
      }
      assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
    }
    const transport = (v: any) => JSON.stringify([v.messages, v.tools, v.tool_choice,
      v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls]);
    const native = new Set(events.filter(event => event.kind === 'model.request').map(payload));
    const fetches = events.filter(event => event.kind === 'model.http_request').map(payload);
    const wires = new Set<any>(e.wires);
    for (const gateway of e.gateway) {
      assert.equal(sha(gateway.body), gateway.sha256); assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
      assert(fetches.some(request => request.requestBody?.sha256 === gateway.sha256 &&
        request.requestBody.bytes === gateway.bytes));
      const identity = transport(JSON.parse(gateway.body));
      const wire = [...wires].find(wire => transport(JSON.parse(wire.body)) === identity);
      const request = [...native].find(request => transport(request) === identity);
      assert(wire && request); assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
      wires.delete(wire); native.delete(request);
    }
    assert.equal(wires.size, 0); assert.equal(native.size, 0);
    results.push({ runtime: e.runtime, root, sourceSha256: source.sha256, immutableExecutionRecords: 2,
      integratedDeliveries: context.slices[0].dependencies.length, checks: e.checks.length, pages,
      physicalInputs: archive.receipts.length, actualChildSdkRequests: e.wires.length,
      autonomousMainSDK: false, fullGameAcceptance: false, semanticSynchronization: 'unverified' });
  } finally { db.close(); }
}
console.log(JSON.stringify({ protocol: 'independent-functional-slice-check-audit-v1', results }, null, 2));
