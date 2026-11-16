import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';

// Inspect original loopback fixtures only. Do not construct a Store, migrate a
// database, start a worker, replay a provider request or rewrite a tested game.
const { values } = parseArgs({ options: {
  evidence: { type: 'string', multiple: true }, red: { type: 'string', multiple: true },
  output: { type: 'string' },
} });
assert(values.output && (values.evidence?.length || values.red?.length));
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const canonical = (v: any): any => Array.isArray(v) ? v.map(canonical) :
  v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
const cases: any[] = [];
for (const [state, path] of [
  ...(values.red ?? []).map(path => ['red', path]),
  ...(values.evidence ?? []).map(path => ['green', path]),
]) {
  const bytes = await readFile(resolve(path)), e = JSON.parse(bytes.toString());
  e.boundary ??= 'valid';
  assert.equal(e.kind, 'unbilled-native-source-integration');
  assert.equal(e.loopbackOnly, true);
  assert.equal(e.paidCalls, 0);
  const runtime = e.evaluatedRuntime?.mode === 'frozen-release'
    ? await authenticateReferenceRuntime(e.evaluatedRuntime.root, e.evaluatedRuntime.sha256) : undefined;
  if (runtime) assert.equal(runtime.fileCount, e.evaluatedRuntime.fileCount);
  const db = new DatabaseSync(join(dirname(resolve(path)), 'agent/local.sqlite'), { readOnly: true });
  db.exec('BEGIN');
  const records = e.records;
  const archive = (kind: string, id: string) => {
    const recorded = records[kind]?.find((r: any) => r.id === id);
    if (recorded) return recorded;
    const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, e.owner) as { data: string } | undefined;
    assert(row, `Original ${kind} archive is missing`);
    return JSON.parse(row.data);
  };
  const payload = (event: any) => {
    const p = archive('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256);
    assert.equal(p.sha256, event.payloadSha256);
    return JSON.parse(p.text);
  };
  let events = 0, tracePayloads = 0;
  try {
    for (const [kind, copies] of Object.entries(records))
      for (const copy of copies as any[]) {
        const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
          .get(kind, copy.id, e.owner) as { data: string } | undefined;
        assert(row, `Original ${kind}:${copy.id} is missing`);
        assert.deepEqual(copy, JSON.parse(row.data));
      }
    for (const head of records['trace-head']) {
      const chain = records['trace-event'].filter((v: any) => v.traceId === head.id)
        .sort((a: any, b: any) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash, ...body } = event;
        assert.equal(event.sequence, i + 1);
        assert.equal(event.previousHash, previous);
        assert.equal(sha(JSON.stringify(body)), hash);
        previous = hash;
        if (event.payloadRef) { payload(event); tracePayloads++; }
      }
      assert.equal(head.sequence, chain.length);
      assert.equal(head.lastHash, previous);
      events += chain.length;
    }
    const requests = records['trace-event'].filter((v: any) => v.kind === 'model.request')
      .sort((a: any, b: any) => a.at.localeCompare(b.at) || a.sequence - b.sequence);
    assert.equal(requests.length, e.rawRequests.length);
    assert.equal(requests.length, e.gatewayRawRequests.length);
    const focused: any[] = [];
    for (const [i, request] of requests.entries()) {
      const raw = e.rawRequests[i], gateway = e.gatewayRawRequests[i];
      for (const wire of [raw, gateway]) {
        assert.equal(Buffer.byteLength(wire.body), wire.bytes);
        assert.equal(sha(wire.body), wire.sha256);
      }
      assert.equal(raw.path, '/chat/completions');
      assert.equal(gateway.path, '/api/v1/chat/completions');
      const actual = JSON.parse(raw.body), received = JSON.parse(gateway.body), declared = payload(request);
      // Trace intentionally sanitizes private reasoning. Authenticate full
      // received bytes separately, compare only retained native fields here.
      assert.deepEqual(actual.messages, declared.messages);
      assert.deepEqual(actual.tools ?? [], declared.tools ?? []);
      assert.deepEqual(received.messages, actual.messages);
      assert.deepEqual(received.tools ?? [], actual.tools ?? []);
      const http = records['trace-event'].filter((v: any) => v.kind === 'model.http_request' &&
        v.traceId === request.traceId && v.spanId === request.spanId);
      assert.equal(http.length, 1);
      const fetched = payload(http[0]);
      assert.match(fetched.endpoint.origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
      assert.equal(fetched.requestBody.bytes, gateway.bytes);
      assert.equal(fetched.requestBody.sha256, gateway.sha256);
      const line = actual.messages.filter((m: any) => m.role === 'system')
        .flatMap((m: any) => m.content.split('\n'))
        .find((l: string) => l.startsWith('{"protocol":"LIGHTMAO_SOURCE_INTEGRATION_FOCUS_V1"'));
      if (line) {
        const f = JSON.parse(line), name = f.metadataTask.tool;
        if (actual.tool_choice?.function?.name !== name) continue;
        assert.equal(state, 'green');
        assert.deepEqual(actual.tools.map((t: any) => t.function.name), [name]);
        assert.deepEqual(actual.tools[0].function.parameters, {
          type: 'object', properties: { taskId: { type: 'string', enum: [e.taskId] } },
          required: ['taskId'], additionalProperties: false,
        });
        assert.equal(actual.parallel_tool_calls, false);
        assert.equal(f.taskId, e.taskId);
        assert.equal(f.grantsAcceptance, false);
        const selected = records['trace-event'].filter((v: any) =>
          v.kind === 'goal.source_integration_focus.selected').map(payload)
          .find((v: any) => v.key === f.key);
        assert(selected);
        assert.equal(selected.executesTool, false);
        const claim = records['subagent-source-integration-focus'].find((v: any) => v.key === f.key);
        assert(claim?.dispatched);
        focused.push({ key: f.key, stage: f.stage, taskId: f.taskId,
          sourceVersion: f.sourceVersion, disposition: f.disposition,
          submission: f.submission, gatewaySha256: gateway.sha256, upstreamSha256: raw.sha256 });
      }
    }
    const details: any[] = [];
    for (const d of records['tool-detail']) {
      const p = archive('tool-payload', d.id);
      assert.equal(sha(p.text), d.sha256);
      const original = JSON.parse(p.text);
      assert.equal(original.isError, d.isError);
      details.push({ id: d.id, runId: d.runId, callId: d.toolCallId, name: d.name,
        isError: d.isError, arguments: original.arguments, receivedArguments: original.receivedArguments,
        sha256: d.sha256 });
    }
    const rejectionDiagnostics: any[] = [];
    const rejectedEvents = records['trace-event'].filter((v: any) =>
      v.traceId === e.mainRunId && v.kind === 'goal.source_integration_focus.rejected');
    if (e.rejectionDiagnosticExpected)
      assert.equal(rejectedEvents.length, e.boundary === 'valid' ? 0 : 1);
    for (const event of rejectedEvents) {
      const value = payload(event);
      assert.equal(value.protocol, 'lightmao-source-integration-rejection-v1');
      assert.equal(value.scope.ownerId, e.owner);
      assert.equal(value.scope.runId, e.mainRunId);
      assert.equal(value.original.taskId, e.taskId);
      assert.equal(value.executesTool, false);
      assert.equal(value.grantsRetry, false);
      assert.equal(value.grantsAcceptance, false);
      assert(['call-already-consumed', 'argument-mismatch', 'authority-changed', 'fresh-focus-changed'].includes(value.reason));
      const failed = details.find(d => d.runId === e.mainRunId && d.callId === value.call.id);
      assert(failed && failed.isError);
      assert.equal(failed.name, value.call.name);
      const finished = records['trace-event'].find((v: any) =>
        v.kind === 'tool.finished' && v.toolDetailRef === failed.id);
      assert(finished && finished.kind === 'tool.finished' && finished.sequence > event.sequence);
      assert.equal(event.spanId, finished.spanId);
      const selection = records['trace-event'].find((v: any) => v.traceId === e.mainRunId &&
        v.kind === 'goal.source_integration_focus.selected' &&
        payload(v).key === value.original.key);
      assert(selection && selection.sequence < event.sequence);
      const selected = payload(selection);
      for (const field of ['key', 'taskId', 'stage', 'sourceVersion', 'taskSha256',
        'privateSourceSha256', 'submission', 'disposition', 'relevantFilesSha256'])
        assert.deepEqual(value.original[field], selected[field]);
      assert(e.rawRequests.some((wire: any) => JSON.parse(wire.body).messages.some((m: any) =>
        m.role === 'tool' && m.tool_call_id === value.call.id &&
        JSON.stringify(m.content).includes(event.id))), 'Original next wire must consume the diagnostic reference');
      if (value.reason === 'fresh-focus-changed') assert.equal(value.comparison.matchesCurrent, false);
      rejectionDiagnostics.push({ eventId: event.id, eventHash: event.hash, toolDetailId: failed.id,
        focusKey: value.original.key, reason: value.reason, comparison: value.comparison,
        originalScopeAuthenticated: true, nextActualRequestConsumed: true, grantsRetry: false });
    }
    const decision = details.find(d => d.runId === e.mainRunId && d.callId === 'original-integrate-decision');
    assert(decision && !decision.isError);
    assert.equal(decision.arguments.decision, 'integrate_requested');
    const submission = records['subagent-source-submission'][0];
    const { id, sha256, ...body } = submission;
    assert.equal(sha(JSON.stringify(body)), sha256);
    assert.equal(id, sha(JSON.stringify(['subagent-source-submission-v1', e.owner, sha256])));
    assert.equal(submission.taskId, e.taskId);
    assert.equal(submission.grantsAcceptance, false);
    assert.deepEqual(submission.remaining, e.originalTask.sourceSubmission.remaining);
    const nativeSubmission = details.find(d => d.callId === 'child-original-submission');
    assert(nativeSubmission && !nativeSubmission.isError);
    const receipt = records['subagent-disposition-receipt']
      .find((v: any) => v.input.decision === 'integrate_requested');
    const { sha256: receiptSha, ...receiptBody } = receipt;
    assert.equal(sha(JSON.stringify(canonical(receiptBody))), receiptSha);
    assert.equal(receipt.artifact.taskSha256, sha(JSON.stringify(e.originalTask)));
    assert.equal(receipt.artifact.privateSourceSha256, submission.sourceSha256);
    for (const p of records['subagent-verification-disposition']) {
      const { sha256, ...body } = p;
      assert.equal(sha(JSON.stringify(body)), sha256);
      assert.equal(sha(JSON.stringify(p.beforeTask)), p.beforeTaskSha256);
      const projected = { ...p.beforeTask,
        ...(p.verification.adopted ? { activeParentRunId: p.verification.runId } : {}),
        status: 'verified', evidenceId: p.verification.evidenceId,
        verifiedRunId: p.verification.runId, verifiedAt: p.verification.verifiedAt,
        verifiedProjectSha256: p.verification.currentMainSha256, updatedAt: p.verification.updatedAt,
      };
      assert.equal(sha(JSON.stringify(projected)), p.afterTaskSha256);
      assert.equal(p.verification.runId, e.mainRunId);
      assert.equal(p.receiptRef, receipt.id);
      assert.equal(p.receiptSha256, receipt.sha256);
      assert.equal(p.filesApplied, false);
      assert.equal(p.grantsAcceptance, false);
    }
    const main = await snapshotEngineProject(e.projectRoot, false, false);
    const branch = await snapshotEngineProject(e.branchRoot, false, false);
    const originalPrivate = await snapshotEngineProject(e.originalTask.baselineRoot, false, false);
    assert.equal(originalPrivate.sha256, e.originalTask.baseSha256);
    for (const [root, recorded] of [[e.projectRoot, e.files.main], [e.branchRoot, e.files.private]]) {
      if (!recorded) {
        await assert.rejects(readFile(join(root, 'gameplay/game.js')), { code: 'ENOENT' });
      } else {
        const actual = await readFile(join(root, 'gameplay/game.js'));
        assert.equal(sha(actual), recorded.sha256);
        assert.equal(actual.toString(), recorded.text);
      }
    }
    const integration = details.filter(d => d.runId === e.mainRunId &&
      ['verify_subagent_result', 'apply_subagent_changes'].includes(d.name));
    if (state === 'red') {
      assert(e.errors.some((v: string) => v.includes("verify_subagent_result") && v.includes('undefined')));
      assert.equal(focused.length, 0);
      assert.equal(integration.length, 0);
      assert.equal(e.files.main, null);
      assert.equal(branch.sha256, submission.sourceSha256);
    } else {
      assert.deepEqual(e.errors, []);
      assert(e.normalRestored);
      if (e.boundary === 'valid') {
        assert.deepEqual(focused.map(f => f.stage), ['verify', 'merge']);
        assert.equal(integration.length, 2);
        assert(integration.every(d => !d.isError));
        assert.equal(main.sha256, submission.sourceSha256);
        assert.equal(branch.sha256, submission.sourceSha256);
        const task = records['subagent-task'].find((v: any) => v.id === e.taskId);
        assert.equal(task.status, 'merged');
        assert.deepEqual(task.sourceSubmission.remaining, submission.remaining);
        assert.equal(records['subagent-verification-disposition'].length, 1);
      } else {
        assert.equal(focused.length, e.boundary === 'merge-main-change' ? 2 : 1);
        assert.equal(integration.filter(d => d.isError).length, 1);
        const failed = integration.find(d => d.isError)!;
        if (e.boundary === 'wrong-task') {
          assert.notEqual(failed.arguments.taskId, e.taskId);
          assert.equal(failed.receivedArguments, undefined);
        } else assert.equal(failed.arguments.taskId, e.taskId);
        const ordinary = details.find(d => d.callId === 'ordinary-read-after-rejection');
        assert(ordinary && !ordinary.isError);
        assert.deepEqual(ordinary.arguments, { path: 'docs/game-contract.json', limit: 100 });
        assert.equal(ordinary.receivedArguments, undefined);
        assert(records['subagent-task'].every((t: any) => t.status !== 'merged'));
        if (e.boundary !== 'private-change') assert.equal(branch.sha256, submission.sourceSha256);
        else assert.notEqual(branch.sha256, submission.sourceSha256);
      }
      assert(records['agent-goal'].every((g: any) => g.status !== 'completed'));
    }
    cases.push({ state, boundary: e.boundary ?? 'valid', evidencePath: resolve(path), evidenceSha256: sha(bytes), runtime,
      events, tracePayloads, requests: requests.length, toolArchives: details.length, focused, rejectionDiagnostics,
      integration, mainSourceSha256: main.sha256, privateSourceSha256: branch.sha256,
      submittedSourceSha256: submission.sourceSha256, normalRestored: e.normalRestored,
      rawGatewayBodyAuthentication: 'full received bytes match original same-span fetch digest',
      traceComparison: 'sanitized messages/tools only; no private reasoning reconstruction',
      fullGameFidelityProved: false });
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; } finally { db.close(); }
}
const report = { protocol: 'lightmao-source-integration-native-audit-v1',
  cases, allChainsAuthenticated: true, allToolArchivesAuthenticated: true,
  paidCalls: 0, fullGoalComplete: false };
await writeFile(resolve(values.output), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), cases: cases.length,
  events: cases.reduce((sum, c) => sum + c.events, 0),
  toolArchives: cases.reduce((sum, c) => sum + c.toolArchives, 0) }));
