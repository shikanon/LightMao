import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { gamePlaytestExecutionContext } from '../apps/agent/game-playtest-execution-context.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { freezeGameFunctionalSliceContract, installGameFunctionalSliceContractRecords } from '../apps/agent/game-functional-slice-contract.ts';
import { BROWSER_RUNTIME_FILES } from '../apps/agent/browser-runtime.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import type { PlaytestJob } from '../packages/shared/types.ts';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const entry = `<!doctype html><canvas width="64" height="32"></canvas>
<script data-lightmao-playtest type="application/json"></script>
<script type="module">import{hit}from"./game/rules.js";
const canvas=document.querySelector("canvas").getContext("2d"),state={hp:6,count:0,nested:{original:"完整原状态🦊"}};
function publish(){canvas.fillStyle=state.hp===6?"#223344":state.hp===4?"#ee3344":"#33aa88";
canvas.fillRect(0,0,64,32);document.querySelector("[data-lightmao-playtest]").textContent=JSON.stringify({
state,actions:state.count<2?[{id:"attack",label:"Actual authored attack",key:"SPACE",holdMs:20}]:[]});}
addEventListener("keydown",async e=>{if(!e.isTrusted||e.repeat||e.key!==" "||state.count>=2)return;
hit(state);publish();const audio=new AudioContext();await audio.resume();const osc=audio.createOscillator();
const gain=audio.createGain();gain.gain.value=.2;osc.frequency.value=440;osc.connect(gain);
gain.connect(audio.destination);osc.start();osc.stop(audio.currentTime+.6);});publish();</script>`;
const rules = 'export function hit(state){state.hp-=2;state.count++;return{entityId:"authored",phase:"hit"};}\n';
const condition = { field: 'count', op: 'eq', value: 2 };
const declaration = {
  id: 'two-attacks', title: 'Repeated original input fixture', engine: 'web',
  moduleIds: ['entry', 'rules'], eventIds: [], integrationPaths: ['index.html'],
  initialConditions: [{ field: 'hp', op: 'eq', value: 6 }],
  playerInputs: [{ id: 'hit', actionId: 'game:attack', operation: 'PRESS_KEY',
    intent: 'Keep both real original attacks', when: [{ field: 'hp', op: 'gte', value: 4 }] }],
  checks: [
    { id: 'state', kind: 'behavior', inputIds: ['hit'], expectation: 'All original state',
      assertion: condition, expectedEvidence: 'original-state-observation' },
    { id: 'pixels', kind: 'render', inputIds: ['hit'], expectation: 'Real visible pixels',
      when: [condition], captureTargetId: 'twice', expectedEvidence: 'original-rendered-pixels' },
    { id: 'pcm', kind: 'audio', inputIds: ['hit'], expectation: 'Real original PCM',
      when: [condition], expectedSignal: 'audible', expectedEvidence: 'original-pcm' },
  ],
  unknowns: ['Authored fixture only; actual reference/game semantics and continuous audiovisual fidelity unverified.'],
};
const paths = [
  'apps/agent/game-required-rule-runtime.ts', 'apps/agent/game-required-rule-runtime-source.ts',
  'apps/agent/game-functional-slice-source.ts', 'apps/agent/game-playtest-execution-context.ts',
  'apps/agent/game-functional-slice-contract.ts', 'apps/agent/playtest-execution-boundary.ts',
  'apps/agent/playtests.ts', 'apps/agent/playtest-tools.ts', 'apps/agent/playtest-trace.ts',
  'apps/agent/isolation.ts', 'apps/agent/file-worker.ts', 'apps/agent/engine-snapshot.ts',
  'apps/agent/game-required-rule-source.ts', 'packages/shared/wav.ts',
  'apps/agent/tool-context.ts', 'dist/runtime/file-worker.cjs', 'dist/runtime/project-fingerprint-worker.cjs',
  'tests/game-required-rule-runtime-native.test.ts', 'scripts/audit-required-rule-runtime-native.mts',
  ...Object.values(BROWSER_RUNTIME_FILES),
];
const identities = () => Promise.all(paths.map(async path => {
  const bytes = await readFile(resolve(path)); return { path, bytes: bytes.length, sha256: sha(bytes) };
}));

// Direct ordinary tool/service controls with a real OS-isolated browser, real
// trusted input and native captures. Not an SDK/model decision-quality test.
for (const scenario of ['main-complete', 'child-complete', 'user-stop', 'source-restored-write',
  'media-drift', 'environment-drift'] as const) {
  test('complete original runtime byte packet: ' + scenario, {
    skip: process.platform !== 'darwin', timeout: 60000,
  }, async t => {
    const root = await realpath(await mkdtemp('/tmp/lm-required-rule-runtime-native-'));
    const before = await identities();
    const store = new Store(join(root, 'local.sqlite')), executor = new IsolatedExecutor(root);
    const projects = new ProjectService(store, root), workflows = new WorkflowService(store);
    const owner = randomUUID(), session = randomUUID(), runId = randomUUID();
    let job: PlaytestJob | undefined, packet: any, source: EngineSnapshot | undefined, project: any;
    let passed = false, mutation: any, during: string | undefined, environmentRevision = 1;
    let service: PlaytestService | undefined, context: any, task: SubAgentTask | undefined;
    const pages: any[] = [], wires: any[] = [], refusals: any[] = [];
    const provider = createServer(async (request, response) => {
      let body = ''; for await (const chunk of request) body += chunk;
      assert.equal(request.url, '/api/v1/systemone');
      const input = JSON.parse(body), state = input.state[0].text.game_state;
      const answers = Object.fromEntries(Object.entries(input.questions).map(([id, question]: any) => {
        const keys = Object.keys(question.criteria), choice = id === 'operation' ? 'PRESS_KEY' : keys[0];
        return [id, { type: 'choice', choice, confidence: 1,
          probabilities: Object.fromEntries(keys.map((key: string) => [key, key === choice ? 1 : 0])) }];
      }));
      const reply = JSON.stringify({ requestId: randomUUID(), model: 'unpaid-authored-runtime-protocol', answers });
      wires.push({ body, sha256: sha(body), reply, replySha256: sha(reply), originalState: state });
      response.writeHead(200, { 'content-type': 'application/json' }).end(reply);
    });
    t.after(async () => {
      const evidence = { protocol: 'required-rule-runtime-native-control-v1', root, scenario, owner,
        passed, project, job: job && service!.get(owner, job.id), source, packet, pages, wires, refusals, mutation,
        task, identities: before, finalIdentities: await identities(), paidCalls: 0,
        sdkValidated: false, realModelDecisions: 'unverified', grantsAcceptance: false, wholeGameVerified: false };
      await service?.close(); await executor.close();
      provider.closeAllConnections(); await new Promise<void>(done => provider.close(() => done()));
      store.close();
      await writeFile(join(root, 'evidence.private.json'), JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o600 });
      t.diagnostic('Required-rule runtime originals: ' + root);
    });
    await new Promise<void>(done => provider.listen(0, '127.0.0.1', done));
    service = new PlaytestService(store, root, executor, projects,
      'http://127.0.0.1:' + (provider.address() as any).port);
    assert((await executor.ready()).available);
    project = await projects.create(owner, { name: 'Authored full runtime evidence', description: 'No game reference used', engine: 'Web' });
    await mkdir(join(project.root, 'game')); await mkdir(join(project.root, 'docs')); await mkdir(join(project.root, 'assets'));
    const child = scenario === 'child-complete';
    const contractText = JSON.stringify({ entry: 'index.html', observedFacts: ['Explicitly authored free runtime fixture.'],
      ...(child ? { modules: { entry: { path: 'index.html', owner: 'main' },
        rules: { path: 'game/rules.js', owner: 'player' } }, functionalSlices: [declaration] } : {}) });
    const originalFiles = [{ path: 'README.md', bytes: await readFile(join(project.root, 'README.md')) },
      { path: 'index.html', bytes: Buffer.from(entry) },
      { path: 'game/rules.js', bytes: Buffer.from(rules) },
      { path: 'docs/game-contract.json', bytes: Buffer.from(contractText) },
      { path: 'notes.md', bytes: Buffer.from('All non-runtime original text is retained.\\n🦊') },
      { path: 'assets/binary.dat', bytes: Buffer.from([0, 255, 128, 1, 2, 3]) }];
    for (const file of originalFiles) await writeFile(join(project.root, file.path), file.bytes);
    await writeFile(join(root, 'source-originals.json'), JSON.stringify(originalFiles.map(file =>
      ({ path: file.path, data: file.bytes.toString('base64'), sha256: sha(file.bytes), bytes: file.bytes.length }))));
    let goal = workflows.create(owner, session, child ? randomUUID() : project.id,
      'Preserve every source byte, original input occurrence, state, retained pixel and audio sample.', 'ark', {});
    goal = store.put('agent-goal', owner, { ...goal, currentRunId: runId });
    store.put('run', owner, { id: runId, projectId: project.id, sessionId: child ? project.id : session,
      goalId: goal.id, status: 'running', mode: 'ark', workMode: 'goal',
      prompt: goal.objective, text: '', startedAt: new Date().toISOString(), referenceIds: [] });
    source = await executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {});
    if (child) {
      const orchestrationId = randomUUID();
      task = { id: project.id, projectId: goal.projectId, sessionId: session, parentRunId: randomUUID(),
        orchestrationId, window: 0, role: { id: 'player', name: 'Fixture player', kind: 'implementer', responsibility: 'Original input',
          objective: 'Retain inputs', acceptance: 'No semantics claimed', writePaths: ['game/'], dependsOn: [] },
        objective: 'Native authored child fixture', acceptance: 'Keep evidence unknown',
        writePaths: ['game/'], dependsOn: [], status: 'running', changes: [], leases: [], turns: 0, maxTurns: 3,
        summary: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        goalBinding: { goalId: goal.id, contractHash: goal.contractHash! },
        sourceBinding: { sourceSha256: source.sha256, contractSha256: sha(contractText),
          contractPath: 'docs/game-contract.json' },
        runtimeAttempt: { id: runId, number: 1, parentRunId: randomUUID(), startedAt: new Date().toISOString() },
      } as SubAgentTask;
      store.put('subagent-task', owner, task);
      installGameFunctionalSliceContractRecords(store);
      freezeGameFunctionalSliceContract(store, { ownerId: owner, projectId: goal.projectId, sessionId: session,
        orchestrationId, goalId: goal.id, goalContractHash: goal.contractHash!,
        contractSha256: sha(contractText), originalSourceSha256: source.sha256, contractText, snapshot: source,
        engine: 'web', entry: 'index.html', roles: [task.role], mainPaths: ['index.html', 'docs/game-contract.json'] });
    }
    context = gamePlaytestExecutionContext({ store, owner, projectId: project.id,
      sessionId: child ? project.id : session, runId, goalId: goal.id, task,
      backend: 'explicit-free-local-runtime-provider', hostRuntimeVersion: sha('explicit-fixture-runtime'),
      readProject: () => projects.requireAccess(project.id, owner, false, project.root),
      readBootstrap: async () => {
        if (during === 'environment-drift') { environmentRevision++; during = undefined; }
        return { runtimeVersion: 'free-fixture', model: { modelId: 'authored-native-protocol' },
          permissions: { mode: 'custom', revision: environmentRevision }, plugins: [], skills: [] } as any;
      },
      readContract: () => executor.file<string>(project.root, false, 'read_file', { path: 'docs/game-contract.json' }),
    });
    const tools = createPlaytestTools({ service, owner, project: project.id, session: child ? project.id : session,
      run: runId, token: 'explicit-local-fixture', allowed: ['run_browser_playtest', 'read_playtest_log'],
      runs: new Set([runId]), executionContext: context, authorize: async () => {}, authorizeGodot: async () => {} });
    const started = await tools.find(tool => tool.name === 'run_browser_playtest')!.execute('native-start', {
      goal: 'Two actual attacks with full original state', entry: 'index.html', maxSteps: 2,
      viewport: { width: 320, height: 240 }, audioSampleSeconds: 1,
      actionRules: [0, 1].map(count => ({ actionId: 'attack', when: [{ field: 'count', op: 'eq', value: count }] })),
      captureTargets: [{ id: 'twice', all: [condition] }],
      stopWhen: { all: [condition], holdMs: 100 },
      assertions: [{ field: 'hp', op: 'eq', value: 2 }],
    });
    assert(!(started.details as any)?.failed, JSON.stringify(started));
    job = store.list<PlaytestJob>('playtest', owner)[0]; assert(job);
    job = await service.wait(owner, job.id);
    assert.equal(job.status, 'passed', job.error); assert.equal(job.executionBoundary?.status, 'stable');
    const reader = tools.find(tool => tool.name === 'read_playtest_log')!, archive = new ToolContextArchive(store);
    let offset = 0, snapshot: string | undefined, full = '';
    do {
      const result = await reader.execute('packet-' + offset, { jobId: job.id,
        view: 'required-rule-runtime', offset, ...(snapshot ? { snapshot } : {}) });
      assert(!(result.details as any)?.failed, JSON.stringify(result));
      const original = JSON.parse(result.content.filter(part => part.type === 'text').map(part => part.text).join(''));
      const detail = archive.save({ ownerId: owner, projectId: project.id, sessionId: child ? project.id : session, runId },
        { id: 'packet-' + offset, name: reader.name, arguments: { jobId: job.id, view: 'required-rule-runtime', offset } },
        result, false, new Date().toISOString());
      assert(detail.exactPage); const displayed = JSON.parse(detail.summary);
      assert.equal(displayed.text, original.text.slice(0, displayed.text.length));
      assert(displayed.text.length > 0);
      pages.push({ original, displayed, detailId: detail.id });
      full += displayed.text; snapshot = displayed.snapshot;
      if (displayed.nextOffset === null) break;
      assert(displayed.nextOffset > offset); offset = displayed.nextOffset;
    } while (true);
    packet = JSON.parse(full);
    assert.equal(sha(full), snapshot); assert.equal(packet.status, 'collected');
    assert.equal(JSON.stringify(await service.requiredRuleRuntimePacket(owner, job.id, context)), full,
      'The review host accessor must retain the same complete authenticated original runtime');
    assert.equal(packet.source.files.length, originalFiles.length);
    for (const file of originalFiles) assert(Buffer.from(packet.source.files.find((value: any) =>
      value.path === file.path).data, 'base64').equals(file.bytes));
    assert.equal(packet.inputs.transitions.length, 2);
    assert.deepEqual(packet.inputs.transitions.map((value: any) => value.before.state.hp), [6, 4]);
    assert.deepEqual(packet.inputs.transitions.map((value: any) => value.after.state.hp), [4, 2]);
    assert.equal(packet.inputs.transitions[1].after.state.nested.original, '完整原状态🦊');
    assert(packet.captures.length && packet.audio.length && packet.audio[0].pcm.content.bytes > 0);
    if (child) assert.equal(packet.slices[0].inputs[0].declaredInputs[0].matchingOriginalOccurrences.length, 2);
    assert.equal(packet.grantsAcceptance, false); assert.equal(packet.semanticCoverage, 'unknown');
    const saved = store.db.prepare("SELECT kind,id,owner,data FROM records WHERE kind LIKE 'playtest-execution-%' ORDER BY kind,id").all();
    if (!scenario.endsWith('complete')) {
      let rearmSourceWrite: (() => void) | undefined;
      const originalScreenshot = await readFile(join(root, 'playtests', owner, job.id, 'screenshot.png'));
      if (scenario === 'user-stop') store.put('agent-goal', owner, { ...goal, status: 'paused' });
      if (scenario === 'environment-drift') during = scenario;
      if (scenario === 'media-drift') {
        const file = join(root, 'playtests', owner, job.id, 'screenshot.png');
        const changed = Buffer.from(originalScreenshot); changed[changed.length - 1] ^= 1;
        await writeFile(file, changed);
        mutation = { path: file, beforeSha256: sha(originalScreenshot), afterSha256: sha(changed),
          before: originalScreenshot.toString('base64'), after: changed.toString('base64') };
      }
      if (scenario === 'source-restored-write') {
        const file = originalFiles.find(value => value.path === 'notes.md')!;
        await executor.file(project.root, true, 'write_file', { path: file.path, content: 'changed source' });
        await executor.file(project.root, true, 'write_file', { path: file.path, content: file.bytes.toString() });
        // The boundary is scoped to an ongoing read. This completed, restored
        // write precedes the next read and does not invalidate identical bytes.
        const originalCapture = service.capture.bind(service);
        let changed = false;
        rearmSourceWrite = () => { changed = false; };
        service.capture = async (...args) => {
          const value = await originalCapture(...args);
          if (!changed) {
            changed = true;
            await executor.file(project.root, true, 'write_file', { path: file.path, content: 'changed during read' });
            await executor.file(project.root, true, 'write_file', { path: file.path, content: file.bytes.toString() });
          }
          return value;
        };
        mutation = { path: join(project.root, file.path), beforeSha256: sha(file.bytes),
          afterSha256: sha(file.bytes), kind: 'native-write-and-restore-during-read' };
      }
      const refused = await reader.execute('refusal', { jobId: job.id, view: 'required-rule-runtime', offset: 0 });
      refusals.push(refused);
      assert((refused.details as any)?.failed, JSON.stringify(refused));
      rearmSourceWrite?.();
      await assert.rejects(service.requiredRuleRuntimePacket(owner, job.id, context),
        'The whole review host accessor must enforce the same source, authority and media fences');
    }
    assert.deepEqual(store.db.prepare("SELECT kind,id,owner,data FROM records WHERE kind LIKE 'playtest-execution-%' ORDER BY kind,id").all(), saved);
    assert.deepEqual(await identities(), before); assert.equal(workflows.goal(owner, session)?.completion, undefined);
    passed = true;
  });
}
