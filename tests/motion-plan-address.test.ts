import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { Store } from '../packages/shared/store.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { videoObservationIntentSchema } from '../apps/agent/video-observation.ts';
import { motionPlanAddress, readMotionPlanAddress, readMotionPlanMetadata } from '../apps/agent/motion-plan-address.ts';
import { structuredPlanInput } from '../apps/agent/structured-plan.ts';
import { summarizeToolOutput, TOOL_CONTEXT_LIMITS, ToolContextArchive } from '../apps/agent/tool-context.ts';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ToolCall } from '@earendil-works/pi-ai';
import { motionFixture, motionReply } from './video-motion-review-fixture.ts';
import { normalizeVideoMotionResult } from '../packages/shared/video-motion-review.ts';

function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync('/tmp/lm-motion-address-'), store = new Store(root + '/local.sqlite');
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const f = motionFixture(), c = f.context, owner = 'owner', backend = 'http://127.0.0.1:1';
  const key = { version: 'video-observation-v1', ownerId: owner, backendSha256: goalDigest(backend),
    projectId: c.projectId, sessionId: c.sessionId, mode: 'playtest', sourceVersion: c.sourceVersion,
    originalSha256: c.actual.originalSha256, parentManifestSha256: c.parentManifestSha256,
    playtestId: c.playtestId, clipId: c.clipId, videoReview: 'motion', referenceId: c.referenceId,
    referenceVersion: c.referenceVersion, referenceWindow: { startSeconds: 9, durationSeconds: 1, fps: 5 },
    window: { startSeconds: 2, durationSeconds: 1, fps: 5 } };
  const id = goalDigest(key), intent = videoObservationIntentSchema.parse({
    ...key, id, requestId: 'video-observation:' + id, purpose: 'vision', runId: f.job.runId, jobId: f.job.id,
    windowManifestSha256: c.actual.windowManifestSha256, referenceWindowManifestSha256: c.reference.windowManifestSha256,
    expectedManifest: f.job.inputManifest, inputSha256: f.job.inputSha256, videoMotionReview: c });
  const review = motionReply(c); normalizeVideoMotionResult(review, f.job.inputManifest, []);
  const job = { ...f.job, requestId: intent.requestId, result: {
    summary: 'Unbilled protocol input', observations: [], unknowns: [], videoMotionReview: review } };
  store.put('video-observation-intent', owner, intent);
  const scope = { store, ownerId: owner, backendSha256: key.backendSha256,
    projectId: c.projectId, sessionId: c.sessionId, runIds: new Set([f.job.runId!]),
    referenceIds: new Set([c.referenceId]), job };
  return { store, owner, intent, job, scope, c };
}

test('original intent produces complete structured phase parameters and keeps diagnostic scope', t => {
  const { intent, c, job } = fixture(t), address = motionPlanAddress(intent)!;
  assert.equal(address.protocol, 'motion-plan-address-v1');
  assert.equal(address.grantsAcceptance, false);
  assert.deepEqual(address.read, { tool: 'get_perception_result', parameters: { jobId: job.id } });
  assert.deepEqual(address.target, { kind: 'motion', scope: 'phases', sourceVersion: c.sourceVersion,
    referenceId: c.referenceId, referenceVersion: c.referenceVersion,
    motionContextSha256: goalDigest(c) });
  assert(!('decision' in address.expectedEvidence[0]));
  assert(structuredPlanInput.safeParse({ objective: '保留原片完整开发目标',
    steps: [{ id: 'phase', status: 'in_progress', text: '另一种措辞', acceptance: '原证据',
      action: address.action, target: address.target, expectedEvidence: address.expectedEvidence }] }).success);
});

test('read metadata requires unique original intent and exact owner/backend/session/run/selected reference', t => {
  const f = fixture(t);
  const metadata = readMotionPlanMetadata(f.scope)!;
  assert.deepEqual(Object.keys(metadata), ['motionPlanAddress']);
  assert.deepEqual(f.store.list('video-observation-intent', f.owner), [f.intent]);
  assert.deepEqual(metadata.motionPlanAddress, motionPlanAddress(f.intent));
  for (const change of [
    { ownerId: 'foreign' }, { backendSha256: goalDigest('foreign') },
    { projectId: 'foreign' }, { sessionId: 'foreign' },
    { runIds: new Set<string>() }, { referenceIds: new Set<string>() },
    { job: { ...f.job, inputSha256: goalDigest('foreign') } },
    { job: { ...f.job, videoMotionReview: { ...f.job.videoMotionReview!, contextSha256: goalDigest('foreign') } } },
    { job: { ...f.job, videoMotionReview: undefined } },
  ]) assert.equal(readMotionPlanMetadata({ ...f.scope, ...change }), undefined);
  f.store.put('video-observation-intent', f.owner, { ...f.intent, id: goalDigest('duplicate') });
  assert.equal(readMotionPlanMetadata(f.scope), undefined);
});

