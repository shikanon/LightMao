import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { readGoalContractLineage, type NormativeGoalContract } from '../apps/agent/goal-contract-lineage.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function fixture(t: any, withOutline = false, long = false) {
  const directory = await mkdtemp('/tmp/lm-goal-lineage-'), path = join(directory, 'local.sqlite');
  const store = new Store(path), workflows = new WorkflowService(store);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  if (withOutline) {
    const plan = workflows.plan('owner', 'session', 'project', {
      objective: '完整游戏验收',
      steps: [{ id: 'complete-audiovisual', text: '复刻完整音视频行为', status: 'pending',
        acceptance: '真实输入、连续动作、完整音轨和同步各有完整证据。' }],
    }, true);
    workflows.approvePlan('owner', 'session', plan.revision);
  }
  const original = workflows.create('owner', 'session', 'project',
    (long ? 'Exact original requirement; '.repeat(100) : '') +
    '根据原片复刻完整游戏，保留完整玩法、角色身份、连续动作、全部音轨及音画同步。', 'demo',
    { evidencePolicy: 'playtest', visualMinScore: 90 });
  const second = workflows.amend('owner', 'session',
    (long ? 'Preserve original event semantics. '.repeat(100) : '') +
    '技能扣血规则需要与原片一致。', 'user-message-1');
  const current = workflows.amend('owner', 'session',
    (long ? 'Preserve all audiovisual requirements. '.repeat(120) : '') +
    '无关素材可以继续；终验仍须保留完整音轨、动作相位和同步，不能用少量截图替代。', 'user-message-2');
  const scope = { goalId: original.id, projectId: 'project', sessionId: 'session',
    originalHash: original.contractHash!, currentHash: current.contractHash! };
  const rows = () => store.db.prepare(
    "SELECT kind,id,owner,data FROM records WHERE kind IN ('agent-goal','goal-contract') ORDER BY kind,id",
  ).all();
  return { directory, path, store, workflows, original, second, current, scope, rows };
}

test('actual Workflow amendments retain full normative lineage through a read-only DB connection', async t => {
  const f = await fixture(t), before = f.rows();
  const db = new DatabaseSync(f.path, { readOnly: true });
  try {
    const reader = {
      get: <T>(kind: string, id: string, owner?: string): T | undefined => {
        assert(owner);
        const row: any = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
          .get(kind, id, owner!);
        return row && JSON.parse(row.data);
      },
      list: <T>(kind: string, owner?: string): T[] => {
        assert(owner);
        return db.prepare('SELECT data FROM records WHERE kind=? AND owner=?').all(kind, owner!)
          .map((row: any) => JSON.parse(row.data));
      },
    };
    const proof = readGoalContractLineage(reader, 'owner', f.scope);
    assert.equal(proof.original.objective, f.original.objective);
    assert.equal(proof.current.objective, f.original.objective);
    assert.deepEqual(proof.current.userConstraints, f.current.userConstraints);
    assert(proof.current.userConstraints.at(-1)!.text.endsWith('不能用少量截图替代。'));
    assert.equal(proof.contracts.length, 3); assert.equal(proof.appendedContracts.length, 2);
    assert.equal(proof.grantsAcceptance, false); assert.equal(proof.grantsPermissions, false);
    const { sha256, ...body } = proof;
    assert.equal(digest(body), sha256);
    const later = readGoalContractLineage(reader, 'owner', { ...f.scope, originalHash: f.second.contractHash! });
    assert.equal(later.appendedContracts.length, 1);
    assert.deepEqual(f.rows(), before);
    assert.equal(digest(f.workflows.amend('owner', 'session', f.current.userConstraints![1].text,
      'user-message-2')), digest(f.current), 'original user-message idempotency remains intact');
    assert.deepEqual(f.rows(), before);
  } finally { db.close(); }
});

test('real long user objective and terminal hard constraints remain complete within existing admission caps', async t => {
  const f = await fixture(t, false, true), before = f.rows();
  const proof = readGoalContractLineage(f.store, 'owner', f.scope);
  assert(proof.original.objective.length > 2500);
  assert(proof.current.userConstraints[1].text.length > 4000);
  assert.equal(proof.original.objective, f.original.objective);
  assert.deepEqual(proof.current.userConstraints, f.current.userConstraints);
  assert(proof.current.userConstraints[1].text.endsWith('不能用少量截图替代。'));
  assert.deepEqual(f.rows(), before);
});

test('actual approved-plan outline remains authenticated alongside the whole user contract', async t => {
  const f = await fixture(t, true), before = f.rows();
  const proof = readGoalContractLineage(f.store, 'owner', f.scope);
  assert.equal(proof.outline!.sha256, f.original.outlineHash);
  assert.deepEqual(proof.outline!.anchors, f.original.acceptanceAnchors);
  assert.equal(proof.outline!.anchors[0].acceptance, '真实输入、连续动作、完整音轨和同步各有完整证据。');
  assert.deepEqual(f.rows(), before);
});

