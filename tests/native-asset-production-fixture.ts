import { createHash, randomUUID } from 'node:crypto';
import type { createApi } from '../apps/api/server.ts';
import type { createLocalAgent } from '../apps/agent/server.ts';
import type { ReferenceMedia } from '../packages/shared/perception.ts';
import type { GenerationJob } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

/** Explicitly authored local protocol inputs. No real generation or perception
 * submission; subsequent inspection, handoff and HTTP reads use real services. */
export async function seedNativeAssetProduction(
  api: Awaited<ReturnType<typeof createApi>>,
  local: Awaited<ReturnType<typeof createLocalAgent>>,
  owner: string,
  reference: ReferenceMedia,
  task: SubAgentTask,
  candidateBytes?: Buffer,
) {
  const at = new Date().toISOString();
  const pixels = (colour: number[]) => encodePng({ width: 8, height: 8,
    data: Buffer.from(Array.from({ length: 64 }, (_, index) => {
      const x = index % 8, y = Math.floor(index / 8);
      return x >= 2 && x <= 5 && y >= 2 && y <= 5 ? colour : [0, 0, 0, 0];
    }).flat()) });
  const anchorBytes = pixels([0, 60, 160, 255]);
  const anchor = await api.assets.upload(owner, 'local-authored-reference.png', 'image/png', anchorBytes);
  const manifest = {
    version: 'reference-frame-png-v2', referenceId: reference.id,
    sourceSha256: reference.sha256, frameId: reference.frames[0].id,
    frameSha256: reference.frames[0].sha256, seconds: reference.frames[0].seconds,
    sourceFrameDimensions: { width: 8, height: 8 }, sampleFrameDimensions: { width: 8, height: 8 },
    resolution: 'native', encoding: 'native-original-video-rgba-png', crop: null,
    outputSha256: anchor.sha256, outputBytes: anchor.size, width: 8, height: 8,
    ffmpegSha256: hash('explicit local fixture decoder'),
    nativeFrame: { observedSeconds: 0 },
  };
  local.store.put('reference-derived-asset-grant', owner, {
    id: anchor.id, ownerId: owner, projectId: task.projectId,
    sessionId: task.sessionId, runId: task.parentRunId, scope: 'model-reference-only',
    manifest, manifestSha256: hash(JSON.stringify(manifest)), createdAt: at,
  });
  const pairs = [];
  for (const [index, colour] of [[220, 40, 40, 255], [40, 220, 80, 255]].entries()) {
    const asset = await api.assets.upload(owner, `local-authored-candidate-${index}.png`, 'image/png',
      index === 0 && candidateBytes ? candidateBytes : pixels(colour));
    const job: GenerationJob = {
      id: randomUUID(), projectId: task.projectId, sessionId: task.id, kind: 'image',
      name: `Local authored candidate ${index}`, model: 'unbilled-seeded-fixture',
      status: 'completed', createdAt: at, updatedAt: at,
      requestId: task.runtimeAttempt!.id + ':local-authored-' + index,
      sourceReferenceAssetId: anchor.id, sourceReferenceSha256: anchor.sha256, asset,
    };
    api.store.put('generation', owner, { ...job, ownerId: owner, key: 'explicit-local-fixture' });
    const reviewJobId = randomUUID();
    const frames = [
      { id: 'reference-attachment-' + anchor.id, seconds: 0, sha256: anchor.sha256, bytes: anchor.size },
      { id: 'actual-attachment-' + asset.id, seconds: 0, sha256: asset.sha256, bytes: asset.size },
    ];
    const intentId = hash('local-authored-' + asset.id);
    const requestId = 'attachment:' + intentId;
    local.store.put('attachment-perception-intent', owner, {
      id: intentId, ownerId: owner, projectId: task.projectId, sessionId: task.id,
      runId: task.runtimeAttempt!.id, assetId: asset.id, sourceSha256: asset.sha256,
      referenceAssetId: anchor.id, referenceSha256: anchor.sha256, requestId,
      state: 'submitted', jobId: reviewJobId, sampledFrames: frames, createdAt: at,
    });
    const result = { summary: 'Explicit authored protocol receipt; no fidelity acceptance.',
      observations: [{ evidenceId: frames[1].id, text: 'Visible local fixture pixels.', confidence: 1 }],
      unknowns: ['Game identity, animation and audio have not been evaluated.'] };
    api.store.put('perception-job', owner, {
      id: reviewJobId, ownerId: owner, key: 'explicit-local-fixture',
      projectId: task.projectId, sessionId: task.id, runId: task.runtimeAttempt!.id, requestId,
      purpose: 'vision', model: 'unbilled-seeded-fixture', status: 'completed',
      sourceVersion: asset.sha256, referenceVersion: anchor.sha256,
      createdAt: at, updatedAt: at, inputSha256: hash(JSON.stringify(frames)),
      inputManifest: frames.map(frame => ({ ...frame, kind: 'image' })),
      outputSha256: hash(JSON.stringify(result)), result,
    });
    pairs.push({ jobId: job.id, assetId: asset.id, sha256: asset.sha256, reviewJobId });
  }
  return pairs;
}

/** Authored PCM fixture for real get/wait HTTP reads; no audio generation. */
export async function seedNativeAudioProduction(
  api: Awaited<ReturnType<typeof createApi>>,
  owner: string,
  task: SubAgentTask,
) {
  const sampleRate = 8000, samples = 800;
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36);
  bytes.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) bytes.writeInt16LE(Math.round(Math.sin(i * 2 * Math.PI * 440 / sampleRate) * 1000), 44 + i * 2);
  const asset = await api.assets.upload(owner, 'authored-local-combat.wav', 'audio/wav', bytes);
  const at = new Date().toISOString();
  const job: GenerationJob = { id: randomUUID(), projectId: task.projectId, sessionId: task.id,
    kind: 'audio', name: 'Authored local audio fixture', model: 'unbilled-seeded-fixture',
    status: 'completed', asset, createdAt: at, updatedAt: at,
    requestId: task.runtimeAttempt!.id + ':local-authored-audio',
    audioOutput: { durationSeconds: 0.1, originalDurationSeconds: 0.1, sampleRate, channels: 1, rms: 0.022, peak: 0.031 },
  };
  api.store.put('generation', owner, { ...job, ownerId: owner, key: 'explicit-local-fixture' });
  return { jobId: job.id, assetId: asset.id, sha256: asset.sha256 };
}