test('compact address binds job/read/evidence/source/context without accepting new claims', t => {
  const f = fixture(t), address = motionPlanAddress(f.intent)!;
  assert.deepEqual(readMotionPlanAddress(address, f.job), address);
  for (const change of [
    { protocol: 'foreign' }, { action: 'verify' }, { grantsAcceptance: true }, { accepted: true },
    { target: { ...address.target, scope: 'whole-game' } },
    { target: { ...address.target, referenceId: 'not-a-reference' } },
    { target: { ...address.target, sourceVersion: goalDigest('foreign') } },
    { target: { ...address.target, referenceVersion: goalDigest('foreign') } },
    { target: { ...address.target, motionContextSha256: goalDigest('foreign') } },
    { target: { ...address.target, decision: 'matched' } },
    { expectedEvidence: [{ ...address.expectedEvidence[0], ref: f.c.playtestId }] },
    { expectedEvidence: [{ ...address.expectedEvidence[0], decision: 'matched' }] },
    { expectedEvidence: [...address.expectedEvidence, address.expectedEvidence[0]] },
    { read: { ...address.read, tool: 'inspect_playtest_capture' } },
    { read: { ...address.read, parameters: { jobId: f.c.playtestId } } },
    { read: { ...address.read, parameters: { jobId: f.job.id, waitSeconds: 25 } } },
  ]) {
    const raw = { ...address, ...change };
    assert.equal(readMotionPlanAddress(raw, f.job), undefined);
    assert(!summarizeToolOutput('get_perception_result', JSON.stringify({
      ...f.job, motionPlanAddress: raw,
    }), false).includes('motionPlanAddress='));
  }
  assert.equal(readMotionPlanAddress(address, { ...f.job, videoMotionReview: undefined }), undefined);
});

test('first wrapper and later GET expose identical parseable addresses inside the unchanged summary cap', t => {
  const f = fixture(t), metadata = readMotionPlanMetadata(f.scope)!;
  const read = (name: string, raw: unknown) => {
    const summary = summarizeToolOutput(name, JSON.stringify(raw), false);
    const line = summary.split('\n').find(line => line.startsWith('motionPlanAddress='));
    assert(line, summary);
    const parsed = JSON.parse(line.slice('motionPlanAddress='.length));
    assert.deepEqual(parsed, metadata.motionPlanAddress);
    assert(summary.includes('动作结论 matched'), summary);
    assert(summary.includes('无音频'), summary);
    assert(summary.includes('全部相位/修正与未知读本次原工具归档'), summary);
    assert(summary.length <= TOOL_CONTEXT_LIMITS.result - 220);
  };
  read('inspect_playtest_capture', { job: f.job, intent: f.intent,
    coverage: 'bounded-video-model-samples', audioAnalyzed: false, acceptance: false });
  read('get_perception_result', { ...f.job, ...metadata });
  const wrong = { ...f.job, ...metadata,
    motionPlanAddress: { ...metadata.motionPlanAddress,
      target: { ...metadata.motionPlanAddress.target, motionContextSha256: goalDigest('foreign') } } };
  assert(!summarizeToolOutput('get_perception_result', JSON.stringify(wrong), false).includes('motionPlanAddress='));
  const ordinary = { ...f.job, videoMotionReview: undefined, ...metadata };
  assert(!summarizeToolOutput('get_perception_result', JSON.stringify(ordinary), false).includes('motionPlanAddress='));
});

