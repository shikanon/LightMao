import test from 'node:test';
import assert from 'node:assert/strict';
import { Value } from 'typebox/value';
import { join } from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Store } from '../packages/shared/store.ts';
import { localDirective, readMemoryDirective } from '../apps/agent/memory-directive.ts';
import {
  calibratePlanDependencies,
  currentPlanDependencyProblems,
} from '../apps/agent/plan-dependency-calibration.ts';
import { planStepDefinitionHash } from '../apps/agent/structured-plan.ts';
import type { AgentPlan, PlanStep } from '../packages/shared/types.ts';
import { checkTable } from '../apps/agent/table-check.ts';
import { WorkflowService, workflowTools } from '../apps/agent/workflows.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { useProjectFiles } from './helpers/project-file-fixture.ts';
import { assignMemory, memoryTempDir } from './project-memory-fixture.ts';

test('the model picks local overrides independently of the task in the same user turn', () => {
  for(const text of ['本分支：发布通道 = HX74，并生成周报', '本分支：发布通道 = HX74 并写入 report.json',
      '本会话语言：中文并修复登录页','本会话 身份=测试员并检查首页']) {
    const [title,value]=text.includes('语言')?['语言','中文']:text.includes('身份')?['身份','测试员']:['发布通道','HX74'];
    const {memoryDirective:decision}=assignMemory({id:'m',text},'s',{action:'session',title,value});
    assert.equal(localDirective(decision)?.text,value);
    assert(!readMemoryDirective(text+'，不要设置',decision,'m','s'));
    assert(!readMemoryDirective(text,decision,'m','fork'));
    assert(!readMemoryDirective(text,decision,'other','s'));
  }
});

test('general structured file contracts agree with the verifier and cannot supply a completion receipt', async (t) => {
  const dir = await mkdtemp(join(memoryTempDir(), 'plan-general-'));
  const db = new Store(join(dir, 'store.sqlite'));
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const service = new WorkflowService(db);
  let called = 0;
  const [tool] = workflowTools(
    service,
    'owner',
    'session',
    'project',
    false,
    [],
    async (evidence) => {
      called++;
      assert.deepEqual(evidence, [{ kind: 'file', ref: 'report.csv' }]);
      throw Error('file missing');
    },
    { gameTeamActive: false },
  );
  const step = {
    id: 'audit',
    text: 'check report',
    acceptance: 'present',
    action: 'read',
    target: { path: 'report.csv' },
    status: 'pending',
  };
  const plan = (change: object = {}) => ({
    objective: 'audit data',
    steps: [{ ...step, ...change }],
  });
  const expectedEvidence = [{ kind: 'file', ref: 'report.csv' }];
  assert.ok(Value.Check(tool.parameters, plan({ expectedEvidence })));
  assert.ok(!Value.Check(tool.parameters, plan({ completion: { evidence: expectedEvidence } })));
  assert.ok(!Value.Check(tool.parameters, plan({ action: 'validate' })));
  await tool.execute('plan', plan());
  assert.deepEqual(
    service.view('owner', 'session').plan?.steps[0].expectedEvidence,
    expectedEvidence,
  );
  const failed = await tool.execute('verify', plan({ status: 'completed' }));
  assert.equal(failed.details.failed, true);
  assert.match(JSON.stringify(failed.content), /file missing/);
  assert.equal(called, 1);
  assert.equal(
    (await tool.execute('mismatch', plan({ expectedEvidence: [{ kind: 'file', ref: 'x.csv' }] })))
      .details.failed,
    true,
  );
  assert.equal(service.view('owner', 'session').plan?.steps[0].status, 'pending');
});

