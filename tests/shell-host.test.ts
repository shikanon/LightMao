import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { Project, Run, RunEvent, ToolDetail } from '../packages/shared/types.ts';

type RequestBody = {
  messages: { role: string; content: string; tool_calls?: { function: { name: string; arguments: string } }[] }[];
  tools: { function: { name: string } }[];
};
type Call = { name: string; args: Record<string, unknown> };
type Reply = (body: RequestBody) => Call | string | void | Promise<Call | string | void>;
const quietSeconds = process.env.LIGHTMAO_SHELL_SOAK === '1' ? 300 : 10.25;
const names = (body: RequestBody) => body.tools.map(t => t.function.name);
function receipt(body: RequestBody, name: string) {
  const text = body.messages.findLast(m => m.role === 'tool')?.content ?? '';
  assert.ok(text.includes('[工具完成] ' + name), text);
  return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
}

// Only the model is scripted. Every action goes through the API's actual tool
// declarations, Pi dispatch, native runner and the next provider request.
async function host(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-shell-host-'));
  const errors: unknown[] = [];
  let replies: Reply[] = [];
  let sequence = 0;
  const upstream = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as RequestBody;
      const reply = replies.shift();
      assert.ok(reply, 'unexpected provider request');
      const answer = await reply(body);
      const call = typeof answer === 'string' ? undefined : answer;
      const id = 'shell-fixture-' + ++sequence;
      const delta = call ? {
        role: 'assistant',
        tool_calls: [{
          index: 0, id, type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        }],
      } : { role: 'assistant', content: typeof answer === 'string' ? answer : '已核对。' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const end of [false, true]) {
        res.write('data: ' + JSON.stringify({
          id, model: 'fixture', object: 'chat.completion.chunk', created: 1,
          choices: [{ index: 0, delta: end ? {} : delta,
            finish_reason: end ? (call ? 'tool_calls' : 'stop') : null }],
        }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error);
      res.writeHead(400).end('invalid fixture request');
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  assert(address && typeof address === 'object');
  const api = await createApi({
    dataDir: join(dir, 'api'), demo: true, arkKey: 'local-shell-fixture',
    arkBase: 'http://127.0.0.1:' + address.port + '/api/v3',
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir: join(dir, 'agent'), apiUrl: api.app.listeningOrigin });
  t.after(async () => {
    await local.app.close();
    await api.app.close();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  const headers = { authorization: 'Bearer ' + login.token };
  const project = (await local.app.inject({ url: '/local/bootstrap', headers }))
    .json<{ projects: Project[] }>().projects[0];
  const session = (await local.app.inject({
    method: 'POST', url: '/local/sessions', headers, payload: { projectId: project.id },
  })).json();
  async function execute(expected: Run['status'], prompt: string, ...responses: Reply[]) {
    replies = responses;
    const response = await local.app.inject({
      method: 'POST', url: '/local/sessions/' + session.id + '/runs', headers,
      payload: { prompt, mode: 'ark', workMode: 'act', expertTeamChoice: 'none' },
    });
    assert.equal(response.statusCode, 200, response.body);
    const id = response.json<Run>().id;
    const deadline = Date.now() + 20_000 + 1000 * quietSeconds;
    while (Date.now() < deadline) {
      if (errors.length) throw errors[0];
      const current = local.store.get<Run>('run', id, login.user.id);
      if (current?.endedAt) {
        assert.equal(current.status, expected, current.error);
        assert.equal(replies.length, 0);
        return current;
      }
      await delay(25);
    }
    assert.fail('shell run timed out');
  }
  const run = execute.bind(null, 'completed');
  const failed = execute.bind(null, 'failed');
  return { run, failed, interrupted:execute.bind(null,'interrupted'), cancelled: execute.bind(null, 'cancelled'),
    project, dir, login, headers, local, api, session };
}

test('a foreground command crossing the old ten-second yield streams UI progress without another model turn',
  { skip: process.platform !== 'darwin', timeout: 30_000 + 1000 * quietSeconds }, async t => {
    const { run, local, login } = await host(t);
    const result = await run('运行一个有进度的长任务并等它完成。',
      () => ({ name: 'bash', args: { command: 'echo started; sleep ' + quietSeconds + '; echo finished' } }),
      body => {
        const job = receipt(body, 'bash');
        assert.equal(job.status, 'exited');
        assert.equal(job.exit_code, 0);
        assert.equal(job.output, 'started\nfinished\n');
      });
    const events = local.store.list<RunEvent>('event', login.user.id).filter(e => e.runId === result.id);
    assert.ok(events.some(e => e.type === 'process.output' && e.data.text === 'started\n'));
    assert.equal(events.filter(e => e.type === 'tool.started').length, 1);
    assert.equal(events.filter(e => e.type === 'tool.finished').length, 1);
  });

test('parallel work and one process_read wait through intermediate stdout until the command exits',
  { skip: process.platform !== 'darwin', timeout: 30_000 }, async t => {
    const { run, local, login } = await host(t);
    let process_id = '';
    const result = await run('在并行执行独立检查后读取后台进程最终结果。',
      () => ({ name: 'bash', args: { background: true,
        command: 'echo first; sleep 1; echo second; sleep 1; echo last' } }),
      body => {
        const job = receipt(body, 'bash');
        assert.ok(['starting', 'running'].includes(job.status));
        process_id = job.process_id;
        return { name: 'bash', args: { command: 'echo independent' } };
      },
      body => {
        assert.equal(receipt(body, 'bash').output, 'independent\n');
        return { name: 'process_read', args: { process_id, yield_time_ms: 10 } };
      },
      body => {
        const result = receipt(body, 'process_read');
        assert.equal(result.status, 'exited');
        assert.equal(result.process_id, process_id);
        assert.match(result.output, /second\nlast/);
      });
    const events = local.store.list<RunEvent>('event', login.user.id).filter(e => e.runId === result.id);
    const reads = events.filter(e => e.type === 'tool.started' && e.data.name === 'process_read');
    assert.equal(reads.length, 1);
    assert.ok(events.some(e => e.type === 'process.output' && e.data.toolCallId === reads[0].data.toolCallId));
    assert.ok(!events.some(e => e.data.origin === 'host.process_receipt'));
  });

test('a user stop during a quiet command terminates the process without requesting another model turn',
  { skip: process.platform !== 'darwin', timeout: 30_000 }, async t => {
    const { cancelled, local, login, headers } = await host(t);
    const execution = cancelled('运行一个可停止的前台任务。',
      () => ({ name: 'bash', args: { command: 'echo $$; sleep 60' } }));
    const deadline = Date.now() + 5000;
    const started = () => local.store.list<RunEvent>('event', login.user.id).find(e => e.type === 'process.output');
    while (!started() && Date.now() < deadline) await delay(25);
    const first = started();
    assert.ok(first);
    const pid = Number(first.data.text);
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    process.kill(pid, 0);
    const response = await local.app.inject({ method: 'POST', url: '/local/runs/' + first.runId + '/stop',
      headers, payload: {} });
    assert.equal(response.statusCode, 200, response.body);
    await execution;
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });

test('steering interrupts a foreground wait without killing or replaying the running command',
  { skip: process.platform !== 'darwin', timeout: 30_000 }, async t => {
    const { run, local, login, session, headers } = await host(t);
    let process_id = '';
    const execution = run('执行长任务，等待结果。',
      () => ({ name: 'bash', args: { command: 'echo start; sleep 4; echo completed' } }),
      body => {
        const job = receipt(body, 'bash');
        assert.equal(job.status, 'running');
        assert.ok(body.messages.some(m => m.role === 'user' && m.content.includes('KEEP_SAME_JOB')));
        process_id = job.process_id;
        return { name: 'process_read', args: { process_id } };
      },
      body => {
        const result = receipt(body, 'process_read');
        assert.equal(result.process_id, process_id);
        assert.equal(result.status, 'exited');
        assert.equal(result.output, 'completed\n');
      });
    const deadline = Date.now() + 5000;
    const started = () => local.store.list<RunEvent>('event', login.user.id).find(e => e.type === 'process.output');
    while (!started() && Date.now() < deadline) await delay(25);
    const first = started();
    assert.ok(first);
    const response = await local.app.inject({ method: 'POST', url: '/local/runs/' + first.runId + '/steer',
      headers, payload: { requestId: randomUUID(), sessionId: session.id, prompt: 'KEEP_SAME_JOB 继续等待这个进程。' } });
    assert.equal(response.statusCode, 200, response.body);
    await execution;
  });

test('macOS full access delivers both render progress and a live ps result to the next model call',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async t => {
    const { run, project } = await host(t);
    await writeFile(join(project.root, 'render.log'), 'frame 450/900\n');
    await run('读取渲染进度并检查当前 Bash 进程。',
      () => ({ name: 'bash', args: {
        command: 'set -eo pipefail; tail -1 render.log; /bin/ps -p $$ -o pid= | grep -c "$$"',
      } }),
      body => {
        const result = receipt(body, 'bash');
        assert.equal(result.exit_code, 0, result.output);
        assert.equal(result.output.trim(), 'frame 450/900\n1');
      });
  });

test('a relative outputs declaration cannot dispatch the command or silently create a second copy',
  {skip: process.platform !== 'darwin', timeout:30000}, async t => {
    const {run,project} = await host(t);
    const path = join(project.root, 'single.txt');
    const command = 'echo once >> single.txt';
    await run('仅执行一次，写入 single.txt。', () => ({name:'bash',args:{command,outputs:['single.txt']}}),
      async body => {
        assert.match(JSON.stringify(body.messages), /必须使用完整绝对路径/);
        await assert.rejects(readFile(path), {code:'ENOENT'});
        return {name:'bash',args:{command,outputs:[path]}};
      }, body => {
        assert.deepEqual(receipt(body,'bash').outputs,[path]);
        return '文件已写入。';
      });
    assert.equal(await readFile(path,'utf8'),'once\n');
  });

test('absolute output receipts distinguish identical names and fence external preview to a current authorized session',
  { skip:process.platform !== 'darwin', timeout:30000 }, async t => {
    const {run, project, dir, local, api, headers, session} = await host(t);
    const outside = join(dir, 'other-project');
    await mkdir(outside);
    const root = await realpath(outside);
    const localPath = join(project.root, 'result.md');
    const externalPath = join(root, 'result.md');
    const completed = await run('核对两个目录的 result.md 并交付。',
      () => ({ name:'bash', args:{ cwd:outside,
        command:'echo outside > result.md && echo inside > "$LIGHTMAO_PROJECT_ROOT/result.md"',
        outputs:[externalPath, localPath] }}),
      body => {
        assert.deepEqual(receipt(body,'bash').outputs, [externalPath, localPath]);
        return '已生成两份文件。';
      });
    assert.deepEqual(completed.outputPaths, [externalPath, localPath]);
    const post = (url:string,payload:object) => local.app.inject({method:'POST',url,headers,payload});
    const preview = (path:string,sessionId?:string) => post('/local/projects/'+project.id+'/artifacts', {path,sessionId});
    const sibling = (await post('/local/sessions',{projectId:project.id})).json();
    assert.equal((await preview(externalPath)).statusCode,403);
    assert.equal((await preview(externalPath,sibling.id)).statusCode,403);
    assert.equal((await preview(join(root,'unverified.md'),session.id)).statusCode,403);
    for (const [path,expected] of [[externalPath,'outside'],[localPath,'inside']]) {
      const result = await preview(path,session.id);
      assert.equal(result.statusCode,200,result.body);
      const data = await local.app.inject({url:'/local/artifacts/'+result.json().id+'/content',headers});
      assert.equal(data.body.trim(),expected);
    }
    await writeFile(externalPath, 'replaced');
    assert.equal((await preview(externalPath,session.id)).statusCode,409);
    assert.equal((await api.app.inject({method:'PATCH',url:'/api/permissions',headers,
      payload:{mode:'custom',revision:0}})).statusCode,200);
    assert.equal((await preview(externalPath,session.id)).statusCode,403);
  });

test('full permissions share external paths across file tools and the native shell and honor revocation during a run',
  { skip: !['win32', 'darwin'].includes(process.platform), timeout: 45_000 }, async (t) => {
    const { run, failed, project, dir, headers, api } = await host(t);
    const windows = process.platform === 'win32';
    const name = windows ? 'powershell' : 'bash';
    const create = windows
      ? '$folder = New-Item -ItemType Directory -Path 外部; $file = Join-Path $folder.FullName proof.txt; [IO.File]::WriteAllText($file, "verified`n"); Get-Content -LiteralPath $file'
      : 'mkdir 外部 && cd 外部 && echo verified > proof.txt && ls -la && cat proof.txt';
    await run('在指定的项目外目录执行命令并检查文件。',
      () => ({ name, args: { cwd: dir, command: create } }),
      body => {
        const result = receipt(body, name);
        assert.equal(result.exit_code, 0, result.output);
        assert.match(result.output, /verified/);
      });
    assert.equal(await readFile(join(dir, '外部', 'proof.txt'), 'utf8'), 'verified\n');
    const outside = join(dir, '外部');
    const file = join(outside, 'sample.js');
    const toolOutput = (body: RequestBody) => body.messages.findLast(m => m.role === 'tool')?.content ?? '';
    await run('只读检查上面的外部目录，搜索并读出文件中的标记。',
      () => ({ name: 'list_files', args: { path: outside } }),
      body => {
        assert.match(toolOutput(body), /proof/);
        return { name: 'search_project', args: { path: outside, query: 'verified' } };
      },
      body => {
        assert.match(toolOutput(body), /proof/);
        return { name: 'read_file', args: { path: relative(project.root, join(outside, 'proof.txt')) } };
      },
      body => {
        assert.match(toolOutput(body), /\[工具完成\] read_file/);
        assert.match(toolOutput(body), /verified/);
      });
    await run('在指定的外部目录新建 sample.js，然后把数字改成 2。',
      () => ({ name: 'write_file', args: { path: file, createOnly: true, content: 'export default 1;' } }),
      body => {
        assert.match(toolOutput(body), /工具完成.*write_file/);
        return { name: 'edit_file', args: { path: file, oldText: 'default 1', newText: 'default 2' } };
      },
      body => { assert.match(toolOutput(body), /工具完成.*edit_file/); });
    assert.equal(await readFile(file, 'utf8'), 'export default 2;');
    await run('核对上一步的外部文件并删除它。',
      () => ({ name: 'load_capabilities', args: { groups: ['project'] } }),
      () => ({ name, args: { cwd: windows ? outside : '~/' + relative(homedir(), outside),
        command: windows ? '[Console]::Write((Get-Content -LiteralPath sample.js -Raw))' : 'cat sample.js' } }),
      body => {
        assert.equal(receipt(body, name).output, 'export default 2;');
        return { name: 'read_file', args: { path: file } };
      },
      body => {
        assert.match(toolOutput(body), /\[工具完成\] read_file/);
        assert.match(toolOutput(body), /export default 2/);
        return { name: 'delete_file', args: { path: file } };
      },
      body => { assert.match(toolOutput(body), /工具完成.*delete_file/); });
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    await run('将设计方案保存在项目资料目录。',
      () => ({ name: 'write_file', args: { path: '.lightmao/DESIGN.md', createOnly: true, content: '使用网格布局' } }),
      body => { assert.match(toolOutput(body), /工具完成.*write_file/); });
    assert.equal(await readFile(join(project.root, '.lightmao/DESIGN.md'), 'utf8'), '使用网格布局');
    const rejected = await failed('在指定外部目录新建 sample.js。', async () => {
      const changed = await api.app.inject({ method: 'PATCH', url: '/api/permissions', headers,
        payload: { mode: 'custom', revision: 0 } });
      assert.equal(changed.statusCode, 200);
      return { name: 'write_file', args: { path: file, createOnly: true, content: 'blocked' } };
    }, body => { assert.match(toolOutput(body), /\[FILE_AUTH_CHANGED\].*\n.*授权已变化/); }, body => {
      assert.ok(names(body).includes('resolve_operation'));
      assert.match(JSON.stringify(body.messages), /FILE_AUTH_CHANGED/);
    });
    assert.equal(rejected.text,'');
    assert.equal(rejected.delivery?.status,'failed');
    assert.match(rejected.error!, /任务未完成.*write_file/);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  });

test('full access reads the requested installation file without substituting the project file',
  { skip: !['win32', 'darwin'].includes(process.platform), timeout: 30_000 }, async t => {
    const { run, project, dir } = await host(t);
    const app = join(dir, 'LightMao', 'resources', 'app');
    await mkdir(app, { recursive: true });
    const path = join(app, 'package.json');
    await writeFile(path, '{"name":"installed-copy"}');
    await writeFile(join(project.root, 'package.json'), '{"name":"project-copy"}');
    await run('核对指定的安装包和项目各自的 package.json，分别报告包名。',
      () => ({ name: 'read_file', args: { path } }),
      body => {
        const result = body.messages.findLast(m => m.role === 'tool')?.content ?? '';
        assert.match(result, /installed-copy/);
        assert.doesNotMatch(result, /project-copy|只允许项目内/);
        return { name: 'read_file', args: { path: join(project.root, 'package.json') } };
      },
      body => { assert.match(body.messages.findLast(m => m.role === 'tool')?.content ?? '', /project-copy/); });
  });

test('a project-only read sends the path restriction and recovery to the next model request',
  { skip: !['win32', 'darwin'].includes(process.platform), timeout: 30_000 }, async (t) => {
    const { run, project, headers, api, local, login } = await host(t);
    const changed = await api.app.inject({ method: 'PATCH', url: '/api/permissions', headers,
      payload: { mode: 'custom', revision: 0 } });
    assert.equal(changed.statusCode, 200);
    const path = 'D:\\app\\LightMao\\LightMao\\resources\\app\\package.json';
    await writeFile(join(project.root, 'package.json'), '{"name":"project-local-only"}');
    const reply = (body: RequestBody) => body.messages.findLast(m => m.role === 'tool')?.content ?? '';
    const execution = await run('核对已安装程序和项目各自的 package.json，分别报告可读性。',
      () => ({ name: 'read_file', args: { path } }),
      body => {
        const reason = reply(body);
        const invocation = body.messages.findLast(m => m.role === 'assistant' && m.tool_calls)?.tool_calls?.at(-1);
        assert.equal(invocation?.function.name, 'read_file');
        assert.equal(JSON.parse(invocation.function.arguments).path, path);
        assert.match(reason, /\[PROJECT_PATH_FORBIDDEN\]/);
        assert.match(reason, /只允许项目内的相对路径/);
        assert.match(reason, /list_files/);
        assert.match(reason, /全部权限/);
        const ref = /ref=(r_[0-9a-f]+)/.exec(reason)?.[1];
        assert.ok(ref);
        assert.doesNotMatch(reason, /按错误修正参数|操作系统拒绝|请以管理员/);
        return { name:'resolve_operation',args:{status:'diagnosed',evidence:ref,finding:'外部安装文件不在当前可读范围'} };
      },
      body => {
        const ref = /ref=(r_[0-9a-f]+)/.exec(body.messages.findLast(m=>m.role==='tool' && m.content.includes('[PROJECT_PATH_FORBIDDEN]'))?.content??'')?.[1];
        assert.ok(ref);
        return { name: 'read_tool_result', args: { ref, view: 'result' } };
      },
      body => {
        assert.match(reply(body), /read_tool_result/);
        assert.match(reply(body), /只允许项目内的相对路径/);
        return { name: 'list_files', args: { path: '.' } };
      },
      body => {
        assert.match(reply(body), /package\.json/);
        return { name: 'read_file', args: { path: 'package.json' } };
      },
      body => { assert.match(reply(body), /project-local-only/); });
    const failure = local.store.list<ToolDetail>('tool-detail', login.user.id)
      .find(d => d.runId === execution.id && d.isError && d.name === 'read_file');
    assert.ok(failure);
    assert.equal(failure.systemPermission, undefined);
    const raw = local.store.get<{ text: string }>('tool-payload', failure.id, login.user.id);
    const receipt = JSON.parse(raw!.text);
    assert.equal(receipt.arguments.path, path);
    assert.equal(receipt.result.details.code, 'PROJECT_PATH_FORBIDDEN');
    assert.equal(receipt.result.details.statusCode, 403);
    assert.equal(receipt.result.details.fileScope, 'project');
  });

test('Act collects missed terminal receipts once, marks the withheld answer and sends only the revised report',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async (t) => {
    const {run, local, headers, login} = await host(t);
    let pid = '';
    const suffix = '分段正文'.repeat(1550) + '报告末尾';
    const draft = 'FIRST_UNDELIVERED_REPORT' + suffix;
    let firstPage = '';
    const result = await run('执行后台命令，等执行完再汇报。',
      () => ({ name:'bash', args:{command:'printf "ONLY_IN_COMMAND_OUTPUT"', background:true} }),
      async body => {
        pid = receipt(body, 'bash').process_id;
        assert.ok(pid);
        assert.ok(body.messages[0].content.includes(pid));
        await delay(300);
        return { name: 'process_read', args:{process_id:'5ffc7c00-placeholder'} };
      },
      body => {
        const error = body.messages.findLast(m => m.role === 'tool')!.content;
        assert.match(error, /PROCESS_NOT_FOUND/);
        assert.ok(error.includes(pid));
        return draft;
      },
      body => {
        const system = body.messages[0].content;
        assert.match(system, /未交付草稿/);
        assert.match(system, /自动收取/);
        assert.ok(system.includes(pid));
        assert.match(system, /"exit_code":0/);
        assert.doesNotMatch(system, /ONLY_IN_COMMAND_OUTPUT|5ffc7c00-placeholder/);
        assert.ok(names(body).includes('report_draft'));
        assert.ok(body.messages.some(m => m.role === 'assistant' && m.content?.includes('未交付草稿')));
        assert.ok(!body.messages.some(m => m.role === 'assistant' && m.content?.includes(draft)));
        const ref = /"ref":"r_([a-f0-9]{12})"/.exec(system)?.[1];
        assert.ok(ref);
        return { name:'read_tool_result', args:{ ref } };
      },
      body => {
        assert.match(body.messages.findLast(m => m.role === 'tool')!.content, /ONLY_IN_COMMAND_OUTPUT/);
        return {name:'report_draft', args:{action:'read'}};
      },
      body => {
        const page = receipt(body,'report_draft');
        assert.ok(page.nextOffset > 0);
        firstPage = page.text;
        return {name:'report_draft',args:{action:'read',version:page.version,offset:page.nextOffset}};
      },
      body => {
        const page = receipt(body,'report_draft');
        assert.equal(page.nextOffset,null);
        assert.equal(firstPage + page.text,draft);
        return {name:'report_draft', args:{action:'edit', version:page.version,
          oldText:'FIRST_UNDELIVERED', text:'REVISED'}};
      },
      body => {
        const version = receipt(body,'report_draft').version;
        assert.equal(version,2);
        return {name:'report_draft', args:{action:'submit', version}};
      });
    assert.equal(result.text,'REVISED_REPORT'+suffix);
    const events = local.store.list<RunEvent>('event', login.user.id).filter(e=>e.runId===result.id);
    assert.equal(events.filter(e=>e.type==='tool.started' && e.data.name==='bash').length,1);
    assert.equal(events.filter(e=>e.type==='tool.finished' && e.data.origin==='host.process_receipt').length,1);
    assert.equal(result.toolErrorCount,1);
    assert.ok(!events.some(e=>e.type==='text.delta' && String(e.data.delta).includes(draft)));
    const session = local.store.get<{messages:{text:string}[], transcript:{role:string,content:unknown}[]}>('session',result.sessionId,login.user.id)!;
    assert.equal(session.messages.at(-1)?.text,'REVISED_REPORT'+suffix);
    assert.ok(!session.transcript.some(m=>m.role==='assistant' && JSON.stringify(m.content).includes(draft)));
    assert.match(JSON.stringify(session.transcript.at(-1)),/REVISED_REPORT/);
    const reviews = local.store.db.prepare('SELECT data FROM workspace_reviews WHERE run_id=? ORDER BY seq').all(result.id).map(r=>JSON.parse(String(r.data)));
    assert.deepEqual(reviews.map(r=>[r.version,r.outcome]),[[1,'retry'],[2,'accepted']]);
    assert.ok(local.store.db.prepare("SELECT 1 FROM workspace_evidence e JOIN records r ON e.ref=r.id AND r.kind='tool-detail' WHERE e.run_id=? AND json_extract(r.data,'$.name')='process_read'").get(result.id));
    assert.equal((await local.app.inject({url:'/local/runs/'+result.id+'/drafts',headers})).statusCode,404);
  });

test('Act cannot turn a failing background process into a successful delivery by missing its final read',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async (t) => {
    const {failed, local, headers} = await host(t);
    const result = await failed('执行一条后台命令，结束后再汇报。',
      () => ({name:'bash', args:{ command:'exit 23', background:true }}),
      async () => { await delay(300); return 'premature-success'; },
      body => {
        assert.match(body.messages[0].content, /"exit_code":23/);
        return {name:'report_draft',args:{action:'submit',version:1}};
      },
      () => ({name:'report_draft',args:{action:'submit',version:1}}));
    assert.equal(result.delivery?.status,'failed');
    assert.equal(result.text,'');
    assert.equal(result.toolErrorCount,1);
    const draft = await local.app.inject({url:'/local/runs/'+result.id+'/drafts',headers});
    assert.deepEqual(draft.json().drafts,['premature-success']);
  });

test('Act keeps a submitted draft pending until the exact verification command has its own exit receipt',
  { skip: process.platform === 'win32', timeout: 30_000 }, async t => {
    const {run,project,local} = await host(t);
    const command = 'node verify.mjs';
    const quote = '最终交付须通过项目自带的 node verify.mjs 检查。';
    await writeFile(join(project.root,'verify.mjs'), 'console.log("ready")\n');
    const submit = () => ({name:'report_draft',args:{action:'submit',version:1}});
    const result = await run(quote,
      () => ({name:'load_capabilities',args:{requirements:[{quote,action:'test',value:'require',command}]}}),
      () => ({name:'bash',args:{command: command + '; echo "exit=$?"'}}),
      body => {
        const job = receipt(body,'bash');
        assert.equal(job.exit_code,0);
        assert.match(job.output,/ready\s+exit=0/);
        assert.match(job.verification_error,/命令不完全匹配.*单独调用 bash/);
        return '报告正文';
      },
      body => {
        assert.match(body.messages[0].content,/单独调用 bash.*node verify\.mjs/);
        return {name:'report_draft',args:{action:'read',version:1}};
      },
      submit,
      body => {
        assert.match(body.messages[0].content,/重复提交草稿不能补齐回执/);
        return {name:'bash',args:{command}};
      },
      body => {
        const job = receipt(body,'bash');
        assert.equal(job.exit_code,0);
        assert.equal(job.verification_error, undefined);
        return submit();
      });
    assert.equal(result.text,'报告正文');
    const reviews = local.store.db.prepare('SELECT data FROM workspace_reviews WHERE run_id=? ORDER BY seq')
      .all(result.id).map(r=>JSON.parse(String(r.data)));
    assert.deepEqual(reviews.map(r=>[r.version,r.outcome]),[[1,'retry'],[1,'retry'],[1,'accepted']]);
  });

test('Act holds an unverified draft without a correction turn if the user forbids retry',
  { skip: process.platform === 'win32', timeout: 30_000 }, async t => {
    const {failed,project,local} = await host(t);
    const command = 'node verify.mjs';
    const quote = '用 node verify.mjs 验证，禁止重试。';
    await writeFile(join(project.root,'verify.mjs'), 'console.log("ready")\n');
    const result = await failed(quote,
      () => ({name:'load_capabilities',args:{requirements:[
        {quote,action:'test',value:'require',command},
        {quote:'禁止重试',action:'retry',value:'forbid'},
      ]}}),
      () => ({name:'bash',args:{command:command + '; echo ok'}}),
      body => {
        assert.match(receipt(body,'bash').verification_error,/禁止重试/);
        return '不能替代检查的报告';
      });
    assert.equal(result.text,'');
    assert.match(result.error!,/禁止重试/);
    const reviews = local.store.db.prepare('SELECT data FROM workspace_reviews WHERE run_id=? ORDER BY seq')
      .all(result.id).map(r=>JSON.parse(String(r.data)));
    assert.deepEqual(reviews.map(r=>r.outcome),['held']);
  });

test('a report cannot stand in for a required file, even on explicit continuation', async t => {
  const {failed,local,headers} = await host(t);
  const quote = '交付 evidence.csv，2 行数据。';
  const submit = () => ({name:'report_draft',args:{action:'submit',version:1}});
  const first = await failed(quote,
    () => ({name:'load_capabilities',args:{requirements:[{
      quote,action:'deliver',value:'require',path:'evidence.csv',rows:2,format:'csv',
    }]}}),
    () => 'FULL_REPORT_WITHOUT_CSV', submit, submit);
  const response = await local.app.inject({url:'/local/runs/'+first.id+'/drafts',headers});
  assert.equal(response.statusCode,200);
  assert.equal(await readFile(response.json().workingFile,'utf8'),'FULL_REPORT_WITHOUT_CSV');
  assert.match(response.json().reasons.join(' '),/交付文件/);
  const resumed = await failed('继续上次的报告。',
    () => ({name:'load_capabilities',args:{resumePrevious:'继续上次的报告'}}),
    submit, submit, submit);
  assert.equal(resumed.text,'');
  assert.match(resumed.error!,/交付文件/);
});

test('Act exposes only native Bash, continues an interactive job between runs and honors project pauses',
  { skip: process.platform !== 'darwin', timeout: 90_000 }, async (t) => {
    const { run, interrupted, project, login, headers, local } = await host(t);
    let processId = '';
    const tools = ['bash', 'process_list', 'process_read', 'process_write', 'process_stop'];
    const first = await interrupted('执行一条管道命令，将结果保存为 result.txt，然后启动后台交互任务，留到下一轮。',
      body => {
        const available = names(body);
        for (const name of [...tools, 'read_file', 'write_file', 'search_project'])
          assert.ok(available.includes(name), name + ' missing from ' + available.join(','));
        assert.ok(!available.includes('powershell'));
        return { name: 'bash', args: { command: "printf 'alpha\\nbeta\\n' | head -n 1 > result.txt && cat result.txt" } };
      },
      body => {
        const result = receipt(body, 'bash');
        assert.equal(result.output, 'alpha\n');
        assert.equal(result.exit_code, 0);
        assert.equal(result.status, 'exited');
        return { name: 'bash', args: {
          command: "echo ready; read -r value; test -n \"$value\" && echo received; sleep 60",
          background: true, interactive: true,
        } };
      },
      body => {
        const result = receipt(body, 'bash');
        assert.ok(['starting', 'running'].includes(result.status));
        assert.ok(result.process_id);
        processId = result.process_id;
        return 'DRAFT_WAITING_FOR_INPUT';
      },
      body => {
        assert.match(JSON.stringify(body.messages), /process_read/);
        assert.ok(JSON.stringify(body.messages).includes(processId));
        return 'DRAFT_FOLLOWUP';
      });
    assert.equal(first.delivery?.status, 'unverified');
    assert.deepEqual(first.delivery?.refs, [processId]);
    assert.equal(first.text, '');
    const drafts = await local.app.inject({url:'/local/runs/'+first.id+'/drafts',headers});
    assert.equal(drafts.statusCode,200);
    assert.deepEqual(drafts.json().drafts,['DRAFT_WAITING_FOR_INPUT','DRAFT_FOLLOWUP']);
    assert.equal(await readFile(drafts.json().workingFile,'utf8'),'DRAFT_WAITING_FOR_INPUT');
    assert.deepEqual(drafts.json().reasons,[first.error]);
    assert.equal(await readFile(join(project.root, 'result.txt'), 'utf8'), 'alpha\n');
    const events = local.store.list<RunEvent>('event', login.user.id)
      .filter(e => e.runId === first.id).sort((a, b) => a.seq - b.seq);
    const foreground = events.find(e => e.type === 'tool.started' && e.data.name === 'bash');
    assert.ok(foreground?.data.toolCallId);
    const call = events.filter(e => e.data.toolCallId === foreground.data.toolCallId);
    const progress = call.filter(e => e.type === 'process.output');
    assert.equal(progress.map(e => e.data.text).join(''), 'alpha\n');
    const finished = call.find(e => e.type === 'tool.finished');
    assert.ok(finished && progress.every(e => foreground.seq < e.seq && e.seq < finished.seq));
    const input = 'private-input-canary\n';
    const second = await run('查看上轮交互任务的输出，发送一行，确认收到后停止。',
      body => {
        assert.ok(!names(body).includes('report_draft'));
        return {name:'load_capabilities', args:{resumePrevious:'查看上轮交互任务的输出'}};
      },
      body => {
        assert.ok(names(body).includes('report_draft'));
        assert.ok(body.messages[0].content.includes(processId));
        return { name: 'process_list', args: {} };
      },
      body => {
        const list = receipt(body, 'process_list');
        assert.ok(list.processes.some((job: { process_id: string }) => job.process_id === processId));
        return { name: 'process_read', args: { process_id: processId, cursor: 0, yield_time_ms: 5000 } };
      },
      body => {
        assert.equal(receipt(body, 'process_read').output, 'ready\n');
        return { name: 'process_write', args: { process_id: processId, input, yield_time_ms: 5000 } };
      },
      body => {
        assert.equal(receipt(body, 'process_write').output, 'received\n');
        return { name: 'process_stop', args: { process_id: processId } };
      },
      body => {
        const result = receipt(body, 'process_stop');
        assert.equal(result.process_id, processId);
        assert.equal(result.status, 'stopped');
        return { name:'report_draft', args:{action:'read'} };
      },
      body => {
        const page = receipt(body,'report_draft');
        assert.equal(page.text,'DRAFT_WAITING_FOR_INPUT');
        return {name:'report_draft',args:{ action:'edit', version:page.version,
          oldText:'WAITING_FOR_INPUT', text:'RESUMED' }};
      },
      body => {
        const {version} = receipt(body,'report_draft');
        return {name:'report_draft',args:{action:'submit',version}};
      });
    assert.equal(second.text,'DRAFT_RESUMED');
    assert.equal(await readFile(drafts.json().workingFile,'utf8'),'DRAFT_WAITING_FOR_INPUT');
    const write = local.store.list<ToolDetail>('tool-detail', login.user.id)
      .find(d => d.runId === second.id && d.name === 'process_write');
    assert.ok(write);
    const payload = local.store.get<{ text: string }>('tool-payload', write.id, login.user.id);
    assert.ok(payload);
    assert.doesNotMatch(JSON.stringify([write, payload]), /private-input-canary/);
    await run('/file-policy {"mode":"read-only"}\n这次只读检查工程，不改文件。', body => {
      const available = names(body);
      assert.ok(available.includes('read_file'));
      assert.ok(!available.includes('bash') && !available.includes('process_write'));
    });
    let activeId = '';
    let pid = 0;
    await interrupted('启动后台交互进程，等待输入。',
      () => ({ name: 'bash', args: {
        command: 'echo $$; read -r value', interactive: true, background: true, timeout_ms: 30000,
      } }),
      body => {
        activeId = receipt(body, 'bash').process_id;
        assert.ok(activeId);
        return { name: 'process_read', args: { process_id: activeId, cursor: 0, yield_time_ms: 5000 } };
      },
      body => {
        const job = receipt(body, 'process_read');
        assert.equal(job.status, 'running');
        pid = Number(job.output);
        assert.ok(Number.isSafeInteger(pid) && pid > 1);
      },
      body => assert.match(JSON.stringify(body.messages), /命令尚未取得终态回执/));
    async function pause(paused: boolean) {
      const response = await local.app.inject({
        method: 'PATCH', url: '/local/projects/' + project.id + '/capabilities', headers,
        payload: { kind: 'plugins', capabilityId: 'native-shell', paused },
      });
      assert.equal(response.statusCode, 200, response.body);
    }
    // Check the OS process as well as the model-facing list to catch orphaned jobs.
    process.kill(pid, 0);
    await pause(true);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    await run('列出当前项目的可用工具。', body => {
      const available = names(body);
      assert.ok(available.includes('write_file'));
      for (const name of tools) assert.ok(!available.includes(name), name);
    });
    await pause(false);
    await run('列出当前项目的后台任务。',
      body => {
        assert.ok(names(body).includes('bash'));
        return { name: 'process_list', args: {} };
      },
      body => {
        const list = receipt(body, 'process_list');
        assert.ok(!list.processes.some((job: { process_id: string }) => job.process_id === activeId));
      });
    await writeFile(join(project.root, 'package.json'), JSON.stringify({
      name: 'native-command-fixture', version: '1.0.0', scripts: { test: 'echo tested >> checks.txt' },
    }));
    await run('运行 npm test',
      () => ({name:'load_capabilities', args:{ requirements:[
        {action:'test',value:'require',command:'npm test',quote:'运行 npm test'},
      ]}}),
      () => ({ name: 'bash', args: { command: 'npm test' } }),
      body => assert.equal(receipt(body, 'bash').exit_code, 0));
    assert.equal(await readFile(join(project.root, 'checks.txt'), 'utf8'), 'tested\n');
  });

test('next provider requests keep the terminal exit code and multilingual tail, then page the same process',
  { skip: !['win32', 'darwin'].includes(process.platform), timeout: 30_000 }, async t => {
    const { run, local, login } = await host(t);
    const windows = process.platform === 'win32';
    const name = windows ? 'powershell' : 'bash';
    const tail = '定位失败，请核对实际文件。'.repeat(10) + '最终诊断🍎';
    const output = 'BEGIN' + '0'.repeat(13000) + tail;
    const command = windows
      ? "[Console]::Write('BEGIN' + ('0' * 13000) + '" + tail + "'); exit 42"
      : "printf 'BEGIN%013000d" + tail + "' 0; exit 42";
    const failure = (body: RequestBody, tool: string) => {
      const text = body.messages.findLast(m => m.role === 'tool')?.content ?? '';
      assert.ok(text.startsWith('[工具失败] ' + tool + '\n'), text);
      assert.match(text, /ref=r_[0-9a-f]+/);
      return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    };
    const diagnose = (body:RequestBody, name:string) => {
      const text=body.messages.findLast(m=>m.role==='tool')?.content??'';
      const evidence=/ref=(r_[0-9a-f]+)/.exec(text)?.[1];
      assert.ok(evidence);
      assert.ok(names(body).includes('resolve_operation'));
      return { name:'resolve_operation',args:{status:'diagnosed',evidence,finding:name+' 退出码 42，已检查末尾诊断'} };
    };
    let processId: string;
    const current = await run('执行一条命令，检查退出码并按原进程游标回读末尾诊断。',
      () => ({ name, args: { command } }),
      body => {
        const result = failure(body, name);
        assert.equal(result.status, 'failed');
        assert.equal(result.exit_code, 42);
        assert.equal(result.cursor, output.length);
        assert.equal(result.has_more, false);
        assert.equal(result.truncated, false);
        assert.ok(result.output_omitted_chars > 0);
        assert.ok(result.output.startsWith('BEGIN') && result.output.endsWith(tail));
        assert.match(result.recovery, /read_tool_result/);
        processId = result.process_id;
        return diagnose(body,name);
      },
      body => {
        assert.equal(receipt(body, 'resolve_operation').status,'diagnosed');
        return { name: 'process_read', args: {
          process_id: processId, cursor: output.length - tail.length, limit: tail.length,
        } };
      },
      body => {
        const result = failure(body, 'process_read');
        assert.equal(result.process_id, processId);
        assert.equal(result.exit_code, 42);
        assert.equal(result.output_start, output.length - tail.length);
        assert.equal(result.output, tail);
        return diagnose(body,'process_read');
      },
      body => {assert.equal(receipt(body,'resolve_operation').remaining,0);});
    const detail = local.store.list<ToolDetail>('tool-detail', login.user.id)
      .find(d => d.runId === current.id && d.name === name)!;
    const payload = local.store.get<{ text: string }>('tool-payload', detail.id, login.user.id)!;
    assert.equal(JSON.parse(JSON.parse(payload.text).result.content[0].text).output, output);
  });

test('model-declared directory and file restrictions reach Pi, file tools and the macOS shell',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async t => {
    const { run, project } = await host(t);
    const draft = join(project.root, 'draft');
    await mkdir(draft);
    await writeFile(join(draft, 'original.txt'), 'unchanged');
    await writeFile(join(project.root, 'notes.txt'), 'unchanged');
    const quote = '保留 draft 目录及 notes.txt 原样';
    await run(quote + '，把结果放到其他文件。',
      body => {
        assert(names(body).includes('load_capabilities'));
        return { name: 'load_capabilities', args: { filePolicy: { mode: 'read-only', paths: ['draft', 'notes.txt'], quote } } };
      },
      body => {
        assert.match(body.messages.findLast(m => m.role === 'tool')?.content ?? '', /draft/);
        assert(names(body).includes('bash'));
        assert(!names(body).includes('process_write'));
        return { name: 'bash', args: {
          command: 'if (echo wrong > draft/original.txt) || (echo wrong > notes.txt) || (echo wrong > draft/new.txt); then exit 1; fi; echo allowed > other.txt',
        }};
      },
      body => {
        assert.equal(receipt(body, 'bash').exit_code, 0);
        return { name: 'write_file', args: { path: 'answer.txt', content: 'allowed', createOnly: true } };
      },
      body => {
        assert.match(body.messages.findLast(m => m.role === 'tool')?.content ?? '', /工具完成.*write_file/);
      });
    assert.equal(await readFile(join(draft, 'original.txt'), 'utf8'), 'unchanged');
    assert.equal(await readFile(join(project.root, 'notes.txt'), 'utf8'), 'unchanged');
    assert.equal(await readFile(join(project.root, 'other.txt'), 'utf8'), 'allowed\n');
    assert.equal(await readFile(join(project.root, 'answer.txt'), 'utf8'), 'allowed');
    await assert.rejects(readFile(join(draft, 'new.txt')), {code:'ENOENT'});
  });

test('actual gateway fences a lost write reply until an independent MCP lookup confirms the original job',
  { timeout: 25000 }, async t => {
    const {run,local,headers,project,login} = await host(t);
    let writes=0, reads=0;
    const service=createServer(async (req,res)=>{
      if(req.method!=='POST') return res.writeHead(405).end();
      let raw='';
      for await (const part of req) raw+=part;
      const m=JSON.parse(raw);
      if (m.id===undefined) return res.writeHead(202).end();
      let result:unknown;
      if(m.method==='initialize') result={protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'jobs',version:'1'}};
      else if(m.method==='tools/list') result={tools:['submit','lookup'].map(name=>({
        name, description:name,inputSchema:{type:'object',properties:{},additionalProperties:false},
        annotations:{readOnlyHint:name==='lookup'},
      }))};
      else if(m.params.name==='submit'){
        assert.deepEqual(m.params.arguments,{});
        writes++;
        return res.destroy();
      } else {
        reads++;
        result={content:[{type:'text',text: reads === 1
          ? 'job-42 published' : 'account-1 upload-1 job-42 published'}]};
      }
      res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));
    });
    await new Promise<void>(resolve=>service.listen(0,'127.0.0.1',resolve));
    t.after(()=>{service.closeAllConnections(); service.close();});
    const address=service.address();
    assert(address && typeof address==='object');
    const post=async(path:string,payload:Record<string,unknown>)=>{
      const r=await local.app.inject({method:'POST',url:'/local/mcp-plugins'+path,headers,payload});
      assert.equal(r.statusCode,200,r.body);
      return r.json();
    };
    const {id}=await post('',{projectId:project.id,access:'write',transport:'http',name:'jobs',
      endpoint:'http://127.0.0.1:'+address.port+'/mcp'});
    const probe=await post('/'+id+'/probe',{});
    await post('/'+id+'/approve',{tools:['submit','lookup'],catalogHash:probe.catalogHash});
    const latest=(body:RequestBody)=>body.messages.findLast(m=>m.role==='tool')!.content;
    const ref=(body:RequestBody)=>{
      const value=/ref=(r_[0-9a-f]+)/.exec(latest(body))?.[1];
      assert.ok(value,latest(body)); return value;
    };
    const intent={account:'account-1',object:'upload-1',action:'publish',state:'published'};
    let submit='', lookup='', original='';
    const result=await run('通过 jobs 提交并核对实际发布结果。',
      body=>{
        assert(!names(body).some(name=>name.startsWith('mcp_')));
        assert(names(body).includes('load_capabilities'));
        return {name:'load_capabilities',args:{groups:['mcp']}};
      },
      body=>{
        const tools=names(body).filter(name=>name.startsWith('mcp_'));
        assert.equal(tools.length,2);
        [lookup,submit]=tools; // MCP catalogs are sorted by tool name.
        return {name:submit,args:{lightmaoIntent:intent}};
      },
      body=>{
        assert.equal(writes,1);
        assert.match(latest(body),/未确认/);
        original=ref(body);
        return {name:submit,args:{lightmaoIntent:intent}};
      },
      body=>{
        assert.match(latest(body),/勿重发/);
        assert.equal(writes,1);
        return {name:lookup,args:{}};
      },
      body=>{
        assert.match(latest(body),/job-42/);
        assert(names(body).includes('resolve_operation'));
        return {name:'resolve_operation',args:{ids:[original],evidence:ref(body),status:'confirmed',
          businessId:'job-42',actual:intent,finding:'原始发布记录已经存在'}};
      },
      body=>{
        // A job number first seen on an unrelated listing does not identify
        // the original submission. Query the provider without resubmitting.
        assert.match(latest(body), /未关联原对象/);
        assert.equal(writes,1);
        return {name:lookup,args:{}};
      },
      body=>{
        assert.match(latest(body),/account-1 upload-1 job-42/);
        return {name:'resolve_operation',args:{ids:[original],evidence:ref(body),status:'confirmed',
          businessId:'job-42',actual:intent,finding:'原账号、对象和发布编号已核对'}};
      },
      body=>{assert.equal(receipt(body,'resolve_operation').remaining,0);});
    assert.equal(reads,2);
    assert.equal(writes,1);
    const actions=local.store.list<{runId:string;state:string;businessId?:string}>('external-operation-v1',login.user.id);
    assert.deepEqual(actions.filter(a=>a.runId===result.id).map(a=>[a.state,a.businessId]),[['confirmed','job-42']]);
  });

test('real tty handoff round-trips through the local API without sending the private exchange to the model or events',
  { skip: !['win32','darwin'].includes(process.platform), timeout: 30000 }, async t => {
    const {run,headers,local,login} = await host(t);
    const windows = process.platform === 'win32', name = windows ? 'powershell' : 'bash';
    const privateText = 'local-only-tty-input';
    const command = windows
      ? 'echo READY; $x=[Console]::ReadLine(); echo "echo-$x"; Start-Sleep 20'
      : 'test -t 0 && test -t 1 || exit 8; echo READY; read -r x; echo "echo-$x"; sleep 20';
    let process_id = '';
    const active = run('打开交互终端并交给我输入，交还后停止。',
      () => ({ name, args: {command,tty:true} }),
      body => {
        const receiptBody = receipt(body,name);
        assert.equal(receiptBody.tty,true);
        process_id = receiptBody.process_id;
        return {name:'process_write',args:{process_id,handoff:true}};
      },
      body => {
        assert.doesNotMatch(JSON.stringify(body.messages),new RegExp(privateText));
        assert.equal(receipt(body,'process_write').handoff,'finished');
        return {name:'process_stop',args:{process_id}};
      },
      body => {
        assert.doesNotMatch(JSON.stringify(body.messages),new RegExp(privateText));
        assert.equal(receipt(body,'process_stop').status,'stopped');
      });
    const events = () => local.store.list<RunEvent>('event',login.user.id);
    const until = async <T>(fn:()=>T|Promise<T>) => {
      for(let i=0;i<300;i++) {
        const value = await fn();
        if(value) return value;
        await delay(40);
      }
      throw Error('terminal fixture timed out');
    };
    const handoff = await Promise.race([
      until(()=>events().find(e=>e.type==='terminal.requested')),
      active.then(()=>{throw Error('shell exited before requesting control')})
    ]);
    const send = async (action:object) => {
      const response = await local.app.inject({method:'POST',headers,
        url:'/local/runs/'+handoff.runId+'/terminal',payload:{id:handoff.data.id,...action}});
      assert.equal(response.statusCode,200,response.body);
      return response.json<{output?:string}>();
    };
    await send({input:privateText+'\r'});
    await until(async()=> (await send({})).output?.includes('echo-'+privateText));
    await send({finish:true});
    await active;
    assert.doesNotMatch(JSON.stringify(events()),new RegExp(privateText));
  });

test('Act uses optional probes and explicit alternate commands without hiding a missing output or an unknown result', {skip:process.platform!=='darwin',timeout:30000}, async t => {
  const {run,project,local,headers,login}=await host(t);
  let failedRef = '';
  const result = await run('检查本地工具，生成一份说明文件。',
    () => ({name:'bash',args:{command:'exit 7',probe:true}}),
    body => {
      assert.match(body.messages.at(-1)!.content, /工具失败/);
      assert(!names(body).includes('resolve_operation'));
      return {name:'bash',args:{command:'exit 8'}};
    },
    body => {
      assert(names(body).includes('resolve_operation'));
      failedRef=/ref=(r_[a-f0-9]{12})/.exec(body.messages.at(-1)!.content)![1];
      return {name:'bash',args:{command:"printf 'ok' > proof.txt", outputs:[join(project.root, 'proof.txt')],replaces:failedRef}};
    },
    body => {
      assert.deepEqual(receipt(body,'bash').outputs,[join(project.root,'proof.txt')]);
      assert(!names(body).includes('resolve_operation'));
      return '已生成 proof.txt';
    });
  assert.equal(result.toolErrorCount,2);
  assert.equal(await readFile(join(project.root,'proof.txt'),'utf8'),'ok');
  assert.equal(result.delivery,undefined);
  assert.equal(local.store.list<ToolDetail>('tool-detail', login.user.id).filter(d=>d.runId===result.id&&d.isError).length,2);
  const query='/local/sessions/'+result.sessionId+'/activity?runId=';
  assert.deepEqual((await local.app.inject({url:query+'missing',headers})).json(),[]);
  assert.deepEqual((await local.app.inject({url:query+result.id,headers})).json().map((r:Run)=>r.id),[result.id]);
});

test('Act verifies declared deliverables again at finalization and offers a bounded repair', {skip:process.platform!=='darwin',timeout:30000}, async t => {
  const {run, failed, project} = await host(t);
  const write = () => ({name:'bash',args:{command:"printf 'ok' > proof.txt", outputs:[join(project.root, 'proof.txt')]}});
  const remove = () => ({name:'bash',args:{command:'rm proof.txt'}});
  await run('生成并交付 proof.txt。', write, remove, () => '已经完成。',
    body => {
      assert.match(JSON.stringify(body.messages), /无法核实命令声明的交付文件/);
      return write();
    }, () => '已补齐 proof.txt。');
  assert.equal(await readFile(join(project.root,'proof.txt'),'utf8'),'ok');
  const result = await failed('重新生成并交付 proof.txt。', write, remove, () => '已交付。', () => '已交付。');
  assert.match(result.error!, /无法核实命令声明的交付文件.*proof.txt/);
  assert.equal(result.text, '');
});

test('a held report exposes only current project outputs from its own run, without recording acceptance', {skip:process.platform!=='darwin',timeout:30000}, async t => {
  const {failed,local,headers,project}=await host(t);
  await writeFile(join(project.root,'before.md'),'old file');
  const report = '草稿 `new.md`、`before.md`、`missing.mp4` 和 `../outside.txt`。';
  const result=await failed('生成说明并做验证。',
    () => ({name:'bash',args:{command:"printf 'draft' > new.md"}}),
    () => ({name:'bash',args:{command:"exit 3"}}),
    () => report, () => report);
  const url='/local/sessions/'+result.sessionId+'/activity?runId='+result.id;
  const activity=async ()=>(await local.app.inject({url,headers})).json()[0];
  assert.equal(result.status,'failed');
  assert.deepEqual((await activity()).results.files,[{path:join(project.root,'new.md'),captured:false}]);
  assert.equal((await activity()).workspaceDelivery, undefined);
  await rm(join(project.root,'new.md'));
  assert.equal((await activity()).results, undefined);
});