function historyFixture(t: { after: (fn: () => void) => void }) {
  const f = fixture(t), archive = new ToolContextArchive(f.store);
  const scope = { ownerId: f.owner, projectId: f.c.projectId, sessionId: f.c.sessionId, runId: f.job.runId! };
  const input: AgentMessage[] = [{ role: 'user', content: '继续按原动作观察推进', timestamp: Date.now() }];
  const append = (id: string, name: string, args: ToolCall['arguments'], value: unknown) => {
    const call = { id, name, arguments: args }, at = Date.now();
    input.push({ role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture',
      content: [{ type: 'toolCall', ...call }], stopReason: 'toolUse', timestamp: at,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    const detail = archive.save(scope, call,
      { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} }, false, new Date(at).toISOString());
    input.push({ role: 'toolResult', toolCallId: id, toolName: name,
      ...archive.result(detail), isError: false, timestamp: at });
    return detail;
  };
  const detail = append('video-read', 'get_perception_result', { jobId: f.job.id, waitSeconds: 25 },
    { ...f.job, ...readMotionPlanMetadata(f.scope) });
  for (let i = 0; i < 10; i++) append('other-' + i, 'list_files', { path: 'src/' + i }, 'x'.repeat(1500));
  const snapshot = () => f.store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all();
  const normalize = () => archive.normalize(input, scope, new Set([scope.runId]), { purpose: 'main' });
  return { ...f, archive, scope, detail, input, normalize, snapshot };
}

test('authenticated video GET survives ordinary history pressure as a bounded whole group without changing raw evidence', t => {
  const f = historyFixture(t), before = f.snapshot(), normalized = f.normalize();
  const retained = f.archive.currentContext(normalized).filter(m =>
    m.role === 'toolResult' || m.role === 'assistant' && m.content.some(p => p.type === 'toolCall'));
  assert.equal(retained.length, 2);
  assert.equal(retained[1].role, 'toolResult');
  assert(JSON.stringify(retained).includes('motionPlanAddress='));
  assert(JSON.stringify(retained).includes('不是全动作或同步验收'));
  assert.equal(f.archive.currentContext(retained.map(m => ({ ...m }))).length, 0);
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(f.archive.currentContext(f.normalize()).filter(m => m.role === 'toolResult').length, 1);
  assert.equal(TOOL_CONTEXT_LIMITS.toolHistory, 12000);
  assert.equal(TOOL_CONTEXT_LIMITS.workingSet, 24000);
});

for (const mutation of ['session', 'run', 'call', 'arguments', 'job', 'source', 'context', 'input',
  'manifest', 'missing-intent', 'duplicate-intent', 'failed'])
  test(`video history retention rejects ${mutation} despite cached summary and exact flag`, t => {
    const f = historyFixture(t), d = { ...f.detail };
    const p = f.store.get<{ id: string; text: string }>('tool-payload', d.id, f.owner)!;
    const raw = JSON.parse(p.text), job = JSON.parse(raw.result.content[0].text);
    if (mutation === 'session') d.sessionId = f.c.playtestId;
    if (mutation === 'run') d.runId = f.c.playtestId;
    if (mutation === 'call') d.toolCallId = 'foreign';
    if (mutation === 'arguments') raw.arguments.jobId = f.c.playtestId;
    if (mutation === 'job') job.id = f.c.playtestId;
    if (mutation === 'source') job.sourceVersion = goalDigest('foreign');
    if (mutation === 'context') job.videoMotionReview.contextSha256 = goalDigest('foreign');
    if (mutation === 'input') job.inputSha256 = goalDigest('foreign');
    if (mutation === 'manifest') job.inputManifest[0].sha256 = goalDigest('foreign');
    if (mutation === 'missing-intent') f.store.remove('video-observation-intent', f.intent.id, f.owner);
    if (mutation === 'duplicate-intent')
      f.store.put('video-observation-intent', f.owner, { ...f.intent, id: goalDigest('duplicate') });
    if (mutation === 'failed') { d.state = 'failed'; d.isError = true; raw.isError = true; }
    raw.result.content[0].text = JSON.stringify(job); p.text = JSON.stringify(raw);
    f.store.put('tool-payload', f.owner, p);
    f.store.put('tool-detail', f.owner, { ...d, exactPage: true,
      sha256: createHash('sha256').update(p.text).digest('hex') });
    const before = f.snapshot(), normalized = f.normalize();
    assert.equal(f.archive.currentContext(normalized).filter(m => m.role === 'toolResult').length, 0);
    assert.deepEqual(f.snapshot(), before);
  });
