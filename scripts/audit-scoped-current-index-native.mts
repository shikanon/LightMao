import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Independent of all Agent readers, impact classifiers and native verifiers.
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
const [requested, output, ...extra] = process.argv.slice(2);
assert(requested && output && !extra.length,
  'usage: audit-scoped-current-index-native.mts <capture-directory> <report.json>');
const root = await realpath(requested), workspace = resolve(import.meta.dirname, '..');
assert(root.startsWith('/private/tmp/lm-scoped-goal-'));
const captureBytes = await readFile(join(root, 'capture.private.json'));
const capture = JSON.parse(captureBytes.toString());
assert.equal(capture.protocol, 'free-scoped-boundary-native-capture-v1');
assert.equal(capture.database, join(root, 'local.sqlite'));
assert.equal(capture.dataDir, root);
assert.equal(capture.paidRequests, 0);
assert.equal(capture.grantsAcceptance, false);
const counts = { implementationIdentities: 0, contracts: 0, originalAssignments: 0,
  boundaries: 0, actualFiles: 0, backedSourceVersions: 0, intakeReceipts: 0,
  sourceContexts: 0, historicalRefusals: 0, originalDeclarations: 0, obligationRows: 0 };
for (const identity of capture.identities) {
  const bytes = await readFile(join(workspace, identity.path));
  assert.equal(bytes.length, identity.bytes, identity.path);
  assert.equal(hash(bytes), identity.sha256, identity.path);
  counts.implementationIdentities++;
}
const db = new DatabaseSync(capture.database, { readOnly: true });
try {
  const rows = db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as any[];
  const records = (kind: string) => rows.filter(row => row.kind === kind)
    .map(row => ({ owner: row.owner, value: JSON.parse(row.data) }));
  const get = (kind: string, id: string, owner = 'owner') => {
    const row = rows.find(row => row.kind === kind && row.id === id && row.owner === owner);
    assert(row, `${kind}:${id}`); return JSON.parse(row.data);
  };
  const sealed = (v: any, kind: string, owner = 'owner') => {
    const { id, sha256, ...body } = v;
    assert.equal(digest(body), sha256);
    assert.equal(id, digest([kind, owner, sha256]));
  };
  const tasks = records('subagent-task').map(row => row.value);
  const goal = records('agent-goal')[0].value;
  assert.equal(goal.status, 'active');
  assert.equal(goal.completion, undefined);
  const contracts = records('goal-contract').map(row => row.value).sort((a, b) => a.version - b.version);
  assert.equal(contracts.length, goal.contractVersion);
  for (const [i, contract] of contracts.entries()) {
    const { sha256, ...body } = contract;
    assert.equal(digest(body), sha256);
    assert.equal(contract.previousHash, contracts[i - 1]?.sha256);
    assert.equal(contract.objective, goal.objective);
    if (i) assert.deepEqual(contract.userConstraints.slice(0, -1), contracts[i - 1].userConstraints);
    counts.contracts++;
  }
  assert.equal(contracts.at(-1).sha256, goal.contractHash);
  assert.deepEqual(contracts.at(-1).userConstraints, goal.userConstraints);
  const assignment = (t: any) => Object.fromEntries([
    'id', 'agentId', 'projectId', 'sessionId', 'parentRunId', 'orchestrationId', 'baselineRoot',
    'goalBinding', 'sourceBinding', 'contextPackage', 'baseSha256', 'runtimeAttempt', 'role',
    'objective', 'acceptance', 'writePaths', 'dependsOn', 'upstreamDeliveries', 'consumedDependencies',
    'dependencyPreparation', 'stopConditions', 'assetHandoffProtocol', 'assetHandoffRequirement',
  ].map(key => [key, t[key]]));
  const versions = new Map<string, Buffer>(), pathsByRoot = new Map<string, Set<string>>();
  const addRoot = (dir: string, paths: string[]) => {
    const set = pathsByRoot.get(dir) ?? new Set<string>();
    for (const path of paths) set.add(path);
    pathsByRoot.set(dir, set);
  };
  for (const task of tasks) {
    const base = get('subagent-base', task.id).snapshot;
    assert.equal(digest(base.files), task.baseSha256);
    const dispatch = get('game-collaboration-dispatch', task.orchestrationId);
    assert.equal(dispatch.goalContractHash, task.goalBinding.contractHash);
    assert.equal(dispatch.sourceSha256, task.baseSha256);
    assert.equal(dispatch.baselineRoot, task.baselineRoot);
    assert(dispatch.taskIds.includes(task.id));
    addRoot(task.baselineRoot, base.files.map((f: any) => f.path));
    const paths = [...base.files.map((f: any) => f.path), ...task.changes.map((f: any) => f.path)];
    addRoot(get('project', task.id).root, paths);
    addRoot(get('project', task.projectId).root, base.files.map((f: any) => f.path));
    if (task.status === 'merged') addRoot(get('project', task.projectId).root, paths);
  }
  for (const [dir, paths] of pathsByRoot) {
    assert((await realpath(dir)).startsWith(root + sep));
    for (const path of paths) {
      assert(!path.startsWith('/') && !path.split('/').some(part =>
        !part || part === '.' || part === '..' || /^(?:password|secrets?|credentials)(?:\.|$)/iu.test(part)));
      const bytes = await readFile(join(dir, path));
      versions.set(path + ':' + hash(bytes), bytes); counts.actualFiles++;
    }
  }
  const snapshot = (v: any) => {
    assert.equal(digest(v.files), v.sha256);
    for (const file of v.files) {
      const bytes = versions.get(file.path + ':' + file.sha256);
      assert(bytes, 'no physical original/final source for ' + file.path);
      assert.equal(bytes.length, file.bytes); counts.backedSourceVersions++;
    }
  };
  for (const { value: receipt } of records('goal-user-amendment-v1')) {
    for (const impact of receipt.tasks) {
      assert.deepEqual(assignment(impact.originalTask), assignment(get('subagent-task', impact.taskId)));
      assert.equal(digest(impact.originalTask), impact.originalTaskSha256);
      assert.deepEqual(get('subagent-task-context-v1', impact.originalTask.contextPackage.ref), impact.originalSpecification);
      assert.deepEqual(get('subagent-execution-attempt', impact.originalTask.runtimeAttempt.id), impact.originalAttempt);
      counts.originalAssignments++;
    }
  }
  const boundaries = records('goal-task-constraint-boundary-v1').map(row => row.value);
  for (const boundary of boundaries) {
    sealed(boundary, boundary.protocol);
    assert.equal(boundary.currentGoalHash, goal.contractHash);
    assert.deepEqual(assignment(boundary.originalTask), assignment(get('subagent-task', boundary.taskId)));
    assert.deepEqual(boundary.currentContract, contracts.at(-1));
    assert.equal(boundary.grantsAcceptance, false);
    assert.equal(boundary.grantsPermissions, false);
    for (const p of Object.values(boundary.sources) as any[]) snapshot(p.snapshot);
    counts.boundaries++;
  }
  const applicability = (v: any, task: any, source?: any) => {
    assert.equal(v.protocol, 'goal-task-applicability-v1');
    assert.deepEqual(v.originalGoalBinding, task.goalBinding);
    assert.deepEqual(v.currentGoalBinding, { goalId: goal.id, contractHash: goal.contractHash });
    assert.equal(v.referenceOnly, true);
    assert.equal(v.grantsAcceptance, false);
    assert.equal(v.grantsPermissions, false);
    if (v.state === 'acknowledged') {
      const boundary = get('goal-task-constraint-boundary-v1', v.witness.ref);
      assert.equal(boundary.state, 'acknowledged');
      assert.equal(boundary.taskId, task.id);
      assert.equal(boundary.sha256, v.witness.sha256);
      assert.equal(boundary.lineageSha256, v.witness.lineageSha256);
      assert.equal(boundary.sources.main.snapshot.sha256, v.witness.mainSourceSha256);
      assert.equal(hash(boundary.mainContractText), v.witness.gameContractSha256);
      if (source) {
        assert.equal(v.scope, 'supplied-main-snapshot');
        assert.deepEqual(boundary.sources.main.snapshot, source);
      } else assert.equal(v.scope, 'recorded-boundary');
    } else {
      assert(['historical', 'unknown'].includes(v.state));
      assert.equal(v.witness, undefined);
    }
  };
  let observations: any;
  try { observations = JSON.parse((await readFile(join(root, 'index-observations.private.json'))).toString()); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (observations) {
    assert.equal(observations.protocol, 'free-scoped-current-index-native-v1');
    const { source, intake, delivery, refused, observed, originalArt, originalRules } = observations;
    snapshot(source);
    assert.deepEqual(assignment(originalArt), assignment(get('subagent-task', originalArt.id)));
    assert.deepEqual(assignment(originalRules), assignment(get('subagent-task', originalRules.id)));
    const { sha256, ...body } = intake.proof;
    assert.equal(digest(body), sha256);
    assert.equal(body.currentMainSha256, source.sha256);
    assert.equal(body.contractHash, goal.contractHash);
    assert.equal(body.receipts.length, 1);
    assert.equal(intake.referenceOnly, true);
    assert.equal(intake.grantsAcceptance, false);
    assert.equal(intake.grantsPermissions, false);
    assert.equal(intake.applied, false);
    const receipt = body.receipts[0], { sha256: rs, ...rb } = receipt;
    assert.equal(digest(rb), rs);
    assert.equal(receipt.taskId, originalArt.id);
    assert.equal(receipt.baseSha256, originalArt.baseSha256);
    assert(boundaries.some(boundary => boundary.originalTaskSha256 === receipt.taskSha256 &&
      boundary.originalTask.status === 'reported' && boundary.taskId === receipt.taskId &&
      boundary.sources.branch.snapshot.sha256 === receipt.privateSha256));
    applicability(receipt.goalApplicability, originalArt, source);
    for (const file of receipt.files) {
      const change = observations.merged.changes.find((c: any) => c.path === file.path);
      assert.equal(file.beforeSha256, change.before);
      assert.equal(file.afterSha256, change.after);
      assert(versions.has(file.path + ':' + file.afterSha256));
    }
    const item = JSON.parse(intake.text).tasks[0];
    assert.equal(hash(item.page.text), receipt.pages[0].textSha256);
    assert(item.page.text.includes(versions.get('assets/swatch.png:' +
      receipt.files[0].afterSha256)!.toString()));
    applicability(delivery.goalApplicability, originalArt, source);
    assert.equal(delivery.status, 'available');
    assert.equal(delivery.taskSha256, receipt.taskSha256);
    assert.equal(delivery.privateSourceSha256, receipt.privateSha256);
    assert.equal(delivery.baseSourceSha256, receipt.baseSha256);
    assert.equal(delivery.currentRelevantFilesSha256,
      digest(delivery.files.map((file: any) => [file.path, file.mainSha256])));
    assert.deepEqual(delivery.originalGoalBinding, originalArt.goalBinding);
    assert.equal(delivery.contractHash, goal.contractHash);
    applicability(observed.goalApplicability, originalArt);
    assert.equal(observed.matchesCurrentGoal, true);
    assert.notEqual(digest(observations.drifted), digest(source));
    assert.equal(refused.proof.receipts.length, 0);
    assert(refused.rejected.some((v: any) => v.taskId === originalArt.id && v.code === 'SUBAGENT_INTAKE_SCOPE'));
    assert.equal(observations.merged.goalBinding.contractHash, originalArt.goalBinding.contractHash);
    assert.equal(get('subagent-task', originalRules.id).status, 'stale');
    counts.intakeReceipts++; counts.sourceContexts++; counts.historicalRefusals++;
  } else {
    const o = JSON.parse((await readFile(join(root, 'obligation-observations.private.json'))).toString());
    assert.equal(o.protocol, 'free-scoped-current-obligations-native-v1');
    for (const [task, kind, pointer] of [
      [o.originalArt, 'subagent-asset-production', o.originalArt.assetProduction],
      [o.originalFramework, 'subagent-source-submission', o.originalFramework.sourceSubmission],
    ]) {
      assert.deepEqual(assignment(task), assignment(get('subagent-task', task.id)));
      const record = get(kind, pointer.ref);
      sealed(record, kind === 'subagent-source-submission' ? 'subagent-source-submission-v1' : kind);
      assert.equal(record.sha256, pointer.sha256);
      assert.equal(record.attemptId, task.runtimeAttempt.id);
      assert.deepEqual(record.report?.goalBinding ?? record.goalBinding, task.goalBinding);
      assert.deepEqual(record.report?.remaining ?? record.remaining, o.remaining);
      if (record.document) assert.equal(hash(await readFile(join(get('project', task.id).root,
        record.document.path))), record.document.sha256);
      counts.originalDeclarations++;
    }
    for (const [list, task, state] of [
      [o.before, o.originalFramework, 'historical'], [o.production, o.originalArt, 'acknowledged'],
      [o.after, o.originalFramework, 'historical'],
    ]) {
      assert.equal(list.length, 1);
      const row = list[0];
      applicability(row.goalApplicability, task);
      assert.equal(row.goalApplicability.state, state);
      assert.equal(row.availability, 'authenticated_declaration');
      assert.deepEqual(row.remaining, o.remaining);
      assert.equal(row.ref, (task.assetProduction ?? task.sourceSubmission).ref);
      assert.equal(row.grantsAcceptance, false); counts.obligationRows++;
    }
    assert.equal(o.after[0].taskStatus, 'stale');
  }
  assert.deepEqual(db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(), rows);
} finally { db.close(); }
const report = { protocol: 'free-scoped-current-index-audit-v1', counts,
  auditor: { path: 'scripts/audit-scoped-current-index-native.mts', sha256: hash(await readFile(import.meta.filename)) },
  capture: { path: join(root, 'capture.private.json'), sha256: hash(captureBytes) },
  coverage: 'current read-only indexes, original declarations and assignments, explicit scoped witnesses and physical original/final source versions',
  limitations: 'drift refusal is observed fixture output; full-game behavior and combined autonomous Main/Child execution remain unproven',
  databasePhysicallyReadOnly: true, paidRequests: 0, grantsAcceptance: false, grantsPermissions: false,
  nativeMainChildAutonomyProven: false, wholeGameFidelityProven: false };
await writeFile(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify({ report: output, counts }));
