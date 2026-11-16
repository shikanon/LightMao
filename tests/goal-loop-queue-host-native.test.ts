import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { Run } from '../packages/shared/types.ts';

const text = (v: unknown): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => p.text ?? '').join('\n') : '';
function reply(response: ServerResponse, delta: object) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [part, finish] of [[delta, null], [{}, 'tool_calls' in delta ? 'tool_calls' : 'stop']])
    response.write('data: ' + JSON.stringify({ id: 'explicit-unbilled-queue-host',
      choices: [{ index: 0, delta: part, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } : {}),
    }) + '\n\n');
  response.end('data: [DONE]\n\n');
}
const call = (response: ServerResponse, name: string, args: object) => reply(response, {
  role: 'assistant', tool_calls: [{ index: 0, id: randomUUID(), type: 'function',
    function: { name, arguments: JSON.stringify(args) } }],
});

test('the actual Pi Main terminal host automatically wakes the original queue without a manual notification or new delegation',
  { timeout: 60000, skip: process.platform !== 'darwin' }, async t => {
    const dir = await realpath(await mkdtemp('/tmp/lm-loop-queue-host-'));
    let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
    let api: Awaited<ReturnType<typeof createApi>> | undefined;
    let owner = '', sessionId = '', projectId = '', mainId = '', taskId = '';
    let mainRequests = 0, reviewerRequests = 0, sourceRequests = 0;
    let allowMain!: () => void, reachedMain!: () => void, allowReviewers!: () => void, reachedReviewers!: () => void;
    const mainGate = new Promise<void>(resolve => allowMain = resolve);
    const mainReady = new Promise<void>(resolve => reachedMain = resolve);
    const reviewerGate = new Promise<void>(resolve => allowReviewers = resolve);
    const reviewersReady = new Promise<void>(resolve => reachedReviewers = resolve);
    const errors: string[] = [], held: ServerResponse[] = [];
    const objective = '使用独立 Agent 开发私有源码，Main 负责入口整合与真实核验；不得从读取数量声称完成。';
    const source = 'export const originalQueue = "first-attempt-after-committed-main";\n';
    const upstream = createServer(async (request, response) => {
      try {
        const chunks = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
        if (system.includes('你是 LightMao 的独立子 Agent')) {
          const assignment = body.messages.map((m: any) => text(m.content)).join('\n');
          if (assignment.includes('NATIVE_HOST_QUEUE_REVIEWER')) {
            if (++reviewerRequests === 2) reachedReviewers();
            held.push(response); await reviewerGate;
            reply(response, { role: 'assistant', content: '原始审阅结束，没有写入或验收。' });
          } else {
            assert(assignment.includes('NATIVE_HOST_ORIGINAL_SOURCE'));
            const actualMain = local!.store.get<Run>('run', mainId, owner)!;
            assert.equal(actualMain.status, 'cancelled', 'The host must commit Main before source SDK dispatch.');
            assert(actualMain.endedAt);
            assert.equal(local!.workflows.goal(owner, sessionId)?.status, 'reviewing');
            if (++sourceRequests === 1) call(response, 'write_file', { path: 'original-queue.js', content: source });
            else if (sourceRequests === 2) call(response, 'read_file', { path: 'original-queue.js' });
            else {
              assert.equal(sourceRequests, 3);
              reply(response, { role: 'assistant', content: '原始首次任务已写入并回读私有源码；Main 整合和最终验收仍待证据。' });
            }
          }
          return;
        }
        assert.notEqual(body.stream, false, 'No extra supervision request is launched by this bounded fixture.');
        if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
          reply(response, { role: 'assistant', content: JSON.stringify({ summary: 'Main 循环停止，原目标未完成。' }) });
          return;
        }
        if (body.tool_choice?.function?.name === 'update_plan') {
          call(response, 'update_plan', { objective, contractHash: local!.workflows.goal(owner, sessionId)!.contractHash,
            steps: [{ id: 'actual-intake', text: '核对入口与独立源码，执行整合和真实输入验证',
              acceptance: '完整原始义务仍需真实运行证据', status: 'in_progress' }] });
          return;
        }
        if (++mainRequests === 1) { held.push(response); reachedMain(); await mainGate; }
        assert(mainRequests <= 5, 'The original repeated-failure protection stops Main inside its unchanged native round limit.');
        call(response, 'read_file', { path: 'missing-host-loop.js', offset: mainRequests - 1, limit: 1 });
      } catch (e) {
        errors.push(e instanceof Error ? e.stack ?? e.message : String(e));
        if (!response.headersSent) response.writeHead(500);
        response.end('{}');
      }
    });
    t.after(async () => {
      allowMain(); allowReviewers();
      await local?.app.close(); await api?.app.close();
      for (const response of held) response.destroy();
      upstream.closeAllConnections();
      if (upstream.listening) await new Promise<void>(resolve => upstream.close(() => resolve()));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    api = await createApi({ dataDir: join(dir, 'api'), demo: true, arkKey: 'explicit-unbilled-queue-host-fixture',
      arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    local = await createLocalAgent({ dataDir: join(dir, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id;
    const headers = { authorization: 'Bearer ' + login.token };
    const invoke = async (method: 'GET' | 'POST', url: string, payload?: object) => {
      const r = await local!.app.inject({ method, url, headers, payload });
      assert.equal(r.statusCode, 200, r.body); return r.json();
    };
    await invoke('GET', '/local/bootstrap');
    const project = await invoke('POST', '/local/projects', { name: 'Actual queue host', engine: 'Web' });
    projectId = project.id;
    await writeFile(join(project.root, 'index.html'), '<!doctype html>\n' +
      Array.from({ length: 40 }, (_, i) => `<!-- Original unchanged line ${i} -->`).join('\n') +
      '\n<title>Original host boundary fixture</title>\n');
    sessionId = (await invoke('POST', '/local/sessions', { projectId })).id;
    local.workflows.create(owner, sessionId, projectId, objective, 'ark', {});
    const goal = local.workflows.enableSupervision(owner, sessionId, { intervalRounds: 12 });
    local.collaboration.setPlan(owner, sessionId, projectId, { objective, milestones: ['Original full obligations'],
      roles: [{ id: 'gameplay', name: 'Private source', kind: 'implementer', capabilities: ['project'], writePaths: ['original-queue.js'] },
        ...['one', 'two'].map(id => ({ id, name: id, kind: 'reviewer' as const, writePaths: [] }))] });
    const main = await invoke('POST', '/local/sessions/' + sessionId + '/runs',
      { prompt: objective, mode: 'ark', workMode: 'goal', goalId: goal.id });
    mainId = main.id;
    await Promise.race([mainReady, delay(16000).then(() => { throw Error('Actual Main did not reach execution'); })]);
    const reviewerIds = [];
    for (const roleId of ['one', 'two']) {
      const reviewer = await local.collaboration.delegate(owner, login.token, sessionId, projectId, mainId, 'ark',
        { roleId, objective: 'NATIVE_HOST_QUEUE_REVIEWER_' + roleId, acceptance: 'No write or acceptance', writePaths: [] });
      reviewerIds.push(reviewer.id);
    }
    await Promise.race([reviewersReady, delay(16000).then(() => { throw Error('Actual reviewers did not occupy original slots'); })]);
    const original = await local.collaboration.delegate(owner, login.token, sessionId, projectId, mainId, 'ark',
      { roleId: 'gameplay', objective: 'NATIVE_HOST_ORIGINAL_SOURCE', acceptance: 'Private write/read/report only; original Main and fidelity obligations remain',
        writePaths: ['original-queue.js'] });
    taskId = original.id;
    assert.equal(original.status, 'queued'); assert.equal(original.runtimeAttempt, undefined);
    assert.equal(sourceRequests, 0);
    allowMain();
    const deadline = Date.now() + 25000;
    while (local.store.get<Run>('run', mainId, owner)?.status === 'running' && Date.now() < deadline && !errors.length)
      await delay(20);
    assert.deepEqual(errors, []);
    const stopped = local.store.get<Run>('run', mainId, owner)!;
    assert.equal(stopped.status, 'cancelled', stopped.error);
    const pending = local.workflows.goal(owner, sessionId)!;
    assert.equal(pending.status, 'reviewing');
    assert.equal(pending.runtime?.staleInvestigationCheckpoints, 5);
    assert.equal(pending.runtime?.repeatedFailure, 5);
    assert(local.workflows.coordinationLoopReviewKey(owner, pending));
    assert.equal(sourceRequests, 0);
    assert.equal(local.collaboration.observation(owner, projectId, taskId).activity.workerStarted, false);
    allowReviewers();
    for (const id of reviewerIds) assert.equal((await local.collaboration.wait(owner, projectId, id, 25)).status, 'reported');
    const final = await local.collaboration.wait(owner, projectId, taskId, 25);
    assert.deepEqual(errors, []);
    assert.equal(final.status, 'reported', final.summary);
    assert.equal(sourceRequests, 3); assert.equal(reviewerRequests, 2);
    assert.equal(final.runtimeAttempt?.number, 1); assert.equal(final.id, original.id);
    assert.equal(final.parentRunId, mainId); assert.equal(final.activeParentRunId, mainId);
    assert.equal(final.cancellation, undefined);
    const branch = local.store.get<{ id: string; root: string }>('project', taskId, owner)!;
    assert.equal(await readFile(join(branch.root, 'original-queue.js'), 'utf8'), source);
    await assert.rejects(readFile(join(project.root, 'original-queue.js')), { code: 'ENOENT' });
    assert.deepEqual(local.store.get<Run>('run', mainId, owner), stopped);
    assert.equal(local.workflows.goal(owner, sessionId)?.completion, undefined);
    const path = join(dir, 'evidence.json');
    await writeFile(path, JSON.stringify({ original, stopped, pending, final, sourceRequests, reviewerRequests,
      mainRequests, manualNotifications: 0, newDelegationsAfterLoop: 0, paidCalls: 0,
      grantsAcceptance: false, fullGoalComplete: false }, null, 2), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ automaticHostEvidence: path, sourceRequests, fullGoalComplete: false }));
  });
