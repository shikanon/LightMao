import { gameRule } from './helpers/game-scope.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { Run, ToolDetail } from '../packages/shared/types.ts';
import { activateGameRoleSkill } from '../apps/agent/game-skill-context.ts';
import { createSkillReader } from '../apps/agent/skill-tools.ts';
import type { LocalSkills } from '../apps/agent/skills.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { WebGuidance } from '../apps/agent/web-guidance.ts';

test('ordinary native Agent requests install the real library, search/read original guidance and retain upstream refusal',
  { skip: process.platform !== 'darwin', timeout: 45000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-frontend-agent-'));
    const guidanceExecutor = new IsolatedExecutor(join(dir, 'guide-oracle'));
    const original = await new WebGuidance(guidanceExecutor).read({ id: 'accessibility', limit: 4000 });
    assert('text' in original && original.text?.length === 4000);
    const seen: any[] = [], errors: string[] = [];
    const upstream = createServer(async (req, res) => {
      try {
        let raw = ''; for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw), n = seen.push(body);
        const names = body.tools?.map((tool: any) => tool.function.name) || [];
        assert(names.includes('search_web_guidance'));
        assert(names.includes('read_web_guidance'));
        assert(names.includes('prepare_frontend_engine'));
        assert(JSON.stringify(body.messages).includes('当前引擎：Three.js 3D'));
        const call = [
          ['prepare_frontend_engine', { engine: 'threejs', outputDir: 'runtime/three' }],
          ['search_web_guidance', { query: 'responsive canvas size' }],
          ['read_web_guidance', { id: 'accessibility', offset: 0, limit: 4000 }],
          ['read_web_guidance', { id: 'interactive-content-in-3d-scenes' }],
        ][n - 1];
        if (n === 4) {
          const text = body.messages.map((message: any) =>
            typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n');
          assert(text.includes('original_web_guide_page'));
          assert(text.includes('2026_11_09-5bcc021b'));
          assert(text.includes(original.text!), 'All 4000 original characters, including the tail, reach the provider');
          assert(text.includes(original.sha256!), 'The page retains its upstream content hash');
        }
        if (n === 5) {
          const text = JSON.stringify(body.messages);
          assert(text.includes('Origin Trial'));
          assert(text.includes('refused'));
        }
        const delta = call
          ? { role: 'assistant', tool_calls: [{ index: 0, id: 'frontend-native-' + n,
            type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
          : { role: 'assistant', content: '已准备本地运行库并查阅官方指南；实验性特性被拒绝，尚未实现或验收游戏。' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const final of [false, true]) res.write('data: ' + JSON.stringify({
          id: 'frontend-unpaid-fixture', object: 'chat.completion.chunk', created: 1,
          model: 'explicit-local-unpaid-fixture', choices: [{ index: 0, delta: final ? {} : delta,
            finish_reason: final ? call ? 'tool_calls' : 'stop' : null }],
          ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
        }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } catch (error) {
        errors.push(String(error)); if (!res.headersSent) res.writeHead(500);
        res.end('{"error":"native frontend fixture failed"}');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const api = await createApi({ dataDir: dir, demo: true, arkKey: 'explicit-unpaid-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({ dataDir: dir, apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
      for (const id of ['workspace', 'writer']) assert.equal((await api.app.inject({
        method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
      })).statusCode, 200);
      await local.app.inject({ url: '/local/bootstrap', headers });
      const project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
        payload: { name: 'Native Three.js', engine: 'Three.js', description: '', expertTeamId: 'game-threejs-3d' } })).json();
      const session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
        payload: { projectId: project.id } })).json();
      const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
        payload: { prompt: '为当前项目准备本地Three.js运行库，并搜索和读取画布适配官方指南。', mode: 'ark', workMode: 'act' } });
      assert.equal(started.statusCode, 200, started.body);
      const run = started.json<Run>(), deadline = Date.now() + 30000;
      while (local.store.get<Run>('run', run.id, owner)?.status === 'running' && Date.now() < deadline && !errors.length)
        await delay(25);
      assert.deepEqual(errors, []);
      const final = local.store.get<Run>('run', run.id, owner)!;
      assert.equal(final.status, 'completed', final.error);
      assert.equal(final.expertTeamId, 'game-threejs-3d');
      assert.equal(seen.length, 5);
      const details = local.store.list<ToolDetail>('tool-detail', owner).filter(d => d.runId === run.id);
      assert(details.every(d => d.state === 'completed' && !d.isError), JSON.stringify(details.map(d => ({
        detail: d, payload: local.store.get('tool-payload', d.id, owner),
      }))));
      const manifest = JSON.parse(await readFile(join(project.root, 'runtime/three/manifest.json'), 'utf8'));
      assert.equal(manifest.version, '0.187.0');
      assert.deepEqual(details.map(d => d.name), ['prepare_frontend_engine', 'search_web_guidance', 'read_web_guidance', 'read_web_guidance']);
      assert(details.every(d => d.state === 'completed' && !d.isError));
      const bootstrap = (await api.app.inject({ url: '/api/bootstrap', headers })).json();
      assert(bootstrap.skills.every((s: any) => s.origin !== 'local'));
      const reader = createSkillReader(bootstrap.skills, {} as LocalSkills, owner,
        async id => (await api.app.inject({ url: '/api/skills/' + id, headers })).json());
      const activated = await activateGameRoleSkill({
        engine: 'Three.js', objective: '完整复刻游戏', constraints: [gameRule('playtest', '完整复刻游戏')], goal: true,
        role: { id: 'framework', name: '表现与框架', kind: 'implementer', writePaths: ['runtime/'], capabilities: ['project', 'game'] },
        skills: bootstrap.skills, reader,
      });
      assert(activated?.text.includes('prepare_frontend_engine'));
      assert(activated?.text.includes('WebGL'));
    } finally {
      await guidanceExecutor.close();
      await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done())); await rm(dir, { recursive: true, force: true });
    }
  });
