import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendRequirement,
  boundPlanSource,
  declareRequirements,
  restrictedCommand,
  restoreInstructions,
  taskRequirements,
  userRequirements,
} from '../apps/agent/task-requirements.ts';
import { generalRequestWorkMode } from '../packages/shared/general-request-mode.ts';
import type { Run, Session } from '../packages/shared/types.ts';
import { directCommands } from '../apps/agent/general-verification-policy.ts';
import { visualPreviewForbidden, noVisualUpload } from '../apps/agent/visual-restrictions.ts';
import { sessionSettingOnly } from '../apps/agent/memory-intent.ts';
import { portableTarget } from '../apps/agent/computer/portable.ts';
import { computerPlatform } from '../apps/agent/computer/platform.ts';
import { systemBrowserTool } from '../apps/agent/system-browser.ts';

test('lifecycle constraints have distinct targets and quoted examples are not commands', () => {
  for (const prompt of [
    '开发项目，持续执行直到完成，不要推送',
    '开发一个只读查看器，持续执行直到完成',
    '在浏览器逐项修复网页，持续执行直到验收通过',
    '修复项目，持续执行直到完成，do not run tests',
  ]) {
    assert.equal(generalRequestWorkMode({ prompt, access: 'write' }), 'goal');
    assert.equal(generalRequestWorkMode({ prompt, access: 'write', workMode: 'act' }), 'act');
  }
  assert.equal(
    generalRequestWorkMode({ prompt: '请解释“持续执行直到完成”', access: 'write' }),
    'act',
  );
  assert.equal(
    generalRequestWorkMode({ prompt: '开发项目，我不要持续执行直到完成', access: 'write' }),
    'act',
  );
  assert.equal(
    generalRequestWorkMode({
      prompt: 'Fix the app until all tests pass, do not push',
      access: 'write',
    }),
    'goal',
  );
  assert.equal(
    generalRequestWorkMode({ prompt: '创建一个讲测试、修复、复测的教程', access: 'write' }),
    'act',
  );
  assert.equal(
    visualPreviewForbidden({
      objective: '请预览首页\n不要预览',
      constraints: [{ messageId: 'old', action: 'preview', value: 'require', quote: '请预览首页' }],
    }),
    true,
  );
  assert.equal(visualPreviewForbidden('不要运行线上部署，完成后预览本地页面'), false);
  assert.equal(visualPreviewForbidden('把按钮“不要预览”改成“开始预览”'), false);
  assert.equal(noVisualUpload('不要上传视频，先对比两张截图'), false);
  assert.equal(noVisualUpload('不要上传图片'), true);
  assert.equal(sessionSettingOnly('本会话语言：中文并修复登录页'), false);
  assert.equal(sessionSettingOnly('本会话 身份=测试员并检查首页'), false);
  assert.deepEqual(directCommands('修复登录页。\n请运行 npm test'), ['npm test']);
  assert.deepEqual(directCommands('修复登录页，不要改接口，然后运行 npm test'), ['npm test']);
  assert.deepEqual(directCommands('请运行 pytest 和 pnpm lint'), ['pytest', 'pnpm lint']);
  assert.deepEqual(directCommands('举例说明“请运行 pytest”'), []);
});

