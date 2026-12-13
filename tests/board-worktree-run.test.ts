import assert from 'node:assert/strict';
import { lstat, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { workspaceGit } from '../apps/agent/worktree-git.ts';
import type { Run, SessionView, Project } from '../packages/shared/types.ts';
import { fixture } from './helpers/task-board.ts';

test(
  'board and subsequent manual runs stay in the session checkout after lane removal and restart',
  { skip: process.platform !== 'darwin', timeout: 45_000 },
  async (t) => {
    const args = { path: 'lane.txt', content: 'private lane output' };
    const { api, headers, project, projectId, sessionId, call, good, until, restart } =
      await fixture(t, {
        name: 'write_file',
        args,
      });
    const writer = await api.app.inject({
      method: 'PATCH',
      url: '/api/plugins/writer',
      headers,
      payload: { installed: true, enabled: true },
    });
    assert.equal(writer.statusCode, 200, writer.body);
    const git = (...args: string[]) => workspaceGit(project.root, args);
    await git('init', '-q', '--template=', '-b', 'main');
    await git('add', '.');
    await git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '--allow-empty',
      '-qm',
      'fixture',
    );
    const lanes = '/local/board/lanes';
    const payload = {
      projectId,
      name: 'Isolated',
      worktree: true,
      tasks: [
        { prompt: 'BOARD_ISOLATED 请创建 lane.txt，内容 private lane output', workMode: 'act' },
      ],
    };
    assert.equal((await call(lanes, { ...payload, sessionId })).statusCode, 400);
    const lane = (await good(lanes, payload)).lanes[0];
    assert(lane.worktree);
    const { path, branch } = lane.worktree;
    assert.notEqual(path, project.root);
    assert.equal((await workspaceGit(path, ['branch', '--show-current'])).trim(), branch);
    const output = join(path, args.path);
    async function checkOutput() {
      await assert.rejects(lstat(join(project.root, args.path)), { code: 'ENOENT' });
      assert.equal(await readFile(output, 'utf8'), args.content);
    }
    const done = await until((b) => b.stats.completed === 1 || b.stats.blocked > 0);
    assert.equal(done.stats.completed, 1, JSON.stringify(done));
    await checkOutput();
    await good(lanes + '/' + lane.id, undefined, 'DELETE');
    await restart();
    await checkOutput();
    const view = await good<SessionView>('/local/sessions/' + lane.sessionId);
    assert.deepEqual(view.worktree, lane.worktree);
    const projectUrl = '/local/projects/' + projectId;
    const query = '?path=lane.txt&sessionId=' + lane.sessionId;
    const file = await good<{ text: string }>(projectUrl + '/file' + query);
    assert.match(file.text, /private lane output/);
    const artifact = await good<{ id: string }>(projectUrl + '/artifacts', {
      path: args.path,
      sessionId: lane.sessionId,
    });
    assert.equal((await call('/local/artifacts/' + artifact.id + '/content')).body, args.content);
    assert.doesNotMatch((await call(projectUrl + '/files')).body, /lane.txt/);
    assert.match((await call(projectUrl + '/files?sessionId=' + lane.sessionId)).body, /lane.txt/);
    const other = await good<Project>('/local/projects', { name: 'Another project' });
    assert.equal((await call('/local/projects/' + other.id + '/file' + query)).statusCode, 403);
    await rm(output);
    const url = '/local/sessions/' + lane.sessionId + '/runs';
    let run = await good<Run>(url, {
      mode: 'ark',
      workMode: 'act',
      prompt: 'BOARD_CONTINUE 请重新创建 lane.txt，内容 private lane output',
    });
    const deadline = Date.now() + 12_000;
    while (run.status === 'running' && Date.now() < deadline) {
      await delay(35);
      run = await good<Run>('/local/runs/' + run.id);
    }
    assert.equal(run.status, 'completed', JSON.stringify(run));
    await checkOutput();
  },
);
