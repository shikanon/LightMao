import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fileExecutionBlock,
  missingToolReason,
  projectFilePolicy,
} from '../apps/agent/file-policy.ts';

test('分别新建 is not a prohibition on creation, while 别新建 still applies', () => {
  assert.equal(projectFilePolicy('为两个账号分别新建隔离会话'), 'normal');
  assert.equal(projectFilePolicy('分别创建两份报告'), 'normal');
  assert.equal(projectFilePolicy('别新建文件'), 'edit-only');
  assert.equal(projectFilePolicy('分别新建会话，但别创建文件'), 'edit-only');
});

test('explicit read-only constraints hold across language and authorized Goal continuation', () => {
  for (const input of [
    '只读，不要写文件。',
    '只读检查工程',
    '仅评审当前页面。',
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

test('scope a quoted protected path to ordinary Act and check every mutation target', async t => {
  const { mkdtemp, mkdir, writeFile, realpath, rm, symlink } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { projectRunFilePolicy, protectedPathBlock, fileToolBlocked } = await import('../apps/agent/file-policy.ts');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'protected-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'data'));
  const path = join(root, 'data', 'samples.json');
  await writeFile(path, '[]');
  const task = 'Fix the importer. Do not modify `' + path + '`. ' +
    'Partial entries should write `out.json` without writing an accepted record.';
  const policy = await projectRunFilePolicy(task, root);
  assert.equal(typeof policy, 'object');
  assert.equal(fileExecutionBlock(policy, 'edit_file', { path: 'src/main.ts' }), undefined);
  assert.equal(fileExecutionBlock(policy, 'write_file', { path: 'data/other.json' }), undefined);
  for (const target of ['data', 'data/samples.json', './DATA/samples.json', 'x/../data/samples.json'])
    assert(protectedPathBlock(policy, [target]));
  assert(fileExecutionBlock(policy, 'apply_patch', {
    patch: '*** Begin Patch\n*** Add File: fresh.ts\n+ok\n*** Delete File: data/samples.json\n*** End Patch',
  }));
  assert(!fileExecutionBlock(policy, 'apply_patch', { patch: '*** Begin Patch\n*** Add File: x.ts\n+ok\n*** End Patch' }));
  assert(fileToolBlocked(policy, 'apply_subagent_changes'));
  assert(fileToolBlocked(policy, 'process_write'));
  assert.equal(fileToolBlocked(policy, 'bash'), process.platform !== 'darwin');
  assert.equal(await projectRunFilePolicy(task + ' Read only.', root), 'read-only');
  assert.equal(await projectRunFilePolicy('不要修改 `data/samples.json`。只读检查。', root), 'read-only');
  assert.equal(await projectRunFilePolicy('Do not modify `data/samples.json` and other files.', root), 'read-only');
  assert.equal(await projectRunFilePolicy('Do not modify `../outside.json`.', root), 'read-only');
  if (process.platform !== 'win32') {
    await symlink(path, join(root, 'link.json'));
    assert.equal(await projectRunFilePolicy('Do not modify `link.json`.', root), 'read-only');
  }
});


test('an explicit script request with a single source protects the original without blocking the script', async t => {
  const { mkdtemp, writeFile, realpath, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { projectRunFilePolicy } = await import('../apps/agent/file-policy.ts');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'protected-script-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = '在已有的「海湾演示」项目另开一个会话，读取演示提纲.md，写一个可直接用 node check.cjs 运行的校验脚本 check.cjs。运行验证，不要修改原文。';
  const policy = (s: string) => projectRunFilePolicy(s, root);
  assert.equal(await policy(task), 'read-only');
  await writeFile(join(root, '演示提纲.md'), '反馈');
  const result = await policy(task);
  assert.equal(typeof result, 'object');
  assert(fileExecutionBlock(result, 'write_file', { path: '演示提纲.md' }));
  assert(fileExecutionBlock(result, 'delete_file', { path: '演示提纲.md' }));
  assert.equal(fileExecutionBlock(result, 'write_file', { path: 'check.cjs', createOnly: true }), undefined);
  for (const other of ['只读检查。', '不要写文件。', '不要修改其他文件。', '还要读第二份文稿.txt。', '还要读取另一个版本。'])
    assert.equal(await policy(task + other), 'read-only', other);
});

test('material export creates a new file only when the output path and policy permit it', () => {
  const args = { path: 'cuts/one.mp4' };
  assert(fileExecutionBlock('read-only', 'export_video_clip', args));
  assert(fileExecutionBlock('edit-only', 'export_video_clip', args));
  assert(!fileExecutionBlock('create-only', 'export_video_clip', args));
  assert(!fileExecutionBlock('no-delete', 'export_video_clip', args));
  const scoped = { protectedPaths: ['cuts/one.mp4'], shell: false };
  assert(fileExecutionBlock(scoped, 'export_video_clip', args));
  assert(!fileExecutionBlock(scoped, 'export_video_clip', { path: 'cuts/two.mp4' }));
});
