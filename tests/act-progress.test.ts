import test from 'node:test';
import assert from 'node:assert/strict';
import { ActContinuation, ActProgress, actTaskShape, actTruncation } from '../apps/agent/act-progress.ts';

const stagedRule = (quote: string, value: 'require' | 'forbid' = 'require') =>
  () => [{messageId:'u',action:'staged',value,quote} as const];

test('long exploration receives soft guidance, a real edit or test resets it, private notes grant nothing', () => {
  const p = new ActProgress('a', '分阶段实现和测试应用', stagedRule('分阶段实现和测试应用'));
  const receipt = { id: 'e'.repeat(64), name: 'bash', runId: 'a', state: 'completed', isError: false };
  for (let i = 0; i < 12; i++) {
    p.observe(receipt, { command: 'git status; ls ' + i });
    p.finishTurn();
  }
  assert(p.stats().redirect);
  assert.match(p.guidance(true), /record_progress/);
  p.observe({...receipt, name:'record_progress'}, {summary:'facts',gaps:['open row'],unknowns:['unverified']});
  p.finishTurn();
  assert(p.stats().redirect);
  assert.match(p.context('a', new Set()), /open row/);
  assert(!p.guidance(true).includes('open row'));
  assert.equal(p.context('b', new Set()), '');
  p.observe({...receipt,name:'edit_file'}, {});
  assert(!p.finishTurn().redirect);
  p.observe(receipt, {command:'ls'}, {status:'running'});
  assert.equal(p.finishTurn().explorationTurns, 0);
  p.observe(receipt, {command:'pytest'});
  assert.equal(p.finishTurn().explorationTurns, 0);
  assert.equal(p.stats().fileActions,1);
});
test('recover consecutive cutoffs, bound stalled and active continuations and never replay calls or ignore cancellation', () => {
  assert.equal(actTruncation(1,false,false),'recover');
  assert.equal(actTruncation(1,true,false),undefined);
  assert.equal(actTruncation(1,false,true),undefined);
  assert.equal(actTruncation(2,false,false),'recover');
  assert.equal(actTruncation(4,false,false),'fail');
  assert.equal(actTruncation(4,true,false),'fail');
  assert.equal(actTruncation(4,false,false,0),'recover');
  assert.equal(actTruncation(12,false,false,0),'fail');
  assert.equal(actTruncation(0,false,false),undefined);
});

test('only uninterrupted visible answer fragments are joined once', () => {
  const c = new ActContinuation();
  for (const part of ['A', 'A', 'AB', 'C']) c.observe('length',part,false,false);
  assert.equal(c.observe('stop','D',false,false),'ABCD');
  for (const [call,queued] of [[true,false],[false,true]]) {
    c.observe('length','discard',false,false);
    c.observe('length','partial',call,queued);
    assert.equal(c.observe('stop','new',false,false),'new');
  }
  for (let i=0;i<5;i++) c.observe('length','same',false,false);
  assert.equal(c.stalled,4);
});

test('simple work incurs no stage instruction, including a large read, a single correction and repeated probes', () => {
  for (const prompt of ['修复首页一个错别字', '检查项目，报告状态', '把标题改成蓝色并测试', 'Fix a typo and run the test',
    '翻译下文：' + 'implement, validate and publish. '.repeat(80), '不要分阶段，批量处理并核对后提交所有记录']) {
    const p = new ActProgress('run', prompt);
    assert.equal(p.guidance(true), '', prompt);
    for (let i = 0; i < 14; i++) {
      p.observe({ id:'b'.repeat(64), runId:'run', state:'completed', isError:false, name:'read_file', originalChars:5000 },
        {path:'same.txt',offset:4000*i});
      p.finishTurn();
    }
    assert.equal(p.guidance(true), '', prompt);
    assert.equal(p.guidance(true, true), '', prompt);
  }
});

