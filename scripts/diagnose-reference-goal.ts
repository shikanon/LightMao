import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { requiresExecution, reviewCheckpoint } from '../apps/agent/long-horizon.ts';
import { isPlaytestMediaResource, playtestResourcePath } from '../apps/agent/playtest-resources.ts';
import { playtestRenderingSummarySchema } from '../packages/shared/system-one.ts';
import type { GoalCheckpoint } from '../packages/shared/long-horizon.ts';
import type { AgentGoal, GenerationJob, PlaytestJob } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { readSubagentAttemptStop, recoveryDigest } from '../apps/agent/subagent-recovery.ts';

const hex = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

function childInterruptions(db: DatabaseSync, owner: string, task: SubAgentTask) {
  const get = <T>(kind: string, id: string, selectedOwner: string): T | undefined => {
    if (typeof id !== 'string' || !id) return;
    const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, selectedOwner);
    return typeof row?.data === 'string' ? JSON.parse(row.data) : undefined;
  };
  const metadata = (value: any) => ({
    origin: ['host', 'user', 'agent', 'unknown'].includes(value?.origin) ? value.origin : 'unknown',
    ...(typeof value?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/u.test(value.code)
      ? { code: value.code } : {}),
    ...(typeof value?.at === 'string' && Number.isFinite(Date.parse(value.at)) ? { at: value.at } : {}),
  });
  const first = get<any>('subagent-cancellation', task.id, owner);
  const firstValid = first && first.id === task.id && first.ownerId === owner &&
    first.projectId === task.projectId && first.sessionId === task.sessionId &&
    first.parentRunId === task.parentRunId &&
    first.goalBinding?.goalId === task.goalBinding?.goalId &&
    first.goalBinding?.contractHash === task.goalBinding?.contractHash &&
    first.sha256 === recoveryDigest(Object.fromEntries(Object.entries(first).filter(([key]) => key !== 'sha256'))) &&
    recoveryDigest(first.cancellation) === recoveryDigest(task.cancellation);
  const attempt = task.runtimeAttempt &&
    get<any>('subagent-execution-attempt', task.runtimeAttempt.id, owner);
  const attemptValid = attempt && attempt.id === task.runtimeAttempt?.id &&
    attempt.ownerId === owner && attempt.taskId === task.id &&
    attempt.projectId === task.projectId && attempt.sessionId === task.sessionId &&
    attempt.goalBinding?.goalId === task.goalBinding?.goalId &&
    attempt.goalBinding?.contractHash === task.goalBinding?.contractHash &&
    attempt.sha256 === recoveryDigest(Object.fromEntries(Object.entries(attempt).filter(([key]) => key !== 'sha256'))) &&
    recoveryDigest(attempt.attempt) === recoveryDigest(task.runtimeAttempt);
  const stop = attemptValid ? readSubagentAttemptStop({ get }, owner, task) : undefined;
  return {
    firstCancellation: firstValid
      ? { status: 'verified' as const, ...metadata(first.cancellation) }
      : { status: task.cancellation || first ? 'unverified' as const : 'not-recorded' as const },
    currentAttemptInterruption: stop
      ? { status: 'verified' as const, attemptId: task.runtimeAttempt!.id, ...metadata(stop) }
      : { status: task.interruptionRef ? 'unverified' as const : 'not-recorded' as const },
    grantsRecovery: false,
  };
}

/** Saved metadata identities only; no media/archive bytes are opened. HTTP
 * service and representative draw samples never attest final visibility.
 * Processed assets with different bytes are outside direct-match coverage. */
