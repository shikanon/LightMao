import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile, readFile, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { ToolContextArchive, TOOL_CONTEXT_LIMITS, sourceWorkingSetLimit } from '../apps/agent/tool-context.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import { seedConversation } from './fixtures/conversation.ts';
import type { Run, ToolDetail } from '../packages/shared/types.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

test('native Main source groups survive a later user anchor within the existing authenticated working set',
  { timeout: 30000 }, async () => {
  const directory = await realpath(await mkdtemp('/tmp/lm-main-source-history-'));
  const sources = new Map([
    ['src/kernel.mjs', '// MAIN_KERNEL_SENTINEL 中文😀\nexport const kernel = 1;\n' + '// k\n'.repeat(1700)],
    ['src/render.mjs', '// MAIN_RENDER_SENTINEL 中文😀\nexport const renderer = 2;\n' + '// r\n'.repeat(1700)],
  ]);
  const objective = '连续核对已有源码接口，保留实际回读依据；本轮只核查，不修改文件，不宣称运行或游戏验收。';
  const wires: any[] = [], errors: string[] = [];
  let api: Awaited<ReturnType<typeof createApi>> | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      wires.push(body);
      assert(!JSON.stringify(body.messages).includes('LIGHTMAO_SUMMARY_V1'));
      const calls: any[] = [];
      if (wires.length === 1) {
        for (const [path, source] of sources) for (let offset = 0; offset < source.length; offset += 4000)
          calls.push({ index: calls.length, id: 'native-source-' + calls.length, type: 'function',
            function: { name: 'read_file', arguments: JSON.stringify({ path, offset, limit: 4000 }) } });
      }
      const delta = calls.length
        ? { role: 'assistant', reasoning_content: 'AUTHENTICATED_SOURCE_REASONING', tool_calls: calls }
        : { role: 'assistant', content: '本次只回读核查源码；未修改、未运行，没有完整游戏验收证据。' };
      const frame = (part: object, finish: string | null) => 'data: ' + JSON.stringify({
        id: 'unbilled-main-source-history', choices: [{ index: 0, delta: part, finish_reason: finish }],
        ...(finish ? { usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } } : {}),
      }) + '\n\n';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(frame(delta, null) + frame({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
    } catch (error) { errors.push(String(error)); res.writeHead(500).end('{}'); }
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  try {
    api = await createApi({
      dataDir: join(directory, 'api'), demo: true, arkKey: 'unbilled-loopback-fixture',
      arkBase: 'http://127.0.0.1:' + (upstream.address() as AddressInfo).port,
      maxOutputTokens: 128000, permissionMode: 'full',
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id as string, headers = { authorization: 'Bearer ' + login.token };
    local = await createLocalAgent({
      dataDir: join(directory, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000,
    });
    const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
      const response = await local!.app.inject({ method, url, headers, payload });
      assert.equal(response.statusCode, 200, response.body);
      return response.json();
    };
    await call('GET', '/local/bootstrap');
    const project = await call('POST', '/local/projects', { name: 'Main source history fixture', engine: 'Web' });
    await mkdir(join(project.root, 'src'));
    for (const [path, content] of sources) await writeFile(join(project.root, path), content);
    const session = await call('POST', '/local/sessions', { projectId: project.id });
    seedConversation(local.store, owner, session.id, 1, 10);
    const goal = local.workflows.create(owner, session.id, project.id, objective, 'ark', { evidencePolicy: 'artifact' });
    local.workflows.plan(owner, session.id, project.id, {
      objective, contractHash: goal.contractHash,
      steps: [{ id: 'inspect', text: objective, acceptance: '核查实际页；不宣称运行或验收', status: 'in_progress' }],
    });
    const wait = async (runId: string) => {
      const deadline = Date.now() + 20000;
      let saved = local!.store.get<Run>('run', runId, owner)!;
      while (saved.status === 'running' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        saved = local!.store.get<Run>('run', runId, owner)!;
      }
      assert.equal(saved.status, 'completed', saved.error);
      return saved;
    };
    const first = await call('POST', '/local/sessions/' + session.id + '/runs', {
      prompt: objective, mode: 'ark', workMode: 'goal', goalId: goal.id,
    });
    await wait(first.id);
    assert.equal(wires.length, 2);
    const archive = new ToolContextArchive(local.store);
    const sessions = new SessionService({
      store: local.store, key: Buffer.alloc(32, 1), normalize: archive.normalize.bind(archive),
      checkRef: (ref, user, p, runs) => assert(runs.has(archive.find(user, p, ref).runId)),
    });
    const prior = sessions.get(session.id, owner).messages;
    const memory = {
      id: randomUUID(), projectId: project.id, at: new Date().toISOString(), mode: 'ark',
      sourceIds: prior.map(m => m.id), sourceHash: digest(prior.map(m => ({ ...m, outcome: 'completed' }))),
      items: [{ kind: 'reported', text: prior.at(-1)!.text, sourceIds: [prior.at(-1)!.id] }],
      unconfirmedRuns: 0,
    };
    local.store.put('conversation-memory', owner, { ...memory, sha256: digest(memory) });
    const originalMemory = local.store.get('conversation-memory', memory.id, owner);
    const second = await call('POST', '/local/sessions/' + session.id + '/runs', {
      prompt: '继续核对先前两个模块的接口，只报告现有证据。', mode: 'ark', workMode: 'goal', goalId: goal.id,
    });
    const saved = await wait(second.id);
    assert.deepEqual(errors, []);
    assert.equal(wires.length, 3);
    const details = local.store.list<ToolDetail>('tool-detail', owner).filter(d =>
      d.runId === first.id && d.name === 'read_file');
    assert.equal(details.length, 6);
    assert(details.every(d => d.state === 'completed' && !d.isError && d.exactPage));
    const payloads = details.map(d => {
      const raw = local!.store.get<{ text: string }>('tool-payload', d.id, owner)!;
      assert.equal(sha(raw.text), d.sha256);
      return { detail: d, raw };
    });
    const next = wires[2];
    const pageChecks = payloads.map(({ detail: d, raw }) => {
      const archived = JSON.parse(raw.text);
      const call = next.messages.flatMap((m: any) => m.tool_calls || [])
        .find((c: any) => c.id === d.toolCallId);
      const result = next.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === d.toolCallId);
      if (call) {
        assert.equal(call.function.name, d.name);
        assert.deepEqual(JSON.parse(call.function.arguments), archived.arguments);
      }
      if (result) assert.equal(result.content, archive.modelText(d));
      return { ref: d.id, sha256: d.sha256, callRetained: !!call, resultRetained: !!result,
        exactBytesVisible: !!call && !!result,
        originalInspection: archived.result.details.inspection };
    });
    const retained = pageChecks.filter(p => p.exactBytesVisible);
    assert.equal(retained.length, payloads.length);
    assert(next.messages.some((m: any) => m.role === 'assistant' &&
      typeof m.content === 'string' && m.content.includes('历史摘要')));
    assert.deepEqual(local.store.get('conversation-memory', memory.id, owner), originalMemory);
    assert.notEqual(local.workflows.goal(owner, session.id)!.status, 'completed');
    for (const [path, source] of sources) assert.equal(await readFile(join(project.root, path), 'utf8'), source);
    assert.equal(local.store.list<ToolDetail>('tool-detail', owner)
      .filter(d => ['write_file', 'edit_file'].includes(d.name)).length, 0);
    assert.equal(sourceWorkingSetLimit({ purpose: 'main', contextWindowTokens: 258000,
      maxOutputTokens: 128000, fileVersions: new Map([...sources].map(([p, t]) => [p, sha(t)])) }), 65000);
    const evidence = { protocol: 'native-main-source-history-context-v1', verified: true,
      variant: 'candidate', wires, pageChecks, payloads, historicalMemory: originalMemory,
      historyContext: saved.historyContext, originalLimits: TOOL_CONTEXT_LIMITS, mainSourceLimit: 65000,
      secondUserAnchor: next.messages.findLastIndex((m: any) => m.role === 'user'),
      paidCalls: 0, unbilledRequests: wires.length, sourceWrites: 0,
      grantsAcceptance: false, fullGoalComplete: false };
    const evidencePath = process.env.LIGHTMAO_MAIN_SOURCE_HISTORY_EVIDENCE;
    if (evidencePath)
      await writeFile(evidencePath, JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidencePath, actualRetainedPages: retained.length,
      unbilledRequests: wires.length, fullGoalComplete: false }));
  } finally {
    await local?.app.close(); await api?.app.close();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
