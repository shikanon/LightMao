import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { IsolatedExecutor, type IsolatedProcess } from '../apps/agent/isolation.ts';
import { launchShell } from '../apps/agent/shell-launcher.ts';
import { ShellProcesses, type ShellScope } from '../apps/agent/shell-processes.ts';

const scope: ShellScope = {
  owner: 'alice', session: 'one', project: 'one', root: process.cwd(), revision: 1, run: 'first',
};
const hold = 'setInterval(() => {}, 1000)';
function fixture(t: TestContext, waitForLaunch = 0) {
  const children: number[] = [];
  const manager = new ShellProcesses(async (context, { command }) => {
    if (waitForLaunch) await delay(waitForLaunch);
    const child = spawn(process.execPath, ['-e', command], { cwd: context.root, stdio: 'pipe' });
    children.push(child.pid!);
    const done: IsolatedProcess['done'] = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    return { child, done, scratch: '', terminate: () => child.kill(), close: async () => { await done; } };
  });
  t.after(() => manager.close());
  return { manager, children };
}

test('foreground shell reports real nonzero status, drains both streams and coalesces previews', async t => {
  const { manager } = fixture(t);
  const previews: string[] = [];
  const result = await manager.start(scope, {
    command: "console.log('ok');console.error('problem');process.exitCode = 42",
  }, undefined, text => previews.push(text));
  assert.equal(result.status, 'failed');
  assert.equal(result.exit_code, 42);
  assert.match(result.output, /ok/);
  assert.match(result.output, /problem/);
  assert.ok(previews.length && previews.every(p => p.length <= 2048));
  const ref = { process_id: result.process_id };
  assert.equal((await manager.read(scope, ref)).output, '');
  assert.equal((await manager.read(scope, { ...ref, cursor: 0 })).output, result.output);
  await assert.rejects(manager.read(scope, { ...ref, cursor: 10000 }), /游标/);
  await assert.rejects(manager.write(scope, { ...ref, input: 'no' }), /interactive/);
});

test('foreground yield keeps the job live, coalesces concurrent duplicates and allows subsequent runs', async t => {
  const { manager, children } = fixture(t);
  const args = { command: hold, yield_time_ms: 10 };
  const [first, repeat] = await Promise.all([manager.start(scope, args), manager.start(scope, args)]);
  assert.equal(first.status, 'running');
  assert.equal(first.process_id, repeat.process_id);
  assert.equal(first.reused, false);
  assert.equal(repeat.reused, true);
  assert.equal(children.length, 1);
  const next = { ...scope, run: 'next' };
  assert.equal((await manager.start(next, { ...args, cwd: './', background: true })).reused, true);
  await manager.stopRun(next);
  assert.equal(manager.list(next).processes[0].status, 'running');
  assert.equal((await manager.stop(next, first)).status, 'stopped');
  const again = await manager.start(next, args);
  assert.notEqual(again.process_id, first.process_id);
  await manager.stopRun(next);
  assert.equal((await manager.read(scope, again)).status, 'stopped');
  assert.equal(children.length, 2);
});

test('STDIN works across turns and EOF is explicit; process handles are strictly scoped', async t => {
  const { manager } = fixture(t);
  const job = await manager.start(scope, {
    command: "process.stdout.write('ready');process.stdin.pipe(process.stdout)", interactive: true,
  });
  assert.equal(job.output, 'ready');
  const ref = { process_id: job.process_id };
  for (const changes of [{ owner: 'bob' }, { session: 'two' }, { project: 'two' }, { root: '/' }, { revision: 2 }]) {
    const other = { ...scope, ...changes };
    assert.deepEqual(manager.list(other).processes, []);
    await assert.rejects(manager.read(other, ref), /process_list/);
    await assert.rejects(manager.stop(other, ref), /process_list/);
    await assert.rejects(manager.write(other, { ...ref, input: 'no' }), /process_list/);
  }
  const next = { ...scope, run: 'next' };
  await assert.rejects(manager.write(next, { ...ref, input: '界'.repeat(30000) }), /KiB/);
  const reply = await manager.write(next, { ...ref, input: '文字\n' });
  assert.equal(reply.output, '文字\n');
  assert.equal(reply.status, 'running');
  const final = await manager.write(next, { ...ref, input: '', eof: true, yield_time_ms: 3000 });
  assert.equal(final.status, 'exited');
  assert.equal(final.exit_code, 0);
  assert.equal(final.output, '');
  assert.doesNotMatch(JSON.stringify(manager.list(next)), /文字/);
});

