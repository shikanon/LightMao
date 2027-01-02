import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Project, Run, SessionView, Skill } from '../packages/shared/types.ts';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const text = (value: any): string => typeof value === 'string' ? value : Array.isArray(value)
  ? value.map(part => text(part?.text)).join('\n') : JSON.stringify(value);
const sourcePaths = [
  'packages/shared/game-development-skills.ts', 'apps/api/server.ts', 'apps/agent/server.ts',
  'apps/agent/game-skill-context.ts', 'apps/agent/skill-tools.ts', 'apps/agent/tool-context.ts',
  'dist/api/server.js', 'dist/agent/server.js', 'tests/main-player-skill-native.test.ts',
];
const sources = () => Promise.all(sourcePaths.map(async path => ({ path, sha256: sha(await readFile(path)) })));

for (const runtime of process.env.LIGHTMAO_TEST_RUNTIME_MATRIX === '1' ? ['source', 'built'] : ['source']) {
test(`ordinary ${runtime} Main receives the full stock player skill after selecting it from real discovery through API, Pi and SSE`, {
  timeout: 45000,
}, async () => {
  const root = await mkdtemp('/tmp/lm-main-player-skill-');
  const sourceAtStart = await sources(), wires: any[] = [], errors: string[] = [], pages: any[] = [];
  const createApi: typeof sourceApi = runtime === 'built' ? (await import(resolve('dist/api/server.js'))).createApi : sourceApi;
  const createLocalAgent: typeof sourceAgent = runtime === 'built'
    ? (await import(resolve('dist/agent/server.js'))).createLocalAgent : sourceAgent;
  let api: Awaited<ReturnType<typeof createApi>> | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
  let gatewayWires: ReturnType<typeof captureNativeGatewayBodies> = [];
  let owner = '', stock: Skill | undefined, project: Project | undefined, session: SessionView | undefined;
  let run: Run | undefined, passed = false;
  const upstream = createServer(async (request, response) => {
    try {
      let raw = ''; for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw), count = wires.length;
      const wire: any = { path: request.url, body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) };
      wires.push(wire);
      const names = body.tools.map((tool: any) => tool.function.name);
      assert(names.includes('read_skill_resource'));
      let call: { name: string; args: object } | undefined;
      if (count === 0) {
        assert(stock);
        const system = body.messages.filter((message: any) => message.role === 'system')
          .map((message: any) => text(message.content)).join('\n');
        const discovery = /<available_skills[^>]*>\n([\s\S]*?)\n<\/available_skills>/u.exec(system);
        assert(discovery, 'Main must receive actual native discovery');
        const selected = JSON.parse(discovery[1]).find((entry: any[]) => entry[1] === '游戏实际试玩');
        assert.equal(selected?.[0], stock.id);
        assert(names.includes('invoke_capability'));
        assert(!names.includes('run_browser_playtest'));
        assert(!system.includes(stock.content), 'player body is not eagerly disclosed');
        // A deterministic unbilled response selects the real discovered id.
        // This proves transport and version delivery, not real-model selection.
        call = { name: 'read_skill_resource',
          args: { skillId: selected[0], path: 'SKILL.md', offset: 0, limit: 4000 } };
      } else {
        assert.equal(count, 1);
        const message = body.messages.findLast((message: any) =>
          message.role === 'tool' && text(message.content).includes('[工具完成] read_skill_resource\n'));
        assert(message, 'the next Main request must contain the original skill page');
        const original = text(message.content), start = original.indexOf('{"source":"selected-skill-resource"');
        assert(start >= 0);
        const page = JSON.parse(original.slice(start, original.lastIndexOf('}') + 1));
        assert.equal(page.source, 'selected-skill-resource');
        assert.equal(page.skillId, stock!.id);
        assert.equal(page.version, sha(JSON.stringify([
          stock!.name, stock!.description, stock!.category, stock!.content,
        ])), 'cloud discovery versions include identity and category as well as content');
        assert.equal(page.data.sha256, page.version);
        assert.equal(page.data.path, 'SKILL.md');
        assert.equal(page.data.offset, 0);
        assert.equal(page.data.totalChars, stock!.content.length);
        assert(page.data.totalChars <= 4000);
        assert.equal(page.data.nextOffset, null);
        assert.equal(page.data.text, stock!.content);
        assert.match(page.data.text, /原observations选索引/);
        assert.match(page.data.text, /actual-audio回实录/);
        assert.match(page.data.text, /reference-audio回仍选原片/);
        assert.match(page.data.text, /timelineView:"audio"/);
        assert.match(page.data.text, /unknown不补事实/);
        assert.match(page.data.text, /eventEvidence:\{referenceId,video,audio,audioClipId\}/);
        assert.match(page.data.text, /actualObservationIndex,referenceObservationIndex/);
        assert.match(page.data.text, /独立时钟不能直接相减/);
        assert.match(page.data.text, /expectedRecipeSha256/);
        assert.match(page.data.text, /新四侧观察/);
        pages.push({ requestSha256: wire.sha256, page });
      }
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'player-skill-' + count,
        type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: '试玩技能原文已读取；完整游戏、真实模型执行和音画同步仍未验证。' };
      const frame = (delta: unknown, finish: string | null) => 'data: ' + JSON.stringify({
        id: 'explicit-unbilled-player-skill', object: 'chat.completion.chunk', model: body.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) + '\n\n';
      wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end(JSON.stringify({ error: 'explicit unbilled player skill fixture rejected request' }));
    }
  });
  try {
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unbilled-player-skill',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
    gatewayWires = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    const good = async <T,>(url: string, payload?: object): Promise<T> => {
      const result = await local!.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
      assert.equal(result.statusCode, 200, result.body); return result.json<T>();
    };
    await good('/local/bootstrap');
    stock = api.store.list<Skill>('skill', owner).find(skill => skill.slug === 'game-player-testing')!;
    assert(stock);
    const permissions = api.store.list('permissions', owner), plugins = api.store.list('plugin', owner);
    project = await good<Project>('/local/projects', { name: 'Main player skill transport', engine: '通用' });
    session = await good<SessionView>('/local/sessions', { projectId: project.id });
    run = await good<Run>(`/local/sessions/${session.id}/runs`, {
      prompt: '按试玩职责核对已有游戏证据，先读取可用的试玩指导。', mode: 'ark', workMode: 'act',
      expertTeamChoice: 'game-canvas-2d', expertTeamScope: 'turn',
      // No user skill id or role is supplied.
    });
    const deadline = Date.now() + 25000;
    while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
      await delay(20);
    assert.deepEqual(errors, []);
    run = local.store.get<Run>('run', run.id, owner)!;
    assert.equal(run.status, 'completed', JSON.stringify(run));
    assert.equal(wires.length, 2); assert.equal(pages.length, 1);
    assert.equal(run.toolCount, 1); assert.equal(run.toolErrorCount, 0);
    const trace = local.traces.events(owner, run.id);
    assert.equal(trace.integrity, true);
    assert(trace.events.some(event => event.kind === 'tool.finished' &&
      event.name === 'read_skill_resource' && event.status === 'completed'));
    const details = local.store.list<any>('tool-detail', owner).filter(detail => detail.runId === run!.id);
    assert.equal(details.length, 1); assert.equal(details[0].name, 'read_skill_resource');
    assert.equal(details[0].state, 'completed');
    assert.deepEqual(api.store.get('skill', stock.id, owner), stock);
    assert.deepEqual(api.store.list('permissions', owner), permissions);
    assert.deepEqual(api.store.list('plugin', owner), plugins);
    for (const kind of ['generation', 'perception-job']) assert.deepEqual(api.store.list(kind, owner), []);
    for (const kind of ['playtest', 'subagent-task', 'agent-goal']) assert.deepEqual(local.store.list(kind, owner), []);
    passed = true;
  } finally {
    const sourceAtEnd = await sources();
    const evidence = {
      protocol: 'native-main-player-skill-v1', runtime, passed, root, owner, project, sessionId: session?.id, run,
      stock, stockContentSha256: stock && sha(stock.content), wires, gatewayWires, pages, errors, sourceAtStart, sourceAtEnd,
      toolDetails: local?.store.list('tool-detail', owner),
      events: local?.store.list('event', owner),
      trace: local && run && local.traces.events(owner, run.id),
      tracePayloads: local?.store.list('trace-payload', owner),
      fixtureAuthored: true, realProviderCalls: 0, paidCalls: 0,
      delivery: 'ordinary-Main-explicit-tool-read', automaticPlayerPhaseDelivery: 'unverified',
      realModelSkillSelection: 'unverified', mediaCapture: false, fullGoalComplete: false,
    };
    await local?.app.close(); await api?.app.close();
    upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
    await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence: join(root, 'evidence.json'), passed, requests: wires.length, errors }));
    assert.deepEqual(sourceAtEnd, sourceAtStart);
  }
});
}
