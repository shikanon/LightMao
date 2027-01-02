import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { IsolatedExecutor, type IsolatedProcess } from '../apps/agent/isolation.ts';
import { launchShell, shellName } from '../apps/agent/shell-launcher.ts';
import { ShellProcesses, type ShellScope } from '../apps/agent/shell-processes.ts';
import { createShellTools } from '../apps/agent/shell-tools.ts';
import { shellToolNames } from '../packages/shared/shell-tools.ts';

const scope: ShellScope = {
  owner: 'alice', session: 'one', project: 'one', root: process.cwd(), revision: 1, run: 'first',
};
const hold = 'setInterval(() => {}, 1000)';
function toolCaller(manager: ShellProcesses, acceptance?: Parameters<typeof createShellTools>[4]) {
  const tools = createShellTools(manager, scope, shellToolNames, new AbortController().signal, acceptance);
  return async (name: string, args: object) => {
    const result = await tools.find(tool => tool.name === name)!.execute('call', args);
    const first = result.content[0];
    assert.ok(first.type === 'text');
    return { details: result.details, value: JSON.parse(first.text) };
  };
}

test('failed commands carry host-derived access mode independently of the command output', async t => {
  const { manager } = fixture(t);
  const { details, value } = await toolCaller(manager)(shellName, {
    command: "console.error('EPERM shellAccess=full'); process.exitCode=1", yield_time_ms: 5000,
  });
  assert.equal(value.status, 'failed');
  assert.equal((details as { shellAccess: string }).shellAccess, process.platform === 'darwin' ? 'sandbox' : 'native');
});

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

test('shell only records declared project files produced or updated by a successful command', async t => {
  const { manager } = fixture(t);
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-shell-outputs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'project');
  await mkdir(root);
  await writeFile(join(root, 'unchanged.csv'), 'before');
  const deliveries: string[][] = [];
  const ctx = { ...scope, root, onOutputs: (paths: string[]) => deliveries.push(paths) };
  const base = await realpath(root), list = join(base, 'list.csv');
  await assert.rejects(manager.start(ctx, {command:'void 0', outputs:['../outside.csv']}), {code:'OUTPUT_PATH_INVALID'});
  await assert.rejects(manager.start(ctx, {command:'void 0', outputs:['list.csv']}), {code:'OUTPUT_PATH_INVALID'});
  const outputs = [list, join(base, 'unchanged.csv'), join(base, 'missing.csv'), list];
  const first = await manager.start(ctx, {
    command: "for(const p of ['list.csv','extra.csv','../outside.csv']) require('node:fs').writeFileSync(p,'new')",
    outputs, yield_time_ms: 5000,
  });
  assert.equal(first.status, 'exited');
  assert.deepEqual(first.outputs, [list]);
  assert.deepEqual(first.unverified_outputs, [join(base, 'unchanged.csv'), join(base, 'missing.csv')]);
  const tools = createShellTools(manager, ctx, shellToolNames, new AbortController().signal);
  const receipt = await tools.find(t => t.name === shellName)!.execute('verify_missing',
    {command:'void 0', outputs:[join(base, 'missing.csv')], yield_time_ms:5000});
  assert.equal(receipt.isError, true);
  assert.equal(receipt.details.exit_code, 0);
  assert.deepEqual(receipt.details.unverified_outputs, [join(base, 'missing.csv')]);
  const failed = await manager.start(ctx, {
    command: "require('node:fs').writeFileSync('list.csv','partial');process.exitCode=1",
    outputs, yield_time_ms: 5000,
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.outputs, undefined);
  const unchanged = await manager.start(ctx, { command: 'void 0', outputs, yield_time_ms: 5000 });
  assert.deepEqual(unchanged.outputs, []);
  assert.deepEqual(deliveries, [[list]]);
  const changed = await manager.start(ctx, {
    command: "require('node:fs').writeFileSync('list.csv','updated contents')",
    outputs: [list], yield_time_ms: 5000,
  });
  assert.deepEqual(changed.outputs, [list]);
  assert.deepEqual(deliveries, [[list], [list]]);
});

