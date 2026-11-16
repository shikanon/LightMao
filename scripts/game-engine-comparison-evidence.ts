import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { snapshotEngineProject, type EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { readBoundedGodotFile, readGodotMovie } from '../apps/agent/godot-movie.ts';
import {
  nativePlaytestAudioParentMatches, readNativePlaytestMedia, readNativePlaytestAudio,
} from '../apps/agent/godot-playtest-media.ts';
import type { EngineJob, PlaytestJob } from '../packages/shared/types.ts';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';

const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const id = (value: string) => assert.match(value, /^[a-zA-Z0-9-]{1,100}$/u);
interface CaseIdentity {
  owner: string;
  project: { id: string; root: string };
  finalSource?: EngineSnapshot;
  endedAt?: string;
}

/** Read the entire eligible project, including unlisted additions. No copy,
 * engine launch, Store construction or evaluated-case writes. */
export async function authenticateComparisonSource(directory: string, receipt: CaseIdentity) {
  if (!receipt.finalSource) {
    assert(!receipt.endedAt, 'Terminal case lacks its final source manifest');
    return null;
  }
  id(receipt.owner); id(receipt.project.id);
  const root = await realpath(join(resolve(directory), 'agent/workspaces',
    receipt.owner, receipt.project.id));
  assert.equal(await realpath(receipt.project.root), root, 'Evaluated project root changed');
  assert.equal(hash(JSON.stringify(receipt.finalSource.files)), receipt.finalSource.sha256,
    'Final source manifest changed');
  const actual = await snapshotEngineProject(root, false, false);
  assert.deepEqual(actual.files, receipt.finalSource.files, 'Final source files changed');
  assert.equal(actual.totalBytes, receipt.finalSource.totalBytes, 'Final source byte count changed');
  assert.equal(actual.sha256, receipt.finalSource.sha256, 'Final source bytes changed');
  return { status: 'sha256-verified' as const, sha256: actual.sha256,
    fileCount: actual.files.length, totalBytes: actual.totalBytes,
    at: new Date().toISOString(), eligibleFiles: 'complete-engine-snapshot' as const };
}

export async function authenticateComparisonRuntime(receipt: {
  endedAt?: string;
  evaluatedRuntime: { mode: string; root: string; sha256: string; fileCount: number };
  invocation?: { runtimeExitAuthentication?: { sha256: string; fileCount: number } };
}) {
  assert.equal(receipt.evaluatedRuntime.mode, 'frozen-release');
  const actual = await authenticateReferenceRuntime(
    receipt.evaluatedRuntime.root, receipt.evaluatedRuntime.sha256);
  assert.equal(actual.fileCount, receipt.evaluatedRuntime.fileCount, 'Runtime entry count changed');
  if (receipt.endedAt) {
    assert.equal(receipt.invocation?.runtimeExitAuthentication?.sha256, actual.sha256,
      'Frozen runtime must authenticate at exit');
    assert.equal(receipt.invocation?.runtimeExitAuthentication?.fileCount, actual.fileCount,
      'Runtime exit count changed');
  }
  return actual;
}

/** Reuse production media readers against original, read-only native records.
 * Returning real bytes does not grant game, picture or audio acceptance. */
export async function authenticateNativeComparisonMedia(
  directory: string, receipt: CaseIdentity, play: PlaytestJob,
) {
  if (play.nativeMedia?.status !== 'available') return null;
  id(receipt.owner); id(play.id); id(play.engineJobId || '');
  assert.equal(play.projectId, receipt.project.id);
  const root = resolve(directory), db = new DatabaseSync(join(root, 'agent/local.sqlite'),
    { readOnly: true });
  const get = <T>(kind: string, recordId: string, owner: string): T | undefined => {
    const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, recordId, owner);
    return typeof row?.data === 'string' ? JSON.parse(row.data) as T : undefined;
  };
  try {
    const job = get<EngineJob>('engine-job', play.engineJobId!, receipt.owner);
    assert(job, 'Native engine job missing');
    const savedPlay = get<PlaytestJob>('playtest', play.id, receipt.owner);
    assert(savedPlay, 'Native playtest record missing');
    assert.deepEqual(savedPlay.nativeMedia, play.nativeMedia, 'Native playtest receipt changed');
    assert.equal(savedPlay.sourceSha256, play.sourceSha256);
    const folder = join(root, 'agent/engine-jobs', hash(receipt.owner), job.id);
    const movie = await readGodotMovie(join(folder, 'movie'), job);
    const input = get<EngineSnapshot>('engine-input', job.id, receipt.owner);
    const driver = get<{ sha256: string }>('engine-driver', job.id, receipt.owner);
    const commands = db.prepare(
      "SELECT data FROM records WHERE kind='godot-playtest-input' AND owner=? ORDER BY rowid",
    ).all(receipt.owner).map(row => JSON.parse(row.data as string))
      .filter((row: { jobId: string }) => row.jobId === job.id);
    assert(input, 'Original native source manifest missing');
    assert.equal(input.sha256, movie.metadata.sourceSha256);
    assert.equal(hash(JSON.stringify(input.files)), input.sha256);
    assert.equal(driver?.sha256, movie.metadata.driverSha256);
    assert.equal(hash(JSON.stringify(commands)), movie.metadata.commandsSha256);
    const observed = job.artifacts.find(a => a.path === 'playtest-observations.json');
    assert(observed, 'Original native observations missing');
    assert.equal(observed.sha256, movie.metadata.observationsSha256);
    const observationBytes = await readBoundedGodotFile(
      join(folder, 'artifacts', observed.sha256), 256000);
    assert.equal(observationBytes.length, observed.bytes);
    assert.equal(hash(observationBytes), observed.sha256);
    const playFolder = join(root, 'agent/playtests', receipt.owner, play.id);
    const media = await readNativePlaytestMedia(playFolder, play, movie);
    const samples = [];
    for (const sample of media.audioSamples) {
      assert(nativePlaytestAudioParentMatches({ get }, receipt.owner, play, sample),
        'Native audio parent binding changed');
      samples.push(await readNativePlaytestAudio(playFolder, play, movie, sample.id));
    }
    const log = get<{ text: string }>('engine-log', job.id, receipt.owner);
    const logText = typeof log?.text === 'string' ? log.text : null;
    return {
      evidence: {
        status: 'sha256-verified' as const, engineJobId: job.id,
        movie: movie.metadata, audioSamples: samples.map(s => s.metadata),
        engineLogSha256: logText === null ? null : hash(logText),
        rendererDevice: logText?.match(/^OpenGL API .+$/mu)?.[0] || null,
        verificationScope: 'original-container-pcm-frames-commands-observations-and-audio-derivatives',
        fidelityAcceptance: false,
      },
      container: movie.bytes, pcm: movie.pcm,
      samples: samples.map(s => ({ id: s.metadata.id, bytes: s.bytes })),
    };
  } finally { db.close(); }
}

