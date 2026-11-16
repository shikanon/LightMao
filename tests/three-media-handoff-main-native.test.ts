import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadReferenceRuntime, authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { threeMediaOutput } from '../apps/agent/game-three-media-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { AgentGoal, AgentPlan, GenerationJob, Run, ToolDetail } from '../packages/shared/types.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : JSON.stringify(v);
function sse(res: ServerResponse, id: string, call?: [string, object]) {
  const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
    function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
    : { role: 'assistant', content: '保留封存动作来源；素材安装不代表游戏绘制、动作或整局音频验收。' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const final of [false, true]) res.write('data: ' + JSON.stringify({
    id: 'explicit-unpaid-three-handoff-fixture',
    choices: [{ index: 0, delta: final ? {} : delta,
      finish_reason: final ? call ? 'tool_calls' : 'stop' : null }],
    ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } : {}),
  }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

// Native installation lifecycle, beginning at an explicitly scoped assembly
// authorization. The completed backend candidate is synthetic, not a paid
// generation. Child handoff, Main import, transparent extraction, final-wire
// claim, isolated installation and following HTTP request are all real.
// This does not assert automatic motion plan admission, placement or fidelity.
for (const boundary of ['valid', 'wrong-mode', 'wrong-sha', 'goal-change', 'plan-path-change',
  'main-change', 'manifest-change', 'atlas-change', 'lease-change', 'permission-change'] as const) {
  test('ordinary native Main sealed Three motion installation: ' + boundary,
    { skip: process.platform !== 'darwin', timeout: 90000 }, async t => {
    const dir = await realpath(await mkdtemp('/tmp/lm-three-handoff-main-'));
    const runtime = await loadReferenceRuntime(process.env.LIGHTMAO_THREE_HANDOFF_NATIVE_RUNTIME_ROOT,
      process.env.LIGHTMAO_THREE_HANDOFF_NATIVE_RUNTIME_SHA256);
    let api: Awaited<ReturnType<typeof runtime.createApi>> | undefined;
    let local: Awaited<ReturnType<typeof runtime.createLocalAgent>> | undefined;
    let executor: IsolatedExecutor | undefined;
    let owner = '', projectId = '', sessionId = '', taskId = '', mainRunId = '', nextRunId = '', projectRoot = '';
    let phase = 'parent', phaseCount = 0;
    let goal: AgentGoal, job: GenerationJob, originalTask: any, prepared: any, installed: any;
    let scopedPlan: AgentPlan;
    const source = 'export function draw(){return "native fixture";}\n';
    const errors: string[] = [], upstreamBodies: any[] = [];
    let gatewayBodies: ReturnType<typeof captureNativeGatewayBodies> = [];
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = JSON.parse(raw);
        const system = body.messages.filter((m: any) => m.role === 'system')
          .map((m: any) => text(m.content)).join('\n');
        const child = system.includes('你是 LightMao 的独立子 Agent');
        const choice = typeof body.tool_choice === 'object' ? body.tool_choice.function?.name : undefined;
        upstreamBodies.push({ phase: child ? 'child' : phase, body: raw, bytes: Buffer.byteLength(raw), sha256: hash(raw) });
        if (child) {
          assert(body.tools.some((tool: any) => tool.function.name === 'write_game_asset_handoff'));
          const task = local!.collaboration.tasks(owner, sessionId).find((v: any) => v.role.id === 'assets')!;
          job = { ...job, sessionId: task.id, requestId: (task.runtimeAttempt?.id || task.id) + ':synthetic-video' };
          api!.store.put('generation', owner, { ...job, ownerId: owner });
          sse(res, 'native-child-handoff', ['write_game_asset_handoff', { pack: 'motion', entries: [{ videoJobId: job.id }] }]);
          return;
        }
        if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end('data: ' + JSON.stringify({ id: 'unpaid-progress-fixture', choices: [{
            index: 0, delta: { role: 'assistant', content: JSON.stringify({ summary: '安装链路已记录；保真未验收。' }) },
            finish_reason: 'stop',
          }] }) + '\n\ndata: [DONE]\n\n');
          return;
        }
        if (phase === 'after-drift') {
          assert.equal(++phaseCount, 1);
          const failure = body.messages.find((m: any) => m.role === 'tool' &&
            m.tool_call_id === 'native-main-install');
          assert(failure && text(failure.content).includes('[工具失败]'),
            'Next ordinary Main round must consume the original externally invalidated call');
          assert(!system.includes('LIGHTMAO_GAME_ASSET_MOTION_RUNTIME_V1'));
          sse(res, 'native-after-drift-report');
          return;
        }
        if (['media', 'install'].includes(phase) && phaseCount === 0 &&
            !['import_generated_asset', 'prepare_game_asset'].includes(choice ?? '') &&
            !body.tools.some((tool: any) => tool.function.name === 'prepare_game_asset')) {
          sse(res, 'native-load-' + phase, ['load_capabilities', { groups: ['image', 'video'] }]);
          return;
        }
        const n = ++phaseCount;
        if (phase === 'parent') {
          sse(res, 'native-parent-' + n, n === 1 ? ['update_plan', {
            steps: [{ id: 'whole-game-validation', text: '核验实际输入、生成素材、连续动作与完整同步音频',
              acceptance: '保留完整原目标；安装不授予验收', status: 'in_progress' }],
          }] : undefined);
          assert(n <= 2);
        } else if (phase === 'media') {
          assert(n <= 3);
          if (n === 1) {
            assert.equal(choice, 'import_generated_asset');
            sse(res, 'native-main-import', ['import_generated_asset', {}]);
          } else if (n === 2) {
            const args = { fps: 4, keyColor: '#00ff00' };
            sse(res, 'native-main-extraction', ['prepare_game_asset', choice === 'prepare_game_asset' ? args : {
              ...args, sourcePath: `assets/generated/handoff/${job.asset!.sha256}.mp4`,
              expectedSourceSha256: job.asset!.sha256,
              outputDir: `assets/generated/handoff/${job.asset!.sha256}-frames`,
              kind: 'ultimate_video', usage: 'animation', background: 'auto',
            }]);
          } else {
            const detail = local!.store.list<ToolDetail>('tool-detail', owner)
              .find(d => d.toolCallId === 'native-main-extraction')!;
            assert(detail && !detail.isError);
            prepared = JSON.parse(JSON.parse(local!.store.get<any>('tool-payload', detail.id, owner)!.text).result.content[0].text);
            assert.equal(prepared.technicalPassed, true);
            assert.equal(prepared.frameCount, 4);
            assert(raw.includes(prepared.manifestSha256));
            sse(res, 'native-media-done');
          }
        } else {
          assert.equal(phase, 'install'); assert(n <= 2);
          if (n === 1) {
            assert.equal(choice, 'prepare_game_asset');
            assert.deepEqual(body.tools.map((tool: any) => tool.function.name), ['prepare_game_asset']);
            assert.deepEqual(body.tools[0].function.parameters, { type: 'object', properties: {}, additionalProperties: false });
            assert.equal(body.parallel_tool_calls, false);
            assert(system.includes('LIGHTMAO_GAME_ASSET_MOTION_RUNTIME_V1'));
            assert(system.includes('three-runtime'));
            assert(system.includes('不能借Canvas绘制诊断验收'));
            assert(system.includes(prepared.manifestSha256));
            assert(system.includes('完整同步音频'));
            const output = threeMediaOutput(prepared.manifestSha256);
            if (boundary === 'goal-change')
              local!.workflows.amend(owner, sessionId, '新增原生边界验证约束：先核对最新角色动作，再接入。');
            if (boundary === 'plan-path-change')
              local!.workflows.plan(owner, sessionId, projectId, { steps: scopedPlan.steps.map(step =>
                step.id.startsWith('motion-assembly-')
                  ? { ...step, editTarget: { path: 'src/another-entry.js', contextPaths: [prepared.manifestPath] } }
                  : step) });
            if (boundary === 'main-change')
              await writeFile(join(projectRoot, 'src/game.js'), '// concurrent Main source\n');
            if (boundary === 'manifest-change')
              await writeFile(join(projectRoot, prepared.manifestPath),
                await readFile(join(projectRoot, prepared.manifestPath), 'utf8') + '\n');
            if (boundary === 'atlas-change') {
              const atlas = prepared.committedFiles.find((file: any) => /\/atlas-\d{3}\.png$/u.test(file.path));
              assert(atlas);
              await writeFile(join(projectRoot, atlas.path), Buffer.from('concurrent atlas bytes'));
            }
            if (boundary === 'lease-change')
              local!.collaboration.leases.acquire(owner, projectId, 'independent-fixture-writer', [output.outputDir + '/']);
            if (boundary === 'permission-change') {
              const project = local!.store.get<any>('project', projectId, owner)!;
              local!.store.put('project', owner, { ...project, access: 'read', revision: project.revision + 1 });
            }
            sse(res, 'native-main-install', ['prepare_game_asset', boundary === 'wrong-mode'
              ? { mode: 'canvas-runtime' } : boundary === 'wrong-sha'
                ? { expectedSourceSha256: '0'.repeat(64) } : {}]);
          } else if (n === 2) {
            const detail = local!.store.list<ToolDetail>('tool-detail', owner)
              .find(d => d.toolCallId === 'native-main-install')!;
            assert(detail);
            const archive = JSON.parse(local!.store.get<any>('tool-payload', detail.id, owner)!.text);
            if (boundary !== 'valid') {
              assert.equal(detail.isError, true, 'Changed authority or binding must reject the original installation');
              assert.equal(archive.isError, true);
              const received = body.messages.findLast((m: any) => m.role === 'tool' &&
                m.tool_call_id === 'native-main-install');
              assert(received && text(received.content).includes('[工具失败]'));
              await assert.rejects(readFile(join(projectRoot, threeMediaOutput(prepared.manifestSha256).path)), { code: 'ENOENT' });
              sse(res, 'native-rejected-install-done');
              return;
            }
            assert.equal(detail.isError, false);
            installed = JSON.parse(archive.result.content[0].text);
            assert.equal(installed.protocol, 'lightmao-three-atlas-v1');
            assert.equal(archive.arguments.mode, 'three-runtime');
            assert.equal(installed.manifestSha256, prepared.manifestSha256);
            assert.equal(installed.path, threeMediaOutput(prepared.manifestSha256).path);
            assert.equal(installed.grantsAcceptance, false);
            assert(raw.includes(installed.sha256));
            assert(raw.includes('loadThreeAtlas'));
            assert(!system.includes('LIGHTMAO_GAME_MOTION_WIRING_V1'));
            assert(!system.includes('LIGHTMAO_GAME_ASSET_MOTION_RUNTIME_V1'), 'Claim must not replay installation');
            // The next real wire consumes the installation receipt. Current
            // module bytes are independently checked after native execution.
            sse(res, 'native-install-done');
          }
        }
      } catch (e) {
        errors.push(e instanceof Error ? e.stack ?? e.message : String(e));
        if (!res.headersSent) res.writeHead(500);
        res.end('{}');
      }
    });
    t.after(async () => {
      if (local) {
        await writeFile(join(dir, 'evidence.private.json'), JSON.stringify({
          protocol: 'lightmao-native-three-handoff-main-fixture-v1', boundary, dir,
          owner, projectId, sessionId, taskId, mainRunId, nextRunId, projectRoot, originalTask,
          scopedPlan, prepared, installed, upstreamBodies, gatewayBodies, errors,
          runtime: runtime.identity,
          exitAuthentication: runtime.identity.mode === 'frozen-release'
            ? await authenticateReferenceRuntime(runtime.identity.root, runtime.identity.sha256) : undefined,
          details: local.store.list('tool-detail', owner), toolPayloads: local.store.list('tool-payload', owner),
          traces: local.store.list('trace-event', owner), traceHeads: local.store.list('trace-head', owner),
          tracePayloads: local.store.list('trace-payload', owner), final: local.store.get('run', mainRunId, owner),
          goal: local.workflows.goal(owner, sessionId), paidCalls: 0, fullGoalComplete: false,
          syntheticBackendCandidate: true, scopedAssemblyAuthorizationFixture: true,
          automaticAssemblyAdmissionVerified: false, grantsAcceptance: false,
        }, null, 2), { flag: 'wx', mode: 0o600 });
        console.log(JSON.stringify({ evidence: join(dir, 'evidence.private.json'), boundary, requests: upstreamBodies.length }));
      }
      await local?.app.close(); await api?.app.close(); executor?.close();
      upstream.closeAllConnections();
      if (upstream.listening) await new Promise<void>(resolve => upstream.close(() => resolve()));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    api = await runtime.createApi({ dataDir: join(dir, 'api'), demo: true, permissionMode: 'full',
      arkKey: 'explicit-unpaid-three-fixture',
      arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port });
    gatewayBodies = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const agentDir = join(dir, 'agent');
    local = await runtime.createLocalAgent({ dataDir: agentDir, apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    const inject = async (method: 'GET' | 'POST', url: string, payload?: object) => {
      const r = await local!.app.inject({ method, url, headers, payload });
      assert.equal(r.statusCode, 200, r.body); return r.json();
    };
    await inject('GET', '/local/bootstrap');
    const project = await inject('POST', '/local/projects', { name: 'Scoped Three motion lifecycle', engine: 'Three.js' });
    projectId = project.id; projectRoot = project.root;
    sessionId = (await inject('POST', '/local/sessions', { projectId })).id;
    await mkdir(join(projectRoot, 'src'));
    await writeFile(join(projectRoot, 'src/game.js'), source);
    await writeFile(join(projectRoot, 'index.html'), '<!doctype html><script type="module" src="./src/game.js"></script>');
    await mkdir(join(projectRoot, 'docs'));
    const contract = JSON.stringify({ entry: 'index.html', modules: {
      assets: { owner: 'assets', paths: ['handoffs/assets/'], exports: [] },
    } });
    await writeFile(join(projectRoot, 'docs/game-contract.json'), contract);
    goal = local.workflows.create(owner, sessionId, projectId,
      '开发Three.js游戏，继续当前素材接入，核验实际输入、生成素材、连续动作与完整同步音频', 'ark', { evidencePolicy: 'playtest' });
    const waitRun = async (id: string) => {
      const deadline = Date.now() + 35000;
      while (local!.store.get<Run>('run', id, owner)?.status === 'running' && Date.now() < deadline && !errors.length)
        await delay(20);
      assert.deepEqual(errors, []);
      const run = local!.store.get<Run>('run', id, owner)!;
      assert.equal(run.status, 'completed', run.error);
      return run;
    };
    const run = async () => {
      const start = await inject('POST', '/local/sessions/' + sessionId + '/runs',
        { prompt: '继续', mode: 'ark', workMode: 'goal', goalId: goal.id });
      if (phase === 'after-drift') nextRunId = start.id;
      else mainRunId = start.id;
      return waitRun(start.id);
    };
    const parent = await run();
    // Real moving color-key video, never a mocked extraction result.
    const mediaRoot = join(dir, 'synthetic-source'); await mkdir(mediaRoot);
    executor = new IsolatedExecutor(agentDir);
    const sandbox = await executor.ready();
    assert.equal(sandbox.available, true, sandbox.error);
    for (let index = 0; index < 8; index++) {
      const data = Buffer.alloc(32 * 32 * 4);
      for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++)
        data.set(x >= 6 + index && x < 14 + index && y >= 6 && y < 24
          ? [255, 0, 0, 255] : [0, 255, 0, 255], (y * 32 + x) * 4);
      await writeFile(join(mediaRoot, 'frame-' + index + '.png'), encodePng({ width: 32, height: 32, data }));
    }
    const ffmpeg = await detectFfmpeg(); assert(ffmpeg);
    await runMediaProcess(executor, ffmpeg, mediaRoot, ['-v', 'error', '-framerate', '8', '-i', 'frame-%d.png',
      '-frames:v', '8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', 'motion.mp4']);
    const video = await readFile(join(mediaRoot, 'motion.mp4'));
    const asset = await api.assets.upload(owner, 'synthetic-motion.mp4', 'video/mp4', video);
    const createdAt = new Date().toISOString();
    job = { id: randomUUID(), projectId, sessionId: randomUUID(), requestId: randomUUID() + ':synthetic-video',
      kind: 'video', status: 'completed', name: 'Explicit synthetic moving foreground',
      model: 'explicit-unpaid-ffmpeg-fixture', asset, createdAt, updatedAt: createdAt,
      sourceReferenceAssetId: randomUUID(), sourceReferenceSha256: hash('synthetic-head') };
    local.collaboration.setPlan(owner, sessionId, projectId, {
      objective: goal.objective, milestones: ['Hand off source motion; preserve all runtime and fidelity obligations'],
      roles: [{ id: 'assets', name: 'Motion asset source', kind: 'implementer', capabilities: ['project', 'video'],
        writePaths: ['handoffs/assets/'], deliveryContract: '交付本子任务已完成的videoJobId及参考首帧；动作与透明度由Main实际核验。' }],
    });
    const orchestrationId = hash('native-three-motion-baseline:' + projectId);
    const baselineRoot = join(agentDir, 'collaboration-baselines', owner, orchestrationId, 'project');
    await mkdir(join(baselineRoot, '..'), { recursive: true }); await cp(projectRoot, baselineRoot, { recursive: true });
    const baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
    const delegated = await local.collaboration.delegate(owner, login.token, sessionId, projectId, parent.id, 'ark',
      { roleId: 'assets', objective: '交付动作视频候选', acceptance: '交付本子任务已完成的videoJobId',
        writePaths: ['handoffs/assets/'] }, 'native-three-motion-delegate', { orchestrationId, baselineRoot,
          sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: hash(contract), sourceSha256: baseline.sha256 } });
    taskId = delegated.id;
    const reported = await local.collaboration.wait(owner, projectId, taskId, 25);
    assert.deepEqual(errors, []); assert.equal(reported.status, 'reported', reported.summary);
    assert.equal(reported.changes.length, 1);
    originalTask = local.collaboration.get(owner, projectId, taskId);
    phase = 'media'; phaseCount = 0; await run();
    assert(prepared);
    const manifestPath = reported.changes[0].path;
    const motionStep: AgentPlan['steps'][number] = {
      id: 'motion-assembly-native-fixture', text: '在原入口接入已核验动作清单，保留完整原目标',
      status: 'in_progress', editTarget: { path: 'src/game.js', contextPaths: [prepared.manifestPath] },
      acceptance: '同源码实际输入触发动画，独立核验生成素材像素、连续动作与完整同步音频',
    };
    // Explicit trusted-host precondition for this lifecycle fixture. It is
    // separately marked in the evidence and does not pretend to be automatic
    // zero-draw/reference placement admission.
    local.store.put('game-asset-motion-plan', owner, {
      id: motionStep.id, taskId, manifestSha256: reported.changes[0].after,
      goalId: goal.id, contractHash: goal.contractHash,
      stepDefinition: goalDigest([motionStep.id, motionStep.text, motionStep.acceptance,
        motionStep.editTarget?.path, motionStep.editTarget?.symbol, motionStep.editTarget?.contextPaths]),
    });
    local.workflows.plan(owner, sessionId, projectId, { steps: [
      motionStep, { ...local.workflows.view(owner, sessionId).plan!.steps[0], status: 'pending' },
    ] });
    scopedPlan = local.workflows.view(owner, sessionId).plan!;
    const preInstallSource = await executor.file<EngineSnapshot>(projectRoot, false, 'fingerprint_project', {});
    assert(preInstallSource.files.some(file => file.path === prepared.manifestPath && file.sha256 === prepared.manifestSha256));
    phase = 'install'; phaseCount = 0; await run();
    if (['main-change', 'manifest-change', 'atlas-change'].includes(boundary)) {
      assert.equal(phaseCount, 1, 'External drift ends the original round before another model call');
      phase = 'after-drift'; phaseCount = 0;
      await run();
      assert.equal(phaseCount, 1);
    }
    assert.equal(await readFile(join(projectRoot, 'src/game.js'), 'utf8'),
      boundary === 'main-change' ? '// concurrent Main source\n' : source);
    if (boundary === 'valid') {
      assert(installed);
      assert.equal(hash(await readFile(join(projectRoot, installed.path))), installed.sha256);
    } else {
      assert.equal(installed, undefined);
      await assert.rejects(readFile(join(projectRoot, threeMediaOutput(prepared.manifestSha256).path)), { code: 'ENOENT' });
    }
    assert.equal(await readFile(join(projectRoot, manifestPath), 'utf8').catch(() => null), null, 'Metadata remains sealed on the child');
    const events = local.store.list<any>('trace-event', owner)
      .filter(e => e.traceId === mainRunId && e.kind === 'goal.asset_handoff_focus.selected');
    const selected = events.map(e => JSON.parse(local!.store.get<any>('trace-payload', e.payloadRef, owner)!.text));
    assert.equal(selected.filter(v => v.mode === 'motion-runtime').length, 1);
    assert.equal(selected.find(v => v.mode === 'motion-runtime').runtime.args.mode, 'three-runtime');
    if (boundary !== 'plan-path-change')
      assert.deepEqual(local.workflows.view(owner, sessionId).plan, scopedPlan);
    assert.equal(local.workflows.goal(owner, sessionId)!.objective, goal.objective);
    assert.notEqual(local.workflows.goal(owner, sessionId)!.status, 'completed');
    assert.equal(local.store.list('playtest', owner).length, 0);
  });
}
