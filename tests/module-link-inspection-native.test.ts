import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { LocalBootstrap, Run, SessionView, ToolDetail, Plugin, Skill } from '../packages/shared/types.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';

type Body = { stream?: boolean; messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[] };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const textOf = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((part) => textOf(part?.text)).join('\n') : JSON.stringify(content);
const resultText = (body: Body, name: string) => {
  const message = body.messages.findLast((m) =>
    m.role === 'tool' && textOf(m.content).includes(`[工具完成] ${name}\n`));
  assert(message, 'Next actual provider request must contain ' + name);
  return textOf(message.content);
};
const resultJson = (body: Body, name: string) => {
  const raw = resultText(body, name);
  return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('\n详情引用 ')));
};
const provider = 'function resolveDeploy(){};\nexport function createBattle(){};\nexport default {};\n';
const consumer = 'import {createBattle, resolveDeploy} from "./provider.js";\nexport const game = createBattle();\n';
const corrected = consumer.replace('createBattle, resolveDeploy', 'createBattle');

test('actual native Pi loop sees the post-write fault before its next request, repairs from current SHA and consumes a fresh explicit inspection', {
  skip: process.platform !== 'darwin', timeout: 60000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-module-native-'));
  const bodies: Body[] = [], errors: string[] = [];
  const upstream = createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw) as Body;
      assert.equal(body.stream, true);
      bodies.push(body);
      const count = bodies.length;
      const tools = body.tools?.map((item) => item.function.name) || [];
      assert(tools.includes('invoke_capability'), JSON.stringify({ count, tools }));
      assert(!tools.includes('inspect_module_links'));
      let tool: [string, Record<string, unknown>] | undefined;
      if (count === 1) tool = ['write_file', { path: 'provider.js', content: provider }];
      else if (count === 2) {
        assert.equal(resultJson(body, 'write_file').moduleLinks.status, 'no_confirmed_fault');
        tool = ['write_file', { path: 'main.js', content: consumer }];
      } else if (count === 3) {
        const receipt = resultJson(body, 'write_file');
        assert.equal(receipt.writeApplied, true);
        assert.equal(receipt.moduleLinks.status, 'faults');
        const fault = receipt.moduleLinks.diagnostics[0];
        assert.equal(fault.requested, 'resolveDeploy');
        assert.equal(fault.code, 2614);
        assert.equal(fault.fileSha256, hash(consumer));
        assert.equal(fault.providerSha256, hash(provider));
        assert(!/Did you mean/u.test(fault.message));
        tool = ['read_file', { path: 'main.js', offset: 0, limit: 512 }];
      } else if (count === 4) {
        const page = resultText(body, 'read_file');
        assert(page.includes(consumer));
        assert(page.includes(hash(consumer)));
        tool = ['edit_file', { path: 'main.js', oldText: 'createBattle, resolveDeploy',
          newText: 'createBattle', expectedSha256: hash(consumer) }];
      } else if (count === 5) {
        const receipt = resultJson(body, 'edit_file');
        assert.equal(receipt.writeApplied, true);
        assert.equal(receipt.moduleLinks.status, 'no_confirmed_fault');
        assert.equal(receipt.moduleLinks.complete, true);
        assert.deepEqual(receipt.moduleLinks.diagnostics, []);
        // The old write diagnostic is archived, not presented as current evidence.
        assert(!body.messages.some((m) => m.role === 'tool' &&
          textOf(m.content).includes('"requested":"resolveDeploy"')));
        tool = ['invoke_capability', { tool: 'inspect_module_links', arguments: { path: 'main.js' } }];
      } else {
        assert.equal(count, 6);
        const fresh = resultJson(body, 'inspect_module_links');
        assert.equal(fresh.moduleLinks.status, 'no_confirmed_fault');
        assert.equal(fresh.moduleLinks.checkedBindings, 1);
      }
      const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'module-fixture-' + count,
        type: 'function', function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] }
        : { role: 'assistant', content: '已核对当前静态模块接口；未执行游戏或提交还原验收。' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const final of [false, true]) response.write('data: ' + JSON.stringify({
        id: 'module-native-fixture', object: 'chat.completion.chunk', created: 1,
        model: 'explicit-local-unpaid-fixture',
        choices: [{ index: 0, delta: final ? {} : delta,
          finish_reason: final ? tool ? 'tool_calls' : 'stop' : null }],
        ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
      }) + '\n\n');
      response.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end(JSON.stringify({ error: 'Explicit unpaid module fixture rejected a request' }));
    }
  });
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({
    dataDir: dir, demo: true, arkKey: 'explicit-module-fixture-not-a-real-key',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({
    dataDir: dir, tickMs: 25,
    apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
  });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json(),
      owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer']) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
    })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    const created = await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: '独立模块诊断', description: '明确本地未付费工具传输案例', engine: '通用' } });
    assert.equal(created.statusCode, 200, created.body);
    const project = created.json<LocalBootstrap['projects'][number]>();
    const session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
      payload: { projectId: project.id } })).json<SessionView>();
    const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
      payload: { prompt: '创建两个独立模块，检查并修复它们的公开接口，然后报告静态证据。', mode: 'ark', workMode: 'act' } });
    assert.equal(started.statusCode, 200, started.body);
    const run = started.json<Run>(), deadline = Date.now() + 40000;
    while (local.store.get<Run>('run', run.id, owner)?.status === 'running' &&
           Date.now() < deadline && !errors.length) await delay(25);
    const final = local.store.get<Run>('run', run.id, owner)!;
    assert.deepEqual(errors, []);
    assert.equal(final.status, 'completed', final.error);
    assert.equal(bodies.length, 6);
    assert.equal(await readFile(join(project.root, 'main.js'), 'utf8'), corrected);
    assert.equal(await readFile(join(project.root, 'provider.js'), 'utf8'), provider);
    const details = local.store.list<ToolDetail>('tool-detail', owner).filter((row) => row.runId === run.id);
    assert.deepEqual(details.map((row) => row.name), [
      'write_file', 'write_file', 'read_file', 'edit_file', 'inspect_module_links',
    ]);
    for (const detail of details) {
      assert.equal(detail.state, 'completed');
      assert.equal(detail.isError, false);
      const payload = local.store.get<{ text: string }>('tool-payload', detail.id, owner)!;
      assert.equal(hash(payload.text), detail.sha256);
    }
    const faulty = JSON.parse(local.store.get<{ text: string }>('tool-payload', details[1].id, owner)!.text);
    const fault = JSON.parse(faulty.result.content[0].text).moduleLinks.diagnostics[0];
    assert.equal(fault.providerSha256, hash(provider));
    assert.equal(local.store.list('playtest', owner).filter((row: any) => row.projectId === project.id).length, 0);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(api.store.list('perception-job', owner).length, 0);

    // Existing-account upgrade preserves disabled/custom state and exact stock skill bytes.
    const workspaceId = owner + ':workspace';
    const workspace = api.store.get<Plugin>('plugin', workspaceId, owner)!;
    api.store.put('plugin', owner, { ...workspace, enabled: false,
      tools: workspace.tools.filter((name) => name !== 'inspect_module_links') });
    api.store.remove('plugin-upgrade', owner + ':workspace-module-links-v1', owner);
    const implementation = api.store.list<Skill>('skill', owner).find((s) => s.slug === 'game-implementation')!;
    const original = (await readFile(new URL('./fixtures/game-implementation-pre-json-selection.md', import.meta.url), 'utf8')).trimEnd();
    const previous = original.split('\n').filter((line) =>
      !line.startsWith('JS/TS写入回执中的moduleLinks') && !line.startsWith('Godot独立模块交付前') &&
      !line.startsWith('Godot事件接口取证') && !line.startsWith('Godot状态返回交接取证')).join('\n');
    assert.equal(hash(previous), 'e692e4bff03edcec3410e06c420518e6d21b877777170844b3de9dd6c10bbfef');
    api.store.put('skill', owner, { ...implementation, content: previous, enabled: false, revision: 7 });
    api.store.put('skill', owner, { ...implementation, id: 'custom-module-skill', content: 'USER CUSTOM', revision: 9 });
    api.store.remove('skill-upgrade', owner + ':game-module-links-v1', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    const upgraded = api.store.get<Plugin>('plugin', workspaceId, owner)!;
    assert.equal(upgraded.enabled, false);
    assert(upgraded.tools.includes('inspect_module_links'));
    const skill = api.store.get<Skill>('skill', implementation.id, owner)!;
    assert.equal(skill.content, gameDevelopmentSkills.find((s) => s.slug === 'game-implementation')!.content);
    assert.equal(skill.enabled, false);
    assert.equal(skill.revision, 8);
    assert.equal(api.store.get<Skill>('skill', 'custom-module-skill', owner)!.content, 'USER CUSTOM');
    if (process.env.LIGHTMAO_MODULE_INSPECTION_EVIDENCE_DIR) {
      await writeFile(join(process.env.LIGHTMAO_MODULE_INSPECTION_EVIDENCE_DIR, 'native-receipt.json'),
        JSON.stringify({
          protocol: 'native-module-link-inspection-fixture-v1',
          at: new Date().toISOString(), passed: true,
          fixture: 'explicit-local-unpaid-model; no claim about real model or game quality',
          run: final, projectId: project.id, requests: bodies,
          source: { provider, consumerBefore: consumer, consumerAfter: corrected,
            providerSha256: hash(provider), consumerBeforeSha256: hash(consumer),
            consumerAfterSha256: hash(corrected) },
          archivedTools: details.map((detail) => ({
            detail, payload: local.store.get<{ text: string }>('tool-payload', detail.id, owner)!.text,
          })),
          beforeAnyPlaytest: true, actualMainRequests: bodies.length,
          paidCalls: 0, generations: 0, perceptions: 0, playtests: 0,
          disabledPluginAndCustomizedSkillPreserved: true,
          fullGoalComplete: false,
        }, null, 2), { mode: 0o600, flag: 'wx' });
    }
  } finally {
    await local.app.close(); await api.app.close();
    upstream.closeAllConnections();
    await new Promise<void>((done) => upstream.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  }
});
