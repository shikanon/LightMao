import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import { generalRequestWorkMode } from '../packages/shared/general-request-mode.ts';
import { consultationAllowed, createConsultation } from '../apps/agent/general-consultation.ts';
import { GeneralAcceptance } from '../apps/agent/general-acceptance.ts';
import { UserDecisions } from '../apps/agent/user-decision.ts';
import { visualPreviewForbidden, reviewRestricted } from '../apps/agent/visual-restrictions.ts';

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-general-'));
  const store = new Store(join(dir, 'local.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    owner: 'owner',
    project: 'project',
    session: 'session',
    revision: 1,
    run: 'run',
    store,
    signal: new AbortController().signal,
  };
}

test('only clear persistent requests with a writable deliverable default to Goal', () => {
  const decide = (prompt: string, continuous=false) => generalRequestWorkMode({ access: 'write', prompt, continuous });
  for (const prompt of [
    '修复网页直到验收通过',
    '完善并实现这个功能，测试后修复再复测',
    'Fix the app until all tests pass',
  ])
    assert.equal(decide(prompt,true), 'goal', prompt);
  for (const prompt of [
    '帮我做一个网站',
    '给我方案即可，修复项目直到完成',
    '在浏览器创建网页直到完成',
    '怎么修复这个项目直到完成？',
    'Fix the app until done, do not run tests',
  ])
    assert.equal(decide(prompt), 'act', prompt);
  const prompt = '修复项目直到完成';
  assert.equal(generalRequestWorkMode({ access: 'read', prompt }), 'act');
  assert.equal(generalRequestWorkMode({ access: 'write', prompt, workMode: 'act' }), 'act');
  assert.equal(generalRequestWorkMode({ access: 'write', prompt, workMode: 'plan' }), 'plan');
});

test('visual prohibitions remain effective regardless of the tool selected', () => {
  for (const prompt of ['创建精致感更强的页面，仅本地', '创建网页，不要视觉评审', '不要上传截图'])
    assert.ok(reviewRestricted({objective:prompt,constraints:[{action:'cloudReview',value:'forbid',messageId:'u',quote:prompt}]}));
  assert.equal(visualPreviewForbidden('制作网页，不要上传截图做评审'), false);
  assert.equal(visualPreviewForbidden({objective:'制作网页，不要截图',constraints:[{action:'preview',value:'forbid',messageId:'u',quote:'不要截图'}]}), true);
});

test('one-shot choices require a live matching owner and cannot grant privileges', async () => {
  const requests = new UserDecisions(),
    stop = new AbortController(),
    events: string[] = [];
  let id: unknown;
  const tool = requests.tool('me', 'run', stop.signal, (event, data) => {
    events.push(event);
    id = data.id;
  });
  const args = { question: '先保留哪一版？', options: ['浅色', '深色'] };
  await assert.rejects(tool.execute('0', { ...args, question: '请提供登录验证码' }));
  const pending = tool.execute('1', args);
  assert.deepEqual(requests.current('me', 'run'), { id, ...args });
  assert.equal(requests.current('other', 'run'), undefined);
  assert.equal(requests.current('me', 'other'), undefined);
  await assert.rejects(tool.execute('2', args));
  assert.throws(() => requests.answer('other', 'run', { id, index: 1 }));
  assert.throws(() => requests.answer('me', 'run', { id, index: 2 }));
  requests.answer('me', 'run', { id, index: 1 });
  assert.equal(requests.current('me', 'run'), undefined);
  assert.deepEqual((await pending).details, {
    index: 1,
    selection: '深色',
    grantsPermissions: false,
    grantsAcceptance: false,
  });
  assert.throws(() => requests.answer('me', 'run', { id, index: 1 }));
  await assert.rejects(tool.execute('3', args));
  assert.deepEqual(events, ['decision.requested', 'decision.answered']);
  const next = tool.execute('4', { ...args, question: '采用哪个背景？' });
  stop.abort();
  await assert.rejects(next);
  assert.equal(requests.current('me', 'run'), undefined);
  assert.throws(() => requests.answer('me', 'run', { id, index: 0 }));
});

