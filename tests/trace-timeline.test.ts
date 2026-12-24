import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunEvent } from '../packages/shared/types.ts';
import {
  traceTimeline,
  groupTitle,
  stepTitle,
  stepState,
  type TraceGroup,
} from '../apps/web/src/features/trace-timeline.ts';

function fixture() {
  const events: RunEvent[] = [];
  const emit = (type: string, data: RunEvent['data'] = {}) => {
    const seq = events.length + 1;
    const event = {
      id: 'r:' + seq,
      runId: 'r',
      seq,
      type,
      data,
      at: new Date(seq * 1000).toISOString(),
    };
    events.push(event);
    return event;
  };
  const start = (toolCallId: string, name: string, args = {}) =>
    emit('tool.started', { toolCallId, name, args });
  const finish = (toolCallId: string, data = {}) => emit('tool.finished', { toolCallId, ...data });
  const groups = () =>
    traceTimeline(events).filter((item): item is TraceGroup => item.kind === 'group');
  return { events, emit, start, finish, groups };
}

test('group neighbouring searches and history reads without losing order or crossing other work', () => {
  const { start, finish, groups } = fixture();
  for (let i = 0; i < 12; i++) {
    start(String(i), i === 5 ? 'read_session_history' : 'search_archive');
    finish(String(i), { isError: i === 5 });
  }
  start('file', 'read_file');
  start('again', 'search_archive');
  const items = groups();
  assert.deepEqual(items.map(groupTitle), [
    '搜索历史记录 11 次、回读会话原文',
    '读取项目文件',
    '搜索历史记录',
  ]);
  assert.equal(stepState(items[0].steps[5], false), 'failed');
});

test('computer steps share a compact summary across model usage, without copying private fields', () => {
  const { start, finish, emit, groups } = fixture();
  start('a', 'computer_session', { action: 'status' });
  finish('a');
  emit('model.usage');
  start('b', 'computer_session', { action: 'open', url: 'PRIVATE_URL' });
  finish('b');
  start('c', 'computer_wait', { text: 'PRIVATE_TEXT' });
  finish('c', { detail: { summary: '{"match":false,"hint":"PRIVATE_HINT"}' } });
  emit('text.started');
  start('d', 'computer_observe', { query: 'PRIVATE_QUERY' });
  finish('d');
  start('e', 'computer_action', { action: 'fill', text: 'PRIVATE_VALUE' });
  const [group] = groups();
  assert.equal(groups().length, 1);
  assert.match(groupTitle(group), /电脑操作 5 次/);
  assert.doesNotMatch(groupTitle(group), /PRIVATE|computer_/);
  assert.deepEqual(group.steps.map(stepTitle), [
    '检查操作权限',
    '在独立浏览器中打开网页',
    '等待页面变化',
    '查看窗口',
    '填写内容',
  ]);
  assert.deepEqual(
    group.steps.map((step) => stepState(step, true)),
    ['done', 'done', 'missed', 'done', 'active'],
  );
  finish('e', { isError: true, detail: { state: 'unknown' } });
  assert.equal(groups()[0].id, group.id);
  assert.equal(stepState(groups()[0].steps[4], false), 'unknown');
});

test('progress, steering and tool families split groups in start order, including parallel reads', () => {
  const { start, finish, emit, events, groups } = fixture();
  emit('context.loaded');
  emit('progress.message', { text: '先查目录。' });
  start('a', 'list_files');
  start('b', 'read_file', { path: 'src/app.ts' });
  finish('b');
  emit('progress.message', { text: '核对入口。' });
  finish('a');
  start('c', 'read_file', { path: 'index.html' });
  finish('c', { isError: true });
  emit('instruction.queued');
  emit('instruction.applied');
  start('d', 'search_project');
  start('e', 'edit_file');
  assert.deepEqual(
    traceTimeline(events).map((item) => (item.kind === 'group' ? item.category : item.text)),
    [
      '先查目录。',
      'read',
      '核对入口。',
      'read',
      '已收到补充指令',
      '已将补充指令加入上下文',
      'read',
      'change',
    ],
  );
  const [reads, failed, search] = groups();
  assert.deepEqual(
    reads.steps.map((step) => step.end?.data.toolCallId),
    ['a', 'b'],
  );
  assert.match(stepTitle(reads.steps[1]), /src\/app.ts/);
  assert.equal(stepState(failed.steps[0], false), 'failed');
  assert.equal(stepState(search.steps[0], false), 'unknown');
});

test('reused call IDs stay unsafe for undo across progress and tool boundaries', () => {
  const { start, finish, emit, groups } = fixture();
  start('same', 'write_file');
  finish('same');
  emit('progress.message', { text: '重新检查。' });
  start('same', 'read_file');
  finish('same', { name: 'write_file' });
  const [before, after] = groups();
  assert.equal(before.steps[0].ambiguous, true);
  assert.equal(after.steps[0].ambiguous, true);
  assert.equal(after.steps[0].end, undefined);
});

test('distinguish missing observations, skipped screenshots and legacy plain text receipts', () => {
  const { start, finish, groups } = fixture();
  start('a', 'computer_action', { action: 'click' });
  finish('a', { detail: { summary: '{"delivery":"sent","requiresObservation":true}' } });
  start('b', 'computer_observe', { screenshot: true });
  finish('b', { detail: { summary: '{"screenshotSkipped":"text-only"}' } });
  start('c', 'computer_session', { action: 'handoff', text: 'PRIVATE' });
  finish('c', { detail: { summary: 'legacy' } });
  assert.deepEqual(
    groups()[0].steps.map((step) => stepState(step, false)),
    ['unknown', 'skipped', 'done'],
  );
  assert.equal(stepTitle(groups()[0].steps[2]), '请求你接手操作');
});

test('command batches keep arguments in the archive and count each call once', () => {
  const { start, finish, groups } = fixture();
  start('a', 'bash', { command: 'git status' });
  finish('a');
  start('b', 'bash', { command: 'TOKEN=PRIVATE pnpm test' });
  finish('b');
  start('c', 'powershell', { command: 'Get-ChildItem -Path PRIVATE' });
  start('d', 'process_list');
  start('e', 'process_read');
  start('f', 'process_write', { text: 'PRIVATE' });
  start('g', 'process_stop');
  const [commands, processes] = groups();
  assert.equal(groupTitle(commands), '运行 3 条命令');
  assert.deepEqual(commands.steps.map(stepTitle), ['运行 git', '运行 Bash', '运行 Get-ChildItem']);
  assert.equal(processes.category, 'process');
  assert.deepEqual(processes.steps.map(stepTitle), ['查看进程列表', '读取进程输出', '发送进程输入', '停止进程']);
});

test('reading, changing and viewing group separately, without asserting success', () => {
  const { start, groups } = fixture();
  start('a', 'read_file', { path: 'a.txt' });
  start('b', 'read_file', { path: 'a.txt', offset: 2000 });
  start('c', 'write_file', { path: 'src/app.ts' });
  start('d', 'edit_file', { path: 'src/app.ts' });
  start('e', 'inspect_playtest_capture');
  start('f', 'inspect_reference_frame');
  assert.deepEqual(groups().map(groupTitle), [
    '读取项目文件 2 次',
    '写入项目文件、精确编辑文件',
    '查看画面 2 次',
  ]);
});
