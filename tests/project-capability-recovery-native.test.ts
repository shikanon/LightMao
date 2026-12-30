import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { Run, ToolDetail } from '../packages/shared/types.ts';

// Each scenario has its own demo account. A combined run with recovery
// requests exceeds the gateway's real 30 requests/minute allowance.
for (const restrictions of [true, false]) test(restrictions
  ? 'file restrictions are narrowed before writes through the local agent and gateway'
  : 'project preview, stable file capabilities and write restrictions through the local agent and gateway', {
  skip: !['win32', 'darwin'].includes(process.platform), timeout: 60000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-project-recovery-'));
  const requests: { names: string[]; messages: string }[] = [];
  const page = '<!doctype html><body style="background:linear-gradient(120deg,#114477,#abcdef);height:100vh">authorized retry</body>';
  type Call = { id?: string; name: string; args: Record<string, unknown> };
  const calls: Call[][] = [];
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const n = requests.push({
      names: body.tools.map((tool: { function: { name: string } }) => tool.function.name),
      messages: JSON.stringify(body.messages),
    });
    const batch = calls.shift();
    for (const call of batch ?? []) {
      if (call.name !== 'resolve_operation') continue;
      const rejected = body.messages.findLast((entry: {tool_call_id?:string}) =>
        entry.tool_call_id === call.args.evidence);
      call.args.evidence = /详情引用 ([a-f0-9]{64})/u.exec(String(rejected?.content))?.[1];
    }
    const delta = batch ? { role: 'assistant', tool_calls: batch.map((call, index) => ({
      index, id: call.id ?? ('recovery-' + n + '-' + index), type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    })) }
      : { role: 'assistant', content: '已完成。' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const final of [false, true]) res.write('data: ' + JSON.stringify({
      id: 'local-test', object: 'chat.completion.chunk', created: 1, model: 'local-fixture',
      choices: [{ index: 0, delta: final ? {} : delta, finish_reason: final ? batch ? 'tool_calls' : 'stop' : null }],
      ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
    }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  t.after(async () => {
    upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  });
  const api = await createApi({ dataDir: join(dir, 'api'), demo: true, arkKey: 'explicit-unpaid-fixture',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port + '/api/v3' });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir: join(dir, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer'])
      assert.equal((await api.app.inject({ method: 'PATCH', url: '/api/plugins/' + id, headers,
        payload: { installed: true, enabled: true } })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    const post = async (url: string, payload: object) => {
      const res = await local.app.inject({ method: 'POST', url, headers, payload });
      assert.equal(res.statusCode, 200, res.body);
      return res.json();
    };
    const project = await post('/local/projects', { name: '项目工具测试', engine: 'Three.js', description: '' });
    const session = await post('/local/sessions', { projectId: project.id });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle r="5"/></svg>';
    await writeFile(join(project.root, 'ui-main.svg'), svg);
    const item = await post('/local/projects/' + project.id + '/artifacts', { path: 'ui-main.svg', sessionId: session.id });
    const preview = await local.app.inject({ url: '/local/artifacts/' + item.id + '/content', headers });
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.headers['content-type'], 'image/svg+xml');
    assert.equal(preview.body, svg);
    const act = async (prompt: string, actions: Call[][], status: 'completed' | 'failed' = 'completed') => {
      const start = requests.length;
      calls.push(...actions);
      const run = await post('/local/sessions/' + session.id + '/runs', {
        prompt, mode: 'ark', workMode: 'act', skillIds: [],
      });
      const current = () => local.store.get<Run>('run', run.id, login.user.id)!;
      const deadline = Date.now() + 15000;
      while (current().status === 'running' && Date.now() < deadline) await delay(25);
      assert.equal(current().status, status, current().error);
      assert.equal(calls.length, 0);
      return { id: run.id, turns: requests.slice(start), errors: current().toolErrorCount, error: current().error };
    };
    const load = (group: string) => ({ name: 'load_capabilities', args: { groups: [group] } });
    const write = (path: string, content: string, createOnly = true) =>
      ({ name: 'write_file', args: { path, content, createOnly } });

    const created = await act('请在当前目录放一个 index.html 入口页。',
      [[load('code')], [write('index.html', page)]]);
    assert.equal(created.errors, 0);
    assert(created.turns.every(r => ['search_project', 'write_file', 'edit_file', 'apply_patch'].every(n => r.names.includes(n))));
    assert(created.turns.at(-1)!.messages.includes('提交前已在本地采集实际输出'));
    assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), page);

    if (restrictions) {
      const denied = await act('/file-policy {"mode":"read-only"}\n只读，不要写文件。',
        [[load('project')], [load('memory')],
        [write('blocked.txt', 'blocked'), write('index.html', 'must not replace', false),
          { name: 'apply_patch', args: { patch: '*** Begin Patch\n*** Delete File: index.html\n*** End Patch' } }]], 'failed');
      assert.equal(denied.errors, 3);
      assert(denied.turns.every(r => !['write_file', 'edit_file', 'apply_patch', 'delete_file'].some(n => r.names.includes(n))));
      assert(denied.turns.every(r => r.names.includes('search_project')));
      assert.match(denied.turns.at(-1)!.messages, /用户要求只读/);
      assert.doesNotMatch(denied.turns.at(-1)!.messages, /Tool (?:write_file|apply_patch) not found/);
      assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), page);
      await assert.rejects(readFile(join(project.root, 'blocked.txt')), { code: 'ENOENT' });

      await act('检查目录，不需要其他操作。', [
        [{ id: 'repeat-id', name: 'list_files', args: {} }],
        [{ id: 'repeat-id', ...write('duplicate.txt', 'must not run') }],
      ], 'failed');
      await assert.rejects(readFile(join(project.root, 'duplicate.txt')), { code: 'ENOENT' });

      // These blocked edits intentionally test the restriction. Diagnose their
      // own receipts, never attribute success on another file to those writes.
      const deniedWrite = (id:string, path:string) => ({...write(path, 'must not replace',false), id});
      const diagnose = (id:string) => ({name:'resolve_operation',args:{
        status:'diagnosed', evidence:id, finding:'已核准文件限制生效，原件未写入，另存允许的新文件。',
      }});
      const protectedOriginal = await act('/file-policy {"mode":"create-only"}\n不要修改原文件，另建副本 copy.txt。',
        [[deniedWrite('protected-original','index.html')], [write('copy.txt', 'copy')],
          [diagnose('protected-original')]]);
      assert.equal(protectedOriginal.errors, 1);
      assert(protectedOriginal.turns.every(r => r.names.includes('write_file') && !r.names.includes('edit_file')));
      assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), page);
      assert.equal(await readFile(join(project.root, 'copy.txt'), 'utf8'), 'copy');

      // A restriction and a write can arrive in one SDK response. The loader
      // runs sequentially and beforeToolCall must recheck the live policy.
      const quote = '保护 src-private 目录和 index.html';
      const scoped = await act(quote + '，另建记录。',
        [[{name:'load_capabilities',args:{filePolicy:{mode:'read-only',paths:['src-private','index.html'],quote}}},
          deniedWrite('protected-dir','src-private/blocked.txt'), deniedWrite('protected-file','index.html')],
         [write('src-private-other/allowed.txt','allowed')],
         [diagnose('protected-dir'),diagnose('protected-file')]]);
      assert.equal(scoped.errors, 2);
      await assert.rejects(readFile(join(project.root, 'src-private/blocked.txt')), { code: 'ENOENT' });
      assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), page);
      assert.equal(await readFile(join(project.root, 'src-private-other/allowed.txt'), 'utf8'), 'allowed');
      return;
    }
    await writeFile(join(project.root, 'copy.txt'), 'copy');

    const journal = (id: string, name: string) => {
      const detail = local.store.list<ToolDetail>('tool-detail', login.user.id).find(d => d.runId === id && d.name === name)!;
      assert(detail, name);
      assert(!detail.isError, detail.summary);
      const base = '/local/runs/' + id + '/file-changes/' + detail.toolCallId;
      const query = '?detailId=' + detail.id;
      return {
        view: () => local.app.inject({ method: 'GET', url: base + query, headers }),
        undo: () => local.app.inject({ method: 'POST', url: base + '/undo' + query, headers, payload: {} }),
        base, detail,
      };
    };
    const original = journal(created.id, 'write_file');
    assert.deepEqual((await original.view()).json().files, [{ path: 'index.html', before: null, after: page }]);
    const one = await act('请修改 copy.txt 中的 copy 为 revised。',
      [[{name:'edit_file',args:{path:'copy.txt',oldText:'copy',newText:'revised'}}]]);
    const single = journal(one.id, 'edit_file');
    assert.deepEqual((await single.view()).json().files, [{path:'copy.txt',before:'copy',after:'revised'}]);
    const patch = ['*** Begin Patch', '*** Update File: copy.txt', '@@', '-revised', '+changed',
      '*** Add File: notes/a.txt','+added','*** End Patch'].join('\n');
    const batch = await act('同时修改 copy.txt 并创建 notes/a.txt。',
      [[{name:'apply_patch',args:{patch}}]]);
    assert.equal(batch.errors, 0);
    const multi = journal(batch.id, 'apply_patch');
    assert.equal(multi.detail.sourceMutation?.effects[0].operation, 'commit_text_changes');
    assert.deepEqual((await multi.view()).json().files, [
      {path:'copy.txt',before:'revised',after:'changed'},
      {path:'notes/a.txt',before:null,after:'added\n'},
    ]);
    assert.equal((await local.app.inject({url:multi.base+'?detailId='+single.detail.id,headers})).statusCode,404);
    assert.equal((await local.app.inject({url:multi.base})).statusCode,401);
    assert.equal((await single.undo()).statusCode,409);
    await writeFile(join(project.root, 'notes/a.txt'),'external change');
    assert.equal((await multi.view()).json().canUndo, false);
    assert.equal((await multi.undo()).statusCode,409);
    assert.equal(await readFile(join(project.root,'copy.txt'),'utf8'),'changed');
    assert.equal(await readFile(join(project.root,'notes/a.txt'),'utf8'),'external change');
    await writeFile(join(project.root,'notes/a.txt'),'added\n');
    const undone = await multi.undo();
    assert.equal(undone.statusCode,200,undone.body);
    assert.equal(undone.json().status,'undone');
    assert.equal((await multi.undo()).statusCode,409);
    assert.equal((await multi.view()).json().canUndo,false);
    await assert.rejects(readFile(join(project.root,'notes/a.txt')), {code:'ENOENT'});
    assert.equal(await readFile(join(project.root,'copy.txt'),'utf8'),'revised');
    assert.equal((await single.undo()).statusCode,200);
    assert.equal(await readFile(join(project.root,'copy.txt'),'utf8'),'copy');

    // A standalone plan can finish on a real receipt even when the model
    // forgets its last update. Omitted limits must use a consistent stride.
    const source = 'a'.repeat(7199) + 'UNBROKEN_LEDGER' + 'b'.repeat(1100) + 'END_OF_LEDGER';
    await writeFile(join(project.root, 'ledger.ts'), source);
    const planCall = (next: boolean) => ({
      name: 'update_plan', args: {
        objective: '核对账本并写回执',
        ...(next && { contractHash: 'a'.repeat(64) }),
        steps: [
          { id: 'read-ledger', text: '读取账本', action: 'read', target: { path: 'ledger.ts' },
            status: next ? 'completed' : 'in_progress', acceptance: '完整读取账本' },
          { id: 'receipt', text: '创建回执', action: 'create', target: { path: 'receipt.txt' },
            status: next ? 'in_progress' : 'pending', acceptance: '新文件已创建', dependsOn: ['read-ledger'] },
        ],
      },
    });
    const ledger = await act('按计划读取 ledger.ts 全文，并创建 receipt.txt。', [
      [planCall(false)],
      [0, 4000, 8000].map(offset => ({ name: 'read_file', args: { path: 'ledger.ts', ...(offset && { offset }) } })),
      [planCall(true)],
      [write('receipt.txt', 'ok')],
    ]);
    assert.equal(ledger.errors, 0);
    assert.match(ledger.turns[2].messages, /source-page-context-v1/);
    assert.match(ledger.turns[2].messages, /UNBROKEN_LEDGER/);
    assert.match(ledger.turns[2].messages, /END_OF_LEDGER/);
    const workflow = (await local.app.inject({ url: '/local/sessions/' + session.id + '/workflow', headers })).json();
    assert.equal(workflow.plan.contractHash, undefined);
    assert.equal(workflow.plan.originRunId, ledger.id);
    assert.equal(workflow.planExecution.mode, 'act');
    assert.deepEqual(workflow.planExecution.steps.map((s: { verified: boolean }) => s.verified), [true, true]);
    assert.equal((await local.app.inject({ method: 'POST', url: '/local/sessions/' + session.id + '/plan/approve',
      headers, payload: { revision: workflow.plan.revision, execute: true } })).statusCode, 409);

    const partial = await act('按计划核对账本和回执。', [
      [planCall(false)], [{ name: 'read_file', args: { path: 'ledger.ts' } }], [planCall(true)],
    ], 'failed');
    assert.equal(partial.errors, 1);
    assert.match(partial.turns.at(-1)!.messages, /下一处未读 offset=4000/);
    const incomplete = (await local.app.inject({ url: '/local/sessions/' + session.id + '/workflow', headers })).json();
    assert.equal(incomplete.plan.originRunId, partial.id);
    assert.equal(incomplete.planExecution.steps[0].verified, false);
    assert.equal(incomplete.plan.steps[1].status, 'pending');

    assert.equal((await api.app.inject({ method: 'PATCH', url: '/api/plugins/writer', headers,
      payload: { installed: true, enabled: false } })).statusCode, 200);
    assert.equal((await original.undo()).statusCode,403);
    assert.equal(await readFile(join(project.root,'index.html'),'utf8'),page);
    const disabled = await act('创建 blocked.txt', [[write('blocked.txt', 'blocked')]], 'failed');
    assert.match(disabled.error || '', /WRITER_UNAVAILABLE/);
    // The extra confirmation turn exposes unresolved evidence without replay.
    assert.equal(disabled.turns.length, 3);
    assert(disabled.turns.at(-1)!.names.includes('resolve_operation'));
    assert.equal(disabled.errors, 1);
    assert(disabled.turns.every(r => !r.names.includes('write_file')));
    assert.match(disabled.turns.at(-1)!.messages, /文件创作.*未启用/);
    await assert.rejects(readFile(join(project.root, 'blocked.txt')), { code: 'ENOENT' });
  } finally {
    await local.app.close();
    await api.app.close();
  }
});