interface DiagnosticStage {
  stage: string;
  rendererDevice?: string | null;
  fullLog?: { path: string; sha256: string; chars: number };
}
/** A device line is retained only if it matches the authenticated original
 * log. Historical missing logs remain unknown, not a guessed renderer. */
export async function authenticateCapabilityRenderers(
  directory: string, capability: { engines: Record<string, { stages: DiagnosticStage[] }> },
) {
  const observations = [];
  for (const stage of capability.engines.godot.stages) {
    if (!stage.fullLog) {
      observations.push({ stage: stage.stage, status: 'not-recorded', rendererDevice: null });
      continue;
    }
    assert.equal(basename(stage.fullLog.path), stage.fullLog.path);
    const bytes = await readFile(join(directory, stage.fullLog.path));
    assert.equal(hash(bytes), stage.fullLog.sha256, 'Diagnostic engine log bytes changed');
    const text = bytes.toString('utf8');
    assert.equal(text.length, stage.fullLog.chars);
    const rendererDevice = text.match(/^OpenGL API .+$/mu)?.[0] || null;
    assert.equal(rendererDevice, stage.rendererDevice ?? null, 'Diagnostic device metadata changed');
    observations.push({ stage: stage.stage, status: 'sha256-verified',
      logSha256: hash(bytes), rendererDevice });
  }
  return observations;
}
