import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { snapshotGameContractAudioEvidence, verifyGameContractAudioEvidence } from '../apps/agent/game-contract-audio-evidence.ts';
import { matchesReferenceWindowReceipt, referenceWindowObservationIntentSchema } from '../apps/agent/reference-window-contract.ts';
import type { PerceptionJob, ReferenceMedia } from '../packages/shared/perception.ts';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';

// A consumer integration check, explicitly using the production readers.
// Independent PCM/PTS/HTTP audits remain separate evidence. This script only
// opens the original databases read-only and never creates a provider request.
const { values } = parseArgs({ options: {
  main: { type: 'string', multiple: true }, fidelity: { type: 'string' },
  inbox: { type: 'string' }, output: { type: 'string' },
} });
assert(values.main?.length && values.fidelity && values.inbox && values.output);
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const json = async (p: string) => JSON.parse(await readFile(p, 'utf8'));
const originals: { path: string; sha256: string }[] = [];
async function records(path: string) {
  originals.push({ path, sha256: sha(await readFile(path)) });
  const db = new DatabaseSync(path, { readOnly: true });
  const rows = db.prepare('SELECT kind,owner,data FROM records ORDER BY rowid').all() as {
    kind: string; owner: string; data: string;
  }[];
  db.close();
  const parsed = rows.map(r => ({ ...r, value: JSON.parse(r.data) }));
  return {
    list: <T = any,>(kind: string, owner: string): T[] =>
      parsed.filter(r => r.kind === kind && r.owner === owner).map(r => structuredClone(r.value)),
    get: <T = any,>(kind: string, id: string, owner: string): T | undefined =>
      structuredClone(parsed.find(r => r.kind === kind && r.owner === owner && r.value.id === id)?.value),
  };
}
const proofs: any[] = [];
for (const raw of values.main!) {
  const root = resolve(raw), r = await json(join(root, 'receipt.json'));
  assert.equal(r.paidCalls, 0);
  const runtime = await authenticateReferenceRuntime(r.runtime.root, r.runtime.sha256);
  const local = await records(join(root, 'agent/local.sqlite'));
  const cloud = await records(join(root, 'api/server.sqlite'));
  const media = local.get<ReferenceMedia>('reference-media', r.referenceId, r.owner)!;
  const jobs = cloud.list<PerceptionJob>('perception-job', r.owner);
  assert.equal(jobs.length, 1);
  const wrapped = jobs.map(job => ({ ownerId: r.owner, job }));
  const evidence = snapshotGameContractAudioEvidence(local, r.owner, media, wrapped);
  assert.equal(evidence.length, 1);
  const entry = evidence[0], job = jobs[0];
  const intent = referenceWindowObservationIntentSchema.parse(
    local.list('reference-window-observation-intent', r.owner)[0]);
  assert.equal(intent.purpose, 'audio');
  assert.equal(intent.sample.pipelineVersion, 'reference-audio-window-v3-native-selection');
  assert(matchesReferenceWindowReceipt(job, intent));
  assert.equal(entry.sourceRef.id, job.id);
  assert.equal(entry.grantsAcceptance, false);
  assert.equal(entry.coverage, 'submitted-audio-clips-only');
  assert.equal(entry.clips[0].clock?.clock, 'decoded-frame-order');
  assert.equal(entry.clips[0].clock?.semanticSynchronization, 'unverified');
  assert('native' in intent.sample.window);
  assert.deepEqual(entry.window!.native, intent.sample.window.native);
  const ref = { kind: 'reference' as const, id: media.id, sha256: media.sha256 };
  assert.equal(verifyGameContractAudioEvidence(local,
    { owner: r.owner, projectId: r.projectId }, ref, entry).length, 2);
  const rejected: string[] = [];
  for (const status of ['unknown', 'running', 'failed'] as const) {
    assert.equal(snapshotGameContractAudioEvidence(local, r.owner, media,
      [{ ownerId: r.owner, job: { ...job, status } }]).length, 0);
    rejected.push(status);
  }
  for (const field of ['startPtsSample', 'endPtsSample', 'firstSample', 'sampleRate'] as const) {
    const changed = structuredClone(entry);
    changed.window!.native![field]++;
    assert.throws(() => verifyGameContractAudioEvidence(local,
      { owner: r.owner, projectId: r.projectId }, ref, changed));
    rejected.push('changed-' + field);
  }
  assert.equal(snapshotGameContractAudioEvidence(local, r.owner, media,
    [{ ownerId: 'foreign-owner', job }]).length, 0);
  const later = snapshotGameContractAudioEvidence(local, r.owner, media, wrapped);
  assert.deepEqual(later, evidence, 'Transient unknown state cannot rewrite the original frozen evidence');
  proofs.push({ root, runtime, jobId: job.id, requestId: job.requestId,
    inputSha256: job.inputSha256, outputSha256: job.outputSha256, intentId: intent.id,
    audioEvidenceSha256: sha(JSON.stringify(entry)), native: entry.window!.native,
    scope: entry.coverage, grantsAcceptance: false, excluded: [...rejected, 'foreign-owner'] });
}
const root = resolve(values.fidelity!), f = await json(join(root, 'receipt.json'));
await authenticateReferenceRuntime(f.runtime.root, f.runtime.sha256);
const local = await records(join(root, 'agent/local.sqlite'));
const cloud = await records(join(root, 'api/server.sqlite'));
const media = local.get<ReferenceMedia>('reference-media', f.referenceId, f.owner)!;
const comparisons = cloud.list<PerceptionJob>('perception-job', f.owner);
assert.equal(comparisons.length, 2);
assert(comparisons.every(j => j.status === 'completed' && j.referenceVersion === media.sha256));
assert.deepEqual(snapshotGameContractAudioEvidence(local, f.owner, media,
  comparisons.map(job => ({ ownerId: f.owner, job }))), [],
'Completed actual/reference fidelity comparisons cannot become original-reference understanding');

