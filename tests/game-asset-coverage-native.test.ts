import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Agent } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, PlaytestJob, Run, Session } from '../packages/shared/types.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GameAssetSlots, createGameAssetSlotTools } from '../apps/agent/game-asset-slots.ts';
import { readGameAssetCoverage } from '../apps/agent/game-asset-coverage.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
async function fixture(t: TestContext, alias = false) {
  const directory = await mkdtemp(join(tmpdir(), 'lm-contract-asset-coverage-'));
  const store = new Store(join(directory, 'test.sqlite'));
  const executor = new IsolatedExecutor(directory);
  t.after(async () => { await executor.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  assert((await executor.ready()).available, 'coverage must exercise the actual isolated file worker');
  const owner = randomUUID(), sessionId = randomUUID(), goalId = randomUUID(), runId = randomUUID();
  const projects = new ProjectService(store, directory);
  const project = await projects.create(owner, { name: 'Synthetic coverage fixture', engine: 'Web', description: '' });
  const now = new Date().toISOString();
  const session = store.put<Session>('session', owner, {
    id: sessionId, projectId: project.id, title: 'Synthetic fixture', messages: [], transcript: [],
    status: 'idle', createdAt: now, updatedAt: now,
  });
  const goal = store.put<AgentGoal>('agent-goal', owner, {
    id: goalId, projectId: project.id, sessionId, objective: 'Synthetic coverage protocol fixture only',
    provider: 'ark', evidencePolicy: 'playtest', status: 'active', contractHash: sha('original-goal'),
    revision: 1, maxRounds: 0, rounds: 0, noProgressRounds: 0, createdAt: now, updatedAt: now, evidence: [],
  });
  const run = store.put<Run>('run', owner, {
    id: runId, projectId: project.id, sessionId, goalId, mode: 'ark', status: 'completed',
    prompt: 'Synthetic fixture', text: '', startedAt: now, endedAt: now,
  });
  const declarations = [
    { slot: 'hero', path: 'assets/hero.svg', required: true, use: 'Synthetic image, no game acceptance' },
    { slot: 'other', path: 'assets/other.png' },
  ];
  const contract = JSON.stringify(alias ? { assetSlots: declarations } : { assets: { slots: declarations } });
  await mkdir(join(project.root, 'docs'));
  await writeFile(join(project.root, 'docs/game-contract.json'), contract);
  const scope = { sessionId, goalId, runIds: new Set<string>([runId]) };
  const options = { store, projects, executor, owner, projectId: project.id, scope };
  const read = () => readGameAssetCoverage(options);
  const fingerprint = () => executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {});
  const seedPlay = async (patch: Partial<PlaytestJob> = {}) => {
    const source = await fingerprint();
    return store.put<PlaytestJob>('playtest', owner, {
      id: randomUUID(), projectId: project.id, sessionId, runId, requestId: randomUUID(),
      status: 'passed', startedAt: now, endedAt: now, goal: 'Synthetic observation only',
      previewId: randomUUID(), sourceSha256: source.sha256, steps: 2, inputActions: 1, requestIds: [],
      assertions: [],
      resourceLoads: {
        sourceSha256: source.sha256, coverage: 'observed',
        observedFrom: now, observedUntil: now, totalRequests: 1, pendingRequests: 0, omittedRequests: 0,
        entries: [{ path: 'assets/hero.svg', httpStatus: 404, requests: 1 }],
        mediaWithoutObservedRequest: { count: 0, examples: [] },
      }, ...patch,
    });
  };
  return { directory, store, executor, projects, owner, project, scope, session, goal, run,
    read, fingerprint, seedPlay, options, contract };
}

test('actual isolated coverage is read-only and invalidates old HTTP while keeping present missing files', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const original = await f.seedPlay();
  const rows = f.store.db.prepare('SELECT count(*) AS count FROM records').get();
  const before = await f.read();
  assert.equal(before.slots[0].paths[0].http, 'missing_response');
  assert.equal(before.playtest?.id, original.id);
  assert.deepEqual(f.store.db.prepare('SELECT count(*) AS count FROM records').get(), rows);
  await writeFile(join(f.project.root, 'styles.css'), '/* unrelated source edit */');
  const after = await f.read();
  assert.equal(after.playtest, undefined);
  assert.equal(after.slots[0].filePresence, 'missing');
  assert.equal(after.slots[0].paths[0].http, 'not_observed');
  assert.equal(f.store.get<AgentGoal>('agent-goal', f.goal.id, f.owner)?.contractHash, f.goal.contractHash);
  assert.equal(await readFile(join(f.project.root, 'docs/game-contract.json'), 'utf8'), f.contract);
});

test('owner, actual parent Run and current Goal scope reject foreign or historical records', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const valid = await f.seedPlay();
  f.store.put<Run>('run', f.owner, { ...f.run, goalId: 'foreign-goal' });
  assert.equal((await f.read()).playtest, undefined);
  f.store.put<Run>('run', f.owner, f.run);
  f.scope.runIds.clear();
  assert.equal((await f.read()).playtest, undefined);
  f.scope.runIds.add(f.run.id);
  f.store.put<PlaytestJob>('playtest', f.owner, { ...valid, sessionId: 'foreign-session' });
  assert.equal((await f.read()).playtest, undefined);
  f.store.put<PlaytestJob>('playtest', f.owner, valid);
  f.store.put<AgentGoal>('agent-goal', f.owner, { ...f.goal, id: randomUUID() });
  assert.equal((await f.read()).reason, 'coverage_scope_not_current');
  assert.equal((await readGameAssetCoverage({ ...f.options, owner: randomUUID() })).status, 'unavailable');
});

