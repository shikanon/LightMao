import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { seedNativeAssetProduction } from './native-asset-production-fixture.ts';
import type { AgentGoal, Run, ToolDetail } from '../packages/shared/types.ts';
import type { ReferenceMedia } from '../packages/shared/perception.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';

const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const names = ['windup-z', 'impact-a'];
const grid = { columns: 2, rows: 1, count: 2, margin: 0, spacing: 0 };
const monitored = ['apps/agent/game-asset-handoff-format.ts', 'apps/agent/game-asset-handoff-focus.ts',
  'apps/agent/server.ts', 'packages/shared/model-budget.ts', 'packages/shared/agent-model-routing.ts',
  'dist/api/server.js', 'dist/agent/server.js', 'tests/ordered-image-layout-main-native.test.ts'];
const identities = () => Promise.all(monitored.map(async path => {
  const bytes = await readFile(path); return { path, bytes: bytes.length, sha256: hash(bytes) };
}));

test('ordinary Goal Main receives ordered image layout, reinspects its imported PNG and prepares original named frames',
  { skip: process.platform !== 'darwin', timeout: 120000 }, async t => {
    const runtime = process.env.LIGHTMAO_BUILT_IMAGE_LAYOUT_TEST === '1' ? 'dist' : 'source';
    const createApi: typeof sourceApi = runtime === 'dist'
      ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
    const createLocalAgent: typeof sourceAgent = runtime === 'dist'
      ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
    const dir = await realpath(await mkdtemp('/tmp/lm-ordered-image-layout-'));
    const before = await identities(), wires: any[] = [], errors: string[] = [];
    let api: Awaited<ReturnType<typeof createApi>>, local: Awaited<ReturnType<typeof createLocalAgent>>;
    let executor: IsolatedExecutor;
    let owner = '', projectId = '', sessionId = '', taskId = '', projectRoot = '';
    let goal: AgentGoal, reference: ReferenceMedia;
    let phase = 'parent', step = 0, childStep = 0, pairs: Awaited<ReturnType<typeof seedNativeAssetProduction>> = [];
    let imported: any, inspected: any, prepared: any, childManifest: any;
    const runs: Run[] = [];
    const result = (id: string) => {
      const detail = local.store.list<ToolDetail>('tool-detail', owner).find(d => d.toolCallId === id);
      assert(detail && !detail.isError, id + ': ' + detail?.summary);
      const archive = JSON.parse(local.store.get<any>('tool-payload', detail.id, owner)!.text);
      return { detail, archive, value: JSON.parse(text(archive.result.content)) };
    };
    const sheetData = Buffer.alloc(16 * 8 * 4);
    for (let y = 2; y < 6; y++) for (let x = 2; x < 6; x++) {
      sheetData.set([220, 40, 40, 255], (y * 16 + x) * 4);
      sheetData.set([40, 220, 80, 255], (y * 16 + x + 8) * 4);
    }
    const sheet = encodePng({ width: 16, height: 8, data: sheetData });
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        const system: string = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
        const child = system.includes('你是 LightMao 的独立子 Agent');
        const report = system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
        const wire: any = { phase: child ? 'child' : report ? 'report' : phase,
          body: raw, bytes: Buffer.byteLength(raw), sha256: hash(raw) };
        wires.push(wire); assert(wires.length < 22);
        let call: [string, string, object] | undefined;
        if (child) {
          const task = local.collaboration.tasks(owner, sessionId).find(v => v.role.id === 'assets')!;
          taskId = task.id;
          if (!pairs.length) pairs = await seedNativeAssetProduction(api, local, owner, reference, task, sheet);
          if (++childStep === 1) call = ['child-inspect', 'inspect_game_asset_pixels',
            { jobId: pairs[0].jobId, usage: 'animation', ...grid, names }];
          else if (childStep === 2) call = ['child-handoff', 'write_game_asset_handoff',
            { pack: 'ordered-motion', entries: [{ reviewJobId: pairs[0].reviewJobId }] }];
          else throw Error('Original handoff must finish the child without extra requests');
        } else if (!report && phase === 'parent') {
          if (++step === 1) call = ['parent-plan', 'update_plan', {
            steps: [{ id: 'inspect-ordered-images', text: '接入实际素材并核验完整玩法、画面、动作与声音',
              acceptance: '原顺序及原来源保留，素材准备不表示完整游戏验收', status: 'in_progress' }],
          }];
          else assert.equal(step, 2);
        } else if (!report) {
          const toolNames = body.tools.map((v: any) => v.function.name);
          if (step === 0 && !toolNames.includes('import_generated_asset') &&
              !toolNames.includes('inspect_game_asset_pixels')) {
            call = ['load-image', 'load_capabilities', { groups: ['image'] }];
          } else if (++step === 1) {
            const sections = system.split('\n').flatMap(line => {
              try { return [JSON.parse(line)]; } catch { return []; }
            });
            const collaboration = sections.find(v => v.sourceDeliveries);
            const delivery = collaboration?.sourceDeliveries.find((v: any) => v.taskId === taskId);
            const candidate = delivery?.gameAssetHandoffs?.[0]?.candidates[0];
            assert.deepEqual(candidate?.reportedLayout, { usage: 'animation', grid, names, omittedNames: 0 });
            assert(system.includes('不能用名称前缀加工完整图集'));
            assert(system.includes('LIGHTMAO_GAME_ASSET_HANDOFF_FOCUS_V4'));
            assert(system.includes(pairs[0].sha256));
            assert.equal(body.tool_choice.function.name, 'import_generated_asset');
            wire.reportedLayout = candidate.reportedLayout;
            call = ['main-import', 'import_generated_asset', {}];
          } else if (step === 2) {
            imported = result('main-import').value;
            assert.equal(imported.sha256, hash(sheet));
            assert.equal(imported.bytes, sheet.length);
            call = ['main-inspect', 'inspect_game_asset_pixels', {
              path: imported.path, usage: 'animation', ...grid, names,
            }];
          } else if (step === 3) {
            const actual = result('main-inspect');
            inspected = { ref: actual.detail.id, ...actual.value };
            assert.deepEqual(inspected.qa.tiles.map((v: any) => v.name), names);
            assert.equal(inspected.source.sha256, hash(sheet));
            call = ['main-prepare', 'prepare_game_asset', {
              sourcePath: imported.path, expectedSourceSha256: imported.sha256,
              outputDir: 'prepared/ordered-motion', kind: 'sprite_sheet',
              inspectionRef: inspected.ref, fps: 8, background: 'alpha', feather: 0,
            }];
          } else {
            assert.equal(step, 4);
            prepared = result('main-prepare').value;
            assert.equal(prepared.technicalPassed, true);
            assert.deepEqual(prepared.frameBinding.names, names);
            assert.equal(prepared.frameBinding.inspectionRef, inspected.ref);
            const received = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'main-prepare');
            assert(received && text(received.content).includes(prepared.manifestSha256),
              'Next Main consumes the actual preparation tool receipt');
          }
        }
        const delta = call ? { role: 'assistant', tool_calls: [{
          index: 0, id: call[0], type: 'function',
          function: { name: call[1], arguments: JSON.stringify(call[2]) },
        }] } : { role: 'assistant', content: report
          ? JSON.stringify({ summary: '已保留原帧名并检查加工；完整还原未验收。' })
          : '原帧顺序经Main实际检查并加工，完整游戏未验收。' };
        let reply = '';
        for (const final of [false, true]) reply += 'data: ' + JSON.stringify({
          id: 'explicit-unbilled-image-layout-fixture',
          choices: [{ index: 0, delta: final ? {} : delta,
            finish_reason: final ? call ? 'tool_calls' : 'stop' : null }],
          ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } : {}),
        }) + '\n\n';
        reply += 'data: [DONE]\n\n';
        wire.reply = { body: reply, bytes: Buffer.byteLength(reply), sha256: hash(reply) };
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
      } catch (error) {
        errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
        if (!res.headersSent) res.writeHead(500);
        res.end('{}');
      }
    });
    let gatewayBodies: ReturnType<typeof captureNativeGatewayBodies> = [];
    t.after(async () => {
      const finalGoal = local?.workflows.goal(owner, sessionId);
      await local?.app.close(); await api?.app.close(); executor?.close();
      upstream.closeAllConnections();
      if (upstream.listening) await new Promise<void>(resolve => upstream.close(() => resolve()));
      await writeFile(join(dir, 'evidence.private.json'), JSON.stringify({
        protocol: 'lightmao-ordered-image-layout-native-v1', runtime, dir,
        owner, projectId, sessionId, taskId, projectRoot, runs, pairs, wires, gatewayBodies,
        childManifest, imported, inspected, prepared, before, after: await identities(), errors,
        goal: finalGoal, paidCalls: 0,
        syntheticBackendCandidate: true, syntheticReferenceAndReview: true,
        grantsAcceptance: false, fullGoalComplete: false,
      }, null, 2), { mode: 0o600, flag: 'wx' });
      console.log(JSON.stringify({ evidence: join(dir, 'evidence.private.json'), runtime, requests: wires.length }));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    api = await createApi({ dataDir: join(dir, 'api'), demo: true, permissionMode: 'full',
      arkKey: 'explicit-unbilled-image-layout-fixture',
      arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port });
    gatewayBodies = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const agentDir = join(dir, 'agent');
    local = await createLocalAgent({ dataDir: agentDir, apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    executor = new IsolatedExecutor(agentDir);
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    const inject = async (method: 'GET' | 'POST', url: string, payload?: object) => {
      const response = await local.app.inject({ method, url, headers, payload });
      assert.equal(response.statusCode, 200, response.body); return response.json();
    };
    await inject('GET', '/local/bootstrap');
    const project = await inject('POST', '/local/projects', { name: 'Ordered image handoff protocol', engine: 'Web' });
    projectId = project.id; projectRoot = project.root;
    sessionId = (await inject('POST', '/local/sessions', { projectId })).id;
    await mkdir(join(projectRoot, 'docs'));
    const contract = JSON.stringify({ entry: 'index.html', modules: {
      assets: { owner: 'assets', paths: ['handoffs/assets/'], exports: [] },
    } });
    await writeFile(join(projectRoot, 'docs/game-contract.json'), contract);
    goal = local.workflows.create(owner, sessionId, projectId,
      '制作游戏，接入现有有序素材并核验完整玩法、画面、动作与声音', 'ark', { evidencePolicy: 'artifact' });
    reference = {
      id: randomUUID(), projectId, name: 'Explicit unbilled reference fixture',
      mime: 'video/mp4', sha256: hash('explicit authored reference'), bytes: 27,
      createdAt: new Date().toISOString(), status: 'ready',
      frames: [{ id: 'frame-1', seconds: 0, sha256: hash('explicit authored sample'), bytes: 23 }],
      audios: [], analyses: [], width: 8, height: 8,
    };
    local.store.put('reference-media', owner, { ...reference, ownerId: owner });
    const run = async () => {
      const start = await inject('POST', '/local/sessions/' + sessionId + '/runs',
        { prompt: '继续', mode: 'ark', workMode: 'goal', goalId: goal.id, referenceIds: [reference.id] });
      const deadline = Date.now() + 35000;
      while (local.store.get<Run>('run', start.id, owner)?.status === 'running' &&
          Date.now() < deadline && !errors.length) await delay(20);
      assert.deepEqual(errors, []);
      const complete = local.store.get<Run>('run', start.id, owner)!;
      assert.equal(complete.status, 'completed', complete.error);
      runs.push(complete); return complete;
    };
    const parent = await run();
    const acceptance = '交接至少两格有序动画帧，Main负责同字节检查加工及完整游戏验收';
    local.collaboration.setPlan(owner, sessionId, projectId, {
      objective: goal.objective, milestones: ['Original ordered PNG handoff'],
      roles: [{ id: 'assets', name: 'Ordered image source', kind: 'implementer',
        capabilities: ['project', 'image', 'perception'], writePaths: ['handoffs/assets/'],
        deliveryContract: acceptance }],
    });
    const orchestrationId = hash('ordered-image-layout:' + projectId);
    const baselineRoot = join(agentDir, 'collaboration-baselines', owner, orchestrationId, 'project');
    await mkdir(join(baselineRoot, '..'), { recursive: true }); await cp(projectRoot, baselineRoot, { recursive: true });
    const baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
    const delegated = await local.collaboration.delegate(owner, login.token, sessionId, projectId, parent.id, 'ark',
      { roleId: 'assets', objective: '交付有序动作PNG候选', acceptance, writePaths: ['handoffs/assets/'] },
      'native-ordered-image-delegate', { orchestrationId, baselineRoot,
        sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: hash(contract), sourceSha256: baseline.sha256 } });
    taskId = delegated.id;
    const task = await local.collaboration.wait(owner, projectId, taskId, 25);
    assert.deepEqual(errors, []); assert.equal(task.status, 'reported', task.summary);
    assert.equal(task.changes.length, 1);
    const branch = local.store.get<any>('project', taskId, owner)!;
    const path = task.changes[0].path, original = await readFile(join(branch.root, path));
    childManifest = { path, sha256: hash(original), bytes: original.length,
      root: branch.root, data: JSON.parse(original.toString()) };
    assert.equal(childManifest.sha256, task.changes[0].after);
    assert.deepEqual(childManifest.data.assets[0].layout.names, names);
    phase = 'main'; step = 0; await run();
    assert(prepared);
    const manifest = JSON.parse(await readFile(join(projectRoot, prepared.manifestPath), 'utf8'));
    assert.deepEqual(manifest.frames.map((v: any) => v.name), names);
    assert.equal(hash(await readFile(join(branch.root, path))), childManifest.sha256);
    await assert.rejects(readFile(join(projectRoot, path)), { code: 'ENOENT' });
    assert.notEqual(local.workflows.goal(owner, sessionId)?.status, 'completed');
    assert.equal(local.store.list('playtest', owner).length, 0);
  });