const inboxPath = resolve(values.inbox!), inboxBytes = await readFile(inboxPath);
const inbox = JSON.parse(inboxBytes.toString());
assert.equal(inbox.protocol, 'native-reference-window-inbox-v1');
assert.equal(inbox.verified, true);
assert.equal(inbox.unknownAndRestoredAfterRestart, true);
assert.equal(inbox.providerAudioRequests, 1);
assert.equal(inbox.grantsAcceptance, false);
await authenticateReferenceRuntime(inbox.runtime.root, inbox.runtime.sha256);
await records(join(inbox.dir, 'agent/local.sqlite'));
await records(join(inbox.dir, 'api/server.sqlite'));
assert.equal(inbox.audioEvidence[0].sourceRef.id, inbox.nativeJob.id);
assert.equal(inbox.laterRunIds.length, 2);
const actualStatuses: string[] = [];
for (const receipt of [...inbox.mainInboxes, ...inbox.reportInboxes]) {
  assert.equal(receipt.grantsAcceptance, false);
  const item = receipt.items.find((i: any) => i.nativeJobId === inbox.nativeJob.id);
  assert(item);
  assert.equal(item.requestId, inbox.nativeJob.requestId);
  assert.equal(item.originalSubmission.intentId, inbox.intent.id);
  assert.equal(item.sourceRelation, 'reference_bytes');
  actualStatuses.push(item.status);
}
assert(actualStatuses.includes('unknown') && actualStatuses.includes('completed'));
for (const original of originals)
  assert.equal(sha(await readFile(original.path)), original.sha256, original.path + ' changed');
const result = {
  protocol: 'lightmao-reference-audio-consumer-check-v1', verified: true,
  usesProductionReaders: true, independentPcmAudit: false, originalDatabasesUnchanged: true,
  databases: originals, proofs,
  fidelityJobsExcludedFromOriginalUnderstanding: comparisons.map(j => j.id),
  mainInbox: { path: inboxPath, sha256: sha(inboxBytes), originalJobId: inbox.nativeJob.id,
    requestId: inbox.nativeJob.requestId, statuses: actualStatuses,
    authenticatedGatewayRequests: inbox.gatewayWires.length,
    onlyOriginalJobAfterRestart: true, providerAudioRequests: 1 },
  paidCalls: 0, fullGameFidelityAcceptance: false,
};
await writeFile(resolve(values.output!), JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output!), originalJobs: proofs.length,
  originalDatabases: originals.length, verified: true, fullGameFidelityAcceptance: false }));