for (const mutation of ['source', 'goal', 'run', 'playtest', 'run-scope'] as const) {
  test(`coverage drops observations when ${mutation} changes across asynchronous collection`, { timeout: 30000 }, async (t) => {
    const f = await fixture(t);
    const play = await f.seedPlay();
    const original = f.executor.file.bind(f.executor);
    let fingerprints = 0;
    f.executor.file = (async (...args: Parameters<typeof original>) => {
      const value = await original(...args);
      if (args[2] === 'fingerprint_project' && ++fingerprints === 2) {
        if (mutation === 'source') return { ...(value as EngineSnapshot), sha256: sha('changed during fingerprint') };
        if (mutation === 'goal') f.store.put<AgentGoal>('agent-goal', f.owner, { ...f.goal, contractHash: sha('new-goal') });
        if (mutation === 'run') f.store.put<Run>('run', f.owner, { ...f.run, goalId: 'foreign' });
        if (mutation === 'playtest') f.store.put<PlaytestJob>('playtest', f.owner, { ...play, status: 'interrupted' });
        if (mutation === 'run-scope') f.scope.runIds.clear();
      }
      return value;
    }) as typeof f.executor.file;
    const result = await f.read();
    assert.equal(result.status, 'unavailable');
    assert.deepEqual(result.slots, []);
    assert.equal(result.grantsAcceptance, false);
  });
}

test('actual Pi dispatch reads alias coverage, writes a synthetic asset and observes fresh presence without approval', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, true);
  const slots = new GameAssetSlots(f.store, f.directory, f.projects, f.executor);
  const [coverage] = createGameAssetSlotTools({
    service: slots, owner: f.owner, project: f.project.id, allowed: ['list_game_asset_slots'],
    coverageScope: () => f.scope, beforeWrite: async () => { throw Error('coverage must never obtain a writer lease'); },
  });
  const writer = createProjectTools(f.project.root, ['write_file'], f.executor)[0];
  const asset = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><circle cx="4" cy="4" r="3" fill="#557744"/></svg>';
  const outcomes: unknown[] = [];
  let requests = 0;
  const errors: string[] = [];
  const upstream = createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      const step = requests++;
      assert.deepEqual(body.tools.map((tool: { function: { name: string } }) => tool.function.name).sort(),
        ['list_game_asset_slots', 'write_file']);
      const tool = step === 0 || step === 2
        ? ['list_game_asset_slots', { view: 'coverage' }] as const
        : step === 1 ? ['write_file', { path: 'assets/hero.svg', content: asset }] as const : undefined;
      const delta = tool ? { role: 'assistant', tool_calls: [{
        index: 0, id: 'coverage-call-' + step, type: 'function',
        function: { name: tool[0], arguments: JSON.stringify(tool[1]) },
      }] } : { role: 'assistant', content: 'Observed current file presence only; original fidelity goal remains unproved.' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [value, finish] of [[delta, null], [{}, tool ? 'tool_calls' : 'stop']]) {
        response.write('data: ' + JSON.stringify({
          id: 'local-unpaid-coverage', object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: value, finish_reason: finish }],
        }) + '\n\n');
      }
      response.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(String(error));
      response.writeHead(500).end('Explicit unpaid fixture rejected the request');
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
  const agent = new Agent({
    initialState: {
      model: gatewayModel(`http://127.0.0.1:${(upstream.address() as { port: number }).port}`),
      systemPrompt: 'Synthetic protocol test. Read current coverage; create the requested synthetic SVG; do not claim game acceptance.',
      tools: [coverage, writer],
    },
    identity: { attribution: null }, streamFn: arkStream('local-unpaid-fixture-only'),
    afterToolCall: async ({ toolCall, result, isError }) => {
      assert(!isError);
      if (toolCall.name === 'list_game_asset_slots')
        outcomes.push(JSON.parse((result.content[0] as { text: string }).text));
      return undefined;
    },
  });
  await agent.prompt('Inspect and repair the synthetic missing file, then inspect again.');
  assert.deepEqual(errors, []);
  assert.equal(requests, 4);
  const [before, after] = outcomes as Awaited<ReturnType<typeof f.read>>[];
  assert.equal(before.counts!.missingRequired, 1);
  assert.equal(after.counts!.missingRequired, 0);
  assert.notEqual(before.sourceSha256, after.sourceSha256);
  assert.equal(after.slots.find(({ slot }) => slot === 'hero')!.paths[0].file!.sha256, sha(asset));
  assert.equal(after.playtest, undefined);
  assert.equal(after.grantsAcceptance, false);
  assert.equal(await readFile(join(f.project.root, 'assets/hero.svg'), 'utf8'), asset);
  assert.equal(f.store.get<AgentGoal>('agent-goal', f.goal.id, f.owner)?.completion, undefined);
  const rejected = await coverage.execute('bad-combination', { view: 'coverage', slotId: randomUUID() });
  assert.equal((rejected.details as { failed?: boolean }).failed, true);
});
