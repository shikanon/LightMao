import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal } from '../packages/shared/types.ts';
import type { PerceptionJob, ReferenceMedia } from '../packages/shared/perception.ts';
import {
  GameContractReviewService,
  snapshotGameContractReviewEvidence,
  verifyProvisionalGameContractReview,
  type GameContractReviewInput,
  type GameContractModelRequest,
} from '../apps/agent/game-contract-review.ts';
import { gameContractReferenceAnalysisIds } from '../apps/agent/reference-window-contract.ts';

const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
function pcmFixture() {
  const bytes = Buffer.alloc(44 + 24000 * 2);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(24000, 24);
  bytes.writeUInt32LE(48000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(48000, 40);
  for (let n = 0; n < 24000; n++)
    bytes.writeInt16LE(Math.round(4096 * Math.sin(n * 2 * Math.PI * 440 / 24000)), 44 + n * 2);
  return bytes;
}

async function fixture(fn: (value: {
  input: GameContractReviewInput; store: Store; overview: PerceptionJob;
  windows: PerceptionJob[];
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-contract-audio-native-'));
  const store = new Store(join(dir, 'isolated.sqlite'));
  const owner = 'protocol-fixture-owner', projectId = randomUUID(), sessionId = randomUUID();
  const createdAt = new Date().toISOString(), sourceVersion = digest('fixture-original-recording');
  const pcm = pcmFixture();
  const media: ReferenceMedia = {
    id: randomUUID(), projectId, name: 'Audio and video protocol fixture',
    mime: 'video/mp4', bytes: 100000, sha256: sourceVersion, status: 'ready',
    createdAt, durationSeconds: 8, width: 540, height: 1168, hasAudio: true,
    frames: [{ id: 'sample-0', sha256: digest('fixture-frame'), bytes: 1000, seconds: 0 }],
    audios: [{ id: 'audio-0', sha256: digest(pcm), bytes: pcm.length,
      offsetSeconds: 0, durationSeconds: 1 }],
    analyses: [],
  };
  const jobBase = {
    projectId, sessionId, runId: randomUUID(), model: 'no-paid-provider-fixture',
    status: 'completed' as const, createdAt, updatedAt: createdAt, sourceVersion,
    inputSha256: digest('fixture-provider-input'), outputSha256: digest('fixture-provider-output'),
  };
  const vision: PerceptionJob = {
    ...jobBase, id: randomUUID(), purpose: 'vision',
    requestId: `reference:${media.id}:vision`,
    inputManifest: [{ id: 'reference-sample-0', kind: 'image',
      sha256: media.frames[0].sha256, bytes: 1000, seconds: 0 }],
    result: { summary: 'One visible phase.', observations: [{
      evidenceId: 'reference-sample-0', confidence: 1, text: 'A visible preparation panel.',
    }], unknowns: ['The submitted image does not establish sound.'] },
  };
  const overview: PerceptionJob = {
    ...jobBase, id: randomUUID(), purpose: 'audio',
    requestId: `reference:${media.id}:audio`,
    inputManifest: [{ id: 'audio-0', kind: 'audio', sha256: digest(pcm), bytes: pcm.length,
      seconds: 0, durationSeconds: 1 }],
    result: { summary: 'Sound in the submitted clip only.', observations: [{
      evidenceId: 'audio-0', confidence: 1, text: 'A steady tone occurs in this audio clip.',
    }], unknowns: ['The rest of the recording has not been heard in this job.'] },
  };
  media.analyses = [
    { purpose: 'vision', jobId: vision.id, status: 'completed' },
    { purpose: 'audio', jobId: overview.id, status: 'completed' },
  ];
  const windows = [2, 5].map((startSeconds) => {
    const id = digest('persisted fixture audio window ' + startSeconds);
    const job: PerceptionJob = {
      ...jobBase, id: randomUUID(), purpose: 'audio', requestId: `reference-window:${id}`,
      inputManifest: [{ id: 'reference-audio', kind: 'audio', sha256: digest(pcm),
        bytes: pcm.length, seconds: startSeconds, durationSeconds: 1 }],
      result: { summary: 'A bounded audio window.', observations: [{
        evidenceId: 'reference-audio', confidence: 1,
        text: `A steady tone in the actual window beginning at ${startSeconds}.`,
      }], unknowns: ['Outside this exact window is not observed.'] },
    };
    store.put('reference-window-observation-intent', owner, {
      id, ownerId: owner, projectId, sessionId, runId: job.runId, referenceId: media.id,
      sourceVersion, requestId: job.requestId, jobId: job.id, purpose: 'audio',
      sample: {
        pipelineVersion: 'reference-audio-window-v1', sourceSha256: sourceVersion,
        decoderSha256: digest('fixture-decoder'),
        window: { startSeconds, durationSeconds: 1 },
        audio: { id: 'reference-audio', offsetSeconds: startSeconds, durationSeconds: 1,
          sha256: digest(pcm), bytes: pcm.length, sampleRate: 24000, channels: 1,
          frameCount: 24000, rms: 0.08, peak: 0.125, silent: false },
      },
    });
    return job;
  });
  const goal: AgentGoal = {
    id: randomUUID(), projectId, sessionId, objective: '完整复刻所选录屏的玩法、画面与声音。',
    provider: 'ark', evidencePolicy: 'playtest', status: 'active',
    contractHash: digest('canonical-fixture-user-goal'),
    maxRounds: 10, rounds: 1, noProgressRounds: 0, revision: 1, evidence: [],
    createdAt, updatedAt: createdAt,
  };
  const text = JSON.stringify({ observedFacts: ['A visible panel and a submitted steady tone.'],
    acceptance: ['Later verify actual game sound against the recording.'] });
  const input: GameContractReviewInput = {
    owner, token: 'no-network-fixture', projectId, sessionId, parentRunId: randomUUID(),
    engine: 'web', goal,
    contract: { path: 'docs/game-contract.json', text, sha256: digest(text), writeRunId: randomUUID() },
    selectedReferenceIds: [media.id], references: [{ ownerId: owner, media }],
    perceptions: [vision, overview, ...windows].map((job) => ({ ownerId: owner, job })),
  };
  store.put('reference-media', owner, { ...media, ownerId: owner });
  try { await fn({ input, store, overview, windows }); }
  finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}

function approval(request: GameContractModelRequest) {
  const snapshot = JSON.parse(request.messages[1].content);
  const ref = snapshot.references[0];
  const goal = snapshot.availableSources.find((source: { kind: string }) => source.kind === 'goal');
  return {
    decision: 'approve', summary: 'The supplied visual and audio facts are understood.',
    contradictions: [], unknowns: [],
    understanding: [
      { fact: 'Preserve the user goal.', classification: 'constraint', critical: true,
        sourceRefs: [goal] },
      ...[...ref.analyses, ...(ref.audioAnalyses || [])].map((analysis: any) => ({
        fact: analysis.result.observations[0].text, classification: 'observed', critical: true,
        sourceRefs: [analysis.sourceRef],
      })),
    ],
    sourceRefs: snapshot.availableSources,
  };
}

test('native contract review receives completed overview audio and two uniquely addressed original audio windows without promoting them to fidelity', async () =>
  fixture(async ({ input, store, overview, windows }) => {
    let calls = 0;
    let observedSnapshot: any;
    const service = new GameContractReviewService({
      store,
      invoke: async (request) => {
        calls++;
        observedSnapshot = JSON.parse(request.messages[1].content);
        assert.deepEqual(request.tools, []);
        return { httpStatus: 200, responseText: JSON.stringify({
          choices: [{ finish_reason: 'stop',
            message: { role: 'assistant', content: JSON.stringify(approval(request)) } }],
        }) };
      },
    });
    const result = await service.review(input);
    const audio = observedSnapshot?.references[0].audioAnalyses;
    assert.equal(audio?.length, 3, 'completed original audio must reach the independent reviewer');
    assert.deepEqual(new Set(audio.map((item: any) => item.sourceRef.id)),
      new Set([overview.id, ...windows.map((job) => job.id)]));
    assert.equal(new Set(audio.flatMap((item: any) =>
      item.clips.map((clip: any) => clip.sourceRef.id))).size, 3);
    assert.deepEqual(audio.flatMap((item: any) =>
      item.clips.map((clip: any) => clip.offsetSeconds)).sort((a: number, b: number) => a - b),
      [0, 2, 5]);
    assert.ok(audio.every((item: any) => item.result.unknowns.length === 1));
    assert.equal(result.status, 'approved', result.reason + '\n' +
      JSON.stringify(store.list<any>('game-contract-review-result', input.owner)
        .map((item) => item.diagnostic)));
    assert.equal((await service.review(input)).reviewId, result.reviewId);
    assert.equal(calls, 1);
    assert.equal(input.goal.evidence.length, 0);
    assert.equal(store.list('audio-assessment', input.owner).length, 0);
    assert.equal(store.list('audio-fidelity-aggregate', input.owner).length, 0);
  }));

test('the native adapter selects known overview and window receipts for both modalities without provider effects', async () =>
  fixture(async ({ input, store, overview, windows }) => {
    const ids = gameContractReferenceAnalysisIds(store, input.owner, input.references[0].media);
    assert.deepEqual(new Set(ids), new Set([
      input.perceptions[0].job.id, overview.id, ...windows.map((job) => job.id),
    ]));
    assert.equal(store.list('game-contract-review-request', input.owner).length, 0);
  }));

for (const mutation of [
  'foreign-owner', 'foreign-project', 'stale-source', 'wrong-purpose', 'running', 'unknown',
  'missing-output-sha', 'wrong-input-sha', 'wrong-request', 'wrong-session', 'wrong-run',
  'comparison-job', 'wrong-bytes', 'wrong-sha', 'wrong-offset', 'wrong-duration',
  'wrong-clip-id', 'unobserved-clip', 'foreign-window-owner', 'foreign-window-project',
  'foreign-window-reference', 'stale-window-source', 'invalid-pcm', 'unbound-window',
] as const) test('native contract audio excludes unverified window: ' + mutation, async () =>
  fixture(async ({ input, store, windows }) => {
    const job = windows[0];
    input.perceptions = input.perceptions.filter((item) =>
      item.job.purpose === 'vision' || item.job.id === job.id);
    const wrapper = input.perceptions.find((item) => item.job.id === job.id)!;
    const id = job.requestId!.slice('reference-window:'.length);
    const intent = store.get<any>('reference-window-observation-intent', id, input.owner)!;
    switch (mutation) {
      case 'foreign-owner': wrapper.ownerId = 'someone-else'; break;
      case 'foreign-project': job.projectId = randomUUID(); break;
      case 'stale-source': job.sourceVersion = digest('other-original'); break;
      case 'wrong-purpose': job.purpose = 'vision'; break;
      case 'running': job.status = 'running'; break;
      case 'unknown': job.status = 'unknown'; break;
      case 'missing-output-sha': delete job.outputSha256; break;
      case 'wrong-input-sha': job.inputSha256 = 'bad'; break;
      case 'wrong-request': job.requestId += '-other'; break;
      case 'wrong-session': job.sessionId = randomUUID(); break;
      case 'wrong-run': job.runId = randomUUID(); break;
      case 'comparison-job': job.referenceVersion = input.references[0].media.sha256; break;
      case 'wrong-bytes': job.inputManifest[0].bytes!++; break;
      case 'wrong-sha': job.inputManifest[0].sha256 = digest('other-pcm'); break;
      case 'wrong-offset': job.inputManifest[0].seconds++; break;
      case 'wrong-duration': job.inputManifest[0].durationSeconds!++; break;
      case 'wrong-clip-id': job.inputManifest[0].id = 'actual-audio'; break;
      case 'unobserved-clip': job.result!.observations[0].evidenceId = 'other-clip'; break;
      case 'foreign-window-owner': intent.ownerId = 'someone-else'; break;
      case 'foreign-window-project': intent.projectId = randomUUID(); break;
      case 'foreign-window-reference': intent.referenceId = randomUUID(); break;
      case 'stale-window-source': intent.sourceVersion = digest('other-original'); break;
      case 'invalid-pcm': intent.sample.audio.frameCount++; break;
      case 'unbound-window': delete intent.jobId; break;
    }
    store.put('reference-window-observation-intent', input.owner, intent);
    const snapshot = snapshotGameContractReviewEvidence(input, store);
    assert.equal(snapshot.references[0].audioAnalyses, undefined);
    assert.ok(snapshot.availableSources.every((source) =>
      source.kind !== 'audio' && source.kind !== 'audio-clip'));
    assert.equal(store.list('game-contract-review-request', input.owner).length, 0);
  }));

for (const mutation of ['wrong-request', 'wrong-clip-sha', 'wrong-clip-duration', 'unobserved-id',
  'reference-comparison', 'duplicate-overview', 'missing-native-audio'] as const)
  test('native contract audio excludes unverified overview: ' + mutation, async () =>
    fixture(async ({ input, store, overview }) => {
      input.perceptions = input.perceptions.filter((item) =>
        item.job.purpose === 'vision' || item.job.id === overview.id);
      switch (mutation) {
        case 'wrong-request': overview.requestId += '-other'; break;
        case 'wrong-clip-sha': overview.inputManifest[0].sha256 = digest('other-pcm'); break;
        case 'wrong-clip-duration': overview.inputManifest[0].durationSeconds!++; break;
        case 'unobserved-id': overview.result!.observations[0].evidenceId = 'reference-audio'; break;
        case 'reference-comparison': overview.referenceVersion = input.references[0].media.sha256; break;
        case 'duplicate-overview': input.perceptions = [...input.perceptions,
          { ownerId: input.owner, job: structuredClone(overview) }]; break;
        case 'missing-native-audio': input.references[0].media.audios = []; break;
      }
      const snapshot = snapshotGameContractReviewEvidence(input, store);
      assert.equal(snapshot.references[0].audioAnalyses, undefined);
      assert.equal(store.list('game-contract-review-request', input.owner).length, 0);
    }));

test('domain approval cannot ignore supplied original audio and use only visual understanding', async () =>
  fixture(async ({ input, store }) => {
    const result = await new GameContractReviewService({
      store, invoke: async (request) => {
        const verdict = approval(request);
        verdict.understanding = verdict.understanding.filter((row: any) =>
          row.sourceRefs.every((source: any) => source.kind !== 'audio'));
        return { httpStatus: 200, responseText: JSON.stringify({
          choices: [{ finish_reason: 'stop',
            message: { role: 'assistant', content: JSON.stringify(verdict) } }],
        }) };
      },
    }).review(input);
    assert.equal(result.status, 'invalid');
    assert.equal(store.get<any>('game-contract-review-result', result.reviewId!, input.owner)
      .diagnostic.code, 'APPROVAL_AUDIO_COVERAGE');
  }));

test('actual audio observations cannot replace missing required recording visuals', async () =>
  fixture(async ({ input, store }) => {
    input.perceptions = input.perceptions.filter((item) => item.job.purpose === 'audio');
    let calls = 0;
    const result = await new GameContractReviewService({
      store, invoke: async () => { calls++; throw Error('must not invoke without visuals'); },
    }).review(input);
    assert.equal(result.status, 'unknown');
    assert.equal(result.failureType, 'evidence');
    assert.equal(calls, 0);
    assert.equal(store.list('game-contract-review-request', input.owner).length, 0);
  }));

test('provisional audio provenance remains original and rejects changed native sample bytes without granting approval', async () =>
  fixture(async ({ input, store, windows }) => {
    const result = await new GameContractReviewService({
      store, invoke: async () => ({ httpStatus: 200, responseText: JSON.stringify({
        choices: [{ finish_reason: 'stop',
          message: { role: 'assistant', content: '{"invalid":true}' } }],
      }) }),
    }).review(input);
    assert.equal(result.status, 'invalid');
    assert.equal(result.failureType, 'protocol');
    assert.ok(verifyProvisionalGameContractReview(store, input, result));
    const id = windows[0].requestId!.slice('reference-window:'.length);
    const native = store.get<any>('reference-window-observation-intent', id, input.owner)!;
    native.sample.audio.sha256 = digest('changed-native-pcm');
    store.put('reference-window-observation-intent', input.owner, native);
    assert.equal(verifyProvisionalGameContractReview(store, input, result), undefined);
    assert.equal(input.goal.evidence.length, 0);
  }));

test('new completed audio evidence creates a separate review while the old unknown request stays byte-identical', async () =>
  fixture(async ({ input, store }) => {
    const completed = input.perceptions;
    input.perceptions = completed.filter((item) => item.job.purpose === 'vision');
    let calls = 0;
    const service = new GameContractReviewService({
      store, invoke: async (request) => {
        calls++;
        if (calls === 1) return { httpStatus: 502, responseText: 'fixture-known-http-failure' };
        return { httpStatus: 200, responseText: JSON.stringify({
          choices: [{ finish_reason: 'stop',
            message: { role: 'assistant', content: JSON.stringify(approval(request)) } }],
        }) };
      },
    });
    const original = await service.review(input);
    const kinds = ['game-contract-review-request', 'game-contract-review-response',
      'game-contract-review-result'];
    const originals = kinds.map((kind) => JSON.stringify(store.get(kind, original.reviewId!, input.owner)));
    input.perceptions = completed;
    const next = await service.review(input);
    assert.equal(next.status, 'approved', next.reason);
    assert.notEqual(next.reviewId, original.reviewId);
    assert.equal((await service.review(input)).reviewId, next.reviewId);
    assert.equal(calls, 2);
    assert.deepEqual(kinds.map((kind) =>
      JSON.stringify(store.get(kind, original.reviewId!, input.owner))), originals);
    assert.equal(input.goal.evidence.length, 0);
  }));
