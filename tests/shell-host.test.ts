import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
type Reply = (body: RequestBody) => Call | void | Promise<Call | void>;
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
      const call = await reply(body);
      const id = 'shell-fixture-' + ++sequence;
      const delta = call ? {
        role: 'assistant',
        tool_calls: [{
          index: 0, id, type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        }],
      } : { role: 'assistant', content: '已核对。' };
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
  async function run(prompt: string, ...responses: Reply[]) {
    replies = responses;
    const response = await local.app.inject({
      method: 'POST', url: '/local/sessions/' + session.id + '/runs', headers,
      payload: { prompt, mode: 'ark', workMode: 'act', expertTeamChoice: 'none' },
    });
    assert.equal(response.statusCode, 200, response.body);
    const id = response.json<Run>().id;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (errors.length) throw errors[0];
      const current = local.store.get<Run>('run', id, login.user.id);
      if (current?.endedAt) {
        assert.equal(current.status, 'completed', current.error);
        assert.equal(replies.length, 0);
        return current;
      }
      await delay(25);
    }
    assert.fail('shell run timed out');
  }
  return { run, project, dir, login, headers, local, api };
}

test('full permissions share external paths across file tools and the native shell and honor revocation during a run',
  { skip: !['win32', 'darwin'].includes(process.platform), timeout: 45_000 }, async (t) => {
    const { run, project, dir, headers, api } = await host(t);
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
    await run('在指定外部目录新建 sample.js。', async () => {
      const changed = await api.app.inject({ method: 'PATCH', url: '/api/permissions', headers,
        payload: { mode: 'custom', revision: 0 } });
      assert.equal(changed.statusCode, 200);
      return { name: 'write_file', args: { path: file, createOnly: true, content: 'blocked' } };
    }, body => { assert.match(toolOutput(body), /\[FILE_AUTH_CHANGED\].*\n.*授权已变化/); });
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

test('Act exposes only native Bash, continues an interactive job between runs and honors project pauses',
  { skip: process.platform !== 'darwin', timeout: 90_000 }, async (t) => {
    const { run, project, login, headers, local } = await host(t);
    let processId = '';
    const tools = ['bash', 'process_list', 'process_read', 'process_write', 'process_stop'];
    const first = await run('执行一条管道命令，将结果保存为 result.txt，然后启动后台交互任务，留到下一轮。',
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
      });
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
      () => ({ name: 'process_list', args: {} }),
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
      });
    const write = local.store.list<ToolDetail>('tool-detail', login.user.id)
      .find(d => d.runId === second.id && d.name === 'process_write');
    assert.ok(write);
    const payload = local.store.get<{ text: string }>('tool-payload', write.id, login.user.id);
    assert.ok(payload);
    assert.doesNotMatch(JSON.stringify([write, payload]), /private-input-canary/);
    await run('这次只读检查工程，不改文件。', body => {
      const available = names(body);
      assert.ok(available.includes('read_file'));
      assert.ok(!available.includes('bash') && !available.includes('process_write'));
    });
    let activeId = '';
    let pid = 0;
    await run('启动后台交互进程，等待输入。',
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
      });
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
        return { name: 'process_read', args: {
          process_id: processId, cursor: result.cursor - tail.length, limit: tail.length,
        } };
      },
      body => {
        const result = failure(body, 'process_read');
        assert.equal(result.process_id, processId);
        assert.equal(result.exit_code, 42);
        assert.equal(result.output_start, output.length - tail.length);
        assert.equal(result.output, tail);
      });
    const detail = local.store.list<ToolDetail>('tool-detail', login.user.id)
      .find(d => d.runId === current.id && d.name === name)!;
    const payload = local.store.get<{ text: string }>('tool-payload', detail.id, login.user.id)!;
    assert.equal(JSON.parse(JSON.parse(payload.text).result.content[0].text).output, output);
  });
