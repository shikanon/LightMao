// Independent original SQLite/HTTP/media audit; no application, fixture,
// provider or receipt helpers are imported.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const hash = (value: unknown) => sha(JSON.stringify(value));
const roots = process.argv.slice(2);
assert(roots.length, 'Supply completed original lifecycle SDK captures');
const results: any[] = [];
for (const selected of roots) {
  const root = await realpath(selected);
  assert(/^\/(?:private\/)?tmp\/lm-playtest-lifecycle-sdk-[\w-]+$/u.test(root));
  const e = JSON.parse(await readFile(join(root, 'evidence.private.json'), 'utf8'));
  assert.equal(e.protocol, 'playtest-lifecycle-sdk-native-v1');
  assert(e.passed); assert.deepEqual(e.errors, []);
  assert.equal(e.originalSDKExecution, true); assert.equal(e.realModelDecisions, 'unverified');
  assert.equal(e.paidCalls, 0); assert.equal(e.wholeGameVerified, false); assert.equal(e.grantsAcceptance, false);
  const child = e.scenario.startsWith('child-'), stable = e.scenario.endsWith('-stable');
  assert.deepEqual(e.identities, e.finalIdentities);
  assert.deepEqual(e.setupPermissions, e.finalPermissions); assert.deepEqual(e.setupPlugins, e.finalPlugins);
  const physical = async (path: string, metadata: { bytes: number; sha256: string }) => {
    const stat = await lstat(path);
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
    const bytes = await readFile(path); assert.equal(bytes.length, metadata.bytes);
    assert.equal(sha(bytes), metadata.sha256); return bytes;
  };
  for (const identity of e.identities) {
    const bytes = await readFile(resolve(identity.path));
    assert.equal(bytes.length, identity.bytes); assert.equal(sha(bytes), identity.sha256);
  }
  for (const file of e.installationFiles)
    assert((await physical(join(root, 'installation', file.path), file)).equals(await readFile(resolve(file.path))));
  if (e.runtime === 'dist') {
    assert(e.installationFiles.some((file: any) => file.path === 'dist/agent/server.js'));
    assert(e.installationFiles.some((file: any) => file.path === 'dist/runtime/goal-supervisor-worker.cjs'));
  }
  const db = new DatabaseSync(join(root, 'agent/local.sqlite'), { readOnly: true });
  const api = new DatabaseSync(join(root, 'api/server.sqlite'), { readOnly: true });
  try {
    const all = (db.prepare('SELECT kind,id,owner,data FROM records').all() as any[])
      .filter(row => row.owner === e.owner).map(row => ({ ...row, value: JSON.parse(row.data) }));
    const get = (kind: string, id: string) => {
      const rows = all.filter(row => row.kind === kind && row.id === id);
      assert.equal(rows.length, 1, kind + '/' + id); return rows[0].value;
    };
    const job = get('playtest', e.afterRestart.job.id);
    assert.deepEqual(job, e.afterRestart.job); assert.equal(e.playtests.length, 1);
    assert.equal(job.status, stable ? 'passed' : 'interrupted'); assert.equal(job.inputActions, 1);
    const sealed = (kind: string, pointer: any) => {
      const record = get(kind, pointer.ref), { id, sha256, ...body } = record;
      assert.equal(hash(body), sha256); assert.equal(pointer.sha256, sha256);
      assert.equal(id, hash([kind, e.owner, sha256]));
      assert.equal(body.grantsAcceptance, false); assert.equal(body.grantsPermissions, false);
      return record;
    };
    const start = sealed('playtest-execution-start-v1', job.executionBoundary.start);
    const finish = sealed('playtest-execution-finish-v1', job.executionBoundary.finish);
    const records = all.filter(row => row.kind.startsWith('playtest-execution-'));
    assert.equal(records.length, 2);
    assert.deepEqual(db.prepare('SELECT * FROM records WHERE kind LIKE ? ORDER BY kind,id')
      .all('playtest-execution-%').map(row => ({ ...row })), e.savedRecords);
    for (const kind of ['playtest-execution-start-v1', 'playtest-execution-finish-v1']) {
      const triggers = (db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger'").all() as any[])
        .filter(row => row.sql.includes("OLD.kind='" + kind + "'"));
      assert.equal(triggers.length, 2);
      assert(triggers.some(row => /BEFORE UPDATE/u.test(row.sql)));
      assert(triggers.some(row => /BEFORE DELETE/u.test(row.sql)));
    }
    assert.equal(finish.status, stable ? 'stable' : 'unknown'); assert.equal(finish.outcome, job.status);
    assert.deepEqual(finish.start, job.executionBoundary.start);
    const context = start.capture.context;
    assert.equal(context.protocol, 'game-playtest-host-context-v1');
    assert.equal(context.execution.ownerId, e.owner); assert.equal(context.execution.projectId, job.projectId);
    assert.equal(context.execution.sessionId, job.sessionId); assert.equal(context.execution.runId, job.runId);
    assert.equal(context.sliceCoverage, 'undeclared'); assert.deepEqual(context.slices, []);
    assert.equal(context.contractText, e.fixtureSources.contract);
    assert.equal(context.environmentSha256, hash(context.environment));
    for (const contract of context.lineage.contracts) {
      assert.deepEqual(get('goal-contract', contract.id), contract);
      const { sha256, ...body } = contract; assert.equal(hash(body), sha256);
    }
    const goal = get('agent-goal', e.goal.id), main = get('run', e.run.id);
    assert.equal(main.goalId, goal.id); assert.equal(main.projectId, e.project.id);
    assert.equal(main.sessionId, e.session.id); assert.equal(main.workMode, 'goal');
    assert.equal(goal.completion, undefined);
    if (child) {
      const task = get('subagent-task', e.beforeStop.task.id);
      assert.deepEqual(task, e.afterRestart.task);
      assert.equal(task.projectId, e.project.id); assert.equal(task.sessionId, e.session.id);
      assert.equal(task.parentRunId, main.id); assert.equal(task.goalBinding.goalId, goal.id);
      assert.equal(task.status, stable ? 'reported' : e.scenario.endsWith('user-stop') ? 'cancelled' : 'interrupted');
      assert.deepEqual(task.runtimeAttempt, e.beforeStop.task.runtimeAttempt);
      assert.equal(job.projectId, task.id); assert.equal(job.sessionId, task.id);
      assert.equal(job.runId, task.runtimeAttempt.id);
      assert.equal(context.task.id, task.id); assert.equal(context.task.runtimeAttempt.id, job.runId);
      assert.equal(get('project', task.id).internalTaskId, task.id);
      if (e.scenario.endsWith('user-stop')) {
        assert(task.userStop || task.cancellation?.origin === 'user');
        const stopped = all.filter(row => row.kind === 'subagent-attempt-stop' &&
          row.value.taskId === task.id && row.value.attemptId === task.runtimeAttempt.id);
        assert.equal(stopped.length, 1);
        const { sha256, ...unsigned } = stopped[0].value;
        assert.equal(hash(unsigned), sha256); assert.equal(unsigned.ownerId, e.owner);
        assert.equal(unsigned.cancellation.origin, 'user');
        assert.equal(unsigned.cancellation.code, 'USER_CANCELLED_SUBAGENT');
      }
    } else {
      assert.equal(job.projectId, e.project.id); assert.equal(job.sessionId, e.session.id);
      assert.equal(job.runId, main.id); assert.equal(context.task, undefined);
    }
    assert.equal(e.beforeStop.job.inputActions, 1);
    assert.equal(e.beforeStop.job.status, stable ? 'passed' : 'running');
    assert.deepEqual(e.checkpoints.map((value: any) => [value.kind, value.jobId, value.inputActions]),
      [['confirmed-original-input', job.id, 1]]);
    if (!stable) { assert.equal(job.browserInputRecipe, undefined); assert(!job.stopEvidence?.satisfied); }
    const preview = get('game-preview', job.previewId), source = start.capture.source;
    assert.deepEqual(preview.snapshot, source); assert.deepEqual(finish.runtimeSnapshot, source);
    assert.equal(hash(source.files), source.sha256); assert.equal(source.sha256, job.sourceSha256);
    assert.deepEqual(source.excluded, []); assert.equal(source.excludedCount, 0);
    for (const file of source.files) await physical(join(preview.folder, 'project', file.path), file);
    assert.equal(source.totalBytes, source.files.reduce((sum: number, file: any) => sum + file.bytes, 0));
    assert.equal(await readFile(join(preview.folder, 'project/index.html'), 'utf8'), e.fixtureSources.html);
    if (stable) {
      assert.deepEqual(start.capture.context, finish.capture.context);
      assert.deepEqual(start.capture.source, finish.capture.source);
      assert.deepEqual(start.capture.activityBefore, finish.capture.activityAfter);
    }
    const directory = join(root, 'agent/playtests', e.owner, job.id);
    const request = get('browser-playtest-request', job.id);
    assert.equal(hash(request.request), job.browserRequestSha256);
    assert.equal(request.sha256, finish.artifacts.requestSha256);
    const trace = JSON.parse((await physical(join(directory, 'trace.json'),
      { bytes: finish.artifacts.traceBytes, sha256: finish.artifacts.traceSha256 })).toString());
    const inputs = JSON.parse((await physical(join(directory, 'browser-inputs.json'), job.browserInputLog)).toString());
    assert.equal(job.browserInputLog.sha256, finish.artifacts.inputSha256);
    assert.equal(inputs.runId, job.runId); assert.equal(inputs.projectId, job.projectId);
    assert.equal(inputs.sessionId, job.sessionId); assert.equal(inputs.sourceSha256, job.sourceSha256);
    assert.deepEqual(inputs.receipts, trace.filter((row: any) => row.executed).map((row: any) => row.receipt));
    assert.equal(inputs.receipts.length, 1);
    const input = inputs.receipts[0];
    assert.equal(input.command.operation, 'PRESS_KEY'); assert.equal(input.command.key, 'Space');
    assert.equal(input.provenance, 'host-browser-rpc'); assert(input.rpcCommandId > 0);
    assert.notEqual(input.observationId, input.afterObservationId);
    assert(BigInt(input.endedMonotonicNs) >= BigInt(input.startedMonotonicNs));
    const executed = trace.find((row: any) => row.receipt?.rpcCommandId === input.rpcCommandId);
    assert.equal(executed.after.gameState.presses, 1);
    assert.equal(job.lastObservedState.presses, 1);
    for (const capture of job.captures) await physical(join(directory, capture.id + '.jpg'), capture);
    for (const sample of job.audioCapture?.samples ?? []) {
      const wav = await physical(join(directory, sample.id + '.wav'), sample);
      assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
      await physical(join(directory, sample.id + '.webm'), sample.webm);
      const { manifestSha256, ...body } = sample; assert.equal(hash(body), manifestSha256);
    }
    let pagesText = '', offset = 0;
    for (const page of e.pages) {
      assert.equal(page.offset, offset); assert.equal(page.snapshot, hash({ start, finish }));
      assert(page.text.length <= 3000); assert.equal(page.status, finish.status);
      assert.equal(page.grantsAcceptance, false);
      pagesText += page.text; offset += page.text.length;
      assert.equal(page.nextOffset, offset === page.totalChars ? null : offset);
    }
    assert.deepEqual(JSON.parse(pagesText), { start, finish });
    const calls: any[] = [];
    for (const [index, wire] of e.wires.entries()) {
      assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
      assert.equal(sha(wire.reply), wire.replySha256);
      const body = JSON.parse(wire.body);
      const emitted = wire.reply.split('\n').filter((line: string) => line.startsWith('data: {'))
        .flatMap((line: string) => JSON.parse(line.slice(6)).choices[0].delta.tool_calls ?? []);
      assert.equal(emitted.length, wire.call ? 1 : 0);
      if (!wire.call) continue;
      const call = wire.call;
      assert.equal(emitted[0].id, call.id); assert.equal(emitted[0].function.name, call.name);
      assert.deepEqual(JSON.parse(emitted[0].function.arguments), call.args);
      assert(body.tools.some((tool: any) => tool.function.name === call.name));
      calls.push({ wire, call, index });
    }
    const playCalls = calls.filter(value => value.call.name === 'run_browser_playtest');
    assert.equal(playCalls.length, 1); assert.equal(playCalls[0].wire.role, child ? 'child' : 'main');
    const { requestId, ...parameters } = request.request;
    assert.equal(requestId, job.runId + ':' + playCalls[0].call.id);
    assert.deepEqual(playCalls[0].call.args, parameters);
    if (child) {
      const planned = calls.find(value => value.call.name === 'plan_subagents');
      const delegated = calls.find(value => value.call.name === 'delegate_subagent');
      assert(planned && delegated && planned.index < delegated.index && delegated.index < playCalls[0].index);
      assert.equal(get('subagent-task', job.sessionId).parentToolCallId, delegated.call.id);
    }
    for (const request of e.gateway) {
      assert.equal(sha(request.body), request.sha256); assert.equal(Buffer.byteLength(request.body), request.bytes);
      if (request.responseStatus !== 200) {
        assert.equal(request.responseStatus, 429); assert(request.refusal);
        assert.equal(sha(request.refusal.body), request.refusal.sha256);
      }
    }
    const events = all.filter(row => row.kind === 'trace-event').map(row => row.value);
    const payload = (event: any) => {
      const record = get('trace-payload', event.payloadRef);
      assert.equal(sha(record.text), record.sha256); assert.equal(event.payloadSha256, record.sha256);
      return JSON.parse(record.text);
    };
    for (const head of all.filter(row => row.kind === 'trace-head').map(row => row.value)) {
      const chain = events.filter(event => event.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [index, event] of chain.entries()) {
        const { hash: eventHash, ...body } = event;
        assert.equal(hash(body), eventHash); assert.equal(event.sequence, index + 1);
        assert.equal(event.previousHash, previous);
        if (event.payloadRef) payload(event);
        previous = eventHash;
      }
      assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
    }
    for (const { call, wire } of calls) {
      const rows = all.filter(row => row.kind === 'tool-detail' && row.value.toolCallId === call.id);
      assert.equal(rows.length, 1, 'Native SDK tool record ' + call.id);
      const detail = rows[0].value;
      assert.equal(detail.name, call.name);
      assert.equal(detail.runId, wire.role === 'child' ? job.runId : main.id);
      const stored = all.find(row => row.kind === 'tool-payload' && row.id === detail.id)?.value;
      if (stored) {
        assert.equal(sha(stored.text), detail.sha256);
        assert.deepEqual(JSON.parse(stored.text).arguments, call.args);
      }
    }
    const transport = (value: any) => JSON.stringify([value.messages, value.tools, value.tool_choice,
      value.max_tokens, value.max_completion_tokens, value.parallel_tool_calls]);
    const unused = new Set<any>(e.wires);
    for (const request of e.gateway) {
      const identity = transport(JSON.parse(request.body));
      const native = events.find(event => event.kind === 'model.http_request' &&
        payload(event).requestBody?.sha256 === request.sha256 &&
        payload(event).requestBody.bytes === request.bytes);
      assert(native, 'Original SDK HTTP request bytes ' + request.sha256);
      assert.match(payload(native).endpoint.origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
      if (request.responseStatus !== 200) continue;
      const wire = [...unused].find(wire => transport(JSON.parse(wire.body)) === identity);
      assert(wire, 'Provider receives the same original SDK request');
      assert(events.some(event => event.kind === 'model.request' && transport(payload(event)) === identity));
      assert(events.some(event => event.kind === 'model.response' &&
        event.traceId === native.traceId && event.spanId === native.spanId && event.sequence > native.sequence &&
        payload(event).status === 200));
      if (wire.call) {
        assert(events.some(event => event.kind === 'model.attempt.finished' &&
          event.traceId === native.traceId && event.spanId === native.spanId && event.sequence > native.sequence &&
          payload(event).content.some((part: any) => part.type === 'toolCall' &&
            part.id === wire.call.id && part.name === wire.call.name && hash(part.arguments) === hash(wire.call.args))),
        'Original SDK decodes the exact provider call in the same request span');
      }
      unused.delete(wire);
    }
    assert.equal(unused.size, 0, 'Every provider wire has its native same-span SDK HTTP record');
    const apiRows = (api.prepare('SELECT kind,owner,data FROM records').all() as any[])
      .map(row => ({ ...row, value: JSON.parse(row.data) }));
    assert(!apiRows.some(row => ['generation', 'perception-job'].includes(row.kind)));
    const player = apiRows.find(row => row.owner === e.owner && row.kind === 'skill' &&
      row.value.slug === 'game-player-testing')?.value;
    assert(player && player.content.length <= 4000);
    assert(player.content.includes('view:"execution-boundary"'));
    assert(player.content.includes('view:"functional-slice"+sliceSelection:{sliceId,checkId}'));
    results.push({ root, runtime: e.runtime, scenario: e.scenario, originalMainRequests: e.wires.filter((w: any) =>
      w.role === 'main').length, originalChildRequests: e.wires.filter((w: any) => w.role === 'child').length,
      immutableExecutionRecords: 2, physicalInputs: 1, originalBoundaryPages: e.pages.length,
      capturedAudioSamples: job.audioCapture?.samples?.length ?? 0, stateAfterOriginalInput: 1,
      executionStatus: finish.status, installedPlayerSkillChars: player.content.length,
      restartPreservesOriginalAttempt: true, semanticSynchronization: 'unverified', wholeGameVerified: false });
  } finally { db.close(); api.close(); }
}
console.log(JSON.stringify({ protocol: 'independent-playtest-lifecycle-sdk-audit-v1', results }, null, 2));
