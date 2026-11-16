import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { readGoalContractLineage, readHistoricalGoalContractLineage } from '../apps/agent/goal-contract-lineage.ts';

async function fixture(t: any, outline = false) {
  const root = await mkdtemp('/tmp/lm-goal-history-prefix-'), path = join(root, 'local.sqlite');
  const store = new Store(path), service = new WorkflowService(store);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  if (outline) {
    const plan = service.plan('owner', 'session', 'project', {
      objective: 'Original complete game', steps: [{ id: 'whole-game',
        text: 'Validate original audiovisual game', acceptance: 'Full gameplay, motion and synchronized audio',
        status: 'pending' }],
    }, true);
    service.approvePlan('owner', 'session', plan.revision);
  }
  const original = service.create('owner', 'session', 'project',
    '完整复刻原片所有玩法、角色身份、连续动作、完整音轨和同步。', 'demo', { evidencePolicy: 'playtest' });
  const second = service.amend('owner', 'session', '原片技能规则必须保留。', 'first-authenticated-message');
  const scope = { goalId: original.id, projectId: 'project', sessionId: 'session',
    originalHash: original.contractHash!, currentHash: second.contractHash! };
  const originalPrefix = readGoalContractLineage(store, 'owner', scope);
  const current = service.amend('owner', 'session', '保留全部终验，增加完整回归路径。', 'second-authenticated-message');
  const currentScope = { ...scope, currentHash: current.contractHash! };
  const rows = () => store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  return { root, path, store, service, original, second, current, currentScope, originalPrefix, rows };
}

for (const outline of [false, true])
  test(`historical prefix retains exact original hash encoding${outline ? ' and approved outline' : ''} through actual current read-only DB`,
    async t => {
      const f = await fixture(t, outline), before = f.rows();
      const db = new DatabaseSync(f.path, { readOnly: true });
      try {
        const reader = {
          get: <T>(kind: string, id: string, owner?: string): T | undefined => {
            const row: any = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
              .get(kind, id, owner!);
            return row && JSON.parse(row.data);
          },
          list: <T>(kind: string, owner?: string): T[] => db.prepare('SELECT data FROM records WHERE kind=? AND owner=?')
            .all(kind, owner!).map((row: any) => JSON.parse(row.data)),
        };
        const historical = readHistoricalGoalContractLineage(reader, 'owner', f.currentScope, f.second.contractHash!);
        assert.deepEqual(historical, f.originalPrefix);
        assert.equal(historical.contracts.length, 2);
        assert.equal(historical.grantsAcceptance, false); assert.equal(historical.grantsPermissions, false);
        assert.equal(f.service.goal('owner', 'session')!.contractHash, f.current.contractHash);
        assert.throws(() => readGoalContractLineage(reader, 'owner', {
          ...f.currentScope, currentHash: f.second.contractHash!,
        }), { code: 'GOAL_CONTRACT_LINEAGE_INVALID' });
        assert.deepEqual(f.rows(), before);
      } finally { db.close(); }
    });

for (const fault of ['missing-predecessor', 'corrupt-latest', 'cache-drift', 'foreign-prefix', 'prefix-before-assignment'])
  test('historical projection refuses ' + fault + ' without reconstructing the live Goal or original records', async t => {
    const f = await fixture(t);
    let scope = f.currentScope, prefix = f.second.contractHash!;
    if (fault === 'foreign-prefix') prefix = '0'.repeat(64);
    else if (fault === 'prefix-before-assignment') {
      scope = { ...scope, originalHash: f.second.contractHash! }; prefix = f.original.contractHash!;
    } else if (fault === 'cache-drift')
      f.store.put('agent-goal', 'owner', { ...f.current, userConstraints: [] });
    else {
      f.store.db.exec('DROP TRIGGER immutable_goal_records_update');
      f.store.db.exec('DROP TRIGGER immutable_goal_records_delete');
      if (fault === 'missing-predecessor') f.store.remove('goal-contract', `${f.original.id}:v2`, 'owner');
      else {
        const latest: any = f.store.get('goal-contract', `${f.original.id}:v3`, 'owner');
        f.store.put('goal-contract', 'owner', { ...latest, objective: 'Damaged historical identity' });
      }
    }
    const before = f.rows();
    assert.throws(() => readHistoricalGoalContractLineage(f.store, 'owner', scope, prefix),
      { code: 'GOAL_CONTRACT_LINEAGE_INVALID' });
    assert.deepEqual(f.rows(), before);
  });
