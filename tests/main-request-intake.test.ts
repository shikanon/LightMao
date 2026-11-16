import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { needsMainRequestIntake } from '../apps/agent/main-request-intake.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = (name: string) => hash(name);
const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'main',
  goalId: 'goal', contractHash: sha('contract'), currentMainSha256: sha('source') };
const delivery: any = {
  status: 'available', taskId: 'child', taskStatus: 'reported', goalId: scope.goalId,
  contractHash: scope.contractHash, taskSha256: sha('task'), privateSourceSha256: sha('branch'),
  files: [{ path: 'src/part.js' }], referenceOnly: true, grantsAcceptance: false,
  grantsPermissions: false, taskStatusChanged: false,
};
function intake() {
  const receiptBody = { taskId: delivery.taskId, taskStatus: delivery.taskStatus,
    taskSha256: delivery.taskSha256, privateSha256: delivery.privateSourceSha256,
    currentMainSha256: scope.currentMainSha256 };
  const proofBody = { version: 'subagent-intake-v1', ...scope,
    receipts: [{ ...receiptBody, sha256: hash(receiptBody) }] };
  return { proof: { ...proofBody, sha256: hash(proofBody) },
    referenceOnly: true, grantsAcceptance: false, grantsPermissions: false, applied: false } as any;
}
test('a newly sealed current delivery refreshes missing intake without state changes', () => {
  const input = { scope, deliveries: [delivery] };
  const before = JSON.stringify(input);
  assert(needsMainRequestIntake(input));
  assert.equal(JSON.stringify(input), before);
});
test('an exact current host witness needs no repeated automatic read', () => {
  assert.equal(needsMainRequestIntake({ scope, deliveries: [delivery], intake: intake() }), false);
});
test('Main source and each private delivery identity must be current', () => {
  for (const changed of [
    { ...delivery, taskSha256: sha('revised-task') },
    { ...delivery, taskStatus: 'verified' },
    { ...delivery, privateSourceSha256: sha('new-branch') },
    { ...delivery, taskId: 'another-child' },
  ]) assert(needsMainRequestIntake({ scope, deliveries: [changed], intake: intake() }));
  for (const key of ['ownerId', 'projectId', 'sessionId', 'runId', 'goalId',
    'contractHash', 'currentMainSha256'] as const) {
    const old = intake();
    const { sha256: _, ...body } = old.proof;
    body[key] = sha('different-' + key);
    old.proof = { ...body, sha256: hash(body) };
    assert(needsMainRequestIntake({ scope, deliveries: [delivery], intake: old }));
  }
});
test('unavailable, unbound or stopped deliveries never acquire automatic intake', () => {
  for (const changed of [
    { ...delivery, status: 'unknown' }, { ...delivery, status: 'conflict' },
    { ...delivery, status: 'deferred' }, { ...delivery, taskStatus: 'cancelled' },
    { ...delivery, goalId: 'other' }, { ...delivery, contractHash: sha('different') },
    { ...delivery, files: [] }, { ...delivery, taskSha256: 'forged' },
    { ...delivery, privateSourceSha256: 'forged' },
    { ...delivery, referenceOnly: false }, { ...delivery, grantsAcceptance: true },
    { ...delivery, grantsPermissions: true }, { ...delivery, taskStatusChanged: true },
  ]) assert.equal(needsMainRequestIntake({ scope, deliveries: [changed] }), false);
});
test('a malformed prior witness or invalid receipt hash cannot suppress a current read', () => {
  const corruptProof = intake();
  corruptProof.proof.sha256 = sha('invalid-proof');
  const corruptReceipt = intake();
  corruptReceipt.proof.receipts[0].sha256 = sha('invalid-receipt');
  const { sha256: _, ...body } = corruptReceipt.proof;
  corruptReceipt.proof.sha256 = hash(body);
  for (const witness of [corruptProof, corruptReceipt, { proof: null } as any,
    { ...intake(), applied: true }, { ...intake(), grantsPermissions: true }]) {
    assert(needsMainRequestIntake({ scope, deliveries: [delivery], intake: witness }));
  }
});
