import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Independent of Agent services, receipt readers and migration analyzers.
// Reads retained free native fixtures and actual bytes; never repairs them.
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
const args = process.argv.slice(2);
assert.equal(args.length, 2, 'usage: audit-scoped-goal-admission-native.mts <completed-log> <report.json>');
const log = await readFile(args[0], 'utf8'), workspace = resolve(import.meta.dirname, '..');
const roots = [...new Set([...log.matchAll(/Scoped native capture: (\/[^\r\n]+)/gu)].map(match => match[1]))];
assert(roots.length >= 3, 'module, event and multiple-amendment native captures required');
assert(!/ℹ fail [1-9]|ℹ cancelled [1-9]|✖/u.test(log), 'capture tests did not pass');
const counts = { fixtures: 0, implementationIdentities: 0, normativeContracts: 0, userReceipts: 0,
  preservedTasks: 0, fullTaskUpdates: 0, sourcePackets: 0, physicalFiles: 0,
  independentCandidates: 0, affected: 0, unknown: 0 };
const inputs: Array<{ path: string; sha256: string }> = [];
async function source(packet: any, root: string, dataDir: string) {
  assert((await realpath(root)).startsWith(dataDir + sep));
  assert.equal(packet.protocol, 'game-contract-source-packet-v1');
  assert.equal(digest(packet.snapshot.files), packet.snapshot.sha256);
  assert.equal(packet.snapshot.totalBytes, packet.snapshot.files.reduce((n: number, file: any) => n + file.bytes, 0));
  for (const file of packet.snapshot.files) {
    assert(!file.path.startsWith('/') && !file.path.split('/').some((part: string) =>
      !part || part === '.' || part === '..' || /^(?:password|secrets?|credentials)(?:\.|$)/iu.test(part)));
    const content = await readFile(join(root, file.path));
    assert.equal(content.length, file.bytes); assert.equal(hash(content), file.sha256); counts.physicalFiles++;
  }
  for (const file of packet.files) {
    const index = packet.snapshot.files.find((value: any) => value.path === file.path);
    assert(index); assert.equal(hash(file.text), file.sha256);
    assert.equal(Buffer.byteLength(file.text), file.bytes); assert.equal(file.sha256, index.sha256);
    assert.equal(file.text, await readFile(join(root, file.path), 'utf8'));
  }
  counts.sourcePackets++;
}
for (const requested of roots) {
  const root = await realpath(requested), capturePath = join(root, 'capture.private.json');
  assert(root.startsWith('/private/tmp/lm-scoped-goal-'));
  const bytes = await readFile(capturePath), capture = JSON.parse(bytes.toString('utf8'));
  assert.equal(capture.protocol, 'free-scoped-admission-native-capture-v1');
  assert.equal(capture.dataDir, root); assert.equal(capture.database, join(root, 'local.sqlite'));
  assert.equal(capture.grantsAcceptance, false); assert.equal(capture.workerCompatibilityGranted, false);
  assert.equal(capture.paidRequests, 0);
  for (const identity of capture.identities) {
    const current = await readFile(join(workspace, identity.path));
    assert.equal(current.length, identity.bytes); assert.equal(hash(current), identity.sha256);
    counts.implementationIdentities++;
  }
  inputs.push({ path: capturePath, sha256: hash(bytes) });
  const db = new DatabaseSync(capture.database, { readOnly: true });
  try {
    const raw = db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as any[];
    const get = (kind: string, id: string, owner: string) => {
      const row = raw.find(row => row.kind === kind && row.id === id && row.owner === owner);
      assert(row, 'original record missing: ' + kind + ':' + id); return JSON.parse(row.data);
    };
    for (const row of raw.filter(row => row.kind === 'agent-goal')) {
      const goal = JSON.parse(row.data);
      const contracts = raw.filter(value => value.kind === 'goal-contract' && value.owner === row.owner)
        .map(value => JSON.parse(value.data)).filter(value => value.goalId === goal.id)
        .sort((a, b) => a.version - b.version);
      assert.equal(contracts.length, goal.contractVersion);
      for (const [index, contract] of contracts.entries()) {
        const { sha256, ...body } = contract;
        assert.equal(digest(body), sha256); assert.equal(contract.id, `${goal.id}:v${index + 1}`);
        assert.equal(contract.previousHash, contracts[index - 1]?.sha256);
        for (const key of ['goalId', 'projectId', 'sessionId', 'objective', 'evidencePolicy', 'visualMinScore'])
          assert.equal(contract[key], contracts[0][key]);
        if (index) {
          const prior = contracts[index - 1].userConstraints;
          assert.equal(contract.userConstraints.length, prior.length + 1);
          assert.deepEqual(contract.userConstraints.slice(0, prior.length), prior);
        }
        counts.normativeContracts++;
      }
      assert.equal(goal.contractHash, contracts.at(-1).sha256);
      assert.equal(goal.objective, contracts[0].objective);
      assert.deepEqual(goal.userConstraints ?? [], contracts.at(-1).userConstraints);
      assert.notEqual(goal.status, 'completed'); assert.equal(goal.completion, undefined);
    }
    for (const row of raw.filter(row => row.kind === 'goal-user-amendment-v1')) {
      const receipt = JSON.parse(row.data), { id, sha256, ...body } = receipt;
      assert.equal(digest(body), sha256);
      assert.equal(id, digest([row.kind, row.owner, receipt.goalId, receipt.request.messageId]));
      assert.equal(hash(receipt.request.text), receipt.request.textSha256);
      assert.equal(receipt.request.text, receipt.currentContract.userConstraints.at(-1).text);
      assert.equal(receipt.request.messageId, receipt.currentContract.userConstraints.at(-1).sourceMessageId);
      assert.equal(receipt.currentContract.previousHash, receipt.originalContract.sha256);
      assert.deepEqual(get('goal-contract', receipt.currentContract.id, row.owner), receipt.currentContract);
      assert.equal(receipt.grantsAcceptance, false); assert.equal(receipt.grantsPermissions, false);
      assert.equal(receipt.grantsCompatibility, false); assert.equal(digest(receipt.originalGoal), receipt.originalGoalSha256);
      for (const task of receipt.tasks) {
        assert.equal(digest(task.originalTask), task.originalTaskSha256);
        assert.deepEqual(get('subagent-task', task.taskId, row.owner), task.originalTask); counts.preservedTasks++;
        const ref = receipt.taskUpdates.find((value: any) => value.taskId === task.taskId);
        const update = get('goal-task-constraint-update-v1', ref.ref, row.owner);
        const { id: updateId, sha256: updateSha, ...updateBody } = update;
        assert.equal(updateSha, ref.sha256); assert.equal(digest(updateBody), updateSha);
        assert.equal(updateId, digest(['goal-task-constraint-update-v1', row.owner, updateSha]));
        assert.deepEqual(update.completeCurrentContract, receipt.currentContract);
        assert.deepEqual(update.originalGoalBinding, task.originalTask.goalBinding);
        assert.deepEqual(update.originalSourceBinding, task.originalTask.sourceBinding);
        assert.equal(update.originalAttemptId, task.originalTask.runtimeAttempt.id);
        assert.equal(update.state, 'pending-safe-boundary'); assert.equal(update.grantsCompatibility, false);
        assert.equal(update.grantsAcceptance, false); assert.equal(update.grantsPermissions, false); counts.fullTaskUpdates++;
        if (task.classification === 'unaffected-candidate') {
          assert(task.sources && task.originalSpecification && task.originalAttempt && task.impact.compatible);
          counts.independentCandidates++;
        } else if (task.classification === 'affected') counts.affected++;
        else { assert.equal(task.classification, 'unknown'); counts.unknown++; }
        if (task.originalSpecification) assert.deepEqual(
          get('subagent-task-context-v1', task.originalSpecification.id, row.owner), task.originalSpecification);
        if (task.originalAttempt) assert.deepEqual(
          get('subagent-execution-attempt', task.originalTask.runtimeAttempt.id, row.owner), task.originalAttempt);
        if (task.sources) {
          assert.equal(receipt.request.scope.kind, 'local');
          const original = task.originalTask;
          await source(task.sources.baseline, original.baselineRoot, root);
          await source(task.sources.main, receipt.main.project.root, root);
          await source(task.sources.branch, task.privateProject.root, root);
        }
      }
      counts.userReceipts++;
    }
    assert.deepEqual(db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(), raw);
  } finally { db.close(); }
  counts.fixtures++;
}
assert(counts.independentCandidates >= 4 && counts.unknown >= 3 && counts.sourcePackets >= 36);
const auditorBytes = await readFile(import.meta.filename);
const report = { protocol: 'free-scoped-native-admission-audit-v1',
  auditor: { path: 'scripts/audit-scoped-goal-admission-native.mts', bytes: auditorBytes.length, sha256: hash(auditorBytes) },
  completedTestLog: { path: args[0], sha256: hash(log) }, inputs, counts,
  coverage: 'actual normative chain, original task/specification/attempt bytes, complete pending constraints and physical fixture source versions',
  workerCompatibilityGranted: false, nativeMainSDKAutonomyProven: false, wholeGameFidelityProven: false };
const reportText = JSON.stringify(report, null, 2) + '\n';
await writeFile(args[1], reportText, { mode: 0o600 });
console.log(JSON.stringify({ report: args[1], sha256: hash(reportText), counts }));
