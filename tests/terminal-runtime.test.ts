import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { launchShell } from '../apps/agent/shell-launcher.ts';
import { ShellLog, shellOutputPageSize } from '../apps/agent/shell-log.ts';
import { ShellProcesses } from '../apps/agent/shell-processes.ts';
import { shellOutputSummary } from '../apps/agent/shell-output.ts';

test('spill ring preserves head, first error and tail and reports exactly which interval aged out', () => {
  const log = new ShellLog(2);
  try {
    const text = 'start\n' + 'a'.repeat(33999) + '\nERROR first diagnostic\n' + 'b'.repeat(shellOutputPageSize * 20) + 'END';
    log.append(text.slice(0, 34008));
    log.append(text.slice(34008));
    const head = log.read();
    assert.equal(head.output_start, 0);
    assert.ok(head.output.startsWith('start'));
    assert.equal(head.truncated, false);
    assert.ok(head.tail?.endsWith('END'));
    assert.match(head.first_error!, /ERROR first diagnostic/);
    assert.ok(head.missing_range && head.missing_range[0] === head.cursor);
    const next = log.read(head.cursor);
    assert.equal(next.truncated, true);
    assert.equal(next.output_start, head.missing_range[1]);
    assert.equal(next.output, text.slice(next.output_start, next.cursor));
    const summary = JSON.parse(shellOutputSummary('process_read', {status:'failed', ...head}, 1600)!);
    assert.match(summary.first_error, /ERROR first diagnostic/);
    assert.match(summary.tail, /END$/);
    assert.deepEqual(summary.missing_range, head.missing_range);
  } finally { log.close(); }
});

test('real PTY under host policy, private takeover, ordered input and handback', {timeout: 30000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-test-tty-'));
  const root = join(dir, 'project');
  await mkdir(root);
  const executor = new IsolatedExecutor(join(dir, 'runtime'));
  const manager = new ShellProcesses((ctx, request, signal) =>
    launchShell(executor, { ...request, root: ctx.root }, signal));
  const scope = { owner: 'a', run: 'r', session: 's', project: 'p', root };
  t.after(async () => { await manager.close(); await executor.close(); await rm(dir,{recursive:true,force:true}); });
  const command = process.platform === 'win32'
    ? 'if ([Console]::IsInputRedirected) {exit 8}; echo READY; $x=[Console]::ReadLine(); echo "hidden-$x"; $y=[Console]::ReadLine(); echo "public-$y"'
    : 'test -t 0 && test -t 1 && test -t 2 || exit 8; echo READY; read -r x; echo "hidden-$x"; read -r y; echo "public-$y"';
  const started = await manager.start(scope, { command, tty: true, yield_time_ms: 4000 });
  assert.equal(started.status, 'running', JSON.stringify(started));
  const ref = { process_id: started.process_id };
  assert.equal(started.tty, true);
  let id = '';
  const events: string[] = [];
  const pending = manager.takeover(scope, ref.process_id, new AbortController().signal, {
    authorize: async () => {}, emit: (type, event) => {
      events.push(type);
      if (type === 'terminal.requested') id = String(event.id);
    },
  });
  for (let i = 0; !id && i < 50; ++i) await delay(20);
  assert(id);
  await assert.rejects(manager.terminal('other', scope.run, {id, input:'bad'}), /已结束/);
  await assert.rejects(manager.write(scope, {...ref, input:'bad'}), /接管/);
  await manager.terminal(scope.owner, scope.run, {id, input: 'dummy-private\r'});
  let text = '';
  for (let i = 0; i < 80 && !text.includes('hidden-dummy-private'); ++i) {
    const page = await manager.terminal(scope.owner, scope.run, {id});
    text = page.output ?? '';
    await delay(30);
  }
  assert.match(text, /hidden-dummy-private/);
  await manager.terminal(scope.owner, scope.run, {id, finish:true});
  const resumed = await pending;
  assert.deepEqual(events, ['terminal.requested','terminal.resumed']);
  assert.doesNotMatch(JSON.stringify(resumed), /dummy-private/);
  await manager.write(scope, {...ref,input:'resume\r'});
  for (let i=0; i<100 && manager.list(scope).processes[0].status==='running';i++) await delay(20);
  const replay = await manager.read(scope, {...ref,cursor:0});
  assert.equal(replay.exit_code, 0, JSON.stringify(replay));
  assert.doesNotMatch(replay.output, /dummy-private/);
  assert.match(replay.output, /public-resume/);
});