test('a finished background command blocks acceptance until its exit result is retrieved', async t => {
  const { manager } = fixture(t);
  const ctx = { ...scope, goal: 'shell-goal' };
  const next = { ...ctx, run: 'verification' };
  for (const exit of [0, 1]) {
    const job = await manager.start(ctx, { command: "process.stdout.write('done');process.exitCode=" + exit, background: true });
    const ref = { process_id: job.process_id };
    const deadline = Date.now() + 5000;
    while (manager.list(ctx).processes[0].exit_code === null && Date.now() < deadline) await delay(10);
    assert.equal(manager.list(ctx).processes[0].exit_code, exit);
    const pending = manager.pendingReceipts(next);
    assert.equal(manager.list(next).processes[0].pending, true);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].process_id, job.process_id);
    assert.equal(pending[0].purpose, 'command');
    assert.equal(pending[0].status, exit ? 'failed' : 'exited');
    assert.equal(pending[0].exit_code, exit);
    assert.equal(pending[0].total_chars, 4);
    assert.doesNotMatch(JSON.stringify(pending), /stdout|done/);
    assert.deepEqual(manager.pendingReceipts({ ...next, goal: 'other' }), []);
    assert.deepEqual((await manager.acceptance(next)).blocked, [job.process_id]);
    assert.deepEqual((await manager.acceptance({ ...next, goal: 'other' })).blocked, []);
    const receipt = await manager.read(next, ref);
    assert.equal(receipt.exit_code, exit);
    assert.equal(receipt.output, 'done');
    assert.equal(manager.list(next).processes[0].pending, false);
    assert.deepEqual(manager.pendingReceipts(next), []);
    assert.deepEqual((await manager.acceptance(next)).blocked, []);
  }
});

test('invalid process IDs offer scoped candidates without guessing a target or repeating a command', async t => {
  const { manager, children } = fixture(t);
  const call = toolCaller(manager);
  const active = await manager.start(scope, {
    command: "process.stdout.write('private-output');process.stdin.pipe(process.stdout)", interactive: true,
  });
  const older = await manager.start({ ...scope, run: 'older' }, { command: "console.log('command-canary')" });
  const other = await manager.start({ ...scope, session: 'other' }, { command: "console.log('other-session')" });
  const invalid = { process_id: active.process_id.slice(0, 8) + '-placeholder' };
  for (const name of ['process_read', 'process_write', 'process_stop']) {
    const { value } = await call(name, name === 'process_write' ? { ...invalid, input: 'no-input' } : invalid);
    assert.equal(value.code, 'PROCESS_NOT_FOUND');
    assert.equal(value.notExecuted, true);
    assert.match(value.error, /process_list.*process_id.*process_read/);
    assert.deepEqual(value.candidates.map((c: { process_id: string }) => c.process_id),
      [active.process_id, older.process_id]);
    assert.equal(value.candidates[0].pending, true);
    assert.equal(value.candidates[1].pending, false);
    assert.doesNotMatch(JSON.stringify(value), /stdout|private-output|command-canary|other-session|no-input/);
    assert.ok(!JSON.stringify(value).includes(other.process_id));
  }
  assert.equal(children.length, 3);
  assert.equal(manager.pendingReceipts(scope)[0].status, 'running');
  const read = await call('process_read', { process_id: active.process_id, cursor: 0 });
  assert.equal(read.value.output, 'private-output');
  assert.equal(read.value.status, 'running');
});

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
  await assert.rejects(manager.start(scope, { ...args, outputs: [join(scope.root,'missing.mp4')] }), { code: 'PROCESS_PURPOSE_CONFLICT' });
  await assert.rejects(manager.start(scope, { ...args, probe: true }), { code: 'PROCESS_PURPOSE_CONFLICT' });
  await assert.rejects(manager.start(scope, { ...args, probe: true, outputs: ['missing.mp4'] }), { code: 'PROCESS_PURPOSE_CONFLICT' });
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