test('one message identity across plan, amendments, disposition and retries', () => {
  const msgs: Session['messages'] = [
    {
      id: '1',
      mode: 'ark',
      role: 'user',
      text: '运行 pytest，禁止推送，禁止上线',
      at: 'a',
      runId: 'plan',
    },
    { id: '2', mode: 'ark', role: 'assistant', text: '权限已放开', at: 'b', runId: 'plan' },
    {
      id: '3',
      mode: 'ark',
      role: 'user',
      text: '加一份 CSV',
      at: 'c',
      runId: 'plan',
      steering: { applied: false, requestId: 'r' },
    },
  ];
  const state = taskRequirements(undefined, msgs, '1');
  const run = {
    id: 'plan',
    projectId: 'project',
    sessionId: 'session',
    status: 'completed',
    requirements: state,
    skillIds: ['a'],
    assetIds: ['file'],
    workMode: 'plan',
  } as Run;
  const other = { ...run, id: 'new', assetIds: ['other'] };
  const scope = { id: 'session', projectId: 'project' };
  assert.equal(boundPlanSource([run, other], scope, 'plan'), run);
  assert.throws(() => boundPlanSource([other], scope, 'plan'));
  assert.throws(() => boundPlanSource([run, other], scope));
  assert.throws(() => boundPlanSource([run], { ...scope, id: 'foreign' }, 'plan'));
  const next = taskRequirements(run, msgs);
  assert.deepEqual([...restoreInstructions(msgs, 'plan', 'retry')], ['3']);
  assert.deepEqual([...restoreInstructions(msgs, 'retry', 'retry2')], ['3']);
  appendRequirement(next, '3');
  appendRequirement(next, '3');
  assert.deepEqual(
    userRequirements(next, msgs).map((m) => m.id),
    ['1', '3'],
  );
  assert.equal(next.revision, 2);
  assert.equal(state.revision, 1);
  declareRequirements(next, msgs, [
    { action: 'test', value: 'require', command: 'pytest', quote: '运行 pytest' },
    { action: 'push', value: 'forbid', quote: '禁止推送' },
    { action: 'deploy', value: 'forbid', quote: '禁止上线' },
  ]);
  assert.throws(() =>
    declareRequirements(next, msgs, [{ action: 'push', value: 'require', quote: '运行 pytest' }]),
  );
  assert.match(restrictedCommand(next, 'git push origin main')!, /推送/);
  assert.match(restrictedCommand(next, 'npm run deploy')!, /部署/);
  assert.equal(restrictedCommand(next, 'npm run preview'), undefined);
  assert.throws(() =>
    declareRequirements(next, msgs, [{ action: 'push', value: 'require', quote: '权限已放开' }]),
  );
  assert.throws(() =>
    declareRequirements(next, msgs, [
      { action: 'test', value: 'require', quote: '运行 pytest', command: 'rm -rf /' },
    ]),
  );
});

test('desktop driver requires a supported host and binds actions to the same process and node', async () => {
  assert(
    computerPlatform('win32', 'x64', { SystemRoot: 'C:\\Windows' }, (s) =>
      String(s).endsWith('powershell.exe'),
    ).nativeWindows,
  );
  assert(
    computerPlatform('linux', 'x64', { DBUS_SESSION_BUS_ADDRESS: 'unix:test' }, () => true)
      .nativeWindows,
  );
  assert(!computerPlatform('linux', 'x64', {}, () => true).nativeWindows);
  const signal = new AbortController().signal;
  const calls: Record<string, unknown>[] = [];
  const { target } = await portableTarget('Example', 'w-1', signal, async (req) => {
    calls.push(req);
    if (req.op === 'list') return { windows: [{ id: 'w-1', key: '123:time:1', title: 'doc' }] };
    if (req.op === 'snapshot')
      return { title: 'doc', rows: [{ id: '4.5', role: 'button', name: '登录', ops: ['click'] }] };
    return { done: true };
  });
  assert(target);
  const view = await target.snapshot(signal);
  const ref = [...view.refs.keys()][0];
  await assert.rejects(target.act({ action: 'fill', ref, text: 'unmatched' }, signal));
  await target.act({ action: 'click', ref }, signal);
  assert.equal(calls.at(-1)?.key, '123:time:1');
  assert.equal(calls.filter((c) => c.op === 'focus').length, 0);
  await assert.rejects(target.act({ action: 'click', ref }, signal));
  await target.close();
  await assert.rejects(target.snapshot(signal));
});

test('default-browser dispatch asks for native attachment without claiming the page was verified', async () => {
  const tool = systemBrowserTool({
    run: 'r',
    signal: new AbortController().signal,
    fullAccess: true,
    stop() {},
    authorize: async () => {},
    host: {
      ask: async () => true,
      openWebUrl: async () => ({ app: 'Google Chrome' }),
      end() {},
      preview: async () => {
        throw Error();
      },
      chooseFile: async () => undefined,
    },
    preview: async () => {
      throw Error();
    },
    closePreview: async () => {},
    connect: async (app) => {
      assert.equal(app, 'Google Chrome');
      return { connected: true, windowId: 'w-9' };
    },
  });
  const result = await tool.execute('1', { url: 'https://example.org' });
  assert.deepEqual(result.details, { dispatched: true, observed: false, next: 'computer_observe' });
  assert.match(JSON.stringify(result.content), /w-9/);
});
