import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { mainProgressContext } from '../apps/agent/main-progress-context.ts';
import { saveAudioCoverageStatus, readAudioCoverageHandoff } from '../apps/agent/audio-coverage-handoff.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import type { AgentGoal } from '../packages/shared/types.ts';
import type { audioFidelityCoveragePage } from '../apps/agent/audio-fidelity-coverage.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
async function fixture(fn: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup();
  try { await fn(f); } finally { f.store.close(); await rm(f.dir, { recursive: true, force: true }); }
}
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-native-audio-status-'));
  const store = new Store(join(dir, 'local.sqlite'));
  const scope = { ownerId: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(), runId: randomUUID() };
  const referenceId = randomUUID();
  const goal = new WorkflowService(store).create(scope.ownerId, scope.sessionId, scope.projectId,
    '完整复刻已选游戏录屏，保留音轨缺口', 'ark', {}) as AgentGoal;
  goal.runtime = { sourceVersion: sha('complete-project-source') } as AgentGoal['runtime'];
  store.put('agent-goal', scope.ownerId, goal);
  store.put('session', scope.ownerId, { id: scope.sessionId, projectId: scope.projectId,
    messages: [{ referenceIds: [referenceId] }] });
  const registerRun = (runId: string) => store.put('run', scope.ownerId, { id: runId,
    goalId: goal.id, projectId: scope.projectId, sessionId: scope.sessionId, workMode: 'goal' });
  registerRun(scope.runId);
  const page: ReturnType<typeof audioFidelityCoveragePage> = {
    offset: 0, referenceId, sourceVersion: sha('playable-web-source'), referenceVersion: sha('reference-mp4'),
    timelineReceiptId: sha('timeline-id'), timelineReceiptSha256: sha('timeline-receipt'),
    sampleRate: 24000, requiredIntervals: [{ startSample: 0, endSample: 506532 }],
    coveredIntervals: [{ startSample: 0, endSample: 288000 }],
    missingIntervals: [{ startSample: 288000, endSample: 506532 }],
    totalCoveredIntervals: 1, totalMissingIntervals: 1,
    reviews: [{ jobId: randomUUID(), status: 'verified', decision: 'faithful',
      interval: { startSample: 0, endSample: 288000 } },
    { jobId: randomUUID(), status: 'verified', decision: 'uncertain',
      interval: { startSample: 288000, endSample: 506532 } }],
    totalReviews: 2, blockingReviewCount: 1, completeRecordedAudio: false,
    wholeGameAcceptance: false, coverageAuthority: 'verified-current-source-native-audio-reviews-only',
    outputContinuity: {
      version: 'saved-output-audio-continuity-v1', totalParents: 0, parents: [],
      continuousAudiovisualFidelity: false,
      authority: 'reread-native-parent-pcm-and-review-intervals-only',
    },
  };
  let audited = 0;
  const tools = createPerceptionTools({
    owner: scope.ownerId, project: scope.projectId, session: scope.sessionId,
    referenceIds: new Set([referenceId]),
    audioFidelityCoverage: async (ref: string, offset?: number, limit?: number) => {
      audited++;
      assert.equal(ref, referenceId);
      return saveAudioCoverageStatus(store, { ...scope, goalId: goal.id,
        contractHash: goal.contractHash!, projectSourceVersion: goal.runtime!.sourceVersion! },
      page, offset, limit);
    },
    references: {}, playtests: {}, allowed: ['list_references'], runs: new Set([scope.runId]),
  } as any);
  const tool = tools.find((entry) => entry.name === 'list_references')!;
  const archive = new ToolContextArchive(store);
  const request = { view: 'audio_fidelity', referenceId };
  const save = (value: unknown, args: unknown = request, runId = scope.runId) =>
    archive.save({ ...scope, runId }, { id: randomUUID(), name: 'list_references', arguments: args },
      { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} }, false,
      new Date().toISOString());
  const observe = async () => {
    const result = await tool.execute(randomUUID(), request, new AbortController().signal);
    const value = JSON.parse((result.content[0] as { text: string }).text);
    const detail = save(value);
    return { value, detail };
  };
  return { dir, store, scope, goal, page, request, tool, save, observe, registerRun,
    audited: () => audited,
    read: (currentGoal = goal, runId = scope.runId, maxBytes = 6000) =>
      readAudioCoverageHandoff(store, { ...scope, runId }, currentGoal, maxBytes),
    snapshot: () => JSON.stringify(store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all()) };
}

