import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fileExecutionBlock,
  missingToolReason,
  projectFilePolicy,
} from '../apps/agent/file-policy.ts';

test('explicit read-only constraints hold across language and authorized Goal continuation', () => {
  for (const input of [
    '只读，不要写文件。',
    '只读检查工程',
    '请检查，不修改文件',
    '别改代码',
    '禁止写入',
    '只分析目录',
    '这次只读',
    '只看不改',
    '只看不写。',
    '请先不写，等我确认',
    '不改动文件。',
    '不要写任何文件',
    'Read only',
    'Don’t edit anything',
    'without modifying project files',
    'do not write',
    'read-only review',
  ]) {
    assert.equal(projectFilePolicy(input), 'read-only', input);
    assert.equal(
      projectFilePolicy('继续修改', {
        objective: '完成工程',
        userConstraints: [{ text: input, at: '' }],
      }),
      'read-only',
      input,
    );
  }
  assert.equal(projectFilePolicy('本轮只读', { objective: '完成游戏' }), 'read-only');
  assert.equal(projectFilePolicy('继续', { objective: '完成游戏' }), 'normal');
  for (const input of [
    '请在目录中放一个入口页。',
    '开发一个只读查看器',
    '实现一个 read-only 视图',
    '标题不改颜色，修改正文',
    '更新项目，保留其他功能',
    '继续',
  ]) {
    assert.equal(projectFilePolicy(input), 'normal', input);
  }
});

test('preserving an existing file still permits a no-clobber creation', () => {
  for (const input of ['不要修改原件，另建结果文件。', "Don't edit old.ts but create new.ts"]) {
    const policy = projectFilePolicy(input);
    assert.equal(policy, 'create-only', input);
    assert.equal(fileExecutionBlock(policy, 'write_file', { createOnly: true }), undefined);
    assert(fileExecutionBlock(policy, 'write_file', { createOnly: false }));
    assert(fileExecutionBlock(policy, 'write_file', {}));
    for (const name of [
      'edit_file',
      'delete_file',
      'apply_patch',
      'prepare_frontend_engine',
      'apply_subagent_changes',
    ])
      assert(fileExecutionBlock(policy, name, { createOnly: true }));
  }
  assert(fileExecutionBlock('read-only', 'write_file', { createOnly: true }));
});

test('rejections distinguish unavailable, permission, scoped and loading states', () => {
  const options = {
    planning: false,
    policy: 'normal' as const,
    projectWritable: true,
    writerEnabled: true,
    workspaceEnabled: true,
    registered: true,
  };
  const reason = (changes: Partial<Parameters<typeof missingToolReason>[1]>) =>
    missingToolReason('write_file', { ...options, ...changes }).code;
  assert.equal(reason({ planning: true }), 'PLAN_TOOL_UNAVAILABLE');
  assert.equal(reason({ policy: 'read-only' }), 'FILE_POLICY_RESTRICTED');
  assert.equal(reason({ projectWritable: false }), 'PROJECT_READ_ONLY');
  assert.equal(reason({ writerEnabled: false }), 'WRITER_UNAVAILABLE');
  assert.equal(reason({ registered: false }), 'TOOL_UNAVAILABLE');
  assert.equal(reason({}), 'TOOL_WITHHELD');
  assert.equal(reason({ loadedGroup: 'project' }), 'CAPABILITY_LOADED_FOR_NEXT_TURN');
});

test('partial prohibitions keep permitted edits while barring alternate destructive operations', () => {
  for (const text of ['修改 a.ts，不要新建文件', 'Update a.ts but do not create files']) {
    const policy = projectFilePolicy(text);
    assert.equal(policy, 'edit-only');
    assert(fileExecutionBlock(policy, 'write_file', { createOnly: true }));
    assert.equal(fileExecutionBlock(policy, 'edit_file', {}), undefined);
  }
  for (const text of ['修改 a.ts，不要删除', 'Fix a.ts without deleting any files']) {
    const policy = projectFilePolicy(text);
    assert.equal(policy, 'no-delete');
    assert.equal(fileExecutionBlock(policy, 'edit_file', {}), undefined);
    assert.equal(fileExecutionBlock(policy, 'write_file', { createOnly: true }), undefined);
    for (const tool of ['delete_file', 'apply_patch', 'write_file', 'apply_subagent_changes'])
      assert(fileExecutionBlock(policy, tool, {}));
  }
  const goal = {
    objective: '不要修改原文件，新建结果报告',
    userConstraints: [{ text: '也不要新建文件', at: '' }],
  };
  assert.equal(projectFilePolicy('继续', goal), 'read-only');
});