test('batch checks use exact decimal arithmetic and compare all ordered records across CSV and JSON', () => {
  const csv =
    'id,group,qty,price,status\r\n9007199254740993,"A,1",2,0.10,paid\r\n2,B,1,0.2,void\r\n3,B,1,-0.03,paid\r\n';
  const check = {
    equals: ['status=paid'],
    product: ['qty', 'price'],
    groupBy: 'group',
    expectedRows: 3,
    expectedTotal: '0.17',
  };
  const a = checkTable('report.csv', csv, check);
  assert.deepEqual(a.groups, { 'A,1': '0.2', B: '-0.03' });
  assert.equal(a.matched, 2);
  assert.deepEqual(checkTable('a.csv', csv, { ...check, expectedMatched: 2 }), a);
  assert.throws(() => checkTable('a.csv', csv, { ...check, expectedMatched: 3 }), /筛选数量/);
  const nested = '{"total":12,"parts":{"left":9,"right":3}}';
  assert.equal(checkTable('summary.json', nested, { product: ['total'] }).total, '12');
  assert.throws(() => checkTable('summary.json', nested, { product: ['parts'] }), /标量/);
  const json =
    '[{"id":9007199254740993,"group":"A,1","qty":2,"price":0.10,"status":"paid"},{"id":2,"group":"B","qty":1,"price":0.2,"status":"void"},{"id":3,"group":"B","qty":1,"price":-0.03,"status":"paid"}]';
  assert.deepEqual(checkTable('copy.json', json, { ...check, expectedDigest: a.digest }), a);
  assert.throws(
    () => checkTable('bad.json', json.replace('0993', '0992'), { expectedDigest: a.digest }),
    /摘要/,
  );
  assert.throws(() => checkTable('bad.csv', csv, { ...check, expectedTotal: '0.18' }), /汇总/);
  assert.throws(() => checkTable('bad.csv', csv, { ...check, product: ['unknown'] }), /缺少/);
  assert.throws(() => checkTable('bad.csv', 'a,a\n1,2', {}), /重复/);
  assert.throws(() => checkTable('bad.json', '[{"a":1,"a":2}]', {}), /重复/);
  assert.throws(() => checkTable('bad.csv', 'a,b\n1', {}), /列数/);
  assert.throws(() => checkTable('bad.csv', 'a,b\n"hello",1\n"x', {}), /闭合/);
  assert.throws(() => checkTable('bad.csv', 'a\n1e9', { product: ['a'] }), /十进制/);
  assert.equal(checkTable('x.csv', 'a\n"x""y\nz"', { equals: ['a=x"y\nz'] }).matched, 1);
});

