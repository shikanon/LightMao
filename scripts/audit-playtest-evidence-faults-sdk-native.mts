// Independent original SQLite, SDK/HTTP and physical evidence audit.
// Builtins only; never imports application/provider/fixture/receipt helpers.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const hash = (value: unknown) => sha(JSON.stringify(value));
const text = (value: any): string => typeof value === 'string' ? value : Array.isArray(value)
  ? value.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n') : JSON.stringify(value);
const roots = process.argv.slice(2);
assert(roots.length, 'Supply completed original evidence SDK captures');
const results: any[] = [];
for (const selected of roots) {
  const root = await realpath(selected);
  assert(/^\/(?:private\/)?tmp\/lm-playtest-evidence-sdk-[\w-]+$/u.test(root));
  const e = JSON.parse(await readFile(join(root, 'evidence.private.json'), 'utf8'));
  assert.equal(e.protocol, 'playtest-evidence-sdk-native-v1'); assert(e.passed);
  assert.deepEqual(e.errors, []); assert.equal(e.originalSDKExecution, true);
  assert.equal(e.realModelDecisions, 'unverified'); assert.equal(e.paidCalls, 0);
  assert.equal(e.wholeGameVerified, false); assert.equal(e.grantsAcceptance, false);
  assert.deepEqual(e.identities, e.finalIdentities);
  assert.deepEqual(e.setupPermissions, e.finalPermissions); assert.deepEqual(e.setupPlugins, e.finalPlugins);
  const physical = async (path: string, metadata: { bytes: number; sha256: string }) => {
    const stat = await lstat(path); assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
    const bytes = await readFile(path);
    assert.equal(bytes.length, metadata.bytes); assert.equal(sha(bytes), metadata.sha256); return bytes;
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
    const job = get('playtest', e.observedJob.id), main = get('run', e.run.id);
    const { runtimeSummary: _, priorRulePass: __, source: ___, logRef: ____, ...observedJob } = e.observedJob;
    const { ownerId, ...publicJob } = job;
    assert.equal(ownerId, e.owner); assert.deepEqual(publicJob, observedJob); assert.equal(e.playtests.length, 1);
    assert.equal(main.status, 'completed'); assert.equal(main.workMode, 'goal');
    for (const saved of e.mainRuns) {
      const run = get('run', saved.id); assert.equal(run.status, 'completed'); assert.equal(run.goalId, main.goalId);
      assert.equal(run.sessionId, main.sessionId); assert.equal(run.projectId, main.projectId);
    }
    assert.equal(main.sessionId, e.session.id); assert.equal(main.projectId, e.project.id);
    assert.equal(job.runId, main.id); assert.equal(job.sessionId, main.sessionId);
    assert.equal(job.projectId, main.projectId); assert.equal(job.status, 'passed'); assert.equal(job.inputActions, 1);
    const goal = get('agent-goal', main.goalId); assert.equal(goal.completion, undefined);
    assert(['active', 'reviewing'].includes(goal.status));
    assert(!all.some(row => row.kind === 'subagent-task'));
    const sealed = (kind: string, pointer: any) => {
      const record = get(kind, pointer.ref), { id, sha256, ...body } = record;
      assert.equal(hash(body), sha256); assert.equal(pointer.sha256, sha256);
      assert.equal(id, hash([kind, e.owner, sha256]));
      assert.equal(body.grantsAcceptance, false); assert.equal(body.grantsPermissions, false); return record;
    };
    const start = sealed('playtest-execution-start-v1', job.executionBoundary.start);
    const finish = sealed('playtest-execution-finish-v1', job.executionBoundary.finish);
    assert.equal(all.filter(row => row.kind.startsWith('playtest-execution-')).length, 2);
    assert.deepEqual(db.prepare('SELECT * FROM records WHERE kind LIKE ? ORDER BY kind,id')
      .all('playtest-execution-%').map(row => ({ ...row })), e.savedRecords);
    assert.equal(finish.status, 'stable'); assert.equal(finish.outcome, 'passed');
    assert.deepEqual(start.capture.context, finish.capture.context);
    assert.deepEqual(start.capture.source, finish.capture.source);
    assert.deepEqual(start.capture.source, finish.runtimeSnapshot);
    const context = start.capture.context;
    assert.equal(context.execution.ownerId, e.owner); assert.equal(context.execution.runId, main.id);
    assert.equal(context.execution.projectId, main.projectId); assert.equal(context.execution.sessionId, main.sessionId);
    assert.equal(context.sliceCoverage, 'undeclared'); assert.deepEqual(context.slices, []);
    assert.equal(context.contractText, e.fixtureSources.contract);
    assert.equal(context.environmentSha256, hash(context.environment));
    for (const contract of context.lineage.contracts) {
      assert.deepEqual(get('goal-contract', contract.id), contract);
      const { sha256, ...body } = contract; assert.equal(hash(body), sha256);
    }
    const preview = get('game-preview', job.previewId), source = start.capture.source;
    assert.deepEqual(preview.snapshot, source); assert.equal(hash(source.files), source.sha256);
    assert.equal(job.sourceSha256, source.sha256);
    assert.deepEqual(source.excluded, []); assert.equal(source.excludedCount, 0);
    assert.equal(source.totalBytes, source.files.reduce((sum: number, file: any) => sum + file.bytes, 0));
    for (const file of source.files) await physical(join(preview.folder, 'project', file.path), file);
    assert.equal(await readFile(join(preview.folder, 'project/index.html'), 'utf8'), e.fixtureSources.html);
    const directory = join(root, 'agent/playtests', e.owner, job.id);
    const withheldPath = (path: string) => {
      const selected = e.withheld.find((item: any) => item.path === path);
      return selected?.retainedPath ?? path;
    };
    assert.equal(e.withheld.length, e.scenario.startsWith('missing-') ? 1 : 0);
    for (const item of e.withheld) {
      const name = e.scenario === 'missing-input' ? 'browser-inputs.json'
        : e.scenario === 'missing-audio' ? 'audio-0.wav'
          : job.captureTargets.find((target: any) => target.id === 'pressed').evidence.captureId + '.jpg';
      assert.equal(item.path, join(directory, name));
      assert.equal(item.retainedPath, item.path + '.withheld');
      assert.equal(item.afterCompleteOriginalRead, true); assert.equal(item.restored, false);
      await assert.rejects(lstat(item.path), { code: 'ENOENT' });
      await physical(item.retainedPath, item);
    }
    const request = get('browser-playtest-request', job.id);
    assert.equal(hash(request.request), job.browserRequestSha256); assert.equal(request.sha256, finish.artifacts.requestSha256);
    const trace = JSON.parse((await physical(join(directory, 'trace.json'),
      { bytes: finish.artifacts.traceBytes, sha256: finish.artifacts.traceSha256 })).toString());
    const inputs = JSON.parse((await physical(withheldPath(join(directory, 'browser-inputs.json')),
      job.browserInputLog)).toString());
    assert.equal(job.browserInputLog.sha256, finish.artifacts.inputSha256);
    assert.equal(inputs.runId, main.id); assert.equal(inputs.sessionId, main.sessionId);
    assert.equal(inputs.projectId, main.projectId); assert.equal(inputs.sourceSha256, source.sha256);
    assert.deepEqual(inputs.receipts, trace.filter((row: any) => row.executed).map((row: any) => row.receipt));
    assert.equal(inputs.receipts.length, 1);
    const input = inputs.receipts[0];
    assert.equal(input.command.operation, 'PRESS_KEY'); assert.equal(input.command.key, 'Space');
    assert.equal(input.provenance, 'host-browser-rpc'); assert(input.rpcCommandId > 0);
    assert.notEqual(input.observationId, input.afterObservationId);
    assert(BigInt(input.endedMonotonicNs) >= BigInt(input.startedMonotonicNs));
    assert.equal(trace.find((row: any) => row.receipt?.rpcCommandId === input.rpcCommandId).after.gameState.presses, 1);
    for (const capture of job.captures) await physical(withheldPath(join(directory, capture.id + '.jpg')), capture);
    const samples = job.audioCapture.samples;
    if (e.scenario === 'unavailable-audio') {
      assert.equal(samples.length, 0); assert.equal(job.audioCapture.status, 'unavailable');
      await assert.rejects(lstat(join(directory, 'audio-0.wav')), { code: 'ENOENT' });
      assert.equal(request.request.audioSampleWhen[0].value, 2); assert.equal(job.lastObservedState.presses, 1);
    } else {
      assert(samples.length > 0);
      for (const sample of samples) {
        const wav = await physical(withheldPath(join(directory, sample.id + '.wav')), sample);
        await physical(join(directory, sample.id + '.webm'), sample.webm);
        const { manifestSha256, ...body } = sample; assert.equal(hash(body), manifestSha256);
        assert.deepEqual(JSON.parse(await readFile(join(directory, sample.id + '.json'), 'utf8')), sample);
        assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
        assert.equal(wav.readUInt32LE(4) + 8, wav.length);
        let pcm: Buffer | undefined, rate = 0, channels = 0, offset = 12;
        for (; offset + 8 <= wav.length;) {
          const kind = wav.toString('ascii', offset, offset + 4), size = wav.readUInt32LE(offset + 4), start = offset + 8;
          assert(start + size <= wav.length);
          if (kind === 'fmt ') {
            assert.equal(wav.readUInt16LE(start), 1); assert.equal(wav.readUInt16LE(start + 14), 16);
            channels = wav.readUInt16LE(start + 2); rate = wav.readUInt32LE(start + 4);
          }
          if (kind === 'data') { assert(!pcm); pcm = wav.subarray(start, start + size); }
          offset = start + size + size % 2;
        }
        assert.equal(offset, wav.length); assert(pcm && pcm.length > 0);
        assert.equal(rate, 24000); assert.equal(channels, 1);
        assert.equal(pcm.length / 2, sample.frameCount);
        let peak = 0, square = 0;
        for (let index = 0; index < pcm.length; index += 2) {
          const value = pcm.readInt16LE(index) / 32768; peak = Math.max(peak, Math.abs(value)); square += value * value;
        }
        assert.equal(peak, sample.peak); assert.equal(Math.sqrt(square / sample.frameCount), sample.rms);
        assert.equal(peak === 0, sample.silent);
        assert.equal(sample.silent, e.scenario === 'silent');
        assert(e.scenario === 'silent' ? peak === 0 : peak > .01);
      }
    }
    const calls: any[] = [];
    for (const [index, wire] of e.wires.entries()) {
      assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
      assert.equal(sha(wire.reply), wire.replySha256);
      const body = JSON.parse(wire.body);
      if (body.stream === false) {
        assert.equal(wire.role, 'goal-review');
        assert(text(body.messages.findLast((message: any) => message.role === 'user').content)
          .startsWith('LIGHTMAO_GOAL_SUPERVISOR_V1')); continue;
      }
      assert.equal(body.stream, true);
      const emitted = wire.reply.split('\n').filter((line: string) => line.startsWith('data: {'))
        .flatMap((line: string) => JSON.parse(line.slice(6)).choices[0].delta.tool_calls ?? []);
      assert.equal(emitted.length, wire.call ? 1 : 0);
      if (!wire.call) continue;
      assert.equal(wire.role, 'main');
      const call = wire.call;
      assert.equal(emitted[0].id, call.id); assert.equal(emitted[0].function.name, call.name);
      assert.deepEqual(JSON.parse(emitted[0].function.arguments), call.args);
      assert(body.tools.some((tool: any) => tool.function.name === call.name));
      const rows = all.filter(row => row.kind === 'tool-detail' && row.value.toolCallId === call.id);
      assert.equal(rows.length, 1);
      const detail = rows[0].value, payload = get('tool-payload', detail.id);
      assert.equal(detail.runId, call.mainRunId);
      assert(e.mainRuns.some((run: any) => run.id === detail.runId));
      assert.equal(detail.name, call.name); assert.equal(sha(payload.text), detail.sha256);
      const original = JSON.parse(payload.text); assert.deepEqual(original.arguments, call.args);
      calls.push({ wire, call, index, detail, original });
    }
    const played = calls.filter(value => value.call.name === 'run_browser_playtest');
    assert.equal(played.length, 1);
    const { requestId, ...parameters } = request.request;
    assert.equal(requestId, main.id + ':' + played[0].call.id); assert.deepEqual(parameters, played[0].call.args);
    assert.equal(played[0].detail.id, e.archiveRef);
    const delivered = e.wires.slice(played[0].index + 1).find((wire: any) => wire.role === 'main' &&
      JSON.parse(wire.body).messages.some((message: any) => message.role === 'tool' &&
        message.tool_call_id === played[0].call.id));
    assert(delivered && JSON.parse(delivered.body).messages.some((message: any) => message.role === 'tool' &&
      message.tool_call_id === played[0].call.id && text(message.content).includes('详情引用 ' + e.archiveRef)));
    let full = '', offset = 0;
    for (const page of e.pages) {
      const selected = calls.find(value => value.call.id === page.toolCallId);
      assert(selected && selected.call.name === 'read_tool_result' && !selected.detail.isError);
      assert.equal(selected.call.args.ref, e.archiveRef); assert.equal(selected.call.args.offset, offset);
      assert.equal(selected.call.args.view, 'result'); assert.equal(page.offset, offset);
      assert.equal(selected.detail.id, page.detailRef);
      const inspection = selected.original.result.details.inspection;
      const { toolCallId: _, detailRef: __, text: chunk, ...metadata } = page;
      assert.deepEqual(inspection, metadata); assert.equal(page.end - page.offset, chunk.length);
      assert(chunk.length > 0 && chunk.length <= 4000);
      assert(e.wires.slice(selected.index + 1).some((wire: any) => wire.role === 'main' &&
        JSON.parse(wire.body).messages.some((message: any) => message.role === 'tool' &&
          message.tool_call_id === selected.call.id && text(message.content).includes(text(selected.original.result.content)))));
      full += chunk; offset = page.end;
      assert.equal(page.fileSha256, sha(text(played[0].original.result.content)));
    }
    assert.equal(offset, e.pages.at(-1).totalChars); assert.equal(full, e.archiveFull);
    assert.equal(full, text(played[0].original.result.content)); assert.deepEqual(JSON.parse(full), e.observedJob);
    const failures = calls.filter(value => value.detail.isError);
    if (e.scenario.startsWith('missing-') || e.scenario === 'unavailable-audio') {
      assert.equal(failures.length, 1); const failure = failures[0];
      assert(failure.index > calls.find(value => value.call.id === e.pages.at(-1).toolCallId).index);
      assert.equal(failure.detail.id, e.refusal.detailRef); assert.equal(failure.call.id, e.refusal.toolCallId);
      assert.equal(text(failure.original.result.content), e.refusal.value);
      assert.equal(failure.call.name, e.scenario === 'missing-input' ? 'read_playtest_log' : 'inspect_playtest_capture');
      const error = JSON.parse(e.refusal.value).error;
      assert.equal(typeof error, 'string');
      if (e.withheld.length) {
        assert(error.includes('ENOENT') && error.includes(e.withheld[0].path),
          'Native refusal is specifically caused by the selected missing original artifact');
      } else assert(error.includes('没有已封存的真实音轨'),
        'Unmet capture condition is an unavailable original track, not silent PCM');
      const delivered = e.wires.slice(failure.index + 1).filter((wire: any) => wire.role === 'main')
        .flatMap((wire: any) => JSON.parse(wire.body).messages).find((message: any) =>
          message.role === 'tool' && message.tool_call_id === failure.call.id);
      assert(delivered && text(delivered.content).startsWith('[工具失败]'));
      assert.equal(text(delivered.content), e.refusal.received);
    } else { assert.equal(failures.length, 0); assert.equal(e.refusal, undefined); }
    const events = all.filter(row => row.kind === 'trace-event').map(row => row.value);
    const payload = (event: any) => {
      const record = get('trace-payload', event.payloadRef);
      assert.equal(sha(record.text), record.sha256); assert.equal(record.sha256, event.payloadSha256);
      return JSON.parse(record.text);
    };
    for (const selected of calls) {
      const started = events.filter(event => event.kind === 'tool.started' && event.name === selected.call.name &&
        event.traceId === selected.call.mainRunId && event.payloadRef && payload(event).toolCallId === selected.call.id);
      assert.equal(started.length, 1);
      const finished = events.filter(event => event.kind === 'tool.finished' && event.name === selected.call.name &&
        event.traceId === started[0].traceId && event.spanId === started[0].spanId &&
        event.sequence > started[0].sequence && event.payloadRef &&
        payload(event).toolCallId === selected.call.id && payload(event).isError === selected.detail.isError);
      assert.equal(finished.length, 1);
      assert.equal(payload(finished[0]).toolDetailRef, selected.detail.id);
    }
    for (const head of all.filter(row => row.kind === 'trace-head').map(row => row.value)) {
      const chain = events.filter(event => event.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [index, event] of chain.entries()) {
        const { hash: eventHash, ...body } = event; assert.equal(hash(body), eventHash);
        assert.equal(event.sequence, index + 1); assert.equal(event.previousHash, previous);
        if (event.payloadRef) payload(event); previous = eventHash;
      }
      assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
    }
    const transport = (value: any) => JSON.stringify([value.messages, value.tools, value.tool_choice,
      value.max_tokens, value.max_completion_tokens, value.parallel_tool_calls]);
    const unused = new Set<any>(e.wires);
    for (const request of e.gateway) {
      assert.equal(sha(request.body), request.sha256); assert.equal(Buffer.byteLength(request.body), request.bytes);
      const identity = transport(JSON.parse(request.body));
      if (request.responseStatus !== 200) {
        assert.equal(request.responseStatus, 429); assert(request.refusal);
        assert.equal(sha(request.refusal.body), request.refusal.sha256);
        assert(e.gateway.some((later: any) => later.responseStatus === 200 &&
          transport(JSON.parse(later.body)) === identity)); continue;
      }
      const wire = [...unused].find(wire => transport(JSON.parse(wire.body)) === identity); assert(wire);
      if (wire.role === 'goal-review') {
        const content = JSON.parse(wire.reply).choices[0].message.content;
        const response = all.find(row => row.kind === 'goal-review-response' && row.value.text === content &&
          JSON.parse(wire.body).messages.some((message: any) => message.role === 'user' &&
            text(message.content).includes(get('goal-review-input', row.id).text)));
        assert(response && sha(content) === response.value.sha256);
        const originalInput = get('goal-review-input', response.id);
        assert.equal(sha(originalInput.text), originalInput.sha256);
        assert.equal(Buffer.byteLength(originalInput.text), originalInput.bytes);
        assert(JSON.parse(wire.body).messages.some((message: any) => message.role === 'user' &&
          text(message.content).includes(originalInput.text)));
        assert.equal(originalInput.goalId, main.goalId);
        unused.delete(wire); continue;
      }
      if (wire.role === 'summary') {
        const content = wire.reply.split('\n').filter((line: string) => line.startsWith('data: {'))
          .map((line: string) => JSON.parse(line.slice(6)).choices[0].delta.content ?? '').join('');
        const original = all.find(row => row.kind === 'conversation-summary-response' && row.value.text === content);
        assert(original); assert.equal(original.value.textHash, hash(content));
        const { sha256, ...body } = original.value; assert.equal(hash(body), sha256);
        unused.delete(wire); continue;
      }
      const native = events.find(event => event.kind === 'model.http_request' &&
        payload(event).requestBody?.sha256 === request.sha256 && payload(event).requestBody.bytes === request.bytes);
      assert(native); assert.match(payload(native).endpoint.origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
      assert(events.some(event => event.kind === 'model.request' && transport(payload(event)) === identity));
      assert(events.some(event => event.kind === 'model.response' && event.traceId === native.traceId &&
        event.spanId === native.spanId && event.sequence > native.sequence && payload(event).status === 200));
      if (wire.call) assert(events.some(event => event.kind === 'model.attempt.finished' &&
        event.traceId === native.traceId && event.spanId === native.spanId && event.sequence > native.sequence &&
        payload(event).content.some((part: any) => part.type === 'toolCall' && part.id === wire.call.id &&
          part.name === wire.call.name && hash(part.arguments) === hash(wire.call.args))));
      unused.delete(wire);
    }
    assert.equal(unused.size, 0);
    const apiRows = api.prepare('SELECT kind FROM records').all() as any[];
    assert(!apiRows.some(row => ['generation', 'perception-job'].includes(row.kind)));
    results.push({ root, runtime: e.runtime, scenario: e.scenario, mainSDKRequests: e.wires.filter((w: any) =>
      w.role === 'main').length, originalResultPages: e.pages.length, immutableExecutionRecords: 2, physicalInputs: 1,
      audioSamples: samples.length, originalPCM: samples.length ? e.scenario === 'silent' ? 'silent' : 'nonzero' : 'unavailable',
      originalRefusals: failures.length, retainedMissingArtifacts: e.withheld.length,
      realModelDecisions: 'unverified', semanticSynchronization: 'unverified', wholeGameVerified: false });
  } finally { db.close(); api.close(); }
}
console.log(JSON.stringify({ protocol: 'independent-playtest-evidence-sdk-audit-v1', results }, null, 2));