test('custom answers are exclusive, nonblank, one-shot and do not grant permissions', async () => {
  const requests = new UserDecisions();
  let id: unknown;
  const tool = requests.tool('me', 'run', new AbortController().signal, (_, data) => { id = data.id; });
  const pending = tool.execute('1', { question: '先做哪个？', options: ['甲', '乙', '丙', '丁'] });
  for (const customText of ['   ', '\n', 'a'.repeat(4001)])
    assert.throws(() => requests.answer('me', 'run', { id, customText }));
  const customText = '先比较甲和乙。\n再一起决定。';
  assert.throws(() => requests.answer('me', 'run', { id, customText, index: 1 }));
  assert.throws(() => requests.answer('other', 'run', { id, customText }));
  requests.answer('me', 'run', { id, customText: '  ' + customText + '  ' });
  assert.deepEqual((await pending).details, {
    selection: customText, index: null, custom: true, grantsPermissions: false, grantsAcceptance: false,
  });
  assert.throws(() => requests.answer('me', 'run', { id, customText }));
});

test('independent consultations are scoped, budgeted, sanitized and never acceptance', async (t) => {
  const env = await setup(t);
  const sent: string[] = [];
  let contract = '1',
    started = 0;
  const tool = createConsultation({
    ...env,
    target: () => ({ objective: '分析可行性', contract }),
    authorize: async () => {},
    complete: async ({ system, prompt }) => {
      started++;
      sent.push(prompt);
      await Promise.resolve();
      if (started !== 2 || system.includes('排障员')) throw Error('unavailable');
      return {
        text: JSON.stringify({
          finding: '缺少证据',
          nextCheck: '核查日志',
          uncertainty: '只有截图',
        }),
      };
    },
  });
  const args = {
    question: '怎么检查？',
    evidence: 'ark-' + 'a'.repeat(20),
    roles: ['reviewer', 'investigator'],
  };
  const reply = await tool.execute('1', args);
  assert.equal(started, 2);
  assert.equal(sent[0], sent[1]);
  assert.ok(!sent[0].includes(args.evidence));
  assert.match(JSON.stringify(reply.details), /reported.*unconfirmed.*"grantsAcceptance":false/);
  await assert.rejects(tool.execute('2', args), /重新计费/);
  contract = '2';
  await assert.rejects(tool.execute('3', { ...args, roles: ['planner', 'planner'] }));
  assert.equal(started, 2);
  for (const text of ['只在本地', '禁止委派', '不允许额外调用模型', 'no delegation'])
    assert.equal(consultationAllowed({objective:text,constraints:[{action:'consult',value:'forbid',messageId:'u',quote:text}]}), false, text);
});

test('only matching host receipts survive a continuation, not source or contract changes', async (t) => {
  const env = await setup(t);
  let contract = 'a',
    version = '1',
    bad = true,
    gaps = 0,
    calls = 0;
  const tool = {
    execute: async (_: string, args: { check: string }) => {
      calls++;
      return {
        content: [],
        details: {
          verification: {
            check: args.check,
            sourceSha256: version,
            status: bad ? 'failed' : 'passed',
            diagnostics: bad ? [{ path: 'module.js', message: 'syntax' }] : [],
          },
        },
      };
    },
  } as unknown as AgentTool;
  const opts = {
    ...env,
    target: () => ({ objective: '修复项目，并运行 npm test', commands:['npm test'], contract }),
    tool,
    onQualityGap: () => { gaps++; },
    currentSource: async () => version,
    report: () => {},
  };
  const run = new GeneralAcceptance(opts);
  run.write('edit_file', { path: 'module.js' });
  assert.match((await run.check())!, /语法检查失败/);
  assert.equal(gaps, 1);
  bad = false;
  run.write('edit_file', { path: 'module.js' });
  assert.match((await run.check())!, /test 未通过/);
  await run.tool!.execute('call', { check: 'test' });
  assert.equal(await new GeneralAcceptance(opts).check(), undefined);
  assert.equal(calls, 3);
  version = '2';
  assert.match((await run.check())!, /版本已变化/);
  contract = 'b';
  assert.match((await run.check())!, /test 未通过/);
  assert.equal(calls, 4);
  assert.equal(gaps, 1, 'missing evidence and stale or passing checks are not quality failures');
});

test('unavailable verification does not suggest a missing tool or accept unverified commands', async t => {
  const run = new GeneralAcceptance({
    ...await setup(t),
    onQualityGap: () => assert.fail('an unavailable check is not a quality failure'),
    target: () => ({ objective: '运行 npm test', commands:['npm test'] }),
    currentSource: async () => assert.fail('no project access'), report: () => {},
  });
  assert.doesNotMatch(run.hint(), /verify_project/);
  assert.match(run.hint(), /尚未验证/);
  assert.match((await run.finish())!, /项目读取权限/);
});

