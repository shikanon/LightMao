import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fileExecutionBlock,
  missingToolReason,
  restrictFiles, fileDirective, fileToolBlocked, protectedPathBlock, type FilePolicy,
} from '../apps/agent/file-policy.ts';

import { declaredFilePolicy, saveFilePolicy, savedFilePolicy, userFilePolicy } from '../apps/agent/file-policy-runtime.ts';
import { mkdtemp, mkdir, writeFile, realpath, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';

test('ordinary prose never changes file permissions without a structured declaration', async () => {
  for (const input of ['为两个账号分别新建隔离会话', '分别创建两份报告', '给按钮加上“不要修改原件”提示',
      'Implement a read-only console', '示例\n/file-policy {"mode":"read-only"}'])
    assert.equal(await userFilePolicy('.', 'normal', input), 'normal');
  for (const text of ['别新建文件', '分别新建会话，但别创建文件'])
    assert.equal(await declaredFilePolicy('.', 'normal', [text], { quote: text, mode: 'edit-only' }), 'edit-only');
  await assert.rejects(declaredFilePolicy('.', 'normal', ['分析页面'], {quote:'网页不准写文件',mode:'read-only'}), /用户原句/);
  await assert.rejects(declaredFilePolicy('.', 'read-only', ['继续'], {quote:'继续',mode:'normal'}));
  assert.throws(() => fileDirective('/file-policy {}'), /JSON/);
  assert.throws(() => fileDirective('/file-policy'), /JSON/);
  assert.equal(await userFilePolicy('.', 'normal', '检查目录', {mode:'read-only',paths:['.']}), 'read-only');
});

test('explicit read-only constraints hold across language and authorized Goal continuation', async () => {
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
    const policy = await declaredFilePolicy('.', 'normal', [input], {quote:input, mode:'read-only'});
    assert.equal(policy, 'read-only');
    assert.equal(await userFilePolicy('.', policy, '继续修改'), 'read-only');
  }
  assert.equal(await userFilePolicy('.', 'normal', '/file-policy {"mode":"read-only"}\n本轮只读'), 'read-only');
  assert.equal(await userFilePolicy('.', 'normal', '继续', {mode:'read-only'}), 'read-only');
  for (const input of [
    '请在目录中放一个入口页。',
    '开发一个只读查看器',
    '实现一个 read-only 视图',
    '标题不改颜色，修改正文',
    '更新项目，保留其他功能',
    '继续',
  ]) {
    assert.equal(await userFilePolicy('.', 'normal', input), 'normal', input);
  }
});