test('native tool status preserves exact gaps and distinct source domains through Main handoff', async () => fixture(async (f) => {
  const { value } = await f.observe();
  assert.equal(f.audited(), 1);
  const before = f.snapshot(), handoff = f.read()!;
  assert.equal(handoff.items.length, 1);
  const item = handoff.items[0] as any;
  assert.equal(item.statusReceiptRef, value.statusReceiptRef);
  assert.deepEqual(item.missingIntervals, f.page.missingIntervals);
  assert.equal(item.blockingReviewCount, 1);
  assert.equal(item.sourceRelation, 'matches_current');
  assert.notEqual(item.projectSourceVersion, item.sourceVersion);
  assert.equal(item.freshlyAudited, false);
  assert.equal(item.grantsAcceptance, false);
  assert.deepEqual(item.reviews.map((row: any) => row.jobId), f.page.reviews.map((row) => row.jobId));
  const input = JSON.parse(mainProgressContext(f.store, f.scope, f.goal)[1].content as string);
  assert.deepEqual(input.receipt.audioCoverageStatus.items, handoff.items);
  assert.equal(f.snapshot(), before);
  assert.throws(() => f.store.db.prepare("UPDATE records SET data=data WHERE kind='audio-coverage-status'").run(),
    /immutable audio coverage status/);
}));

test('later Main rounds retain original observation; source drift and missing tracked source stay historical', async () => fixture(async (f) => {
  await f.observe();
  const nextRun = randomUUID(); f.registerRun(nextRun);
  const next = f.read(f.goal, nextRun)!.items[0] as any;
  assert.equal(next.historicalInvocation, true);
  assert.equal(next.originalRunId, f.scope.runId);
  assert.equal((f.read({ ...f.goal, runtime: { ...f.goal.runtime!, sourceVersion: sha('changed') } })!.items[0] as any)
    .sourceRelation, 'different_source');
  assert.equal((f.read({ ...f.goal, runtime: undefined })!.items[0] as any).sourceRelation, 'current_untracked');
}));

test('altered newest returned page cannot borrow an older intact status', async () => fixture(async (f) => {
  const { value } = await f.observe();
  f.save({ ...value, blockingReviewCount: 0, missingIntervals: [] });
  const handoff = f.read()!;
  assert.deepEqual(handoff.items, []);
  assert.equal(handoff.rejectedArchives, 1);
}));

test('unknown, failed and never-returned native observations create no Main status facts', async () => fixture(async (f) => {
  const result = await f.tool.execute(randomUUID(), f.request, new AbortController().signal);
  assert.equal(f.read(), undefined);
  const value = JSON.parse((result.content[0] as { text: string }).text);
  const detail = f.save(value);
  f.store.put('tool-detail', f.scope.ownerId, { ...detail, state: 'unknown' });
  assert.equal(f.read(), undefined);
}));

test('unselected reference, changed Goal contract and foreign producer do not enter status handoff', async () => fixture(async (f) => {
  const { value } = await f.observe();
  assert.deepEqual(f.read({ ...f.goal, contractHash: sha('amended') })!.items, []);
  const foreignRun = randomUUID();
  f.registerRun(foreignRun);
  f.save(value, f.request, foreignRun);
  assert.deepEqual(f.read()!.items, []);
  f.store.put('session', f.scope.ownerId, { id: f.scope.sessionId,
    projectId: f.scope.projectId, messages: [{ referenceIds: [randomUUID()] }] });
  assert.equal(f.read(), undefined);
}));

test('partial status pages preserve pagination totals; budget omission does not imply coverage', async () => fixture(async (f) => {
  f.page.reviews = f.page.reviews.slice(0, 1);
  f.page.nextOffset = 1;
  const page = saveAudioCoverageStatus(f.store, { ...f.scope, goalId: f.goal.id,
    contractHash: f.goal.contractHash!, projectSourceVersion: f.goal.runtime!.sourceVersion! }, f.page, 0, 1);
  f.save(page, { ...f.request, offset: 0, limit: 1 });
  const item = f.read()!.items[0] as any;
  assert.equal(item.totalReviews, 2);
  assert.equal(item.reviews.length, 1);
  assert.equal(item.nextOffset, 1);
  const limited = f.read(f.goal, f.scope.runId, 10)!;
  assert.deepEqual(limited.items, []);
  assert.equal(limited.omittedForBudget, 1);
  f.save(page, { ...f.request, offset: 1, limit: 1 });
  assert.deepEqual(f.read()!.items, []);
}));

test('native complete reference status still grants no game or continuous-output acceptance', async () => fixture(async (f) => {
  f.page.missingIntervals = [];
  f.page.totalMissingIntervals = 0;
  f.page.blockingReviewCount = 0;
  f.page.completeRecordedAudio = true;
  f.page.audioAssessmentRef = sha('synthetic-aggregate-identity');
  f.page.verifiedVerdictJobCount = 2;
  f.page.reviews[1].decision = 'faithful';
  await f.observe();
  const item = f.read()!.items[0] as any;
  assert.equal(item.audioAssessmentRef, f.page.audioAssessmentRef);
  assert.equal(item.completeRecordedAudio, true);
  assert.equal(item.wholeGameAcceptance, false);
  assert.equal(item.grantsAcceptance, false);
}));

test('unauthorized native audio status requests stop before audit or persistence', async () => fixture(async (f) => {
  const before = f.snapshot();
  const result = await f.tool.execute(randomUUID(), { ...f.request, referenceId: randomUUID() }, new AbortController().signal);
  assert.match((result.content[0] as { text: string }).text, /明确选定/);
  assert.equal(f.audited(), 0);
  assert.equal(f.snapshot(), before);
}));