test('only an observed zero exit of the requested native project command satisfies a script check', async t => {
  let version = 'a';
  const tool = {
    execute: async () => ({
      content: [], details: { verification: { check: 'static', sourceSha256: version, status: 'passed' } },
    }),
  } as unknown as AgentTool;
  const run = new GeneralAcceptance({
    ...await setup(t), terminal: 'bash', tool,
    target: () => ({ objective: '运行 npm test', commands:['npm test'] }),
    currentSource: async () => version, report: () => {},
  });
  for (const command of ['npm test || true', 'pnpm test', 'echo npm test', 'npm test && echo ok'])
    assert.equal(run.prepareCommand({ command }), undefined);
  assert.equal(run.prepareCommand({ command: 'npm test', cwd: 'sub' }), undefined);
  const start = (id: string, reused = false) =>
    run.prepareCommand({ command: 'npm test' })!({ process_id: id, reused });
  const success = { process_id: 'new', status: 'exited', exit_code: 0 };
  start('old');
  await run.observeProcess({ process_id: 'old', status: 'failed', exit_code: 7 });
  assert.match((await run.check())!, /test 未通过/);
  start('new');
  start('new', true);
  await run.observeProcess({ ...success, status: 'running', exit_code: null });
  await run.observeProcess({ ...success, process_id: 'other' });
  assert.match((await run.check())!, /test 未通过/);
  await run.observeProcess(success);
  assert.equal(await run.check(), undefined);
  version = 'b';
  await run.observeProcess(success);
  assert.match((await run.check())!, /版本已变化/);
  assert.match((await run.check())!, /test 未通过/);
});

test('amending the Goal preserves touched paths but never reuses a prior pass', async (t) => {
  const env = await setup(t);
  let contract = 'a',
    calls = 0;
  const tool = {
    execute: async () => {
      calls++;
      return {
        content: [],
        details: { verification: { check: 'static', sourceSha256: '1', status: 'passed' } },
      };
    },
  } as unknown as AgentTool;
  const opts = {
    ...env,
    goalId: 'one',
    target: () => ({ objective: '修复项目', contract }),
    tool,
    currentSource: async () => '1',
    report: () => {},
  };
  const run = new GeneralAcceptance(opts);
  run.write('edit_file', { path: 'module.js' });
  await run.check();
  contract = 'b';
  const next = new GeneralAcceptance(opts);
  assert.deepEqual(next.modifiedPaths(), ['module.js']);
  await next.check();
  assert.equal(calls, 2);
  contract = 'c';
  assert.equal(new GeneralAcceptance({ ...opts, goalId: 'other' }).required(), false);
});

test('Act amendments preserve exact test receipts and separately track structured commands', async t => {
  const instructions = ['请运行 pnpm lint'];
  const constraints: import('../packages/shared/task-requirements.ts').TaskConstraint[] = [{messageId:'1',quote:instructions[0],action:'test',value:'require',command:'pnpm lint'}];
  let version = 'v1';
  const tool = {
    execute: async () => ({
      content: [], details: { verification: { check: 'static', sourceSha256: version, status: 'passed' } },
    }),
  } as unknown as AgentTool;
  const run = new GeneralAcceptance({
    ...await setup(t), terminal: 'bash', tool,
    target: () => ({ objective: instructions.join('\n'), instructions, constraints }),
    currentSource: async () => version, report: () => {},
  });
  run.prepareCommand({command:'pnpm lint'})!({process_id:'lint', reused:false});
  await run.observeProcess({process_id:'lint', status:'exited', exit_code:0});
  instructions.push('在结尾补充一句说明');
  assert.match(run.hint(),/pnpm lint/);
  assert.equal(await run.check(),undefined);
  const quote = '用 pytest -q 核对修改';
  instructions.push(quote);
  constraints.push({messageId:'3',quote,action:'test',value:'require',command:'pytest -q'});
  assert.match((await run.check())!,/pytest -q/);
  run.prepareCommand({command:'pytest -q'})!({process_id:'pytest', reused:false});
  await run.observeProcess({process_id:'pytest', status:'exited', exit_code:0});
  assert.equal(await run.check(),undefined);
  version = 'v2';
  assert.match((await run.check())!,/版本已变化/);
  assert.match((await run.check())!,/pnpm lint/);
});