function mediaConsumption(job: PlaytestJob) {
  const loads = job.resourceLoads;
  const boundResources = !!loads && hex(job.sourceSha256) &&
    loads.sourceSha256 === job.sourceSha256 && loads.coverage !== 'unavailable';
  const entries = boundResources && Array.isArray(loads.entries) ? loads.entries.slice(0, 128) : [];
  const media = entries.filter((row) => typeof row.path === 'string' &&
    playtestResourcePath(row.path) && isPlaytestMediaResource(row.path));
  const served = media.filter((row) => row.httpStatus === 200 && hex(row.sha256) &&
    Number.isSafeInteger(row.bytes) && row.bytes! > 0);
  const httpAssets = new Map(served.map((row) => [row.path, row.sha256!]));
  const recorded = (job.renderingCaptures ?? []).slice(0, 128);
  const summaries = recorded.flatMap((receipt) => {
    const parsed = playtestRenderingSummarySchema.safeParse(receipt.summary);
    if (!parsed.success) return [];
    const s = parsed.data;
    const capture = s.captureId === 'final'
      ? { sha256: job.screenshotSha256, sourceSha256: job.sourceSha256 }
      : job.captures?.find((row) => row.id === s.captureId);
    if (s.sourceSha256 !== job.sourceSha256 || capture?.sourceSha256 !== job.sourceSha256 ||
        capture.sha256 !== s.pixelsSha256 || receipt.captureId !== s.captureId ||
        receipt.pixelsSha256 !== s.pixelsSha256 || receipt.evidenceRef !== s.evidenceRef ||
        receipt.evidenceSha256 !== s.evidenceSha256 ||
        !s.evidenceRef.endsWith(s.evidenceSha256.slice(0, 16) + '.json') ||
        s.retainedDrawCalls > s.totalObservedDrawCalls) return [];
    return [s];
  });
  const drawAssets = new Set(summaries.flatMap((s) =>
    s.assets.filter((asset) => httpAssets.get(asset.path) === asset.sha256).map((asset) => asset.sha256)));
  return {
    // These sets remain private to the metadata join; paths are never exported.
    httpAssets: new Set(httpAssets.values()), drawAssets,
    projection: {
      coverage: 'saved-http-and-representative-draw-metadata-only' as const,
      grantsAcceptance: false as const,
      visibility: 'unknown' as const,
      resources: {
        status: !loads ? 'not-recorded' : loads.sourceSha256 !== job.sourceSha256
          ? 'source-mismatch' : loads.coverage,
        failedResourcePaths: new Set(entries.filter((row) => row.httpStatus !== 200)
          .map((row) => row.path)).size,
        servedMediaPaths: new Set(served.map((row) => row.path)).size,
        failedMediaPaths: new Set(media.filter((row) => row.httpStatus !== 200).map((row) => row.path)).size,
        omittedRequests: boundResources ? loads.omittedRequests : 0,
      },
      drawing: {
        recordedCaptures: summaries.length,
        unboundCaptures: recorded.length - summaries.length,
        capturesWithImageDraws: summaries.filter((s) => s.totalObservedDrawCalls > 0).length,
        capturesWithoutImageDraws: summaries.filter((s) => s.totalObservedDrawCalls === 0).length,
        truncatedCaptures: summaries.filter((s) => s.truncated).length,
        representativeImageSources: drawAssets.size,
      },
    },
  };
}

function generatedOutputs(job: GenerationJob) {
  if (job.status !== 'completed') return [];
  const outputs = [job.asset, ...(job.layers ?? []).slice(0, 64).map((layer) => layer.asset)]
    .filter((asset) => asset && !asset.deletedAt && hex(asset.sha256));
  return [...new Map(outputs.map((asset) => [asset!.sha256!, {
    id: asset!.id, sha256: asset!.sha256!,
  }])).values()];
}

/** Metadata only. A capture or a comparison input does not attest likeness,
 * event alignment or whole-game coverage; this reader never opens media bytes. */
