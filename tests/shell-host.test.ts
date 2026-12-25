import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { Project, Run, RunEvent, ToolDetail } from '../packages/shared/types.ts';

type RequestBody = {
  messages: { role: string; content: string }[];
  tools: { function: { name: string } }[];
};
type Reply = (body: RequestBody) => { name: string; args: Record<string, unknown> } | void;
const names = (body: RequestBody) => body.tools.map(t => t.function.name);
function receipt(body: RequestBody, name: string) {
  const text = body.messages.findLast(m => m.role === 'tool')?.content ?? '';
  assert.ok(text.includes('[工具完成] ' + name), text);
  return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
}

// Only the model is scripted. Every action goes through the API's actual tool
// declarations, Pi dispatch, macOS runner and the next provider request.
test('Act exposes only native Bash, continues an interactive job between runs and honors project pauses',
  { skip: process.platform !== 'darwin', timeout: 90_000 }, async (t) => {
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
        const call = reply(body);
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

    await run('在指定的项目外目录执行命令并检查文件。',
      () => ({ name: 'bash', args: { cwd: dir, command: 'mkdir 外部 && cd 外部 && echo verified > proof && ls -la && cat proof' } }),
      body => {
        const result = receipt(body, 'bash');
        assert.equal(result.exit_code, 0, result.output);
        assert.match(result.output, /verified/);
      });
    assert.equal(await readFile(join(dir, '外部', 'proof'), 'utf8'), 'verified\n');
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