for (const fault of ['missing-outline', 'outline-byte-tamper', 'cache-anchors'] as const)
  test('actual complete Goal lineage refuses ' + fault, async t => {
    const f = await fixture(t, true);
    if (fault === 'cache-anchors')
      f.store.put('agent-goal', 'owner', { ...f.current, acceptanceAnchors: [] });
    else {
      f.store.db.exec('DROP TRIGGER immutable_goal_records_update');
      f.store.db.exec('DROP TRIGGER immutable_goal_records_delete');
      if (fault === 'missing-outline') f.store.remove('goal-outline', f.original.id, 'owner');
      else {
        const original = f.store.get<any>('goal-outline', f.original.id, 'owner');
        f.store.put('goal-outline', 'owner', { ...original, anchors: [] });
      }
    }
    const before = f.store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
    assert.throws(() => readGoalContractLineage(f.store, 'owner', f.scope), {
      code: 'GOAL_CONTRACT_LINEAGE_INVALID', statusCode: 409,
    });
    assert.deepEqual(f.store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(), before);
  });

for (const fault of ['wrong-owner', 'wrong-project', 'wrong-session', 'foreign-original', 'stale-current',
  'missing-middle', 'missing-all', 'cache-constraint', 'cache-objective', 'historical-objective',
  'historical-policy', 'historical-scope', 'prefix-constraint', 'duplicate-message', 'version-gap',
  'extra-version', 'record-byte-tamper', 'record-field-order'] as const)
  test('actual normative lineage refuses ' + fault + ' without repair or execution', async t => {
    const f = await fixture(t);
    let scope = { ...f.scope }, owner = 'owner';
    if (fault === 'wrong-owner') owner = 'another-owner';
    if (fault === 'wrong-project') scope.projectId = 'another-project';
    if (fault === 'wrong-session') scope.sessionId = 'another-session';
    if (fault === 'foreign-original') scope.originalHash = 'a'.repeat(64);
    if (fault === 'stale-current') scope.currentHash = f.second.contractHash!;
    if (fault === 'cache-constraint') f.store.put('agent-goal', 'owner',
      { ...f.current, userConstraints: [{ text: '只需要一张截图', at: f.current.createdAt }] });
    if (fault === 'cache-objective') f.store.put('agent-goal', 'owner',
      { ...f.current, objective: '仅制作一张参考图片' });
    const chainFaults = ['missing-middle', 'missing-all', 'historical-objective', 'historical-policy',
      'historical-scope', 'prefix-constraint', 'duplicate-message', 'version-gap', 'extra-version',
      'record-byte-tamper', 'record-field-order'];
    if (chainFaults.includes(fault)) {
      // Fault only on this disposable DB. Repair checksums after semantic
      // substitutions, so a syntactically valid predecessor chain alone
      // cannot hide loss of original goal/constraints/identity.
      f.store.db.exec('DROP TRIGGER immutable_goal_records_update');
      f.store.db.exec('DROP TRIGGER immutable_goal_records_delete');
      const contracts = f.store.list<NormativeGoalContract>('goal-contract', 'owner');
      if (fault === 'missing-middle') f.store.remove('goal-contract', contracts[1].id, 'owner');
      else if (fault === 'missing-all')
        contracts.forEach(record => f.store.remove('goal-contract', record.id, 'owner'));
      else if (fault === 'record-byte-tamper')
        f.store.put('goal-contract', 'owner', { ...contracts[1], objective: 'damaged bytes' });
      else if (fault === 'record-field-order') {
        const reordered = Object.fromEntries(Object.entries(contracts[1]).reverse()) as NormativeGoalContract;
        f.store.put('goal-contract', 'owner', reordered);
      }
      else {
        if (fault === 'historical-objective') contracts[0].objective = '替换为静态画面';
        if (fault === 'historical-policy') contracts[0].evidencePolicy = 'artifact';
        if (fault === 'historical-scope') contracts[0].projectId = 'foreign-project';
        if (fault === 'prefix-constraint') contracts[2].userConstraints[0].text = '技能规则不必验证';
        if (fault === 'duplicate-message') contracts[2].userConstraints[1].sourceMessageId = 'user-message-1';
        if (fault === 'version-gap') contracts[1].version = 4;
        if (fault === 'extra-version') contracts.push({ ...contracts[2],
          id: `${f.original.id}:v4`, version: 4, userConstraints: [...contracts[2].userConstraints,
            { text: 'Unpublished fourth amendment', at: f.current.createdAt }] });
        for (const [index, record] of contracts.entries()) {
          if (index) record.previousHash = contracts[index - 1].sha256;
          const { sha256: _, ...body } = record;
          record.sha256 = digest(body);
          f.store.put('goal-contract', 'owner', record);
        }
        const latest = contracts.at(-1)!;
        scope.originalHash = contracts[0].sha256; scope.currentHash = latest.sha256;
        f.store.put('agent-goal', 'owner', { ...f.current, contractHash: latest.sha256,
          userConstraints: latest.userConstraints });
      }
    }
    const before = f.rows();
    assert.throws(() => readGoalContractLineage(f.store, owner, scope), {
      code: 'GOAL_CONTRACT_LINEAGE_INVALID', statusCode: 409,
    });
    assert.deepEqual(f.rows(), before, 'refusal never reconstructs records or migrates evidence');
  });
