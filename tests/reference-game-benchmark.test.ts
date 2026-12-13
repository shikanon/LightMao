import test from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { referenceBenchmarkOptions, referenceGamePrompt, referenceGameRunPayload, referenceGameInitialAdmission, referenceGameTeam, referenceGoalIsSettled, referenceProviderKind, referenceRelayTimeout, referenceContinuationLimit, referenceGameCaps } from '../scripts/reference-game-benchmark.ts';
test('engine comparison changes only the requested engine and retains ordinary admission payload and limits', () => {
  assert.equal(referenceBenchmarkOptions([], {}).engine, 'Web');
  assert.deepEqual((['Web', 'Three.js', 'Godot'] as const).map(referenceGameTeam),
    ['game-canvas-2d', 'game-threejs-3d', 'game-godot']);
  for (const engine of ['Three.js', 'Godot'] as const) {
    const options = referenceBenchmarkOptions(['--engine', engine], {});
    assert.equal(options.engine, engine);
    assert.deepEqual(options.caps, referenceGameCaps);
    const payload = referenceGameRunPayload('original-video', engine);
    assert.deepEqual(Object.keys(payload), ['prompt', 'mode', 'referenceIds']);
    assert(payload.prompt.includes(engine));
    assert.equal(payload.prompt.slice(payload.prompt.indexOf('，并通过')), referenceGamePrompt.slice(referenceGamePrompt.indexOf('，并通过')));
  }
  assert.throws(() => referenceBenchmarkOptions(['--engine', 'Unknown'], {}), /engine/);
});

test('a fresh real benchmark submits ordinary input without selecting mode or Goal settings', () => {
  const first = referenceGameRunPayload('selected-original-reference');
  assert.deepEqual(first, {
    prompt: referenceGamePrompt, mode: 'ark', referenceIds: ['selected-original-reference'],
  });
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(first))), ['prompt', 'mode', 'referenceIds']);
  assert.equal(Object.hasOwn(first, 'workMode'), false);
  assert.equal(Object.hasOwn(first, 'goalOptions'), false);
  first.referenceIds.push('local-mutation');
  assert.deepEqual(referenceGameRunPayload('selected-original-reference').referenceIds,
    ['selected-original-reference']);
});

test('admission checks native objective, Run linkage, exact original references and strict evidence', () => {
  const payload = referenceGameRunPayload('original-reference');
  const goal = {
    id: 'actual-goal', objective: payload.prompt, contractHash: 'actual-contract-hash',
    evidencePolicy: 'playtest' as const, visualMinScore: 90, maxRounds: 12, maxMinutes: 60,
  };
  const run = {
    id: 'actual-run', workMode: 'goal' as const, goalId: goal.id,
    expertTeamId: 'game-canvas-2d' as const,
    prompt: payload.prompt, referenceIds: payload.referenceIds.slice(),
  };
  const snapshot = JSON.stringify({ run, goal, payload });
  const admitted = referenceGameInitialAdmission(run, goal, payload, 'game-canvas-2d');
  assert.equal(admitted.valid, true);
  assert.equal(admitted.objective, payload.prompt);
  assert.equal(admitted.contractHash, goal.contractHash);
  assert.equal(admitted.maxRounds, 12);
  assert.equal(admitted.maxMinutes, 60);
  assert.equal(admitted.mediaBudget, null);
  for (const invalid of [
    undefined, { ...goal, objective: 'different-game' },
    { ...goal, id: 'different-goal' }, { ...goal, visualMinScore: 89 },
    { ...goal, evidencePolicy: 'artifact' as const },
  ]) assert.equal(referenceGameInitialAdmission(run, invalid, payload, 'game-canvas-2d').valid, false);
  for (const invalid of [
    { ...run, workMode: 'act' as const }, { ...run, prompt: 'different-request' },
    { ...run, goalId: undefined }, { ...run, referenceIds: [] },
    { ...run, referenceIds: ['different-reference'] },
    { ...run, expertTeamId: 'game-godot' as const },
  ]) assert.equal(referenceGameInitialAdmission(invalid, goal, payload, 'game-canvas-2d').valid, false);
  admitted.runReferenceIds!.push('local-mutation');
  assert.equal(JSON.stringify({ run, goal, payload }), snapshot);
});

test('a reference benchmark starts from the selected MP4 and a generic instruction', () => {
  const options = referenceBenchmarkOptions([], {});
  assert.equal(options.reference, fileURLToPath(new URL('../examples/游戏录屏.mp4', import.meta.url)));
  assert.equal(options.output, undefined);
  assert.equal(options.resume, undefined);
  assert.equal(options.minScore, 90);
  assert(!/仙侠|爬塔|5轮|5波|万象/.test(referenceGamePrompt));
  assert.throws(() => referenceBenchmarkOptions(['--resume', '/tmp/prior', '--preflight-only'], {}));
  assert.throws(() => referenceBenchmarkOptions(['--max-minutes', 'NaN'], {}));
  assert.throws(() => referenceBenchmarkOptions(['--caps', '{"imag":3}'], {}));
  assert.throws(() => referenceBenchmarkOptions(['--caps', '{"video":-1}'], {}));
  assert.equal(referenceBenchmarkOptions(['--caps', '{"video":2}'], {}).caps.video, 2);
  assert.deepEqual(referenceBenchmarkOptions(['--caps={"chat":540}'], {}).capOverrides, { chat: 540 });
  assert.deepEqual(referenceBenchmarkOptions([], {}).capOverrides, {});
});