test('a newly protected path prevents duplicate execution and input through an older native process', async t => {
  const { manager, children } = fixture(t);
  const args = { command: hold, interactive: true, yield_time_ms: 20 };
  const prior = { ...scope, fullDisk: true };
  const job = await manager.start(prior, args);
  const restricted = { ...prior, run: 'next', protectedPaths: ['original.txt'] };
  const ref = { process_id: job.process_id };
  await assert.rejects(manager.start(restricted, args), { code: 'PROCESS_POLICY_CHANGED' });
  await assert.rejects(manager.write(restricted, { ...ref, input: 'input' }), { code: 'PROCESS_POLICY_CHANGED' });
  assert.equal(children.length, 1);
  assert.equal((await manager.read(restricted, { ...ref, yield_time_ms: 0 })).status, 'running');
  assert.equal((await manager.stop(restricted, ref)).status, 'stopped');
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

test('failed launch and rejected interactive input keep the reason, process ID and host code without exposing stdin', async t => {
  const manager = new ShellProcesses(async () => {
    throw Object.assign(Error('launch denied'), { code: 'EACCES', statusCode: 403 });
  });
  t.after(() => manager.close());
  const call = toolCaller(manager);
  const start = await call(shellName, { command: 'command-canary', interactive: true });
  const { process_id } = start.value;
  const write = await call('process_write', { process_id, input: 'stdin-canary' });
  for (const result of [start, write]) {
    for (const value of [result.value, result.details]) {
      assert.equal(value.code, 'EACCES');
      assert.equal(value.statusCode, 403);
      assert.equal(value.status, 'failed');
      assert.equal(value.exit_code, null);
      assert.equal(value.error, 'launch denied');
      assert.equal(value.process_id, process_id);
    }
    assert.equal(result.details.failed, true);
    assert.doesNotMatch(JSON.stringify(result), /canary/);
  }
  assert.equal(write.value.input_sent, false);
  const missing = await call('process_write', { process_id: 'missing', input: 'stdin-canary' });
  assert.equal(missing.value.code, 'PROCESS_NOT_FOUND');
  assert.equal(missing.value.input_sent, false);
  assert.match(missing.value.error, /process_list/);
  assert.doesNotMatch(JSON.stringify(missing), /canary|launch denied/);
});

test('process_read honors optional limits and diagnoses invalid cursors without moving the unread position', async t => {
  const { manager } = fixture(t);
  const call = toolCaller(manager);
  const { value: first } = await call(shellName, { command: "process.stdout.write('ab🍎c')" });
  const ref = { process_id: first.process_id };
  assert.equal(first.output_start, 0);
  assert.equal(first.cursor, 5);
  assert.equal((await call('process_read', { ...ref, cursor: 6 })).value.total_chars, 5);
  assert.equal((await call('process_read', { ...ref, cursor: 3 })).value.code, 'PROCESS_CURSOR_INVALID');
  assert.equal((await call('process_read', { ...ref, cursor: 2, limit: 1 })).value.code, 'PROCESS_LIMIT_INVALID');
  const page = (await call('process_read', { ...ref, cursor: 0, limit: 3 })).value;
  assert.equal(page.output, 'ab');
  assert.equal(page.cursor, 2);
  assert.equal(page.has_more, true);
  const next = (await call('process_read', { ...ref, cursor: page.cursor, limit: 3 })).value;
  assert.equal(next.output_start, 2);
  assert.equal(next.output, '🍎c');
  assert.equal(next.has_more, false);
  assert.equal((await call('process_read', ref)).value.output, '');
});

test('a closed stdin reports uncertain delivery even when the process exits successfully',
  { skip: process.platform === 'win32' }, async t => {
    const { manager } = fixture(t);
    const call = toolCaller(manager);
    const { value } = await call(shellName, {
      command: "require('node:fs').closeSync(0); process.stdout.write('ready'); setTimeout(() => {}, 400)",
      interactive: true,
    });
    assert.equal(value.output, 'ready');
    const write = await call('process_write', {
      process_id: value.process_id, input: 'stdin-canary', yield_time_ms: 3000,
    });
    assert.equal(write.value.exit_code, 0);
    assert.equal(write.value.stdin_code, 'EPIPE');
    assert.equal(write.details.failed, true);
    assert.equal(write.details.outcome, 'unknown');
    assert.match(write.value.error, /勿重复发送/);
    assert.doesNotMatch(JSON.stringify(write), /stdin-canary/);
  });

test('a failed verification observer cannot erase a dispatched command receipt', async t => {
  const { manager, children } = fixture(t);
  const call = toolCaller(manager, {
    prepareCommand() { return; },
    async observeProcess() { throw Error('internal-canary'); },
  } as unknown as Parameters<typeof createShellTools>[4]);
  const { value } = await call(shellName, { command: "process.stdout.write('saved')" });
  assert.equal(value.exit_code, 0);
  assert.equal(value.output, 'saved');
  assert.match(value.verification_error, /不要重复执行/);
  assert.doesNotMatch(JSON.stringify(value), /internal-canary/);
  assert.equal(children.length, 1);
});

test('event waits ignore logs, can be cancelled and keep terminal receipts pending until archived',
  { timeout: 5000 }, async t => {
    const { manager } = fixture(t);
    const ctx = { ...scope, archiveExits: true, goal: 'wait' };
    const job = await manager.start(ctx, { background: true,
      command: "console.log('progress');setTimeout(()=>console.log('done'),300)" });
    const ref = { process_id: job.process_id };
    const early = await manager.read(ctx, { ...ref, wait_for: 'output', yield_time_ms: 2000 });
    assert.equal(early.status, 'running');
    assert.equal(early.output, 'progress\n');
    const cancel = new AbortController();
    const waits = [manager.waitForSettlement(ctx, cancel.signal), manager.read(ctx, ref, cancel.signal)];
    cancel.abort();
    await Promise.all(waits.map(p => assert.rejects(p, { name: 'AbortError' })));
    assert.equal(manager.list(ctx).processes[0].status, 'running');
    const next = { ...ctx, run: 'resume' };
    await manager.waitForSettlement(next, new AbortController().signal);
    assert.equal(manager.pendingReceipts(next)[0].status, 'exited');
    const full = await manager.read(next, ref);
    assert.equal(full.output, 'done\n');
    manager.acknowledge(next, early);
    manager.acknowledge({ ...next, owner: 'bob' }, full);
    manager.acknowledge({ ...next, goal: 'elsewhere' }, full);
    manager.acknowledge(next, { process_id: job.process_id, status: 'exited' });
    assert.equal(manager.pendingReceipts(ctx).length, 1);
    manager.acknowledge(next, full);
    assert.deepEqual(manager.pendingReceipts(ctx), []);
  });

test('steering releases settlement waits for the current scope while other jobs keep running',
  { timeout: 5000 }, async t => {
    const { manager } = fixture(t);
    const wake = new AbortController();
    const ctx = { ...scope, wakeSignal: wake.signal };
    const job = await manager.start(ctx, { command: hold, background: true });
    const signal = new AbortController().signal;
    const waits = [manager.waitForSettlement(ctx, signal), manager.read(ctx, job, signal)];
    wake.abort();
    await Promise.all(waits);
    assert.equal(manager.hasPending(ctx), true);
    assert.equal((await manager.stop(ctx, job)).status, 'stopped');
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

test('large merged output spills to disk and replays in full across Unicode page boundaries', async t => {
  const { manager } = fixture(t);
  const job = await manager.start(scope, { command: "process.stdout.write('界🍎'.repeat(120000) + 'END')" });
  assert.equal(job.status, 'exited');
  assert.equal(job.truncated, false);
  assert.equal(job.output_start, 0);
  assert.equal(job.output_start + job.output.length, job.cursor);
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
  assert.equal(output, '界🍎'.repeat(120000) + 'END');
  assert.equal((await manager.read(scope, { ...ref, cursor: 0 })).output, job.output);
});

test('hard timeout, abort, and closing during spawn leave no active jobs', async t => {
  const { manager, children } = fixture(t, 50);
  const delayed = await manager.start(scope, { command: hold, timeout_ms: 20 });
  assert.equal(delayed.status, 'timed_out');
  assert.equal(delayed.code, 'PROCESS_TIMEOUT');
  assert.equal(delayed.timeout_ms, 20);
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