function outputCoverage(job: PlaytestJob) {
  const samples = job.audioCapture?.samples || [];
  const bound = samples.filter((sample) =>
    sample.playtestId === job.id && sample.projectId === job.projectId &&
    sample.sessionId === job.sessionId && sample.sourceSha256 === job.sourceSha256 &&
    sample.provenance === 'host-webcontents-audio-capture');
  const motion = job.motionTimeline;
  return {
    grantsAcceptance: false as const,
    finalScreenshot: !!job.screenshotSha256,
    sampledFrames: job.captures?.length ?? 0,
    audio: {
      status: job.audioCapture?.status ?? 'not-recorded',
      boundSamples: bound.length,
      nonSilentSamples: bound.filter((sample) => sample.silent === false).length,
      unboundSamples: samples.length - bound.length,
    },
    motion: motion?.status === 'recorded'
      ? { status: motion.status, observedCalls: motion.observedCalls, retainedCalls: motion.retainedCalls }
      : { status: motion?.status ?? 'not-recorded' },
  };
}

/** Bounded read-only projection. Never open Store (which runs migrations), nor
 * export prompts, reasoning, payloads, URLs, account rows or arbitrary errors. */
export function diagnoseReferenceGoal(input: {
  localDb: string; apiDb?: string; owner: string; goalId: string; limit?: number;
}) {
  const limit = input.limit ?? 128;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw Error('limit must be 1..1000');
  if (!input.owner || !input.goalId) throw Error('owner and goal are required');
  const local = new DatabaseSync(input.localDb, { readOnly: true });
  let cloud: DatabaseSync | undefined;
  const decode = (rows: any[]) => rows.map((row) => JSON.parse(row.data));
  const rows = (db: DatabaseSync, kind: string, field: string, value: string, take = limit) =>
    decode(db.prepare(`SELECT data FROM records WHERE kind=? AND owner=? AND json_extract(data, ?)=?
      ORDER BY rowid DESC LIMIT ?`).all(kind, input.owner, '$.' + field, value, take));
  try {
    const row = local.prepare("SELECT data FROM records WHERE kind='agent-goal' AND id=? AND owner=?")
      .get(input.goalId, input.owner);
    if (typeof row?.data !== 'string') throw Error('Goal not found in selected owner scope');
    const goal = JSON.parse(row.data) as AgentGoal;
    const source = goal.runtime?.sourceVersion;
    const checkpoints = rows(local, 'goal-checkpoint', 'goalId', input.goalId, limit + 1)
      .reverse() as GoalCheckpoint[];
    // Carry the first archived state into replay. A partial tail must not look like a cold start.
    let replay = checkpoints[0]?.runtime;
    let firstNewExecutionDirective: { id: string; at: string; noProgress: number } | undefined;
    for (const checkpoint of checkpoints.slice(1)) {
      replay = reviewCheckpoint(replay, checkpoint.input, {
        checkpointId: checkpoint.id, at: checkpoint.at,
        planRevision: checkpoint.runtime.strategyRevision, evidencePolicy: goal.evidencePolicy,
      });
      if (!firstNewExecutionDirective && requiresExecution(replay) &&
        checkpoint.runtime.action === 'continue')
        firstNewExecutionDirective = {
          id: checkpoint.id, at: checkpoint.at, noProgress: replay.noProgressCheckpoints,
        };
    }
    const sampled = checkpoints.slice(-limit);
    const counts = new Map<string, number>();
    const repeated = new Map<string, { name: string; argsSha256: string; count: number }>();
    for (const checkpoint of sampled) {
      const operation = checkpoint.input.operation;
      if (!operation) continue;
      counts.set(operation.name, (counts.get(operation.name) || 0) + 1);
      const key = [checkpoint.input.sourceVersion, operation.name, operation.argsSha256].join(':');
      const item = repeated.get(key) || { name: operation.name, argsSha256: operation.argsSha256, count: 0 };
      item.count++;
      repeated.set(key, item);
    }
    const runs = rows(local, 'run', 'goalId', input.goalId);
    const subagents = rows(local, 'subagent-task', 'goalBinding.goalId', input.goalId)
      .filter((task) => task.projectId === goal.projectId && task.sessionId === goal.sessionId);
    const playtests = rows(local, 'playtest', 'projectId', goal.projectId)
      .filter((job) => runs.some((run) => run.id === job.runId) || job.goalId === goal.id);
    const relation = (sha?: string) => !sha || !source ? 'unknown' : sha === source ? 'current' : 'stale';
    const claims = decode(local.prepare(`SELECT f.data FROM records f JOIN records r
      ON r.kind='run' AND r.owner=f.owner AND r.id=json_extract(f.data,'$.runId')
      WHERE f.kind='goal-execution-focus' AND f.owner=? AND json_extract(r.data,'$.goalId')=?
      ORDER BY f.rowid DESC LIMIT ?`).all(input.owner, input.goalId, limit));
    const trace = local.prepare(`SELECT json_extract(e.data,'$.kind') AS kind, COUNT(*) AS count
      FROM records e JOIN records h ON h.kind='trace-head' AND h.owner=e.owner
      AND h.id=json_extract(e.data,'$.traceId')
      WHERE e.kind='trace-event' AND e.owner=? AND json_extract(h.data,'$.goalId')=?
      AND (json_extract(e.data,'$.kind') LIKE 'model.%' OR
           json_extract(e.data,'$.kind') LIKE 'goal.execution_focus.%')
      GROUP BY json_extract(e.data,'$.kind') LIMIT 64`).all(input.owner, input.goalId);
    if (input.apiDb) cloud = new DatabaseSync(input.apiDb, { readOnly: true });
    const perceptions = cloud ? rows(cloud, 'perception-job', 'projectId', goal.projectId) : [];
    const assessments = perceptions.filter((job) => job.purpose === 'score');
    const generationSessions = new Set([goal.sessionId, ...subagents
      .filter((task) => task.agentId === task.id && hex(goal.contractHash) &&
        task.goalBinding?.contractHash === goal.contractHash).map((task) => task.id)]);
    const generations = (cloud ? rows(cloud, 'generation', 'projectId', goal.projectId) : [])
      .filter((job) => generationSessions.has(job.sessionId)) as GenerationJob[];
    const consumption = new Map(playtests.map((job) => [job.id, mediaConsumption(job)]));
    return {
      protocol: 'lightmao-goal-diagnostic-v1', at: new Date().toISOString(),
      coverageScope: 'saved-record-metadata-only; media bytes and semantic fidelity not revalidated',
      scope: { owner: input.owner, goalId: goal.id, sessionId: goal.sessionId, projectId: goal.projectId },
      sampledCheckpoints: sampled.length, sampleLimit: limit, readOnly: true,
      goal: { status: goal.status, rounds: goal.rounds, sourceVersion: source,
        action: goal.runtime?.action, noProgressCheckpoints: goal.runtime?.noProgressCheckpoints,
        staleInvestigationCheckpoints: goal.runtime?.staleInvestigationCheckpoints,
        lastProgressAt: goal.runtime?.lastProgressAt,
        lastProgressCheckpointId: goal.runtime?.lastProgressCheckpointId,
        requiresExecutionUnderCurrentPolicy: requiresExecution(goal.runtime) },
      policyReplay: { firstNewExecutionDirective, finalAction: replay?.action },
      toolCounts: Object.fromEntries(counts),
      repeatedTools: [...repeated.values()].filter((item) => item.count > 1)
        .sort((a, b) => b.count - a.count).slice(0, 20),
      sourceChanges: sampled.filter((checkpoint, index) => index > 0 &&
        checkpoint.input.sourceVersion !== sampled[index - 1].input.sourceVersion)
        .map((checkpoint) => ({ at: checkpoint.at, sourceVersion: checkpoint.input.sourceVersion })),
      runs: runs.map(({ id, status, toolCount, toolErrorCount, startedAt, endedAt }) =>
        ({ id, status, toolCount, toolErrorCount, startedAt, endedAt })),
      subagents: subagents.map((task) => ({
        id: task.id, roleId: task.role?.id, status: task.status, turns: task.turns,
        parentRunId: task.parentRunId, attemptNumber: task.runtimeAttempt?.number,
        changedFiles: task.changes?.length ?? 0,
        unchangedCheckpoints: task.progressCheckpoint?.unchangedCheckpoints,
        createdAt: task.createdAt, updatedAt: task.updatedAt,
        ...childInterruptions(local, input.owner, task),
      })),
      traceCounts: trace.map((row) => ({ ...row })),
      playtests: playtests.map((job) => {
        const { id, status, inputActions, sourceSha256, startedAt, goalId } = job;
        return { id, status, inputActions, sourceSha256, startedAt, goalId,
          relation: relation(sourceSha256), outputCoverage: outputCoverage(job),
          mediaConsumption: consumption.get(id)!.projection };
      }),
      generations: generations.map((job) => {
        const outputs = generatedOutputs(job), retained = outputs.slice(0, 16);
        return {
          id: job.id, kind: job.kind, status: job.status,
          scope: 'owner-project-main-or-bound-child-session' as const,
          producer: job.sessionId === goal.sessionId ? 'main-session' as const : 'subagent-session' as const,
          outputs: retained, outputAssetCount: outputs.length,
          omittedOutputAssets: outputs.length - retained.length,
          coverage: 'direct-output-byte-matches-only; processing-and-final-visibility-unknown',
          grantsAcceptance: false as const,
          consumerCoverage: playtests.filter((play) => play.sessionId === goal.sessionId)
            .map((play) => {
              const evidence = consumption.get(play.id)!;
              return { playtestId: play.id, relation: relation(play.sourceSha256),
                matchedHttpAssets: outputs.filter((asset) => evidence.httpAssets.has(asset.sha256)).length,
                matchedRepresentativeDrawAssets: outputs.filter((asset) => evidence.drawAssets.has(asset.sha256)).length };
            }),
        };
      }),
      audioObservations: perceptions.filter((job) => job.purpose === 'audio').map((job) => {
        const { id, status, sourceVersion, referenceVersion, model } = job;
        const inputs = (Array.isArray(job.inputManifest) ? job.inputManifest : [])
          .filter((item: any) => item?.kind === 'audio');
        const actualOutput = inputs.filter((item: any) => item.id === 'actual-audio').length;
        const reference = inputs.filter((item: any) => item.id === 'reference-audio').length;
        return { id, status, sourceVersion, referenceVersion, model,
          relation: relation(sourceVersion), grantsAcceptance: false,
          inputCoverage: { actualOutput, reference, other: inputs.length - actualOutput - reference } };
      }),
      assessments: assessments.map(({ id, status, sourceVersion, visualScore, model }) =>
        ({ id, status, sourceVersion, visualScore, model, relation: relation(sourceVersion) })),
      perceptions: perceptions.map(({ id, purpose, status, sourceVersion, model, createdAt, updatedAt }) =>
        ({ id, purpose, status, sourceVersion, model, createdAt, updatedAt })),
      unknownOperations: [...perceptions, ...generations].filter((job) =>
        ['unknown', 'running', 'queued', 'interrupted'].includes(job.status))
        .map(({ id, status, purpose, kind }) => ({ id, status, capability: purpose || kind })),
      focusClaims: claims.map(({ id, runId, tools, sourceVersion, rejectedBeforeExecution, dispatched, editAttempts }) =>
        ({ id, runId, tools, relation: relation(sourceVersion), rejectedBeforeExecution, dispatched, editAttempts })),
    };
  } finally {
    cloud?.close();
    local.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, 'api-db': { type: 'string' },
    owner: { type: 'string' }, goal: { type: 'string' }, limit: { type: 'string' },
  } });
  if (!values.db || !values.owner || !values.goal)
    throw Error('Usage: --db LOCAL_SQLITE --owner OWNER_ID --goal GOAL_ID [--api-db SERVER_SQLITE] [--limit 128]');
  console.log(JSON.stringify(diagnoseReferenceGoal({
    localDb: resolve(values.db), apiDb: values['api-db'] && resolve(values['api-db']),
    owner: values.owner, goalId: values.goal, limit: values.limit ? Number(values.limit) : undefined,
  }), null, 2));
}