test('read_file checks the complete authorized file on the same worker read, never only the visible page', async (t) => {
  const dir = await mkdtemp(join(memoryTempDir(), 'table-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await useProjectFiles(t, dir);
  const root = join(dir, 'project');
  await mkdir(root);
  await writeFile(join(root, 'rows.csv'), 'value\n' + '2\n'.repeat(3000));
  const executor = new IsolatedExecutor(dir);
  const args = { path: 'rows.csv', check: { product: ['value'] } };
  const [tool] = createProjectTools(root, ['read_file'], executor, undefined, true);
  assert.ok(Value.Check(tool.parameters, args));
  const r = await tool.execute('read', args);
  const data = JSON.parse((r.content[0] as { text: string }).text.split('\n')[0]);
  assert.equal(data.check.total, '6000');
  const pinned=await tool.execute('pinned',{...args,fileSha256:data.sha256,offset:0});
  assert.equal(JSON.parse((pinned.content[0] as {text:string}).text.split('\n')[0]).check.total,'6000');
  assert.equal((await tool.execute('stale',{...args,fileSha256:'0'.repeat(64)})).details.failed,true);
  assert.ok(data.nextOffset);
  assert.equal(
    (await tool.execute('bad', { ...args, check: { expectedRows: 2 } })).details.failed,
    true,
  );
  assert.equal(
    (await tool.execute('escape', { ...args, path: '../rows.csv' })).details.failed,
    true,
  );
  assert.equal((await tool.execute('pointer', { ...args, jsonPointer: '' })).details.failed, true);
  assert.equal(createProjectTools(root, [], executor, undefined, true).length, 0);
});

test('standalone file plan dependencies require current scope and a fresh matching hash for every ancestor', async () => {
  const dep: PlanStep = {
    id: 'read',
    text: 'review',
    status: 'completed',
    acceptance: 'source',
    action: 'read',
    target: { path: 'a.csv' },
    expectedEvidence: [{ kind: 'file', ref: 'a.csv' }],
  };
  const evidence = {
    kind: 'file' as const,
    ref: 'a.csv',
    sha256: 'a'.repeat(64),
    summary: 'source',
  };
  dep.completion = {
    definitionHash: planStepDefinitionHash(dep),
    at: '2026-12-01',
    evidence: [evidence],
  };
  const next: PlanStep = {
    id: 'write',
    text: 'export',
    status: 'in_progress',
    acceptance: 'present',
    action: 'create',
    target: { path: 'b.json' },
    expectedEvidence: [{ kind: 'file', ref: 'b.json' }],
    dependsOn: ['read'],
  };
  const plan: AgentPlan = {
    id: 's',
    sessionId: 's',
    projectId: 'p',
    objective: 'convert',
    revision: 1,
    steps: [dep, next],
    updatedAt: '2026-12-01',
  };
  const standalone = { sessionId: 's', projectId: 'p' };
  const current = () => ({ plan, standalone });
  const opts = { runId: 'run', current, verify: async () => [evidence] };
  const seen = await calibratePlanDependencies(opts);
  assert.ok(seen.allowed);
  assert.deepEqual(seen.originals, [{ kind: 'file', ref: 'a.csv' }]);
  assert.equal(
    (
      await calibratePlanDependencies({
        ...opts,
        verify: async () => [{ ...evidence, sha256: 'b'.repeat(64) }],
      })
    ).allowed,
    false,
  );
  assert.equal(
    (await calibratePlanDependencies({ ...opts, current: () => ({ plan }) })).allowed,
    false,
  );
  standalone.projectId = 'other';
  assert.ok(currentPlanDependencyProblems(seen, current(), 'run').length);
  assert.equal((await calibratePlanDependencies(opts)).allowed, false);
  standalone.projectId = 'p';
  plan.goalId = 'goal';
  assert.equal((await calibratePlanDependencies(opts)).allowed, false);
  delete plan.goalId;
  dep.completion.goalId = 'goal';
  assert.equal((await calibratePlanDependencies(opts)).allowed, false);
});

import { readFile } from 'node:fs/promises';
import { DerivedDelivery } from '../apps/agent/derived-delivery.ts';
import { ProposalGuard } from '../apps/agent/memory-turn.ts';

test('confirmed simple declarations preserve mixed tasks and rejected locators can be corrected', () => {
  const msg = {text:'请记住：渠道 = AB，并生成公告', id:'1'};
  const decision=assignMemory(msg,'s',{action:'remember',title:'渠道',value:'AB',quote:'请记住：渠道 = AB'}).memoryDirective;
  assert.equal(decision.value,'AB');
  assert.throws(()=>assignMemory(msg,'s',{action:'session',title:'渠道',value:'AC'}),/原|指令/);
  const guard = new ProposalGuard('msg-1');
  const source = { kind: 'message', ref: 'missing', quote: 'test quote' };
  assert.equal(guard.failure({ source }, '权限错误'), undefined);
  assert.match(guard.failure({ source }, '原始证据在当前会话中不可用')!, /msg-1/);
  assert.match(guard.reason({ source, claim: 'different' })!, /不要重复/);
  assert.equal(guard.reason({ source: { ...source, ref: 'msg-1' } }), undefined);
  assert.equal(guard.reason({ trial: {}, source }), undefined);
  assert.equal(new ProposalGuard().reason({ source }), undefined);
});

const request =
  '交付 report.json，按当前容量计算 0、3、7、18 各占多少箱。顶层 units 为每箱可用件数，boxes 为按输入顺序的数量数组。';
const spec = {
  left: 'limit',
  op: 'subtract',
  right: 'reserved',
  target: 'report.json',
  field: 'units',
  counts: [0, 3, 7, 18],
  listField: 'boxes',
};
const groupRule = {
  messageId:'u', quote:request, action:'deliver', value:'require', path:spec.target,
  derive:{field:spec.field, listField:spec.listField, counts:spec.counts},
} as const;
const source = '{"limit":8,"reserved":2}';
const answer = '{"units":6,"boxes":[0,1,2,3]}';

test('derived delivery enforces current source, shape, order and verified readback, including actual worker edits', async (t) => {
  const dir = await mkdtemp(join(memoryTempDir(), 'derived-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await useProjectFiles(t, dir);
  const root = join(dir, 'project');
  await mkdir(root);
  const src = join(root, 'policy.json');
  await writeFile(src, source);
  const d = new DerivedDelivery(() => [groupRule]);
  d.changed(['policy.json']);
  const executor = new IsolatedExecutor(dir);
  const tools = createProjectTools(
    root,
    ['read_file', 'write_file', 'edit_file'],
    executor,
    undefined,
    false,
    d,
  );
  const call = (name: string, args: object) =>
    tools.find((t) => t.name === name)!.execute('id', args);
  const write = (content: string) => call('write_file', { path: './report.json', content });
  const read = (derive: object = { left: 'limit', op: 'subtract', right: 'reserved' }) =>
    call('read_file', { path: 'policy.json', derive });
  assert.equal((await write(answer)).details.failed, true);
  assert.equal((await read({ ...spec, counts: [0, 3, 8, 18] })).details.failed, true);
  assert.match(JSON.stringify((await read()).content), /expected/);
  for (const data of [
    '{"units":6}',
    '{"units":6,"boxes":[0,1,2,3,0]}',
    '{"units":"6","boxes":[0,1,2,3]}',
    '{"units":6,"boxes":[0,2,1,3]}',
    '{"units":7,"units":6,"boxes":[0,1,2,3]}',
  ])
    assert.equal((await write(data)).details.failed, true);
  await assert.rejects(readFile(join(root, 'report.json')), /ENOENT/);
  // The portable fixture only grants reads. Exercise successful writes in the native sandbox.
  if (process.platform !== 'darwin') return;
  const result = await write(answer);
  assert.match(JSON.stringify(result.content), /derivedCheck/);
  assert.equal(await readFile(join(root, 'report.json'), 'utf8'), answer);
  const edit = (newText: string) =>
    call('edit_file', { path: 'report.json', oldText: '[0,1,2,3]', newText });
  assert.equal((await edit('[0,1,2]')).details.failed, true);
  assert.match(JSON.stringify((await edit('[0, 1, 2, 3]')).content), /verifiedFields/);
  await writeFile(src, '{"limit":10,"reserved":2}');
  assert.equal((await write(answer)).details.failed, true);
  assert.match(JSON.stringify((await read()).content), /expected/);
  assert.equal((await write(answer)).details.failed, true);
  assert.equal((await write('{"units":8,"boxes":[0,1,1,3]}')).details.failed, undefined);
});

test('typed arithmetic rejects ambiguous fields, scope escape, overflow and drift even after preflight', async () => {
  const d = new DerivedDelivery();
  for (const [op, want] of [
    ['multiply', 16],
    ['add', 10],
    ['subtract', 6],
    ['ceilDivide', 4],
  ]) {
    const r = d.bind('in.json', source, {
      left: 'limit',
      right: 'reserved',
      op,
      target: 'result.json',
      field: 'output',
    });
    assert.equal(r.expected.output, want);
  }
  assert.throws(() => d.bind('in.json', source, { ...spec, target: '../other.json' }));
  assert.throws(() => d.bind('in.json', source, { ...spec, target: './in.json' }));
  for (const t of [
    '{"limit":1,"limit":2,"reserved":0}',
    '{"limit":2,"reserved":2}',
    '{"limit":9007199254740992,"reserved":1}',
    '{"limit":3.2,"reserved":1}',
  ])
    assert.throws(() => d.bind('in.json', t, spec));
  d.bind('in.json', source, spec);
  let current = source;
  const op = await d.prepare({ path: 'report.json', content: answer }, false, async (path) =>
    path === 'in.json' ? current : answer,
  );
  current = source + ' ';
  await assert.rejects(op!.verify(), /变化/);
  assert.equal(
    await new DerivedDelivery().prepare(
      { path: 'report.json', content: 'bad' },
      false,
      async () => source,
    ),
    undefined,
  );
});

test('code checks bind one literal, reject unrelated edits and detect drift after JSON delivery', async () => {
  const formula = { left: 'limit', op: 'subtract', right: 'reserved' };
  const code = 'export function next(){\n  const units = 8;\n  return units;\n}\n';
  const d = new DerivedDelivery(() => [{...groupRule,path:'pack.ts',
    quote:'按 limits.json 校准 pack.ts， 仅替换 const units 右侧的数字。',derive:{field:'units',constantOnly:true}}]);
  d.bind('limits.json', source, { ...formula, target: 'pack.ts', field: 'units' });
  const oldText = 'units = 8';
  const edit = (newText: string) =>
    d.prepare({ path: 'pack.ts', oldText, newText }, true, async (p) =>
      p === 'pack.ts' ? code : source,
    );
  await assert.rejects(edit('units = 7'), /常量应为/);
  await assert.rejects(edit('units = 6; //'), /唯一独立行/);
  await assert.rejects(edit('units  = 6'), /仅替换/);
  assert.ok(await edit('units = 6'));
  const grouped = new DerivedDelivery(() => [{...groupRule,
    quote:'如不一致只改 pack.ts 中 units 的数字。' + request,derive:{...groupRule.derive, codePath:'pack.ts',constantOnly:true}}]);
  assert(grouped.ordered);
  grouped.changed(['limits.json']);
  const tryEdit = (value: number) =>
    grouped.prepare({ path: 'pack.ts', oldText, newText: 'units = ' + value }, true, async (p) =>
      p === 'pack.ts' ? code : source,
    );
  await assert.rejects(tryEdit(10), /尚未写入/);
  await assert.rejects(
    grouped.prepare({ path: 'report.json', content: answer }, false, async () => source),
    /尚未写入/,
  );
  const expected = grouped.bind('limits.json', source, formula);
  assert.deepEqual(expected.expected, JSON.parse(answer));
  await assert.rejects(tryEdit(10), /常量应为/);
  let file = code;
  const editOp = await grouped.prepare(
    { path: 'pack.ts', oldText, newText: 'units = 6' },
    true,
    async (p) => (p === 'pack.ts' ? file : source),
  );
  file = code.replace('= 8', '= 6');
  assert.deepEqual((await editOp!.verify()).verifiedFields, ['units']);
  let current = code.replace('= 8', '= 6');
  const op = await grouped.prepare({ path: 'report.json', content: answer }, false, async (p) =>
    p === 'pack.ts' ? current : p === 'report.json' ? answer : source,
  );
  assert.ok((await op!.verify()).sourceSha256);
  current = code;
  await assert.rejects(op!.verify(), /代码常量/);
});

test('a stale note alone cannot require a missing dependency or bless the output as source-verified', async () => {
  const d = new DerivedDelivery(() => [groupRule]);
  d.changed(['gone.json']);
  const op = await d.prepare({ path: 'report.json', content: answer }, false, async (path) => {
    if (path === 'gone.json') throw Error('ENOENT');
    assert.equal(path, 'report.json');
    return answer;
  });
  assert.equal((await op!.verify()).groupingOnly, true);
  assert.throws(() => d.bind('limits.json', '{"limit":8.0000000000000001,"reserved":2}', spec));
});

test('a declared formula checks existing outputs and current source before completion', async () => {
  const d = new DerivedDelivery(() => [groupRule]);
  assert(!d.protects('unrelated.json'));
  assert(d.protects('report.json'));
  d.bind('limits.json', source, {left:'limit',right:'reserved',op:'subtract'});
  await d.verifyCurrent('report.json',answer,async () => source);
  await assert.rejects(d.verifyCurrent('report.json',answer.replace('[0,1','[1,0'),async () => source), /顺序/);
  await assert.rejects(d.verifyCurrent('report.json',answer,async () => source + ' '), /变化/);
  d.reset('unrelated.json');
  await assert.rejects(d.verifyCurrent('report.json',answer,async () => source + ' '), /变化/);
});
