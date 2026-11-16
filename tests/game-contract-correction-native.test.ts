import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import type { PerceptionJob, ReferenceMedia } from '../packages/shared/perception.ts';
import {
  GameContractReviewService, type GameContractReviewInput,
  type GameContractModelRequest, type GameContractDecision,
} from '../apps/agent/game-contract-review.ts';
import { findPreviousGameContractCorrection } from '../apps/agent/game-contract-correction.ts';
import { GameCollaborationOrchestrator } from '../apps/agent/game-collaboration-orchestrator.ts';
import { gameContractWriteGuard } from '../apps/agent/game-contract-gate.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const reply = (content: unknown) => ({
  httpStatus: 200,
  responseText: JSON.stringify({
    choices: [{ finish_reason: 'stop',
      message: { role: 'assistant', content: JSON.stringify(content) } }],
  }),
});
function decision(request: GameContractModelRequest, reject = true): GameContractDecision {
  const view = JSON.parse(request.messages[1].content);
  return {
    decision: reject ? 'reject' : 'approve',
    summary: 'Protocol fixture only: recorded selection count differs from the actual observation.',
    contradictions: reject ? [{
      contractPaths: ['/observedFacts/0/count'],
      claim: 'The contract declares two visible selection slots.',
      conflict: 'The selected observation describes three visible selection slots.',
      sourceRefs: view.availableSources.filter((s: any) => ['contract', 'vision'].includes(s.kind)),
    }] : [],
    unknowns: [],
    understanding: [
      { fact: 'Preserve the selected reference.', classification: 'constraint', critical: true,
        sourceRefs: view.availableSources.filter((s: any) => s.kind === 'goal') },
      ...view.references[0].analyses.map((analysis: any) => ({
        fact: analysis.result.observations[0].text, classification: 'observed', critical: true,
        sourceRefs: [analysis.sourceRef],
      })),
    ],
    sourceRefs: view.availableSources,
  };
}
async function fixture(fn: (f: {
  dir: string; input: GameContractReviewInput; store: () => Store;
  restart: () => Store; addEvidence: () => void;
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-contract-correction-'));
  let store = new Store(join(dir, 'private.sqlite'));
  const time = new Date().toISOString();
  const projectId = randomUUID(), sessionId = randomUUID(), refId = randomUUID(), jobId = randomUUID();
  const media: ReferenceMedia = {
    id: refId, projectId, name: 'Protocol fixture reference', mime: 'video/mp4',
    sha256: hash('source bytes'), bytes: 1000, status: 'ready', createdAt: time,
    width: 320, height: 480, durationSeconds: 2, hasVideo: true, hasAudio: false,
    frames: [{ id: 'frame-0', seconds: 0, bytes: 100, sha256: hash('frame bytes') }],
    audios: [], analyses: [{ jobId, purpose: 'vision', status: 'completed' }],
  };
  const job: PerceptionJob = {
    id: jobId, projectId, sessionId, runId: 'analysis', requestId: 'fixture',
    model: 'unpaid-protocol-fixture', purpose: 'vision', status: 'completed',
    createdAt: time, updatedAt: time, sourceVersion: media.sha256,
    inputSha256: hash('input receipt'), outputSha256: hash('output receipt'),
    inputManifest: [{ id: 'reference-frame-0', kind: 'image',
      sha256: media.frames[0].sha256, bytes: 100, seconds: 0 }],
    result: { summary: 'Three slots.', observations: [{
      evidenceId: 'reference-frame-0', text: 'Three visible selection slots.', confidence: 0.9,
    }], unknowns: [] },
  };
  const goal: AgentGoal = {
    id: randomUUID(), projectId, sessionId,
    objective: '根据所选录屏完整复刻可玩的浏览器游戏，保留玩法、画面、动画和声音。',
    provider: 'ark', status: 'active', contractHash: hash('canonical user request'),
    evidencePolicy: 'playtest', maxRounds: 12, rounds: 1, noProgressRounds: 0,
    revision: 1, evidence: [], createdAt: time, updatedAt: time,
    currentRunId: 'parent', userConstraints: [],
  };
  const text = JSON.stringify({
    observedFacts: [{ count: 2, source: 'frame-0' }], reference: { id: refId },
    modules: {
      'gameplay/engine.js': ['createState', 'update'],
      'runtime/render.js': ['createRenderer', 'render'],
      'main.js': ['integrate'],
    }, entry: 'index.html',
  });
  const input: GameContractReviewInput = {
    owner: 'owner', token: 'unpaid-fixture-token', projectId, sessionId, goal,
    parentRunId: 'parent', engine: 'web',
    contract: { path: 'docs/game-contract.json', text, sha256: hash(text), writeRunId: 'parent' },
    selectedReferenceIds: [refId], references: [{ ownerId: 'owner', media }],
    perceptions: [{ ownerId: 'owner', job }],
  };
  try {
    await fn({
      dir, input, store: () => store,
      restart: () => { store.close(); return store = new Store(join(dir, 'private.sqlite')); },
      addEvidence: () => {
        const extra = structuredClone(job);
        extra.id = randomUUID();
        extra.outputSha256 = hash('another output receipt');
        extra.result!.observations[0].text = 'Three selected cards still appear in a later observation.';
        media.analyses!.push({ jobId: extra.id, purpose: 'vision', status: 'completed' });
        input.perceptions = [...input.perceptions, { ownerId: input.owner, job: extra }];
      },
    });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('valid correction survives a failed additive evidence review and restart without a provider replay', async () =>
  fixture(async f => {
    let calls = 0;
    const invoke = async (request: GameContractModelRequest) => {
      calls++;
      return reply(calls === 1 ? decision(request) : { invalid: 'protocol fixture' });
    };
    const first = await new GameContractReviewService({ store: f.store(), invoke }).review(f.input);
    assert.equal(first.status, 'rejected');
    f.addEvidence();
    const current = await new GameContractReviewService({ store: f.store(), invoke }).review(f.input);
    assert.equal(current.status, 'invalid');
    const records = JSON.stringify(f.store().list('game-contract-review-result', 'owner'));
    const correction = findPreviousGameContractCorrection(f.store(), f.input, current)!;
    assert(correction);
    assert.equal(correction.priorReviewId, first.reviewId);
    assert.equal(correction.currentReviewId, current.reviewId);
    assert.equal(correction.grantsImplementation, false);
    assert.equal(correction.grantsAcceptance, false);
    const restarted = f.restart();
    assert.equal((await new GameContractReviewService({ store: restarted, invoke }).review(f.input)).status,
      'invalid');
    assert.deepEqual(findPreviousGameContractCorrection(restarted, f.input, current), correction);
    assert.equal(JSON.stringify(restarted.list('game-contract-review-result', 'owner')), records);
    assert.equal(calls, 2);
  }));

for (const mode of ['approved', 'none', 'unknown'] as const)
  test('correction requires a valid prior rejection: ' + mode, async () => fixture(async f => {
    const first = new GameContractReviewService({
      store: f.store(), invoke: async request => {
        if (mode === 'unknown') throw Error('fixture lost return');
        return reply(mode === 'none' ? { malformed: true } : decision(request, false));
      },
    });
    await first.review(f.input);
    f.addEvidence();
    const current = await new GameContractReviewService({
      store: f.store(), invoke: async () => reply({ malformed: true }),
    }).review(f.input);
    assert.equal(findPreviousGameContractCorrection(f.store(), f.input, current), undefined);
  }));

for (const change of ['owner', 'project', 'session', 'user', 'source', 'reference',
  'observation', 'metadata', 'write-witness', 'corrupt-response', 'corrupt-result'] as const)
  test('changed or corrupt evidence cannot authorize a correction: ' + change, async () => fixture(async f => {
    await new GameContractReviewService({
      store: f.store(), invoke: async request => reply(decision(request)),
    }).review(f.input);
    f.addEvidence();
    if (change === 'observation') f.input.perceptions[0].job.result!.observations[0].text = 'Two slots.';
    if (change === 'metadata') f.input.references[0].media.width = 640;
    if (change === 'reference') {
      f.input.references[0].media.sha256 = hash('different movie');
      for (const wrapper of f.input.perceptions)
        wrapper.job.sourceVersion = f.input.references[0].media.sha256;
    }
    const current = await new GameContractReviewService({
      store: f.store(), invoke: async () => reply({ malformed: true }),
    }).review(f.input);
    if (change === 'owner') f.input.owner = 'another-owner';
    if (change === 'project') f.input.projectId = randomUUID();
    if (change === 'session') f.input.sessionId = randomUUID();
    if (change === 'user') f.input.goal.objective += ' Changed requirement.';
    if (change === 'source') {
      f.input.contract.text += '\n';
      f.input.contract.sha256 = hash(f.input.contract.text);
    }
    if (change === 'write-witness') f.input.contract.writeRunId = 'another-writer';
    const store = f.store();
    const reader = {
      db: store.db,
      get: <T>(kind: string, id: string, owner?: string): T | undefined => {
        const row = store.get<any>(kind, id, owner);
        if (row && kind === (change === 'corrupt-response'
          ? 'game-contract-review-response' : change === 'corrupt-result'
            ? 'game-contract-review-result' : 'never')) row.sha256 = hash('corrupt');
        return row;
      },
    };
    assert.equal(findPreviousGameContractCorrection(reader, f.input, current), undefined);
  }));

test('an unknown latest submission retains its status and permits only the proven old correction', async () =>
  fixture(async f => {
    await new GameContractReviewService({
      store: f.store(), invoke: async request => reply(decision(request)),
    }).review(f.input);
    f.addEvidence();
    let calls = 0;
    const invoke = async () => { calls++; throw Error('fixture transport unknown'); };
    const service = new GameContractReviewService({ store: f.store(), invoke });
    const current = await service.review(f.input);
    assert.equal(current.status, 'unknown');
    assert(findPreviousGameContractCorrection(f.store(), f.input, current));
    assert.equal((await service.review(f.input)).status, 'unknown');
    assert.equal(calls, 1);
  }));

test('a witnessed advisory plan change is separate from the old domain correction', async () =>
  fixture(async f => {
    await new GameContractReviewService({
      store: f.store(), invoke: async request => reply(decision(request)),
    }).review(f.input);
    const anchors = [{ id: 'repair', text: 'Correct the identity', acceptance: 'Review current source' }];
    const body = { id: f.input.goal.id, goalId: f.input.goal.id,
      objective: f.input.goal.objective, anchors, provenance: 'initial-model-plan',
      at: new Date().toISOString() };
    const sha256 = hash(JSON.stringify(body));
    f.store().put('goal-outline', 'owner', { ...body, sha256 });
    Object.assign(f.input.goal, { acceptanceAnchors: anchors, outlineHash: sha256,
      acceptanceAnchorProvenance: 'initial-model-plan' });
    f.addEvidence();
    const current = await new GameContractReviewService({
      store: f.store(), invoke: async () => reply({ malformed: true }),
    }).review(f.input);
    assert.equal(findPreviousGameContractCorrection(f.store(), f.input, current)
      ?.unreviewedAdvisoryPlan?.outlineSha256, sha256);
    f.input.goal.acceptanceAnchorProvenance = 'approved-plan';
    assert.equal(findPreviousGameContractCorrection(f.store(), f.input, current), undefined);
  }));

test('real automatic collaboration retains the failed review, permits contract repair and blocks game implementation', async () =>
  fixture(async f => {
    const store = f.store(), executor = new IsolatedExecutor(f.dir);
    const projects = new ProjectService(store, f.dir);
    const groundTruth = new GroundTruthService(store, f.dir);
    const project = await projects.create('owner', { name: 'Correction gate', engine: 'Web', description: '' });
    f.input.projectId = project.id;
    f.input.goal.projectId = project.id;
    for (const ref of f.input.references) ref.media.projectId = project.id;
    for (const job of f.input.perceptions) job.job.projectId = project.id;
    const parent: Run = {
      id: 'parent', projectId: project.id, sessionId: f.input.sessionId,
      goalId: f.input.goal.id, mode: 'ark', workMode: 'goal', status: 'running',
      prompt: f.input.goal.objective, referenceIds: [...f.input.selectedReferenceIds],
      startedAt: new Date().toISOString(), text: '',
    };
    store.put('agent-goal', 'owner', f.input.goal);
    store.put('run', 'owner', parent);
    const writer = createProjectTools(project.root, ['write_file'], executor)[0];
    const args = { path: f.input.contract.path, content: f.input.contract.text };
    const result = await writer.execute('write-contract', args, new AbortController().signal);
    new ToolContextArchive(store).save({
      ownerId: 'owner', projectId: project.id, sessionId: f.input.sessionId, runId: parent.id,
    }, { id: 'write-contract', name: 'write_file', arguments: args }, result, false,
    new Date().toISOString());
    let starts = 0, calls = 0;
    const collaboration = new CollaborationService({
      store, dataDir: f.dir, executor, projects, groundTruth,
      runChild: async () => { starts++; throw Error('No dispatch before valid review'); },
    });
    const invoke = async (request: GameContractModelRequest) => {
      calls++;
      return reply(calls === 1 ? decision(request) : { malformed: true });
    };
    const orchestrator = new GameCollaborationOrchestrator({
      store, dataDir: f.dir, executor, projects, collaboration,
      reviewContract: context => new GameContractReviewService({ store, invoke })
        .review({ ...f.input, ...context }),
    });
    const input = {
      owner: 'owner', token: f.input.token, project: project.id, parentRun: parent.id,
      session: f.input.sessionId, mode: 'ark' as const, engine: 'web' as const,
      objective: f.input.goal.objective, referenceIds: f.input.selectedReferenceIds,
      goalId: f.input.goal.id, authorized: true,
    };
    try {
      assert.equal((await orchestrator.ensure(input)).nextAction, 'correct_contract');
      f.addEvidence();
      const blocked = await orchestrator.ensure(input);
      assert.equal(blocked.status, 'waiting_contract');
      assert.equal(blocked.nextAction, 'correct_contract');
      assert.equal(blocked.contractReview?.status, 'invalid');
      assert.equal(blocked.contractCorrection?.grantsImplementation, false);
      assert.equal(starts, 0);
      assert.equal(collaboration.tasks('owner', f.input.sessionId).length, 0);
      const gate = {
        goal: { goalId: f.input.goal.id, contractHash: f.input.goal.contractHash!,
          objective: f.input.goal.objective, userConstraints: [] },
        referenceIds: f.input.selectedReferenceIds, collaborationEnabled: true,
        hasPlan: false, taskCount: 0,
        automatic: { goalId: f.input.goal.id, contractHash: f.input.goal.contractHash!, result: blocked },
      };
      assert.equal(gameContractWriteGuard(gate, {
        name: 'edit_file', arguments: { path: f.input.contract.path },
      }), undefined);
      assert.equal(gameContractWriteGuard(gate, {
        name: 'write_file', arguments: { path: 'project.godot' },
      })?.code, 'GAME_CONTRACT_REQUIRED');
      assert.equal((await readFile(join(project.root, f.input.contract.path), 'utf8')),
        f.input.contract.text);
      assert.equal(calls, 2);
    } finally {
      await collaboration.close();
      await groundTruth.close();
      await executor.close();
    }
  }));