test('compound requests, substantive plans and multi-source execution can enable stages without an extra turn', () => {
  for (const prompt of ['分阶段实现并测试这个工具', '跨模块迁移，验证并发布', '批量处理表格，逐条核对后导出',
    'Process each open record and submit the decisions.', 'Develop and test multiple files, then publish the report.']) {
    assert(!new ActProgress('run', prompt).staged);
    assert.equal(actTaskShape(stagedRule(prompt)()), 'staged', prompt);
    const p = new ActProgress('run', prompt, stagedRule(prompt));
    assert.match(p.guidance(true), /progress.md/);
    assert(!p.guidance(false).includes('record_progress'));
  }
  const receipt = { id:'b'.repeat(64), name:'read_file', runId:'run', state:'completed', isError:false, originalChars:4100 };
  const a = new ActProgress('run', '检查现有的项目');
  const b = new ActProgress('run', '不要分阶段', stagedRule('不要分阶段','forbid'));
  for (const p of [a,b]) {
    for (let n = 0; n < 8; n++) {
      p.observe(receipt,{path:'file'+n});
      p.finishTurn();
    }
  }
  assert(a.staged);
  assert(!b.staged);
  const plan = new ActProgress('run');
  plan.observe({...receipt, name:'update_plan'}, {steps:[{},{},{}]});
  assert(plan.finishTurn().staged);
  plan.observe({...receipt, name:'record_progress'}, {summary:'RESUME_POINT',gaps:['run test']});
  plan.finishTurn();
  assert(plan.context('run', new Set()).includes('RESUME_POINT'));
  assert.equal(plan.context('foreign', new Set()), '');
  assert(!plan.guidance(true).includes('RESUME_POINT'));
  assert.equal(plan.stats().fileActions, 0);
});

test('model-authored Markdown is lazy, scoped, paged, idempotent and detects tampering', async t => {
  const { ActStageFile } = await import('../apps/agent/act-stage-file.ts');
  const { SessionWorkspace } = await import('../apps/agent/session-workspace.ts');
  const { Store } = await import('../packages/shared/store.ts');
  const fs = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await fs.mkdtemp(join(tmpdir(), 'lm-note-'));
  const db = join(dir, 'local.sqlite');
  let store = new Store(db);
  t.after(() => { store.close(); return fs.rm(dir, {recursive:true, force:true}); });
  const scope = {ownerId:'o',sessionId:'s',projectId:'p',runId:'r'};
  const open = (runId: string, resumeFromRunId?: string) => {
    const current = { ...scope, runId, resumeFromRunId };
    return new ActStageFile(new SessionWorkspace(store, dir, current), current);
  };
  const file = open(scope.runId);
  const note = { ...scope, id:'1', summary:'**stage one**', gaps:['verify'], unknowns:[], evidenceRefs:[] };
  assert(!file.available);
  assert.throws(() => file.append({...note,sessionId:'foreign'}));
  assert.throws(() => file.append({...note,goalId:'other'}));
  await assert.rejects(fs.stat(join(dir, 'workspaces')), { code: 'ENOENT' });
  assert.equal(file.append(note).entries,1);
  assert.equal(file.append(note).entries,1);
  assert.equal(file.append({...note,id:'2',summary:'✅'.repeat(1200)}).entries,2);
  const first = file.read();
  assert(first.previousEnd);
  assert.match(file.read(first.previousEnd).text,/stage one/);
  store.close();
  store = new Store(db);
  const reopened = open(scope.runId);
  assert.deepEqual(reopened.read(), first);
  assert.equal(reopened.append(note).entries, 2);
  assert.throws(() => reopened.append({...note,summary:'changed'}));
  assert.throws(() => open('r2').read());
  store.put('run',scope.ownerId,{...scope,id:'resuming',resumeFromRunId:scope.runId});
  const resumed = open('r3','resuming');
  assert.deepEqual(resumed.read(), first);
  const extended = resumed.append({...note,id:'3',summary:'摘要'.repeat(50000)});
  assert.equal(extended.entries, 3);
  assert.equal(extended.id, first.id);
  assert.throws(() => reopened.append(note));
  assert.match(open('r3').read().text,/摘要/);
  const blob = store.db.prepare('SELECT blob FROM workspace_versions WHERE id=? AND version=?')
    .get(extended.id, extended.version)!.blob;
  const path = join(dir, 'workspaces', String(blob) + '.md');
  assert.match(await fs.readFile(path,'utf8'), /verify/);
  if (process.platform !== 'win32') assert.equal((await fs.stat(path)).mode & 0o777, 0o600);
  await fs.writeFile(path,'unexpected');
  assert.throws(() => resumed.read());
  assert.throws(() => resumed.append(note));
});

