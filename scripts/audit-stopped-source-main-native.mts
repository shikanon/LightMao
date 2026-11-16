import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';

// Original artifacts only; never create Store/services, migrate DBs, dispatch
// tools or providers, replay requests, or alter either evaluated source tree.
const { values } = parseArgs({ options: {
  evidence: { type: 'string', multiple: true }, output: { type: 'string' },
} });
assert(values.output && values.evidence?.length);
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const digest = (v: any) => sha(JSON.stringify(v));
const canonical = (v: any): any => Array.isArray(v) ? v.map(canonical) :
  v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
const cases: any[] = [];
for (const path of values.evidence) {
  const bytes = await readFile(resolve(path)), e = JSON.parse(bytes.toString());
  assert.equal(e.kind, 'unbilled-native-stopped-source-main-continuation');
  assert.equal(e.loopbackOnly, true);
  assert.equal(e.paidCalls, 0);
  assert.equal(e.fullGoalComplete, false);
  assert.equal(e.cleanupComplete, true, 'Final audit requires the completed native cleanup boundary');
  const boundary = e.boundary ?? 'none';
  const vetoBeforeMain = ['user_before_stop', 'user_after_stop'].includes(boundary);
  const accepted = !e.control && ['none', 'defer_continued'].includes(boundary) && e.decision === 'integrate_requested';
  const runtime = e.evaluatedRuntime.mode === 'frozen-release'
    ? await authenticateReferenceRuntime(e.evaluatedRuntime.root, e.evaluatedRuntime.sha256) : undefined;
  if (runtime) assert.equal(runtime.sha256, e.exitAuthentication.sha256);
  if (e.control) assert(runtime, 'The control must authenticate its old executable bytes');
  const db = new DatabaseSync(join(dirname(resolve(path)), 'agent/local.sqlite'), { readOnly: true });
  db.exec('BEGIN');
  const records = e.records;
  const get = (kind: string, id: string) => {
    const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, e.owner) as { data: string } | undefined;
    assert(row, 'Missing original ' + kind + ':' + id);
    return JSON.parse(row.data);
  };
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256);
    assert.equal(p.sha256, event.payloadSha256);
    return JSON.parse(p.text);
  };
  let events = 0;
  try {
    for (const [kind, copies] of Object.entries(records))
      for (const copy of copies as any[]) assert.deepEqual(get(kind, copy.id), copy);
    for (const head of records['trace-head']) {
      const chain = records['trace-event'].filter((v: any) => v.traceId === head.id)
        .sort((a: any, b: any) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash, ...body } = event;
        assert.equal(event.sequence, i + 1);
        assert.equal(event.previousHash, previous);
        assert.equal(digest(body), hash);
        previous = hash;
        if (event.payloadRef) payload(event);
      }
      assert.equal(chain.length, head.sequence);
      assert.equal(previous, head.lastHash);
      events += chain.length;
    }
    const requests = records['trace-event'].filter((v: any) => v.kind === 'model.request');
    assert.equal(requests.length, e.rawRequests.length);
    assert.equal(requests.length, e.gatewayRawRequests.length);
    const unused = new Set<number>(e.rawRequests.map((_: any, i: number) => i));
    const wires: { event: any; body: any; gatewaySha256: string }[] = [];
    for (const event of requests) {
      const declared = payload(event);
      const http = records['trace-event'].filter((v: any) => v.kind === 'model.http_request' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(http.length, 1);
      const observed = payload(http[0]);
      assert.match(observed.endpoint.origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
      const gateway = e.gatewayRawRequests.find((r: any) => r.sha256 === observed.requestBody.sha256);
      assert(gateway);
      assert.equal(sha(gateway.body), gateway.sha256);
      assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
      assert.equal(gateway.bytes, observed.requestBody.bytes);
      const received = JSON.parse(gateway.body);
      const index = [...unused].find(i => {
        const body = JSON.parse(e.rawRequests[i].body);
        return digest(body.messages) === digest(received.messages) && digest(body.tools ?? []) === digest(received.tools ?? []);
      });
      assert.notEqual(index, undefined);
      unused.delete(index!);
      const raw = e.rawRequests[index!], actual = JSON.parse(raw.body);
      assert.equal(sha(raw.body), raw.sha256);
      assert.equal(Buffer.byteLength(raw.body), raw.bytes);
      assert.deepEqual(actual.messages, declared.messages);
      assert.deepEqual(actual.tools ?? [], declared.tools ?? []);
      wires.push({ event, body: actual, gatewaySha256: gateway.sha256 });
    }
    assert.equal(unused.size, 0);
    const details = records['tool-detail'].map((d: any) => {
      const p = get('tool-payload', d.id);
      assert.equal(sha(p.text), d.sha256);
      const raw = JSON.parse(p.text);
      assert.equal(raw.isError, d.isError);
      return { detail: d, raw };
    });
    const originalTool = details.find((v: any) => v.detail.toolCallId === 'original-submit');
    assert(originalTool && !originalTool.detail.isError);
    const submitted = originalTool.raw.result.details.sourceSubmission;
    const result = JSON.parse(originalTool.raw.result.content[0].text);
    assert.equal(result.submitted, true);
    assert.equal(result.readyToYield, true);
    const submission = get('subagent-source-submission', submitted.ref);
    const { id, sha256, ...body } = submission;
    assert.equal(digest(body), sha256);
    assert.equal(id, digest(['subagent-source-submission-v1', e.owner, sha256]));
    assert.deepEqual(e.original.sourceSubmission, submitted);
    assert.equal(e.original.status, 'running');
    assert.equal(submission.attemptId, e.original.runtimeAttempt.id);
    assert.equal(submission.taskBindingSha256, digest({ role: e.original.role, objective: e.original.objective,
      acceptance: e.original.acceptance, writePaths: e.original.writePaths, dependsOn: e.original.dependsOn,
      goalBinding: e.original.goalBinding, sourceBinding: e.original.sourceBinding, baseSha256: e.original.baseSha256 }));
    assert.equal(submission.acceptanceSha256, sha(e.original.acceptance));
    assert.equal(submission.contractSha256, e.original.sourceBinding.contractSha256);
    assert.deepEqual(submission.remaining, originalTool.raw.arguments.remaining);
    assert.equal(submission.grantsAcceptance, false);
    assert.deepEqual(e.beforeTools, e.afterTools);
    for (const copy of e.beforeTools) {
      assert.deepEqual(get('tool-detail', copy.detail.id), copy.detail);
      assert.deepEqual(get('tool-payload', copy.detail.id), copy.payload);
    }
    const stop = get('subagent-attempt-stop', e.stopped.interruptionRef);
    const { sha256: stopSha, ...stopBody } = stop;
    assert.equal(digest(stopBody), stopSha);
    assert.equal(stop.attemptId, submission.attemptId);
    assert.equal(stop.cancellation.origin, boundary === 'user_before_stop' ? 'user' : 'host');
    assert.equal(stop.cancellation.code, boundary === 'user_before_stop' ? 'EXPLICIT_FIXTURE_CANCEL' : 'SERVICE_SHUTDOWN');
    assert.equal(e.stopped.status, boundary === 'user_before_stop' ? 'cancelled' : 'interrupted');
    assert.equal(e.stopped.interruptionRef, digest({ owner: e.owner, taskId: e.taskId, attemptId: submission.attemptId }));
    const cancellation = get('subagent-cancellation', e.taskId);
    const { sha256: cancelSha, ...cancelBody } = cancellation;
    assert.equal(digest(cancelBody), cancelSha);
    assert.deepEqual(cancellation.cancellation, e.stopped.cancellation);
    const final = get('subagent-task', e.taskId);
    assert.deepEqual(final, e.afterCleanup);
    assert.deepEqual(final.sourceSubmission, submitted);
    const main = get('project', e.projectId), branch = get('project', e.taskId);
    const nativePrivate = await snapshotEngineProject(branch.root, false, false);
    const nativeMain = await snapshotEngineProject(main.root, false, false);
    if (boundary === 'private_changed') assert.notEqual(e.privateBefore.sha256, e.privateAfter.sha256);
    else assert.deepEqual(e.privateBefore, e.privateAfter);
    assert.equal(e.privateBefore.sha256, submission.sourceSha256);
    assert.equal(nativePrivate.sha256, e.privateAfter.sha256);
    assert.deepEqual(nativePrivate.files, e.privateAfter.files);
    const mainFile = nativeMain.files.find(f => f.path === 'gameplay/game.js');
    const decisions = details.filter((v: any) => v.detail.toolCallId === 'current-main-source-decision');
    const operations = details.filter((v: any) => v.detail.toolCallId.startsWith('current-main-') &&
      ['verify_subagent_result', 'apply_subagent_changes'].includes(v.detail.name));
    const proofs = records['subagent-verification-disposition'];
    for (const proof of proofs) {
      const { sha256: proofSha, ...proofBody } = proof;
      assert.equal(digest(proofBody), proofSha);
      assert.equal(proof.beforeTaskSha256, digest(proof.beforeTask));
      const verified = { ...proof.beforeTask,
        ...(proof.verification.adopted ? { activeParentRunId: proof.verification.runId } : {}),
        status: 'verified', evidenceId: proof.verification.evidenceId,
        verifiedRunId: proof.verification.runId, verifiedAt: proof.verification.verifiedAt,
        verifiedProjectSha256: proof.verification.currentMainSha256,
        updatedAt: proof.verification.updatedAt };
      assert.equal(digest(verified), proof.afterTaskSha256, 'Exact native verified transition must preserve all stopped source fields');
      assert.equal(proof.id, digest({ version: 'subagent-verification-disposition-v1',
        scope: proof.scope, taskId: e.taskId, afterTaskSha256: proof.afterTaskSha256 }));
      assert.deepEqual(verified.runtimeAttempt, e.original.runtimeAttempt);
      assert.deepEqual(verified.sourceSubmission, submitted);
      assert.deepEqual(verified.cancellation, e.stopped.cancellation);
      assert.equal(verified.interruptionRef, e.stopped.interruptionRef);
      assert.deepEqual(proof.beforeTask, e.atMainReview);
      assert.equal(proof.grantsAcceptance, false);
      assert.equal(proof.grantsPermissions, false);
      assert.equal(proof.filesApplied, false);
      const originalReceipt = get('subagent-disposition-receipt', proof.receiptRef);
      assert.equal(originalReceipt.sha256, proof.receiptSha256);
      assert.equal(originalReceipt.input.decision, 'integrate_requested');
      assert.equal(originalReceipt.witness.currentMainRunId, proof.verification.runId);
      assert.equal(proof.artifact.taskSha256, originalReceipt.artifact.taskSha256);
      const executed = operations.find((v: any) => v.detail.name === 'verify_subagent_result' &&
        v.detail.runId === proof.verification.runId && !v.detail.isError);
      assert(executed, 'Verified projection must match an actual successful native verify tool');
      if (boundary === 'user_after_verify') assert.deepEqual(JSON.parse(JSON.stringify(verified)), e.invalidation.before.task);
      else {
        assert.equal(final.verifiedRunId, verified.verifiedRunId);
        assert.equal(final.verifiedAt, verified.verifiedAt);
      }
    }
    if (e.control) {
      assert.equal(e.resumedChildren.length, 1);
      assert.notEqual(e.current.runtimeAttempt.id, submission.attemptId);
      assert.equal(final.runtimeAttempt.id, e.current.runtimeAttempt.id);
      assert.equal(decisions.length, 0);
      assert.equal(mainFile, undefined);
      assert(details.some((v: any) => v.detail.toolCallId === 'current-main-read-original-manifest' && v.detail.isError));
    } else if (!vetoBeforeMain) {
      assert.equal(e.resumedChildren.length, 0);
      if (boundary === 'attempt_changed')
        assert.deepEqual(final.runtimeAttempt, e.invalidation.after.task.runtimeAttempt);
      else assert.deepEqual(final.runtimeAttempt, e.original.runtimeAttempt);
      assert.deepEqual(final.cancellation, e.stopped.cancellation);
      assert.equal(final.interruptionRef, e.stopped.interruptionRef);
      assert.equal(e.atMainReview.status, 'interrupted');
      assert.equal(decisions.length, 1);
      assert.equal(decisions[0].detail.isError, false);
      const receipt = records['subagent-disposition-receipt'].find((r: any) =>
        r.callId === 'current-main-source-decision');
      const { sha256: receiptSha, ...receiptBody } = receipt;
      assert.equal(digest(canonical(receiptBody)), receiptSha);
      assert.equal(receipt.artifact.taskSha256, digest(e.atMainReview));
      assert.equal(receipt.witness.taskStatus, 'interrupted');
      assert.equal(receipt.input.decision, e.decision);
      assert.equal(receipt.grantsAcceptance, false);
      const currentWire = wires.find(w => w.event.traceId === receipt.witness.currentMainRunId &&
        w.body.messages.some((m: any) => m.role === 'system' && typeof m.content === 'string' &&
          m.content.split('\n').some((l: string) => l.startsWith('{"version":"subagent-intake-v1",'))));
      assert(currentWire);
      const system = currentWire.body.messages.filter((m: any) => m.role === 'system')
        .map((m: any) => m.content).join('\n');
      const line = system.split('\n').find((l: string) => l.startsWith('{"version":"subagent-intake-v1",'));
      assert(line);
      const page = JSON.parse(line).tasks.find((t: any) => t.taskId === e.taskId)?.page;
      assert(page?.text && sha(page.text) === page.textSha256);
      assert(receipt.witness.textPages.some((p: any) => p.ref === page.ref && p.sha256 === page.sha256));
      assert(system.includes(submission.remaining[0]));
      assert.equal(decisions[0].raw.arguments.decision, e.decision);
      if (boundary === 'defer_continued') {
        const deferred = records['subagent-disposition-receipt'].find((r: any) =>
          r.callId === 'current-main-source-decision-deferred');
        const { sha256: oldSha, ...oldBody } = deferred;
        assert.equal(digest(canonical(oldBody)), oldSha);
        assert.equal(deferred.input.decision, 'defer');
        assert.equal(deferred.witness.currentMainRunId, e.deferredBoundary.runId);
        assert.notEqual(deferred.witness.currentMainRunId, receipt.witness.currentMainRunId);
        assert.equal(receipt.sequence, deferred.sequence + 1);
        assert.deepEqual(receipt.previous, { id: deferred.id, sha256: deferred.sha256 });
        assert.equal(receipt.artifact.taskSha256, deferred.artifact.taskSha256);
        assert(system.includes(deferred.id), 'New Main must consume original deferral and source');
      }
      if (accepted) {
        assert.equal(final.status, 'merged');
        assert(mainFile);
        assert.equal(mainFile.sha256, submission.files.find((f: any) => f.path === mainFile.path).sha256);
        assert.equal(operations.length, 2);
        assert(operations.every((v: any) => !v.detail.isError));
        assert.equal(proofs.length, 1);
        const point = records['shared-checkpoint'].find((p: any) => p.taskId === e.taskId && p.status === 'applied');
        assert(point, 'Actual accepted source must have a completed native merge checkpoint');
        assert(point.files.some((f: any) => f.path === mainFile.path && f.afterSha256 === mainFile.sha256));
      } else {
        assert(!['verified', 'merged'].includes(final.status));
        if (boundary === 'main_changed')
          assert.equal(mainFile?.sha256, sha('// independent current Main file\n'));
        else assert.equal(mainFile, undefined);
        if (boundary === 'none' || boundary === 'decision_bypass') assert.equal(operations.length, 0);
        else if (boundary === 'user_after_verify') {
          assert.equal(operations.length, 2);
          assert.equal(operations.filter((v: any) => v.detail.isError).length, 1);
        } else {
          assert.equal(operations.length, 1);
          assert(operations.every((v: any) => v.detail.isError));
        }
      }
    } else {
      assert.equal(e.resumedChildren.length, 0);
      assert.deepEqual(final.runtimeAttempt, e.original.runtimeAttempt);
      assert.equal(final.status, 'cancelled');
      assert.equal(mainFile, undefined);
      assert.equal(decisions.length, 0);
      assert.equal(operations.length, 0);
      if (boundary === 'user_before_stop') assert.equal(cancellation.cancellation.origin, 'user');
      else {
        const veto = get('subagent-user-stop', e.taskId);
        const { sha256: vetoSha, ...vetoBody } = veto;
        assert.equal(digest(vetoBody), vetoSha);
        assert.deepEqual(final.userStop, veto.cancellation);
        assert.equal(veto.cancellation.origin, 'user');
      }
    }
    if (!e.control && !accepted) {
      assert.equal(records['shared-checkpoint'].length, 0);
      assert.equal(proofs.length, boundary === 'user_after_verify' ? 1 : 0);
      const bypass = details.filter((v: any) => v.detail.toolCallId.startsWith('boundary-'));
      assert.equal(bypass.length, boundary === 'none' ? 0 : 2);
      assert(bypass.every((v: any) => v.detail.isError));
      for (const op of bypass) {
        assert.equal(op.raw.arguments.taskId, e.taskId);
        assert(wires.some(w => w.event.traceId === op.detail.runId &&
          w.body.tools.some((t: any) => t.function.name === op.detail.name)));
      }
      if (boundary === 'grants_revoked') assert.equal(main.access, 'read');
      if (boundary === 'lease_conflict')
        assert(records['shared-lease'].some((l: any) => l.holder === 'independent-fixture-holder' &&
          l.path === 'gameplay/game.js' && !l.releasedAt));
      if (boundary === 'contract_changed')
        assert.notEqual(nativeMain.files.find(f => f.path === submission.contractPath)?.sha256, submission.contractSha256);
      if (boundary === 'goal_changed') assert.equal(e.invalidation.after.goal.status, 'paused');
    }
    const goal = get('agent-goal', e.original.goalBinding.goalId);
    assert.equal(goal.contractHash, e.original.goalBinding.contractHash);
    assert.notEqual(goal.status, 'completed');
    cases.push({ evidence: resolve(path), evidenceSha256: sha(bytes), runtime: e.evaluatedRuntime,
      control: e.control, decision: e.decision, boundary, events, requests: requests.length, toolArchives: details.length,
      submissionRef: id, submittedAttemptId: submission.attemptId, finalAttemptId: final.runtimeAttempt.id,
      finalStatus: final.status, sourceSha256: nativePrivate.sha256, oldStopRetained: true,
      originalToolArchivesUnchanged: true, paidCalls: 0, fullGoalComplete: false });
  } finally { db.exec('COMMIT'); db.close(); }
}
await writeFile(resolve(values.output), JSON.stringify({
  protocol: 'stopped-source-main-native-audit-v1', cases,
  verification: 'Original read-only SQLite records and trace chains; full native HTTP body digests; submitted source and stop; exact current Main intake and explicit decision; native verification and merge or retained deferral.',
  grantsAcceptance: false, fullGoalComplete: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), cases: cases.length,
  events: cases.reduce((n, c) => n + c.events, 0), paidCalls: 0, fullGoalComplete: false }));
