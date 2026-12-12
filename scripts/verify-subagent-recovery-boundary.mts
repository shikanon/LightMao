// Real file-worker and SQLite boundaries; runChild is an unbilled local stub.
// The driver SIGKILLs workers at authenticated host boundaries and retains DBs.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Store } from '../packages/shared/store.ts';
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const [command = 'source', scenario = 'attempt-boundary', rootArg] = process.argv.slice(2);
const workspace = resolve(import.meta.dirname, '..');
const load = (runtime: string, file: string) => import(pathToFileURL(join(workspace,
  runtime === 'source' ? file.replace(/\.js$/, '.ts') : 'dist/' + file.replace(/^apps\//, ''))).href);
const file = 'modules/gameplay.js', original = 'export const state = "original";\n',
  privateCode = 'export const state = "saved-once";\n';
const savedMessages: any[] = [{ role: 'user', content: 'ORIGINAL_FULL_TRANSCRIPT', timestamp: 1 }];
const state: any = { facts: [], unknowns: [], attempts: [], next: [],
  externalTasks: [{ kind: 'generation', requestId: 'original-unbilled-request',
    jobId: 'original-unbilled-job', assetIds: ['original-unbilled-asset'], status: 'completed' }],
  assetHandoffs: [] };

if (command === 'worker') {
  const runtime = process.env.LM_RECOVERY_RUNTIME!, phase = scenario, root = rootArg!;
  // Production distributes one bundled server, not individual internal modules.
  // Obtain the actual compiled service from that host; only runChild is stubbed.
  const local = runtime === 'dist'
    ? await (await load(runtime, 'apps/agent/server.js')).createLocalAgent({
      dataDir: root, apiUrl: 'http://127.0.0.1:9', tickMs: 3600000 }) : undefined;
  const { CollaborationService } = runtime === 'source'
    ? await load(runtime, 'apps/agent/collaboration.js') : { CollaborationService: local.collaboration.constructor };
  const { ProjectService } = await load('source', 'apps/agent/projects.js');
  const { IsolatedExecutor } = await load('source', 'apps/agent/isolation.js');
  const { GroundTruthService } = await load('source', 'apps/agent/ground-truth.js');
  const { captureEngineSnapshot } = await load('source', 'apps/agent/engine-files.js');
  const { bindSubagentMemory } = await load('source', 'apps/agent/subagent-memory.js');
  const { WorkflowService } = await load('source', 'apps/agent/workflows.js');
  const hosted = local?.collaboration.options;
  const store = local?.store || new Store(join(root, 'local.sqlite')),
    projects = hosted?.projects || new ProjectService(store, root),
    executor = hosted?.executor || new IsolatedExecutor(root),
    groundTruth = hosted?.groundTruth || new GroundTruthService(store, root);
  let config: any, service: any;
  const send = (type: string, data: any) => process.send?.({ type, phase, data });
  const hold = (signal: AbortSignal) => new Promise<void>((_, reject) => {
    const abort = () => reject(Error('Unbilled worker aborted'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    assert((await executor.ready()).available);
    if (phase === 'first') {
      const owner = randomUUID(), sessionId = randomUUID(), at = new Date().toISOString();
      const project = await projects.create(owner,
        { name: 'Native recovery transaction', engine: 'Web', description: '' });
      await mkdir(join(project.root, 'modules'));
      await mkdir(join(project.root, 'docs'));
      await writeFile(join(project.root, file), original);
      const contract = '{"version":1,"module":"modules/gameplay.js"}\n';
      await writeFile(join(project.root, 'docs/game-contract.json'), contract);
      const parent = { id: randomUUID(), ownerId: owner, sessionId, projectId: project.id, status: 'running',
        mode: 'demo', workMode: 'goal', prompt: 'Preserve whole-game obligations', text: '', startedAt: at };
      const workflow = local?.workflows || new WorkflowService(store);
      const created = workflow.create(owner, sessionId, project.id, parent.prompt, 'demo', {});
      const goal = { ...created, currentRunId: parent.id };
      store.put('run', owner, { ...parent, goalId: goal.id });
      store.put('agent-goal', owner, goal);
      const orchestrationId = sha(randomUUID()),
        baselineRoot = join(root, 'collaboration-baselines', owner, orchestrationId, 'project');
      await mkdir(join(baselineRoot, '..'), { recursive: true });
      const baseline = await captureEngineSnapshot(executor, project.root, baselineRoot,
        20000, new AbortController().signal, 'web');
      config = { owner, sessionId, projectId: project.id, parentId: parent.id, goalId: goal.id,
        sourceBinding: { sourceSha256: baseline.sha256, contractPath: 'docs/game-contract.json',
          contractSha256: sha(contract) }, orchestrationId, baselineRoot };
    } else {
      config = JSON.parse(await readFile(join(root, 'config.private.json'), 'utf8'));
      const goal = store.get<any>('agent-goal', config.goalId, config.owner)!;
      const parent = store.get<any>('run', config.parentId, config.owner)!;
      store.put('run', config.owner, { ...parent, status: 'interrupted', endedAt: new Date().toISOString() });
      const next = { ...parent, id: randomUUID(), status: 'running', startedAt: new Date().toISOString() };
      store.put('run', config.owner, next);
      store.put('agent-goal', config.owner, { ...goal, status: 'active', currentRunId: next.id });
      config.parentId = next.id;
    }
    const childOptions = { store, projects, executor, groundTruth, dataDir: root,
      reconcileRecovery: async () => ({ canResume: true }), // No real external provider is used.
      runChild: async (ctx: any) => {
        await ctx.assertLive();
        if (phase === 'first') {
          config.taskId = ctx.task.id;
          await writeFile(join(root, 'config.private.json'), JSON.stringify(config), { flag: 'wx', mode: 0o600 });
          store.put('fixture-effect', config.owner, { id: 'one-local-write', count: 1,
            requestId: 'original-unbilled-request', jobId: 'original-unbilled-job' });
          await executor.file(ctx.project.root, true, 'write_file', { path: file, content: privateCode }, ctx.signal);
          await ctx.saveTranscript(savedMessages, 7, 'request_boundary');
          await ctx.updateMemory(ctx.memoryContext().revision, state, ctx.signal);
        } else {
          assert(ctx.restored);
          assert.deepEqual(ctx.restored.messages, phase === 'final' && process.env.LM_RECOVERY_SCENARIO === 'checkpoint-commit'
            ? [...savedMessages, { role: 'user', content: 'LATEST_COMMITTED_TRANSCRIPT', timestamp: 2 }] : savedMessages);
          assert.deepEqual(ctx.restored.state.externalTasks, state.externalTasks);
          assert.equal(await readFile(join(ctx.project.root, file), 'utf8'), privateCode);
          assert.equal(store.get<any>('fixture-effect', 'one-local-write', config.owner)?.count, 1);
          if (phase === 'checkpoint-commit') {
            const publisher = (service.memories as any).publishCheckpoint.bind(service.memories);
            (service.memories as any).publishCheckpoint = async (binding: any, checkpoint: any, signal: AbortSignal) => {
              if (checkpoint.boundary.turn === 12) {
                send('ready', { checkpoint, task: service.get(config.owner, config.projectId, config.taskId),
                  transactionOpen: store.db.isTransaction });
                await hold(signal);
              }
              return publisher(binding, checkpoint, signal);
            };
            await ctx.saveTranscript([...savedMessages,
              { role: 'user', content: 'LATEST_COMMITTED_TRANSCRIPT', timestamp: 2 }], 12, 'request_boundary');
          }
        }
        const task = service.get(config.owner, config.projectId, ctx.task.id),
          memory = service.memories.restore(bindSubagentMemory(config.owner, task, { actorId: task.agentId }));
        send(phase === 'final' ? 'complete' : 'ready', {
          task, checkpoint: memory.checkpoint, externalTasks: memory.state.externalTasks,
          effect: store.get('fixture-effect', 'one-local-write', config.owner),
          source: await readFile(join(ctx.project.root, file), 'utf8'),
        });
        if (phase !== 'final') await hold(ctx.signal);
        return { summary: 'Preserved private work; Main integration and whole-game acceptance remain unverified.', turns: ctx.task.turns };
      },
    };
    if (local) {
      service = local.collaboration;
      Object.assign(service.options, { runChild: childOptions.runChild,
        reconcileRecovery: childOptions.reconcileRecovery });
    } else service = new CollaborationService(childOptions);
    if (phase === 'first') {
      service.setPlan(config.owner, config.sessionId, config.projectId, {
        objective: 'Preserve original assignment', milestones: ['Main verification'],
        roles: [{ id: 'gameplay', name: 'Gameplay', kind: 'implementer', capabilities: ['project'],
          writePaths: ['modules/'] }],
      });
      await service.delegate(config.owner, 'unbilled', config.sessionId, config.projectId,
        config.parentId, 'demo', { roleId: 'gameplay', objective: 'Original private assignment',
          acceptance: 'Main verification still required', writePaths: ['modules/'] }, undefined,
        { sourceBinding: config.sourceBinding, orchestrationId: config.orchestrationId, baselineRoot: config.baselineRoot });
    } else {
      await service.resume(config.owner, 'unbilled', config.sessionId, config.projectId,
        config.parentId, 'demo', config.taskId);
      const final = await service.wait(config.owner, config.projectId, config.taskId, 25);
      if (phase === 'final') {
        assert.equal(final.status, 'reported', final.summary);
        if (local) await local.app.close();
        else { await service.close(); await groundTruth.close(); await executor.close(); store.close(); }
        process.disconnect();
      } else throw Error('Boundary was not reached: ' + final.summary);
    }
  } catch (e) {
    send('failure', { error: e instanceof Error ? e.stack : String(e),
      task: config?.taskId && store.get('subagent-task', config.taskId, config.owner) });
    if (local) await local.app.close();
    else { await service?.close(); await groundTruth.close(); await executor.close(); store.close(); }
    process.exitCode = 1; process.disconnect();
  }
} else {
  assert(['source', 'dist'].includes(command));
  assert(['attempt-boundary', 'checkpoint-commit'].includes(scenario));
  const runtime = command, root = await realpath(await newVerificationRun('subagent-recovery'));
  const captures: any[] = [], processLogs: any[] = [];
  let failure: string | undefined;
  const run = (phase: string, kill: boolean) => new Promise<any>((done, reject) => {
    const child = fork(import.meta.filename, ['worker', phase, root], {
      cwd: workspace, env: { ...process.env, LM_RECOVERY_RUNTIME: runtime, LM_RECOVERY_SCENARIO: scenario, TMPDIR: '/tmp' },
      execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stdout = '', stderr = '', message: any;
    child.stdout!.on('data', bytes => stdout += bytes); child.stderr!.on('data', bytes => stderr += bytes);
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Error('Boundary worker exceeded deadline')); }, 45000);
    child.on('message', (m: any) => {
      captures.push(m); message = m;
      if (m.type === 'ready' && kill) child.kill('SIGKILL');
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      clearTimeout(timer); processLogs.push({ phase, code, signal, stdout, stderr });
      if (!message || message.type === 'failure') reject(Error(JSON.stringify(message) || stderr));
      else if (kill && signal !== 'SIGKILL') reject(Error('Expected actual SIGKILL at boundary'));
      else if (!kill && code !== 0) reject(Error(stderr));
      else done(message);
    });
  });
  try {
    const first = await run('first', true), second = await run(scenario, true), final = await run('final', false);
    assert.equal(second.data.task.id, first.data.task.id);
    assert.equal(final.data.task.id, first.data.task.id);
    assert.equal(final.data.task.runtimeAttempt.number, 3);
    assert.equal(final.data.checkpoint.boundary.attemptId, final.data.task.runtimeAttempt.id);
    assert.deepEqual(final.data.externalTasks, first.data.externalTasks);
    assert.equal(final.data.effect.count, 1);
    if (scenario === 'checkpoint-commit')
      assert.equal(second.data.task.memory.checkpointId, second.data.checkpoint.id);
  } catch (e) { failure = e instanceof Error ? e.stack : String(e); }
  const store = new Store(join(root, 'local.sqlite'));
  const rows = store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  store.close();
  const originals = [];
  for (const path of ['scripts/verify-subagent-recovery-boundary.mts', 'apps/agent/collaboration.ts',
    'apps/agent/subagent-memory.ts', 'apps/agent/subagent-recovery.ts',
    ...(runtime === 'dist' ? ['dist/agent/server.js'] : [])])
    originals.push({ path, sha256: sha(await readFile(join(workspace, path))) });
  const evidence = { protocol: 'native-subagent-recovery-boundary-v1', runtime, scenario,
    root, captures, processLogs, rows, originals, passed: !failure, failure,
    fixtureAuthored: true, childModelStub: true, realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false };
  const path = join(root, 'evidence.private.json'), bytes = JSON.stringify(evidence, null, 2) + '\n';
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ evidence: path, sha256: sha(bytes), runtime, scenario, passed: !failure, failure }));
  if (failure) process.exitCode = 1;
}