test('a non-JS project can use a native receipt only for the exact command and current source', async t => {
  const command = 'pytest -q';
  let version = 'first';
  let resultCode = 'NO_APPLICABLE_SOURCE';
  const run = new GeneralAcceptance({
    ...await setup(t), terminal:'bash',
    target:()=>({objective:'执行已批准计划',instructions:['修改 main.py 后运行 pytest -q'],commands:[command]}),
    currentSource:async()=>version,report:()=>{},
    tool:{execute:async()=>({content:[],details:{verification:{
      check:'static',status:'unavailable',resultCode,reason:'未找到支持检查的源文件。',sourceSha256:version,
    }}})} as unknown as AgentTool,
  });
  assert.match((await run.check())!,/语法检查/);
  run.prepareCommand({command})!({process_id:'1',reused:false});
  await run.observeProcess({process_id:'1',status:'exited',exit_code:0});
  assert.equal(await run.check(),undefined);
  version = 'modified';
  assert.match((await run.check())!,/版本已变化/);
  resultCode = 'TOOL_UNAVAILABLE';
  run.prepareCommand({command})!({process_id:'2',reused:false});
  await run.observeProcess({process_id:'2',status:'exited',exit_code:0});
  assert.match((await run.check())!,/语法检查/);
});

test('a compound invocation explains missing evidence without granting a receipt or dispatching a retry', async t => {
  const command = 'node verify.mjs';
  const run = new GeneralAcceptance({
    ...await setup(t), terminal:'bash',
    target: () => ({ objective:command, commands:[command] }),
    currentSource:async()=>assert.fail('no static verifier'), report:()=>{},
  });
  const notices: string[] = [];
  const explain = (reason: string) => notices.push(reason);
  assert.equal(run.prepareCommand({ command:'cat result.json' }, explain), undefined);
  assert.equal(notices.length, 0);
  for (const suffix of ['; echo "exit=$?"; cat result.json', ' || true', ' | tee check.log', ' && echo ok']) {
    assert.equal(run.prepareCommand({ command:command + suffix }, explain), undefined);
    assert.match(notices.at(-1)!, /命令不完全匹配.*单独调用 bash.*"command":"node verify.mjs"/);
  }
  assert.equal(run.prepareCommand({command, cwd:'child'}, explain), undefined);
  assert.match(notices.at(-1)!, /项目根目录/);
  await run.observeProcess({process_id:'compound',status:'exited',exit_code:0});
  assert.match((await run.check())!, /成功退出回执/);
  assert.equal(await run.finish(), 'retry');
  assert.match(run.hint(), /重复提交草稿/);
  run.prepareCommand({ command }, explain)!({process_id:'exact',reused:false});
  await run.observeProcess({process_id:'exact',status:'exited',exit_code:0});
  assert.equal(await run.finish(), undefined);
  assert.doesNotMatch(run.hint(), /重复提交草稿/);
});

test('script recovery is bounded and immediately respects a user ban on retry', async t => {
  const command = 'node verify.mjs';
  const options = {
    ...await setup(t), terminal:'bash',
    tool:{execute:async()=>({content:[],details:{verification:{
      check:'static',status:'passed',sourceSha256:'v1',
    }}})} as unknown as AgentTool,
    currentSource:async()=>'v1', report:()=>{},
  };
  const constraints: import('../packages/shared/task-requirements.ts').TaskConstraint[] = [];
  const target = () => ({ objective:command, commands:[command], constraints });
  const run = new GeneralAcceptance({...options,target});
  assert.equal(await run.finish(), 'retry');
  assert.equal(await run.finish(), 'retry');
  assert.match((await run.finish())!, /成功退出回执/);
  constraints.push({messageId:'u',quote:'禁止重试',action:'retry',value:'forbid'});
  const blocked = new GeneralAcceptance({...options,target});
  const notices: string[] = [];
  blocked.prepareCommand({command:command+'; echo ok'}, reason=>notices.push(reason));
  assert.match(notices[0], /禁止重试/);
  assert.doesNotMatch(notices[0], /单独调用/);
  assert.match((await blocked.finish())!, /禁止重试/);
});
