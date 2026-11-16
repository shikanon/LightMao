import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { goalDigest } from '../apps/agent/long-horizon.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const [output, ...inputs] = process.argv.slice(2);
assert(output && inputs.length === 2, 'Usage: audit OUTPUT SOURCE_EVIDENCE DIST_EVIDENCE');
const results = [];
for (const path of inputs) {
  const bytes = await readFile(path), p = JSON.parse(bytes.toString());
  assert.equal(p.passed, true); assert.equal(p.fullGoalComplete, false);
  const payloads = new Map<string, string>(p.records['tool-payload'].map((v: any) => [v.id, v.text]));
  const calls = new Map<string, any>();
  for (const detail of p.records['tool-detail']) {
    const raw = payloads.get(detail.id)!; assert(raw);
    assert.equal(sha(raw), detail.sha256); assert.equal(raw.length, detail.payloadChars);
    assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
    assert.equal(detail.ownerId, p.owner); assert.equal(detail.projectId, p.project.id);
    assert.equal(detail.sessionId, p.sessionId); assert.equal(detail.runId, p.run.id);
    calls.set(detail.toolCallId, { detail, archived: JSON.parse(raw) });
  }
  const native = (id: string) => {
    const call = calls.get(id); assert(call);
    const output = JSON.parse(call.archived.result.content.find((c: any) => c.type === 'text').text);
    return { ...call, output };
  };
  assert.deepEqual(native('phase-7').output, p.saved);
  assert.deepEqual(native('phase-8').output, p.framesDone);
  assert.deepEqual(native('phase-13').output, p.finalPlan);
  for (const id of ['phase-9', 'phase-10', 'phase-14']) {
    const call = native(id);
    assert.equal(call.detail.state, 'failed'); assert.equal(call.detail.isError, true);
    assert.match(call.output.error, /范围、参考、评分/);
    assert.equal(call.archived.arguments.steps[0].status, 'completed');
  }
  assert.equal(native('phase-9').archived.arguments.steps[0].target.scope, 'whole-game');
  assert.equal(native('phase-9').archived.arguments.steps[0].expectedEvidence[0].ref,
    p.framesDone.steps[0].completion.evidence[0].ref);
  assert.equal(native('phase-10').archived.arguments.steps[0].target.sourceVersion, sha('old-source'));
  assert.equal(native('phase-14').archived.arguments.steps[0].expectedEvidence[0].minScore, 90);
  for (const [plan, kind] of [[p.framesDone, 'visual-comparison'], [p.finalPlan, 'visual-assessment']] as const) {
    const evidence = plan.steps[0].completion.evidence[0];
    const record = p.records[kind].find((v: any) => v.jobId === evidence.ref); assert(record);
    const intent = p.records[kind + '-intent'].find((v: any) => v.id === record.id); assert(intent);
    const baseline = goalDigest({ record, intent });
    const jobs = p.effects.filter((e: any) => e.method === 'GET' && e.response)
      .map((e: any) => JSON.parse(e.response)).filter((j: any) =>
        j.id === evidence.ref && j.status === 'completed');
    assert(jobs.length);
    assert(jobs.some((job: any) => evidence.assessment.receiptSha256 === goalDigest({
      baseline, inputSha256: job.inputSha256, outputSha256: job.outputSha256,
      result: job.result, inputManifest: job.inputManifest,
    })), 'Scope receipt must bind original intent, original job output and full image manifest');
    if (kind === 'visual-comparison') assert(jobs.every((j: any) => j.purpose === 'vision' && j.visualScore === undefined));
    else assert(jobs.every((j: any) => j.purpose === 'score' && j.visualScore === 62));
  }
  results.push({ runtime: p.runtime, proofPath: path, proofSha256: sha(bytes),
    originalToolArchives: calls.size, boundNativeRejections: 3, boundPhaseReceipts: 2,
    receiptOriginalInputAndOutputVerified: true, originalScore: 62, fullGoalComplete: false });
}
assert.deepEqual(results.map(r => r.runtime).sort(), ['dist', 'source']);
const report = { protocol: 'plan-assessment-original-archives-audit-v1', at: new Date().toISOString(),
  results, passed: true, fullGoalComplete: false };
await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(report));