test('continuations retain charged counts and recheck the prior rejection under explicit cumulative caps', () => {
  const counts = { ...referenceGameCaps, chat: 360, vision: 47, audio: 1 };
  const caps = { ...referenceGameCaps, chat: 360, vision: 48, audio: 8 };
  const prior = { kind: 'chat', reason: 'request-cap' } as const;
  const snapshot = JSON.stringify({ counts, caps, prior });
  assert.deepEqual(referenceContinuationLimit(prior, counts, caps), prior);
  assert.deepEqual(referenceContinuationLimit(prior, counts, { ...caps, chat: 300 }), prior);
  assert.equal(referenceContinuationLimit(prior, counts, { ...caps, chat: 540 }), undefined);
  assert.equal(referenceContinuationLimit({ kind: 'chat', reason: 'wall-time' }, counts, caps), undefined);
  assert.equal(referenceContinuationLimit(undefined, counts, caps), undefined);
  assert.equal(JSON.stringify({ counts, caps, prior }), snapshot);
  const overrides = referenceBenchmarkOptions(['--caps', '{"chat":540}'], {}).capOverrides;
  assert.equal(({ ...caps, ...overrides }).audio, 8, 'omitted caps retain the original total');
  assert.equal(({ ...caps, ...overrides }).vision, 48);
});

test('default audio capacity permits initial windows and output comparisons while explicit old totals stay bounded', () => {
  const options = referenceBenchmarkOptions([], {});
  const counts = { ...referenceGameCaps, audio: 5 };
  const prior = { kind: 'audio', reason: 'request-cap' } as const;
  assert.equal(referenceContinuationLimit(prior, counts, options.caps), undefined,
    'the real fifth initial-audio request must not exhaust a fresh default case');
  assert(options.caps.audio >= 10, 'leave room for reference windows and three paired output checks');
  assert.deepEqual(referenceContinuationLimit(prior, counts, {
    ...options.caps, audio: 4,
  }), prior, 'continuations retain their explicitly stored cumulative limit');
  assert.equal(referenceBenchmarkOptions(['--caps', '{"audio":0}'], {}).caps.audio, 0);
  assert.equal(referenceBenchmarkOptions(['--caps', '{"audio":4}'], {}).caps.audio, 4);
});

test('provider accounting covers reasoning, audiovisual perception, generation and read-only video polls', () => {
  const chat = '/api/v3/chat/completions';
  for (const stream of [true, false]) {
    assert.equal(referenceProviderKind('POST', chat, { stream, messages: [{ content: 'reason' }] }), 'chat');
    for (const [type, kind] of [['image_url', 'vision'], ['video_url', 'vision'], ['input_audio', 'audio']])
      assert.equal(referenceProviderKind('POST', chat, { stream, messages: [{ content: [{ type }] }] }), kind);
  }
  assert.equal(referenceProviderKind('POST', '/api/v1/systemone', {}), 'decision');
  assert.equal(referenceProviderKind('POST', '/api/v3/images/generations', {}), 'image');
  assert.equal(referenceProviderKind('POST', '/api/v3/contents/generations/tasks', {}), 'video');
  assert.equal(referenceProviderKind('GET', '/api/v3/contents/generations/tasks/job-1', {}), 'videoPoll');
  assert.equal(referenceProviderKind('DELETE', '/api/v3/contents/generations/tasks/job-1', {}), undefined);
  assert.equal(referenceProviderKind('POST', '/unknown', {}), undefined);
});

test('the verification relay preserves long streaming output while retaining the overall deadline', () => {
  const started = Date.now(), deadline = started + 45 * 60000;
  assert.equal(referenceRelayTimeout(deadline, started), 45 * 60000);
  assert.equal(referenceRelayTimeout(deadline, started + 3 * 60000), 42 * 60000);
  assert.equal(referenceRelayTimeout(deadline, deadline - 500), 500);
  assert.equal(referenceRelayTimeout(deadline, deadline + 1), 0);
  assert.throws(() => referenceRelayTimeout(Infinity, started), /finite/);
});

test('a pending independent review cannot end a live replication attempt', () => {
  assert.equal(referenceGoalIsSettled({ status: 'reviewing' }), false);
  assert.equal(referenceGoalIsSettled({ status: 'active' }), false);
  assert.equal(referenceGoalIsSettled({ status: 'completed', currentRunId: 'running' }), false);
  assert.equal(referenceGoalIsSettled({ status: 'completed' }), true);
  assert.equal(referenceGoalIsSettled({ status: 'interrupted' }), true);
});

test('an interrupted Goal with pending host reconciliation stays within the live observation window', () => {
  for (const status of ['waiting', 'claimed', 'active'])
    assert.equal(referenceGoalIsSettled({ status: 'interrupted' }, { status }), false);
  for (const status of ['settled', 'held', 'cancelled'])
    assert.equal(referenceGoalIsSettled({ status: 'interrupted' }, { status }), true);
  assert.equal(referenceGoalIsSettled({ status: 'interrupted' }, {
    status: 'waiting', holdKind: 'integrity_violation',
  }), true);
  for (const status of ['paused', 'blocked', 'completed', 'budget_limited'])
    assert.equal(referenceGoalIsSettled({ status }, { status: 'waiting' }), true);
  assert.equal(referenceGoalIsSettled({ status: 'active' }, { status: 'held' }), true);
  assert.equal(referenceGoalIsSettled({ status: 'active', currentRunId: 'inflight' }, {
    status: 'held',
  }), false);
  assert.equal(referenceGoalIsSettled(undefined, { status: 'waiting' }), false);
});