test('preserving an existing file still permits a no-clobber creation', async () => {
  for (const input of ['不要修改原件，另建结果文件。', "Don't edit old.ts but create new.ts"]) {
    const policy = await declaredFilePolicy('.', 'normal', [input], {quote:input, mode:'create-only'});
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

test('partial prohibitions keep permitted edits while barring alternate destructive operations', async () => {
  for (const text of ['修改 a.ts，不要新建文件', 'Update a.ts but do not create files']) {
    const policy = await declaredFilePolicy('.', 'normal', [text], {quote:text, mode:'edit-only'});
    assert.equal(policy, 'edit-only');
    assert(fileExecutionBlock(policy, 'write_file', { createOnly: true }));
    assert.equal(fileExecutionBlock(policy, 'edit_file', {}), undefined);
  }
  for (const text of ['修改 a.ts，不要删除', 'Fix a.ts without deleting any files']) {
    const policy = await declaredFilePolicy('.', 'normal', [text], {quote:text, mode:'no-delete'});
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
  const initial = await declaredFilePolicy('.', 'normal', [goal.objective], {quote:goal.objective,mode:'create-only'});
  assert.equal(await declaredFilePolicy('.', initial, [goal.userConstraints[0].text],
    {quote:'也不要新建文件', mode:'edit-only'}), 'read-only');
});

test('scope a quoted protected path to ordinary Act and check every mutation target', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'protected-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'data'));
  const path = join(root, 'data', 'samples.json');
  await writeFile(path, '[]');
  const task = 'Fix the importer. Do not modify `' + path + '`. ' +
    'Partial entries should write `out.json` without writing an accepted record.';
  const policy = await declaredFilePolicy(root, 'normal', [task], {
    quote: 'Do not modify `' + path + '`.', mode: 'read-only', paths: [path],
  });
  assert.equal(typeof policy, 'object');
  assert.equal(fileExecutionBlock(policy, 'edit_file', { path: 'src/main.ts' }), undefined);
  assert.equal(fileExecutionBlock(policy, 'write_file', { path: 'data/other.json' }), undefined);
  for (const target of ['data', 'data/samples.json', './DATA/samples.json', 'x/../data/samples.json'])
    assert(protectedPathBlock(policy, [target]));
  assert(fileExecutionBlock(policy, 'apply_patch', {
    patch: '*** Begin Patch\n*** Add File: fresh.ts\n+ok\n*** Delete File: data/samples.json\n*** End Patch',
  }));
  assert(!fileExecutionBlock(policy, 'apply_patch', { patch: '*** Begin Patch\n*** Add File: x.ts\n+ok\n*** End Patch' }));
  const merge = 'apply_subagent_changes';
  assert(fileExecutionBlock(policy, merge, { paths:['src/a.ts'] }));
  assert(fileExecutionBlock(policy, merge, {}, undefined, () => ['src/a.ts', 'data/samples.json']));
  assert(!fileExecutionBlock(policy, merge, {}, undefined, () => ['src/a.ts']));
  assert(fileToolBlocked(policy, 'process_write'));
  assert.equal(fileToolBlocked(policy, 'bash'), process.platform !== 'darwin');
  assert.equal(await userFilePolicy(root, policy, 'Read only.', {mode:'read-only'}), 'read-only');
  await assert.rejects(restrictFiles(root, policy, {mode:'read-only',paths:['../outside.json']}));
  if (process.platform !== 'win32') {
    await symlink(path, join(root, 'link.json'));
    await assert.rejects(restrictFiles(root, policy, {mode:'read-only',paths:['link.json']}));
  }
});

test('directories, future paths and mixed nested restrictions follow Goal and delegated tasks', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'protected-script-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, '演示提纲.md'), '反馈');
  await mkdir(join(root, 'draft'));
  const task = '读取演示提纲.md，编写校验脚本 check.cjs。运行验证，不要修改原文。';
  let policy: FilePolicy = await declaredFilePolicy(root, 'normal', [task],
    {quote:'不要修改原文', mode:'read-only', paths:['演示提纲.md', 'draft/', 'future/output']});
  policy = await restrictFiles(root, policy, {mode:'create-only', paths:['art']});
  policy = await restrictFiles(root, policy, {mode:'edit-only', paths:['art/locked']});
  const store = new Store(join(root, 'db.sqlite'));
  t.after(() => store.close());
  const scope = {id:'first', goalId:'goal', sessionId:'session', projectId:'project'};
  saveFilePolicy(store, 'owner', scope, policy);
  const result = savedFilePolicy(store, 'owner', {...scope, id:'next'});
  assert.deepEqual(result, policy);
  assert.equal(savedFilePolicy(store, 'owner', {...scope, goalId:undefined}), 'normal');
  assert.equal(savedFilePolicy(store, 'other', scope), 'normal');
  assert.equal(savedFilePolicy(store, 'owner', {...scope, sessionId:'other'}), 'read-only');
  for (const path of ['演示提纲.md','draft/child.md','draft','future','future/output/new', 'art/locked/test']) {
    assert(fileExecutionBlock(result, 'write_file', {path,createOnly:true}));
    assert(fileExecutionBlock(result, 'edit_file', {path}));
    assert(fileExecutionBlock(result, 'delete_file', {path}));
  }
  assert(fileExecutionBlock(result, 'edit_file', {path:'art/new'}));
  assert(fileExecutionBlock(result, 'write_file', {path:'art/new'}));
  assert(!fileExecutionBlock(result, 'write_file', {path:'art/new',createOnly:true}));
  assert(!fileExecutionBlock(result, 'write_file', {path:'check.cjs',createOnly:true}));
  assert(!fileExecutionBlock(result, 'edit_file', {path:'draft-2/file.md'}));
  assert(!fileExecutionBlock(result, 'delete_file', {path:'future/other'}));
  assert(fileExecutionBlock(result, 'delete_file', {path:join(root,'draft','file.md')}));
});

test('material export creates a new file only when the output path and policy permit it', () => {
  const args = { path: 'cuts/one.mp4' };
  assert(fileExecutionBlock('read-only', 'export_video_clip', args));
  assert(fileExecutionBlock('edit-only', 'export_video_clip', args));
  assert(!fileExecutionBlock('create-only', 'export_video_clip', args));
  assert(!fileExecutionBlock('no-delete', 'export_video_clip', args));
  const scoped = { root:process.cwd(), global:'normal' as const, rules:[{mode:'read-only' as const,path:'cuts/one.mp4'}], protectedPaths: ['cuts/one.mp4'], shell: false };
  assert(fileExecutionBlock(scoped, 'export_video_clip', args));
  assert(!fileExecutionBlock(scoped, 'export_video_clip', { path: 'cuts/two.mp4' }));
});

test('a protected path preserves desktop access and read-only tools on a mixed MCP connection', () => {
  const policy: FilePolicy = {root:process.cwd(),global:'normal',rules:[{mode:'read-only',path:'data/old.csv'}],
    protectedPaths:['data/old.csv'],shell:false};
  assert.equal(fileToolBlocked(policy,'computer_action'),false);
  assert.equal(fileToolBlocked(policy,'mcp_calendar_list','read-only'),false);
  assert.equal(fileToolBlocked(policy,'mcp_calendar_write','sequential'),true);
  assert.equal(fileToolBlocked('read-only','computer_action'),true);
  assert.ok(fileExecutionBlock(policy,'write_file',{path:'data/old.csv'}));
  assert.ok(!fileExecutionBlock(policy,'write_file',{path:'data/new.csv'}));
});
