import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { frontendDevelopmentSkills } from '../packages/shared/frontend-development-skills.ts';
import { parseSkill } from '../packages/skills/format.ts';
import type { Run, Skill, ToolDetail } from '../packages/shared/types.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';

const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const stock = frontendDevelopmentSkills.find(skill => skill.slug === 'frontend-game-development')!;
const previous = stock.content.split('\n').filter(line =>
  !line.startsWith('已加工的角色静态格或动画清单') &&
  !line.startsWith('静态包用actor.setFrame') &&
  !line.startsWith('await资源校验后再开始')).map(line =>
  line.startsWith('用data-lightmao-playtest发布')
    ? '用data-lightmao-playtest发布可核对的当前状态和按键，状态必须跟随实际玩法。用start_game_preview和run_browser_playtest验证本地模块、资源请求及玩家输入；export保留所有库和生成资源。Canvas draw位置诊断不覆盖WebGL，必须用实际截图、连续视频和音轨核对。同源码的引擎可用、技术通过和独立视觉/音频一致性分别记录。'
    : line).join('\n');

test('native bootstrap upgrades only exact frontend stock while keeping disabled, custom and deleted policies', async () => {
  assert.equal(hash(previous), '834453d8f6c0c3a102956f1c0ea5526c41992bc721b11a59e49806759885dc96');
  assert.equal(parseSkill(stock.content).name, stock.slug);
  const dir = await mkdtemp(join(tmpdir(), 'lm-three-media-migration-'));
  const api = await createApi({ dataDir: dir, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    await api.app.inject({ url: '/api/bootstrap', headers });
    const initial = api.store.list<Skill>('skill', owner).find(skill => skill.slug === stock.slug)!;
    const old = { ...initial, content: previous, enabled: false, revision: 1 };
    const custom = { ...old, id: randomUUID(), content: previous + '\nUser policy' };
    api.store.put('skill', owner, old); api.store.put('skill', owner, custom);
    const marker = api.store.get('skill-upgrade', owner + ':frontend-development-v1', owner);
    api.store.remove('skill-upgrade', owner + ':frontend-three-media-v2', owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    const updated = api.store.get<Skill>('skill', old.id, owner)!;
    assert.equal(updated.content, stock.content);
    assert.equal(updated.enabled, false); assert.equal(updated.revision, 2);
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    assert.deepEqual(api.store.get('skill-upgrade', owner + ':frontend-development-v1', owner), marker);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('skill', old.id, owner), updated);
    api.store.remove('skill', old.id, owner); api.store.remove('skill', custom.id, owner);
    api.store.remove('skill-upgrade', owner + ':frontend-three-media-v2', owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.equal(api.store.list<Skill>('skill', owner).filter(skill => skill.slug === stock.slug).length, 0);
  } finally { await api.app.close(); await rm(dir, { recursive: true, force: true }); }
});

test('ordinary API LocalAgent Pi SSE request consumes actual Three atlas and complete frontend skill receipts',
  { skip: process.platform !== 'darwin', timeout: 45000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-three-media-agent-'));
    const seen: { body: string; sha256: string }[] = [], errors: string[] = [];
    let skillId = '', manifestSha256 = '', moduleSha256 = '';
    const upstream = createServer(async (req, res) => {
      try {
        let raw = ''; for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw), n = seen.push({ body: raw, sha256: hash(raw) });
        const calls: [string, object][] = [
          ['load_capabilities', { groups: ['image'] }],
          ['read_skill_resource', { skillId, offset: 0, limit: 4000 }],
          ['read_file', { path: 'prepared/manifest.json' }],
          ['prepare_game_asset', { mode: 'three-runtime', sourcePath: 'prepared/manifest.json',
            expectedSourceSha256: manifestSha256, outputDir: 'runtime/atlas' }],
        ];
        const call = calls[n - 1];
        if (call) assert(body.tools.some((tool: any) => tool.function.name === call[0]), call[0]);
        if (n === 4) {
          assert(raw.includes('three-runtime'));
          assert(raw.includes('loadThreeAtlas'));
          assert(raw.includes('旧版passed不证明最终版本'), 'Complete actual skill tail must reach the provider');
        }
        if (n === 5) {
          assert(raw.includes('lightmao-three-atlas-v1'));
          assert(raw.includes('atlas.createSprite'));
          assert(raw.includes(manifestSha256));
          assert(raw.includes('Sprite是面向相机的2D图层'));
        }
        assert(n <= 5);
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'three-media-native-' + n,
          type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
          : { role: 'assistant', content: '已准备受权素材模块并保留原清单，实际渲染和游戏验收尚需试玩。' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const final of [false, true]) res.write('data: ' + JSON.stringify({
          id: 'explicit-unpaid-three-fixture', object: 'chat.completion.chunk', created: 1,
          model: 'explicit-local-unpaid-fixture', choices: [{ index: 0, delta: final ? {} : delta,
            finish_reason: final ? call ? 'tool_calls' : 'stop' : null }],
          ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
        }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } catch (error) {
        errors.push(String(error)); if (!res.headersSent) res.writeHead(500);
        res.end('{"error":"explicit native fixture failed"}');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const api = await createApi({ dataDir: join(dir, 'api'), demo: true, arkKey: 'explicit-unpaid-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
    const gateway = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({ dataDir: join(dir, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
      for (const id of ['workspace', 'writer', 'image-generation'])
        assert.equal((await api.app.inject({ method: 'PATCH', url: '/api/plugins/' + id, headers,
          payload: { installed: true, enabled: true } })).statusCode, 200);
      const bootstrap = (await api.app.inject({ url: '/api/bootstrap', headers })).json();
      skillId = bootstrap.skills.find((skill: any) => skill.slug === stock.slug).id;
      await local.app.inject({ url: '/local/bootstrap', headers });
      const project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
        payload: { name: 'Native atlas utility', engine: 'Three.js', description: '' } })).json();
      await mkdir(join(project.root, 'prepared'));
      const png = encodePng({ width: 8, height: 8, data: Buffer.alloc(8 * 8 * 4, 255) });
      await writeFile(join(project.root, 'prepared/atlas-0.png'), png);
      const manifest = JSON.stringify({ version: 1, pipelineVersion: 'game-assets-v1', kind: 'sprite_sheet',
        config: { usage: 'tiles' }, atlases: [{ file: 'atlas-0.png', sha256: hash(png), width: 8, height: 8 }],
        frames: [{ index: 0, name: 'actor', atlas: 'atlas-0.png',
          rect: { x: 0, y: 0, width: 8, height: 8 }, pivot: { x: 4, y: 7 } }] });
      manifestSha256 = hash(manifest);
      await writeFile(join(project.root, 'prepared/manifest.json'), manifest);
      const session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
        payload: { projectId: project.id } })).json();
      const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
        payload: { prompt: '读取当前项目素材清单，查阅前端技能，准备其Three.js静态图集模块并返回实际接口。',
          mode: 'ark', workMode: 'act', skillIds: [skillId] } });
      assert.equal(started.statusCode, 200, started.body);
      const run = started.json<Run>(), deadline = Date.now() + 35000;
      while (local.store.get<Run>('run', run.id, owner)?.status === 'running' && Date.now() < deadline && !errors.length)
        await delay(25);
      assert.deepEqual(errors, []);
      const final = local.store.get<Run>('run', run.id, owner)!;
      assert.equal(final.status, 'completed', final.error);
      assert.equal(seen.length, 5); assert.equal(gateway.length, 5);
      const details = local.store.list<ToolDetail>('tool-detail', owner).filter(detail => detail.runId === run.id);
      assert.deepEqual(details.map(detail => detail.name), ['load_capabilities', 'read_skill_resource', 'read_file', 'prepare_game_asset']);
      assert(details.every(detail => detail.state === 'completed' && !detail.isError));
      for (const detail of details) {
        const payload = local.store.get<{ text: string }>('tool-payload', detail.id, owner)!;
        assert.equal(hash(payload.text), detail.sha256);
      }
      const installed = details.find(detail => detail.name === 'prepare_game_asset')!;
      const raw = JSON.parse(local.store.get<{ text: string }>('tool-payload', installed.id, owner)!.text);
      const receipt = JSON.parse(raw.result.content[0].text);
      moduleSha256 = hash(await readFile(join(project.root, receipt.path)));
      assert.equal(moduleSha256, receipt.sha256);
      assert.equal(receipt.manifestSha256, manifestSha256);
      if (process.env.LIGHTMAO_THREE_MEDIA_ARTIFACT_DIR) {
        const output = process.env.LIGHTMAO_THREE_MEDIA_ARTIFACT_DIR;
        await mkdir(output, { recursive: true });
        await writeFile(join(output, 'agent-receipt.json'), JSON.stringify({
          dir, owner, projectId: project.id, projectRoot: project.root, sessionId: session.id,
          runId: run.id, final, module: receipt, moduleSha256, manifestSha256,
          gateway, upstream: seen, syntheticFixture: true, fidelityAcceptance: false,
        }, null, 2));
      }
    } finally {
      await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      if (!process.env.LIGHTMAO_THREE_MEDIA_ARTIFACT_DIR) await rm(dir, { recursive: true, force: true });
    }
  });