test('background input waits for process startup and failure before launch settles without a retry', async t => {
  const { manager } = fixture(t, 50);
  const job = await manager.start(scope, {
    command: 'process.stdin.pipe(process.stdout)', interactive: true, background: true,
  });
  const ref = { process_id: job.process_id };
  const echoed = await manager.write(scope, { ...ref, input: '早到的输入', eof: true, yield_time_ms: 3000 });
  assert.equal(echoed.output, '早到的输入');
  assert.equal((await manager.read(scope, ref)).status, 'exited');
  const unavailable = new ShellProcesses(async () => { throw Error('launcher unavailable'); });
  t.after(() => unavailable.close());
  const failed = await unavailable.start(scope, { command: 'x' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exit_code, null);
  assert.equal(failed.error, 'launcher unavailable');
  assert.equal(unavailable.list(scope).processes.length, 1);
});

test('aborting a poll drops the waiter while aborting the launching scope stops the process', async t => {
  const { manager } = fixture(t);
  const launch = new AbortController();
  const job = await manager.start(scope, { command: hold, yield_time_ms: 20 }, launch.signal);
  const read = new AbortController();
  const ref = { process_id: job.process_id, yield_time_ms: 3000 };
  const pending = manager.read(scope, ref, read.signal);
  read.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(manager.list(scope).processes[0].status, 'running');
  launch.abort();
  assert.equal((await manager.read(scope, ref)).status, 'stopped');
  await assert.rejects(manager.start(scope, { command: hold }, launch.signal), { name: 'AbortError' });
});

test('large merged output is bounded, paged, Unicode-safe and explicitly signals lost history', async t => {
  const { manager } = fixture(t);
  const job = await manager.start(scope, { command: "process.stdout.write('界🍎'.repeat(120000) + 'END')" });
  assert.equal(job.status, 'exited');
  assert.equal(job.truncated, true);
  assert.equal(job.has_more, true);
  const ref = { process_id: job.process_id };
  let page: Awaited<ReturnType<ShellProcesses['read']>> = job;
  let output = job.output;
  while (page.has_more) {
    const next = await manager.read(scope, ref);
    assert.ok(next.cursor > page.cursor);
    assert.ok(next.output.length <= 16384);
    assert.doesNotMatch(next.output, /[\ud800-\udfff]/u);
    output += next.output;
    page = next;
  }
  assert.doesNotMatch(job.output, /[\ud800-\udfff]/u);
  assert.ok(output.length <= 262144 && output.length >= 220000);
  assert.ok(('界🍎'.repeat(120000) + 'END').endsWith(output));
  assert.equal((await manager.read(scope, { ...ref, cursor: 0 })).output, job.output);
});

test('hard timeout, abort, and closing during spawn leave no active jobs', async t => {
  const { manager, children } = fixture(t, 50);
  const delayed = await manager.start(scope, { command: hold, timeout_ms: 20 });
  assert.equal(delayed.status, 'timed_out');
  const controller = new AbortController();
  const job = await manager.start(scope, { command: hold, background: true }, controller.signal);
  assert.equal(job.status, 'starting');
  controller.abort();
  assert.equal((await manager.read(scope, { process_id: job.process_id, yield_time_ms: 3000 })).status, 'stopped');
  const pending = manager.start(scope, { command: hold });
  await delay(5);
  await manager.close();
  assert.equal((await pending).status, 'stopped');
  assert.deepEqual(manager.list(scope).processes, []);
  assert.equal(children.length, 3);
  for (const pid of children) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  await assert.rejects(manager.start(scope, { command: hold }), /关闭/);
});

test('closing a session or revoking one project keeps unrelated jobs running', async t => {
  const { manager } = fixture(t);
  const other = { ...scope, session: 'two' };
  const bob = { ...scope, owner: 'bob' };
  for (const ctx of [scope, other, bob]) await manager.start(ctx, { command: hold, yield_time_ms: 10 });
  await manager.stopSession(scope.owner, scope.session);
  assert.equal(manager.list(scope).processes.length, 0);
  assert.equal(manager.list(other).processes[0].status, 'running');
  await manager.stopProject(scope.owner, scope.project);
  assert.equal(manager.list(other).processes.length, 0);
  assert.equal(manager.list(bob).processes[0].status, 'running');
});

test('native shell supports project cwd, background stdin, cross-turn polling and cancellation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-process-'));
  const root = join(dir, 'project');
  await mkdir(join(root, 'sub folder'), { recursive: true });
  const executor = new IsolatedExecutor(join(dir, 'runtime'));
  const manager = new ShellProcesses((ctx, request, signal) =>
    launchShell(executor, { ...request, root: ctx.root }, signal));
  const ctx = { ...scope, root };
  t.after(async () => {
    await manager.close();
    await executor.close();
    await rm(dir, { recursive: true, force: true });
  });
  const windows = process.platform === 'win32';
  const cmd = windows ? '(Get-Location).Path' : 'pwd | cat';
  const result = await manager.start(ctx, { command: cmd, cwd: 'sub folder' });
  assert.equal(result.status, 'exited', JSON.stringify(result));
  assert.match(result.output.trim(), /sub folder$/);

  const command = windows
    ? '$text = [Console]::ReadLine(); [Console]::WriteLine($text); Start-Sleep 30'
    : 'read -r text; printf "%s\\n" "$text"; sleep 30';
  const started = await manager.start(ctx, { command, interactive: true, background: true });
  const ref = { process_id: started.process_id };
  const next = { ...ctx, run: 'next' };
  const live = await manager.write(next, { ...ref, input: 'hello\n', yield_time_ms: 5000 });
  assert.equal(live.status, 'running', JSON.stringify(live));
  assert.equal(live.output.trim(), 'hello');
  const reread = await manager.read(next, { ...ref, cursor: 0 });
  assert.equal(reread.output.trim(), 'hello');
  assert.equal((await manager.stop(next, ref)).status, 'stopped');
  assert.equal(manager.list(next).processes[0].status, 'stopped');
});