test('only a newly started and healthy loopback service may stay alive across Goal acceptance', {timeout:30000}, async t => {
  const { spawn } = await import('node:child_process');
  const manager = new ShellProcesses(async (_, req) => {
    const child = spawn(process.execPath, ['-e', req.command]);
    const done = new Promise<{ code:number|null; signal:NodeJS.Signals|null }>((resolve, reject) => {
      child.once('error',reject);
      child.once('close',(code,signal)=>resolve({code,signal}));
    });
    return { child, scratch:'', done, terminate:()=>child.kill(), close:async()=>{await done;} };
  });
  t.after(() => manager.close());
  const scope = {owner:'a', project:'p', session:'s', run:'r1', goal:'g', root:process.cwd(), fullDisk:true};
  const next = {...scope, run:'r2'};
  const socket = createServer();
  await new Promise<void>(resolve => socket.listen(0,'127.0.0.1',resolve));
  const port = (socket.address() as {port:number}).port;
  const service_url = 'http://127.0.0.1:' + port + '/health';
  const command = "let healthy=false; process.stdin.on('data',()=>{healthy=!healthy});require('http').createServer((_, res)=>res.writeHead(healthy?200:503).end()).listen("+port+",'127.0.0.1',()=>console.log('listening'))";
  const occupied = await manager.start(scope, { command, interactive:true, service_url });
  await new Promise<void>(resolve=>socket.close(()=>resolve()));
  assert.equal(occupied.code, 'SERVICE_PORT_BUSY');
  await assert.rejects(manager.start(scope,{command:"npm test",service_url}), /测试/);
  await assert.rejects(manager.start(scope,{command,service_url:'https://example.org/health'}), /本机/);
  const old = await manager.start({...scope,goal:'old'}, {command:'setInterval(()=>{}, 1000)',background:true});
  const service = await manager.start(scope,{command,interactive:true,service_url});
  assert.equal(service.service?.http_status,503);
  assert.deepEqual((await manager.acceptance(next)).blocked,[service.process_id]);
  await manager.write(scope,{process_id:service.process_id,input:'yes',yield_time_ms:100});
  const testRun = await manager.start(scope,{command:'setInterval(()=>{}, 500)',background:true});
  const result = await manager.acceptance(next);
  assert.deepEqual(result.blocked,[testRun.process_id]);
  assert.equal(result.services[0].service?.http_status,200);
  await manager.stop(scope,testRun);
  assert.deepEqual((await manager.acceptance(next)).blocked,[]);
  await manager.write(scope,{process_id:service.process_id,input:'no',yield_time_ms:100});
  assert.deepEqual((await manager.acceptance(next)).blocked,[service.process_id]);
  await manager.stop(scope,service);
  assert.deepEqual(await manager.acceptance(next),{blocked:[],services:[]});
  const delayed = await manager.start(scope, { service_url,
    command: "let healthy=false;setTimeout(()=>{healthy=true},450);require('http').createServer((_,res)=>res.writeHead(healthy?200:503).end()).listen("+port+",'127.0.0.1',()=>console.log('warming up'))" });
  assert.equal(delayed.status, 'running');
  assert.equal(delayed.service?.ready, true);
  assert.equal(delayed.service?.http_status, 200);
  assert.match(delayed.output, /warming up/);
  await manager.stop(scope, delayed);
  await manager.stop(scope,old);
});
