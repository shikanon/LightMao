// Independent audit of original SQLite/HTTP/source/media bytes. No application,
// provider, fixture, execution-boundary or recovery helpers are imported.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => p.text ?? '').join('\n') : JSON.stringify(v);
const roots = process.argv.slice(2), results: any[] = [];
assert(roots.length);
for (const selected of roots) {
  const root = await realpath(selected);
  assert(/^\/(?:private\/)?tmp\/lm-playtest-lifecycle-sdk-[\w-]+$/u.test(root));
  const e = JSON.parse(await readFile(join(root, 'evidence.private.json'), 'utf8'));
  assert.equal(e.protocol, 'playtest-lifecycle-sdk-native-v2');
  assert(['child-host-resume', 'child-user-stop-resume'].includes(e.scenario));
  const stopped = e.scenario === 'child-user-stop-resume', count = stopped ? 1 : 2;
  assert(e.passed); assert.deepEqual(e.errors, []); assert.equal(e.paidCalls, 0);
  assert.equal(e.originalSDKExecution, true); assert.equal(e.realModelDecisions, 'unverified');
  assert.equal(e.wholeGameVerified, false); assert.equal(e.grantsAcceptance, false);
  assert.deepEqual(e.identities, e.finalIdentities);
  assert.deepEqual(e.setupPermissions, e.finalPermissions); assert.deepEqual(e.setupPlugins, e.finalPlugins);
  const physical = async (path: string, metadata: any) => {
    const s = await lstat(path); assert(s.isFile() && !s.isSymbolicLink() && s.nlink === 1);
    const b = await readFile(path);
    assert.equal(b.length, metadata.bytes); assert.equal(sha(b), metadata.sha256); return b;
  };
  for (const file of e.identities) {
    const b = await readFile(resolve(file.path));
    assert.equal(b.length, file.bytes); assert.equal(sha(b), file.sha256);
  }
  for (const file of e.installationFiles)
    assert((await physical(join(root, 'installation', file.path), file)).equals(await readFile(resolve(file.path))));
  if (e.runtime === 'dist') for (const path of ['dist/api/server.js', 'dist/agent/server.js',
    'dist/runtime/file-worker.cjs', 'dist/runtime/goal-supervisor-worker.cjs'])
    assert(e.installationFiles.some((file: any) => file.path === path));
  const db = new DatabaseSync(join(root, 'agent/local.sqlite'), { readOnly: true });
  const api = new DatabaseSync(join(root, 'api/server.sqlite'), { readOnly: true });
  try {
    const all = (db.prepare('SELECT kind,id,owner,data FROM records').all() as any[])
      .filter(row => row.owner === e.owner).map(row => ({ ...row, value: JSON.parse(row.data) }));
    const get = (kind: string, id: string) => {
      const rows = all.filter(row => row.kind === kind && row.id === id);
      assert.equal(rows.length, 1, kind + '/' + id); return rows[0].value;
    };
    const unsigned = (record: any, omitId = false) => {
      const { sha256, ...body } = record;
      if (omitId) delete body.id;
      assert.equal(hash(body), sha256); return body;
    };
    const immutable = (kind: string) => {
      const triggers = (db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger'").all() as any[])
        .filter(row => row.sql.includes("OLD.kind='" + kind + "'"));
      assert.equal(triggers.length, 2);
      assert(triggers.some(row => /BEFORE UPDATE/u.test(row.sql)));
      assert(triggers.some(row => /BEFORE DELETE/u.test(row.sql)));
    };
    const old = get('playtest', e.afterRestart.job.id), task = get('subagent-task', e.afterRestart.task.id);
    assert.deepEqual(old, e.afterRestart.job);
    assert.equal(old.status, 'interrupted'); assert.equal(old.executionBoundary.status, 'unknown');
    assert(!old.browserInputRecipe && !old.stopEvidence?.satisfied);
    assert.deepEqual(task, e.afterResume.task); assert.equal(task.id, e.beforeStop.task.id);
    assert.equal(task.agentId, e.beforeStop.task.agentId); assert.equal(task.parentRunId, e.run.id);
    assert.equal(task.projectId, e.project.id); assert.equal(task.sessionId, e.session.id);
    const goal = get('agent-goal', e.goal.id), main = get('run', e.run.id);
    assert.equal(goal.id, task.goalBinding.goalId); assert.equal(goal.completion, undefined);
    assert.equal(main.status, stopped ? 'completed' : 'interrupted');
    const continued = get('run', e.continuedRun.id);
    assert.notEqual(continued.id, main.id); assert.equal(continued.goalId, goal.id);
    assert.equal(continued.projectId, e.project.id); assert.equal(continued.sessionId, e.session.id);
    assert.equal(continued.workMode, 'goal');
    const oldAttempt = get('subagent-execution-attempt', old.runId);
    unsigned(oldAttempt); assert.deepEqual(oldAttempt.attempt, e.afterRestart.task.runtimeAttempt);
    assert.equal(oldAttempt.taskId, task.id); assert.equal(oldAttempt.agentId, task.agentId);
    const stop = get('subagent-attempt-stop', e.afterRestart.task.interruptionRef);
    unsigned(stop); assert.equal(stop.taskId, task.id); assert.equal(stop.attemptId, old.runId);
    assert.equal(stop.id, hash({ owner: e.owner, taskId: task.id, attemptId: old.runId }));
    assert.equal(stop.cancellation.origin, stopped ? 'user' : 'host');
    assert.equal(stop.cancellation.code, stopped ? 'USER_CANCELLED_SUBAGENT' : 'SERVICE_SHUTDOWN');
    immutable('subagent-execution-attempt'); immutable('playtest-execution-start-v1');
    immutable('playtest-execution-finish-v1');
    const records = db.prepare('SELECT * FROM records WHERE kind LIKE ? ORDER BY kind,id')
      .all('playtest-execution-%').map(row => ({ ...row }));
    assert.equal(records.length, count * 2);
    assert.deepEqual(records.filter((row: any) => e.savedRecords.some((saved: any) =>
      saved.kind === row.kind && saved.id === row.id)), e.savedRecords);
    assert.equal(all.filter(row => row.kind === 'playtest').length, count);
    assert.equal(all.filter(row => row.kind === 'subagent-task').length, 1);
    const jobs = [old];
    if (stopped) {
      assert.equal(task.status, 'cancelled'); assert(task.userStop || task.cancellation?.origin === 'user');
      assert.deepEqual(task.runtimeAttempt, oldAttempt.attempt);
      assert.equal(e.resumedSnapshots.length, 0);
      assert.equal(all.filter(row => row.kind === 'subagent-execution-attempt').length, 1);
      assert.equal(all.filter(row => row.kind === 'subagent-recovery-lineage-v1').length, 0);
    } else {
      assert.equal(task.status, 'reported');
      const fresh = get('playtest', e.afterResume.job.id); jobs.push(fresh);
      assert.deepEqual(fresh, e.afterResume.job); assert.notEqual(fresh.id, old.id);
      assert.equal(fresh.runId, task.runtimeAttempt.id); assert.notEqual(fresh.runId, old.runId);
      assert.equal(task.runtimeAttempt.previousAttemptId, old.runId);
      assert.equal(task.runtimeAttempt.number, oldAttempt.attempt.number + 1);
      assert.equal(task.activeParentRunId, continued.id); assert.equal(task.runtimeAttempt.parentRunId, continued.id);
      assert(task.turns > e.afterRestart.task.turns);
      const next = get('subagent-execution-attempt', fresh.runId); unsigned(next);
      assert.deepEqual(next.attempt, task.runtimeAttempt);
      assert.equal(all.filter(row => row.kind === 'subagent-execution-attempt').length, 2);
      const lineage = get('subagent-recovery-lineage-v1',
        hash(['subagent-recovery-lineage-v1', e.owner, fresh.runId]));
      unsigned(lineage, true); immutable('subagent-recovery-lineage-v1');
      assert.equal(lineage.ownerId, e.owner); assert.equal(lineage.taskId, task.id);
      assert.deepEqual(lineage.previousAttempt, oldAttempt); assert.deepEqual(lineage.attempt, next);
      assert.deepEqual(lineage.previousStop, stop);
      // Failed preparation may advance projection/parent/progress fields
      // before a durable attempt exists. Authenticate the frozen assignment
      // and the sealed old attempt/stop/checkpoint, never mutable prose.
      const assignment = (value: any) => Object.fromEntries([
        'id', 'agentId', 'projectId', 'sessionId', 'parentRunId', 'orchestrationId', 'goalBinding',
        'sourceBinding', 'contextPackage', 'baseSha256', 'role', 'objective', 'acceptance',
        'writePaths', 'dependsOn', 'upstreamDeliveries', 'consumedDependencies', 'dependencyPreparation',
        'stopConditions', 'assetHandoffProtocol', 'assetHandoffRequirement',
      ].map(key => [key, value[key]]));
      assert.deepEqual(assignment(lineage.previousTask), assignment(e.afterRestart.task));
      assert.deepEqual(assignment(lineage.previousTask), assignment(task));
      assert.deepEqual(lineage.previousTask.runtimeAttempt, oldAttempt.attempt);
      assert.equal(lineage.previousTask.interruptionRef, stop.id);
      assert.equal(hash(lineage.previousTask), lineage.previousTaskSha256);
      assert.equal(lineage.replayedTools, false); assert.equal(lineage.copiedAcknowledgement, false);
      assert.equal(lineage.grantsPermissions, false); assert.equal(lineage.grantsAcceptance, false);
      assert.equal(next.attempt.resumedFrom, lineage.restoredCheckpoint.ref);
      const checkpoint = (pointer: any) => {
        const c = get('subagent-memory-checkpoint', pointer.ref); unsigned(c, true);
        assert.equal(c.id, c.sha256); assert.equal(c.sha256, pointer.sha256);
        assert.equal(c.bindingSha256, hash(c.binding)); assert.equal(c.binding.ownerId, e.owner);
        assert.equal(c.binding.taskId, task.id); assert.equal(c.binding.actorId, task.agentId);
        return c;
      };
      const from = checkpoint(lineage.restoredCheckpoint), starting = checkpoint(lineage.startingCheckpoint);
      assert.equal(from.boundary.attemptId, old.runId); assert.equal(starting.boundary.attemptId, fresh.runId);
      assert.equal(starting.previousCheckpointId, from.id); assert.equal(starting.revision, from.revision + 1);
      assert.equal(starting.boundary.turn, from.boundary.turn); assert.deepEqual(starting.source, from.source);
      assert.deepEqual(starting.transcript, from.transcript);
      assert.equal(from.source.branchSha256, lineage.branch.sha256);
      const transcript = get('subagent-memory-transcript', from.transcript.ref);
      const { id: transcriptId, ...transcriptBody } = unsigned(transcript);
      assert.equal(transcriptId, hash(transcriptBody)); assert.equal(transcript.bindingSha256, from.bindingSha256);
      const chunks = transcript.chunks.map((ref: string) => {
        const chunk = get('subagent-memory-chunk', ref), { id, ...body } = unsigned(chunk);
        assert.equal(id, ref); assert.equal(id, hash(body));
        assert.equal(chunk.bindingSha256, from.bindingSha256);
        const bytes = Buffer.from(chunk.base64, 'base64'); assert.equal(bytes.toString('base64'), chunk.base64);
        assert.equal(bytes.length, chunk.bytes); assert.equal(sha(bytes), chunk.rawSha256); return bytes;
      });
      const rawTranscript = Buffer.concat(chunks);
      assert.equal(rawTranscript.length, transcript.bytes); assert.equal(sha(rawTranscript), transcript.rawSha256);
      assert.equal(rawTranscript.length, from.transcript.bytes); assert.equal(sha(rawTranscript), from.transcript.sha256);
      assert(Array.isArray(JSON.parse(rawTranscript.toString())));
      for (const source of [lineage.baseline, lineage.main, lineage.branch])
        assert.equal(hash(source.files), source.sha256);
      assert.equal(lineage.branch.sha256, next.sourceSha256);
      assert.equal(fresh.sourceSha256, old.sourceSha256);
      assert.equal(fresh.audioCapture.samples.length, 1); assert.equal(fresh.audioCapture.samples[0].silent, false);
    }
    const calls: any[] = [];
    for (const [index, wire] of e.wires.entries()) {
      assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
      assert.equal(sha(wire.reply), wire.replySha256);
      const emitted = wire.reply.split('\n').filter((line: string) => line.startsWith('data: {'))
        .flatMap((line: string) => JSON.parse(line.slice(6)).choices[0].delta.tool_calls ?? []);
      assert.equal(emitted.length, wire.call ? 1 : 0);
      if (!wire.call) continue;
      assert.equal(emitted[0].id, wire.call.id); assert.equal(emitted[0].function.name, wire.call.name);
      assert.deepEqual(JSON.parse(emitted[0].function.arguments), wire.call.args);
      assert(JSON.parse(wire.body).tools.some((tool: any) => tool.function.name === wire.call.name));
      calls.push({ wire, index, call: wire.call });
    }
    const replay = calls.filter(({ call }) => call.name === 'run_browser_playtest' && call.args.replayOf);
    assert.equal(replay.length, stopped ? 0 : 1);
    const plays = calls.filter(({ call }) => call.name === 'run_browser_playtest' && !call.args.replayOf);
    assert.equal(plays.length, count);
    assert.equal(calls.filter(({ call }) => call.name === 'delegate_subagent').length, 1);
    assert.equal(calls.filter(({ call }) => call.name === 'plan_subagents').length, 1);
    const delegated = calls.find(({ call }) => call.name === 'delegate_subagent');
    assert.equal(task.parentToolCallId, delegated.call.id); assert(delegated.index < plays[0].index);
    const sealed = (kind: string, pointer: any) => {
      const record = get(kind, pointer.ref); unsigned(record, true);
      assert.equal(pointer.sha256, record.sha256); assert.equal(record.id, hash([kind, e.owner, record.sha256]));
      assert.equal(record.grantsAcceptance, false); assert.equal(record.grantsPermissions, false); return record;
    };
    for (const [i, job] of jobs.entries()) {
      const start = sealed('playtest-execution-start-v1', job.executionBoundary.start);
      const finish = sealed('playtest-execution-finish-v1', job.executionBoundary.finish), context = start.capture.context;
      for (const record of [start, finish]) assert.deepEqual(record.scope,
        { ownerId: e.owner, projectId: task.id, sessionId: task.id, runId: job.runId, playtestId: job.id });
      assert.equal(finish.outcome, i ? 'passed' : 'interrupted');
      assert.equal(finish.status, i ? 'stable' : 'unknown');
      assert.deepEqual(finish.start, job.executionBoundary.start);
      assert.equal(context.execution.runId, job.runId); assert.equal(context.execution.projectId, task.id);
      assert.equal(context.execution.sessionId, task.id); assert.equal(context.execution.ownerId, e.owner);
      assert.equal(context.task.id, task.id); assert.equal(context.task.runtimeAttempt.id, job.runId);
      assert.equal(context.environmentSha256, hash(context.environment));
      assert.equal(context.contractText, e.fixtureSources.contract); assert.equal(context.sliceCoverage, 'undeclared');
      assert.deepEqual(context.slices, []);
      for (const contract of context.lineage.contracts) {
        assert.deepEqual(get('goal-contract', contract.id), contract); unsigned(contract);
      }
      const source = start.capture.source, preview = get('game-preview', job.previewId);
      assert.equal(hash(source.files), source.sha256); assert.equal(source.sha256, job.sourceSha256);
      assert.deepEqual(preview.snapshot, source); assert.deepEqual(finish.runtimeSnapshot, source);
      assert.deepEqual(source.excluded, []); assert.equal(source.excludedCount, 0);
      assert.equal(source.totalBytes, source.files.reduce((sum: number, file: any) => sum + file.bytes, 0));
      for (const file of source.files) await physical(join(preview.folder, 'project', file.path), file);
      assert.equal(await readFile(join(preview.folder, 'project/index.html'), 'utf8'), e.fixtureSources.html);
      if (i) {
        assert.deepEqual(start.capture.context, finish.capture.context);
        assert.deepEqual(start.capture.source, finish.capture.source);
        assert.deepEqual(start.capture.activityBefore, finish.capture.activityAfter);
      }
      const directory = join(root, 'agent/playtests', e.owner, job.id);
      const request = get('browser-playtest-request', job.id), { requestId, ...parameters } = request.request;
      assert.equal(hash(request.request), job.browserRequestSha256); assert.equal(request.sha256, finish.artifacts.requestSha256);
      assert.equal(requestId, job.runId + ':' + plays[i].call.id); assert.deepEqual(parameters, plays[i].call.args);
      assert.equal(plays[i].wire.role, 'child'); assert.equal(plays[i].call.executionRunId, job.runId);
      const trace = JSON.parse((await physical(join(directory, 'trace.json'),
        { bytes: finish.artifacts.traceBytes, sha256: finish.artifacts.traceSha256 })).toString());
      const input = JSON.parse((await physical(join(directory, 'browser-inputs.json'), job.browserInputLog)).toString());
      assert.equal(job.browserInputLog.sha256, finish.artifacts.inputSha256);
      assert.equal(input.runId, job.runId); assert.equal(input.projectId, task.id);
      assert.equal(input.sessionId, task.id); assert.equal(input.sourceSha256, source.sha256);
      assert.deepEqual(input.receipts, trace.filter((row: any) => row.executed).map((row: any) => row.receipt));
      assert.equal(input.receipts.length, 1);
      const receipt = input.receipts[0]; assert.equal(receipt.provenance, 'host-browser-rpc');
      assert.equal(receipt.command.operation, 'PRESS_KEY'); assert.equal(receipt.command.key, 'Space');
      assert(receipt.rpcCommandId > 0); assert.notEqual(receipt.observationId, receipt.afterObservationId);
      assert(BigInt(receipt.endedMonotonicNs) >= BigInt(receipt.startedMonotonicNs));
      const executed = trace.find((row: any) => row.receipt?.rpcCommandId === receipt.rpcCommandId);
      const transition = executed.after.recentActions.find((row: any) =>
        row.observationId === receipt.observationId && row.afterObservationId === receipt.afterObservationId);
      assert(transition); assert.equal(transition.beforeGameState.presses, 0);
      assert.equal(executed.after.gameState.presses, 1);
      assert.equal(job.inputActions, 1); assert.equal(job.lastObservedState.presses, 1);
      for (const capture of job.captures) {
        const jpeg = await physical(join(directory, capture.id + '.jpg'), capture);
        assert.equal(jpeg.readUInt16BE(0), 0xffd8);
      }
      for (const sample of job.audioCapture?.samples ?? []) {
        const wav = await physical(join(directory, sample.id + '.wav'), sample);
        assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
        await physical(join(directory, sample.id + '.webm'), sample.webm);
        const { manifestSha256, ...body } = sample; assert.equal(hash(body), manifestSha256);
        let offset = 12, maximum = 0;
        while (offset + 8 <= wav.length) {
          const length = wav.readUInt32LE(offset + 4);
          if (wav.toString('ascii', offset, offset + 4) === 'data')
            for (let cursor = offset + 8; cursor + 1 < offset + 8 + length; cursor += 2)
              maximum = Math.max(maximum, Math.abs(wav.readInt16LE(cursor)));
          offset += 8 + length + length % 2;
        }
        if (i) assert(maximum > 300, 'Actual fresh PCM contains sound');
      }
      if (!i) {
        let full = '', offset = 0;
        for (const page of e.pages) {
          assert.equal(page.offset, offset); assert.equal(page.snapshot, hash({ start, finish }));
          assert.equal(page.status, 'unknown'); assert.equal(page.grantsAcceptance, false);
          assert(page.text.length <= 3000); full += page.text; offset += page.text.length;
          assert.equal(page.nextOffset, offset === page.totalChars ? null : offset);
        }
        assert.deepEqual(JSON.parse(full), { start, finish });
      }
    }
    const negative = e.expectedRefusal, detail = get('tool-detail', negative.detailRef);
    assert(detail.isError); assert.equal(detail.toolCallId, negative.call.id);
    const raw = get('tool-payload', detail.id); assert.equal(sha(raw.text), detail.sha256);
    assert.deepEqual(JSON.parse(raw.text), negative.payload);
    const delivered = JSON.parse(e.wires[negative.wireIndex].body).messages.find((message: any) =>
      message.role === 'tool' && message.tool_call_id === detail.toolCallId);
    assert.equal(text(delivered.content), negative.received); assert(negative.received.startsWith('[工具失败]'));
    assert.equal(negative.call.name, stopped ? 'resume_subagent' : 'run_browser_playtest');
    if (stopped) {
      assert.equal(negative.call.args.taskId, task.id);
      assert.match(text(negative.payload.result.content), /取消|用户/u);
    } else {
      assert.equal(negative.call.args.replayOf, old.id);
      assert.equal(negative.call.executionRunId, task.runtimeAttempt.id);
      assert.match(text(negative.payload.result.content), /通过|配方|范围/u);
      assert(replay[0].index < plays[1].index);
    }
    const events = all.filter(row => row.kind === 'trace-event').map(row => row.value);
    const payload = (event: any) => {
      const raw = get('trace-payload', event.payloadRef);
      assert.equal(sha(raw.text), raw.sha256); assert.equal(event.payloadSha256, raw.sha256); return JSON.parse(raw.text);
    };
    for (const head of all.filter(row => row.kind === 'trace-head').map(row => row.value)) {
      const chain = events.filter(event => event.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash: eventHash, ...body } = event;
        assert.equal(hash(body), eventHash); assert.equal(event.sequence, i + 1);
        assert.equal(event.previousHash, previous); if (event.payloadRef) payload(event); previous = eventHash;
      }
      assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
    }
    for (const { call, wire } of calls) {
      const rows = all.filter(row => row.kind === 'tool-detail' && row.value.toolCallId === call.id);
      assert.equal(rows.length, 1); const detail = rows[0].value;
      assert.equal(detail.name, call.name); assert.equal(detail.runId, call.executionRunId);
      const raw = get('tool-payload', detail.id); assert.equal(sha(raw.text), detail.sha256);
      assert.deepEqual(JSON.parse(raw.text).arguments, call.args);
      const starts = events.filter(event => event.kind === 'tool.started' && event.name === call.name &&
        event.traceId === (wire.role === 'child' ? task.id : call.executionRunId) &&
        event.payloadRef && payload(event).toolCallId === call.id);
      assert.equal(starts.length, 1);
      const finishes = events.filter(event => event.kind === 'tool.finished' && event.name === call.name &&
        event.traceId === starts[0].traceId && event.spanId === starts[0].spanId &&
        event.sequence > starts[0].sequence && event.payloadRef && payload(event).toolCallId === call.id);
      assert.equal(finishes.length, 1); assert.equal(payload(finishes[0]).isError, detail.isError);
      assert.equal(payload(finishes[0]).toolDetailRef, detail.id);
    }
    const transport = (v: any) => JSON.stringify([v.messages, v.tools, v.tool_choice,
      v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls]);
    const unused = new Set<any>(e.wires);
    for (const request of e.gateway) {
      assert.equal(sha(request.body), request.sha256); assert.equal(Buffer.byteLength(request.body), request.bytes);
      const identity = transport(JSON.parse(request.body));
      if (request.responseStatus !== 200) {
        assert.equal(request.responseStatus, 429); assert.equal(sha(request.refusal.body), request.refusal.sha256);
        assert(e.gateway.some((later: any) => later.responseStatus === 200 &&
          transport(JSON.parse(later.body)) === identity)); continue;
      }
      const wire = [...unused].find(wire => transport(JSON.parse(wire.body)) === identity); assert(wire);
      if (wire.role === 'goal-review') {
        // The supervisor worker records its sealed input/response rather than
        // pretending to be an ordinary Main SDK tool span.
        const content = JSON.parse(wire.reply).choices[0].message.content;
        const response = all.find(row => row.kind === 'goal-review-response' && row.value.text === content &&
          JSON.parse(wire.body).messages.some((message: any) => message.role === 'user' &&
            text(message.content).includes(get('goal-review-input', row.id).text)));
        assert(response); assert.equal(sha(content), response.value.sha256);
        const input = get('goal-review-input', response.id);
        assert.equal(sha(input.text), input.sha256); assert.equal(Buffer.byteLength(input.text), input.bytes);
        assert.equal(input.goalId, goal.id);
        assert(JSON.parse(wire.body).messages.some((message: any) => message.role === 'user' &&
          text(message.content).includes(input.text)));
        unused.delete(wire); continue;
      }
      const native = events.find(event => event.kind === 'model.http_request' &&
        payload(event).requestBody?.sha256 === request.sha256 && payload(event).requestBody.bytes === request.bytes);
      assert(native); assert.match(payload(native).endpoint.origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
      assert(events.some(event => event.kind === 'model.request' && event.traceId === native.traceId &&
        event.spanId === native.spanId && transport(payload(event)) === transport(JSON.parse(wire.body))));
      assert(events.some(event => event.kind === 'model.response' && event.traceId === native.traceId &&
        event.spanId === native.spanId && event.sequence > native.sequence && payload(event).status === 200));
      if (wire.call) assert(events.some(event => event.kind === 'model.attempt.finished' &&
        event.traceId === native.traceId && event.spanId === native.spanId && event.sequence > native.sequence &&
        payload(event).content.some((part: any) => part.type === 'toolCall' &&
          part.id === wire.call.id && part.name === wire.call.name && hash(part.arguments) === hash(wire.call.args))));
      unused.delete(wire);
    }
    assert.equal(unused.size, 0);
    const apiRows = (api.prepare('SELECT kind,owner,data FROM records').all() as any[])
      .map(row => ({ ...row, value: JSON.parse(row.data) }));
    assert(!apiRows.some(row => ['generation', 'perception-job'].includes(row.kind)));
    results.push({ root, runtime: e.runtime, scenario: e.scenario, immutableExecutionRecords: count * 2,
      actualInputs: count, attempts: count, oldExecution: 'unknown',
      freshExecution: stopped ? 'vetoed' : 'stable', originalRecordsUnchanged: true,
      nativeNegativeResultDelivered: true, paidJobs: 0, referenceFidelity: 'unverified' });
  } finally { db.close(); api.close(); }
}
console.log(JSON.stringify({ protocol: 'independent-playtest-resume-sdk-audit-v1', results }, null, 2));