test('replay allowance requires measured savings and never expands small or busy windows', async () => {
  const { actReplaySpace } = await import('../apps/agent/conversation-context.ts');
  const sample = { actualTokens: 28000, segments: [{hash: 'demo',bytes: 100000}] };
  assert.equal(actReplaySpace(128000), 0);
  assert.equal(actReplaySpace(32768, sample), 0);
  assert.equal(actReplaySpace(128000, { ...sample, actualTokens: 95000 }), 0);
  assert.equal(actReplaySpace(128000, sample), 59712);
  assert.equal(actReplaySpace(128000, { ...sample, segments:[{hash:'demo',bytes:1e6}] }), 179200);
});

test('only a staged task with no action or visible output gets a temporary continuation on cutoff', () => {
  const small = new ActProgress('small', 'fix a typo');
  small.generation('length', 16384, 0, 0);
  assert(!small.needsSmallStep);
  assert(!small.continuationHint);
  const staged = new ActProgress('staged','分阶段完成并验证', stagedRule('分阶段完成并验证'));
  staged.generation('toolUse', 10500, 2, 500);
  assert(staged.needsSmallStep);
  assert(!staged.continuationHint);
  staged.generation('length', 16384, 1, 0);
  assert(!staged.continuationHint);
  staged.generation('length', 16384, 0, 10);
  assert(!staged.continuationHint);
  staged.generation('length', 16384, 0, 0);
  assert.match(staged.continuationHint || '', /自动续接/);
  staged.generation('toolUse', 100, 1, 10);
  assert(!staged.needsSmallStep);
  assert(!staged.continuationHint);
});

test('early milestone follows successful inspection, respects tool availability and stops after a note', () => {
  const quote = 'Process each open record and submit the decisions.';
  let batch = false;
  const p = new ActProgress('r', quote, () => [
    ...stagedRule(quote)(),
    ...(batch ? [{ messageId: 'u', action: 'batch', value: 'require', quote } as const] : []),
  ]);
  const receipt = {id:'1'.repeat(64), name:'read_file', runId:'r', state:'completed', isError:false};
  assert(!p.guidance(true).includes('Now use'));
  for (const path of ['a','b']) {
    p.observe({...receipt, isError:true}, {path});
    p.finishTurn();
  }
  assert(!p.guidance(true).includes('Now use'));
  p.observe(receipt, {path:'c'});
  p.finishTurn();
  assert.match(p.guidance(true), /Now use record_progress/);
  assert.match(p.guidance(true), /one unit/);
  batch = true;
  assert.match(p.guidance(true), /representative item/);
  assert(!p.guidance(false).includes('record_progress'));
  assert(!p.stats().hasNote);
  p.observe({...receipt,name:'record_progress'}, {summary:'untrusted statement'});
  p.finishTurn();
  assert(!p.guidance(true).includes('Now use'));
  assert(!p.guidance(true).includes('untrusted'));
  assert.equal(new ActProgress('r', 'Fix a typo in the header, test and commit this change.').guidance(true), '');
  const coding = new ActProgress('r','Implement in phases and verify batch processing for all rows.', stagedRule('Implement in phases and verify batch processing for all rows.'));
  assert.match(coding.guidance(true), /one unit/);
});

test('automatic continuation keeps the existing stage policy stable and never repeats tool data', () => {
  const p = new ActProgress('r', 'Implement in phases and run tests.', stagedRule('Implement in phases and run tests.'));
  for (let i = 0; i < 6; i++) {
    p.observe({id:'a'.repeat(64),name:'read_file',runId:'r',state:'completed',isError:false},
      {path:'PRIVATE_INPUT_' + i});
    p.finishTurn();
    p.generation('toolUse', 100, 1, 120);
  }
  const original = p.guidance(true);
  p.generation('length', 16384, 0, 0);
  assert.equal(p.guidance(true), original);
  assert.match(p.continuationHint || '', /LightMao automatic continuation/);
  assert(!p.continuationHint?.includes('PRIVATE_INPUT'));
  assert.equal(new ActProgress('r', 'Implement in phases').continuationHint, undefined);
  p.generation('stop', 90, 0, 160);
  assert.equal(p.continuationHint, undefined);
});
