import { createServer, type Server } from 'node:http';
import { recordPlaytestInput } from './execution-observation.ts';
import { audiovisualTimelinePage, readAudiovisualAudioParent } from './playtest-video-audio.ts';
import {
  originalAudioSignalPage,
  type AudioSignalSelection,
} from './audiovisual-audio-signal.ts';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile, rm, lstat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { RECORD_CONTEXT_JSON, type Store } from '../../packages/shared/store.ts';
import {
  now,
  type AgentGoal,
  type BrowserGameShelfEntry,
  type BrowserGameVersion,
  type BrowserPlaytestReplay,
  type GamePreview,
  type PlaytestActionCycle,
  type PlaytestActionRule,
  type PlaytestCondition,
  type PlaytestJob,
  type PlaytestObservationEvidence,
} from '../../packages/shared/types.ts';
import type { PreviewAssetCheck } from '../../packages/shared/game-asset-slots.ts';
import {
  jevQuestions,
  jevDecision,
  maxPlaytestDecisionImageBytes,
  observationSchema,
  playtestViewportReceiptSchema,
  browserFailureDiagnosticSchema,
  playtestBrowserFailureSchema,
  browserRenderingCaptureSchema,
  browserRenderingSampleSchema,
  playtestFillRegionSchema,
  playtestCompositeOriginSchema,
  playtestRenderScriptSiteSchema,
  type PlaytestRenderingEvidence,
  type PlaytestRenderingReceipt,
  type PlaytestRenderingSummary,
  type DecisionResponse,
  type DecisionObservation,
  type PlaytestDecisionImage,
} from '../../packages/shared/system-one.ts';
import type { ProjectService } from './projects.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { captureEngineSnapshot, verifiedArtifactBytes } from './engine-files.ts';
import { planGameMediaWiring } from './game-media-wiring.ts';
import { engineSnapshotLimits, type EngineSnapshot } from './engine-snapshot.ts';
import { BrowserDriver } from './browser-driver.ts';
import { readFunctionalSliceCheck, type FunctionalSliceCheckSelection } from './game-functional-slice-evidence.ts';
import { readRequiredRuleRuntime, requiredRuleRuntimePage } from './game-required-rule-runtime.ts';
import { type BrowserInputReceipt } from '../../packages/shared/browser-input-replay.ts';
import {
  browserInputArchiveSchema, browserReplayAction, browserReplayRequestCore,
  verifyBrowserInputTransitions, type BrowserInputArchive, type BrowserInputRecipe, type BrowserReplayBuild,
} from './browser-playtest-replay.ts';
import { godotDecisionObservation, godotPlaytestWaitTarget } from './godot-playtest-protocol.ts';
import { godotReplayAction } from './godot-playtest-replay.ts';
import { nativeMovieJpegs, nativeStageCapture, readNativeStageCapture } from './godot-stage-captures.ts';
import { nativeAudiovisualBlocks, nativeAudiovisualTimelinePage, type NativeAudiovisualEvidence } from './godot-audiovisual-timeline.ts';
import { browserGameMediaType, writeBrowserGamePackage } from './browser-game-package.ts';
import {
  inspectMotionClockWiring,
  motionClockScriptLimit,
  motionClockSingleFrameMs,
  type MotionClockFinding,
  type MotionClockReason,
} from './playtest-motion-wiring.ts';
import { playtestFillRegions } from './playtest-fill-regions.ts';
import { blobPngDimensionsMatch, observedBlobFile } from './playtest-blob-source.ts';
import {
  actualCaptureSelectorPattern,
  maxPlaytestCaptureTargets,
  maxRetainedPlaytestCaptures,
  observedStageMarkers,
  playtestCaptureTargetIdPattern,
  rollingPlaytestCaptures,
} from './assessment-sampling.ts';
import { PlaytestAudioSampler, readPlaytestAudio } from './playtest-audio.ts';
import { PlaytestVideoSampler, readPlaytestVideo } from './playtest-video.ts';
import { sealNativePlaytestMedia, readNativePlaytestAudio, readNativePlaytestVideo } from './godot-playtest-media.ts';
import { godotMovieViewportSchema } from '../../packages/shared/godot-movie.ts';
import { detectFfmpeg } from './media-runtime.ts';
import { readPlaytestTrace } from './playtest-trace.ts';
import {
  beginPlaytestExecutionBoundary, finishPlaytestExecutionBoundary,
  installPlaytestExecutionBoundaryRecords, readPlaytestExecutionBoundary, readPlaytestExecutionRecords,
  type PlaytestExecutionContext,
} from './playtest-execution-boundary.ts';
import { readPlaytestActionPage } from './playtest-action-pages.ts';
import {
  originalPlaytestStatePage, type OriginalPlaytestStateSelection,
  type OriginalPlaytestStateParent,
} from './playtest-original-state.ts';
import { playtestDeclaredStartup } from './playtest-startup-context.ts';
import { recordPlaytestAssertionSamples } from './playtest-assertion-sampling.ts';
import {
  bindPlaytestMotion,
  motionArchiveLimit,
  motionProbeInput,
  preparedMotionProtocol,
  parseMotionSample,
  playtestMotionPage,
} from './playtest-motion.ts';
import {
  browserInputActions,
  BrowserRuleCoverage,
  BrowserRuleCycleDetector,
  observedBrowserRuleAction,
} from './playtest-rule-cycle.ts';
import {
  isPlaytestMediaResource,
  PlaytestResourceObserver,
  playtestImageDrawGap,
  playtestMediaRequestGap,
  playtestResourceHeader,
  playtestResourcePath,
  playtestResourceSummary,
} from './playtest-resources.ts';
import {
  playtestCondition,
  playtestConditionMatches,
  playtestConditionValue,
} from './playtest-conditions.ts';
import { setTimeout as delay } from 'node:timers/promises';
import type { EngineService } from './engines.ts';
const fail = (statusCode: number, message: string): never => {
  throw Object.assign(Error(message), { statusCode });
};
const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const captureTargetId = new RegExp('^' + playtestCaptureTargetIdPattern + '$');
const actualCaptureSelector = new RegExp(actualCaptureSelectorPattern);
export const captureTargetsInput = z
  .array(
    z
      .object({
        id: z.string().regex(captureTargetId),
        all: z.array(playtestCondition).min(1).max(12),
        afterMs: z.number().int().min(0).max(30000).optional(),
        beforeActionId: z.string().regex(/^[\w:-]{1,120}$/).optional(),
      })
      .strict(),
  )
  .min(1)
  .max(maxPlaytestCaptureTargets)
  .refine((targets) => new Set(targets.map((target) => target.id)).size === targets.length);
const entrySchema = z
  .string()
  .min(1)
  .max(300)
  .refine(
    (s) =>
      s.endsWith('.html') &&
      !s.startsWith('/') &&
      !s.split('/').some((v) => v === '..' || v.startsWith('.')) &&
      !/[\\\u0000-\u001f]/.test(s),
    '需要项目内相对HTML路径',
  );
export const playtestDurationInput = z.number().int().min(30).max(900);
export const playtestVideoSampleInput = z.object({
  seconds: z.number().int().min(1).max(30),
  includeAudio: z.boolean().optional(),
  when: z.array(playtestCondition).min(1).max(12).optional(),
}).strict();
export const playtestInput = z
  .object({
    entry: entrySchema.default('index.html'),
    goal: z.string().trim().min(1).max(3000),
    requestId: z.string().min(1).max(200),
    maxSteps: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    maxDurationSeconds: playtestDurationInput.default(180),
    audioSampleSeconds: z.number().int().min(0).max(30).optional(),
    audioSampleWhen: z.array(playtestCondition).min(1).max(12).optional(),
    videoSample: playtestVideoSampleInput.optional(),
    captureTargets: captureTargetsInput.optional(),
    motionProbe: motionProbeInput.optional(),
    stopWhen: z
      .object({
        all: z.array(playtestCondition).min(1).max(12),
        after: z.array(playtestCondition).min(1).max(12).optional(),
        holdMs: z.number().int().min(0).max(5000).optional(),
      })
      .strict()
      .optional(),
    actionRules: z
      .array(
        z
          .object({
            when: z.array(playtestCondition).min(1).max(12),
            actionId: z.string().regex(/^[\w:-]{1,120}$/),
          })
          .strict(),
      )
      .min(1)
      .max(32)
      .optional(),
    waitForInitialRule: z.boolean().optional(),
    waitForStageRule: z.boolean().optional(),
    viewport: z
      .object({
        width: z.number().int().min(240).max(1920),
        height: z.number().int().min(240).max(1920),
      })
      .strict()
      .optional(),
    assertions: z
      .array(playtestCondition.extend({ timing: z.enum(['final', 'ever']).optional() }).strict())
      .min(1)
      .max(12),
  })
  .strict();
const ruleRecipeInput = playtestInput.omit({ requestId: true });
export const godotPlaytestInput = playtestInput.omit({
  entry: true, actionRules: true, waitForInitialRule: true, waitForStageRule: true,
  audioSampleWhen: true, videoSample: true,
  audioSampleSeconds: true, motionProbe: true,
}).extend({
  visible: z.boolean().default(false),
  expectedSourceSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
});
type GodotRecipe = {
  version: 'godot-input-recipe-v1'; playtestId: string; projectId: string; sessionId: string;
  runId?: string; sourceSha256: string; engineJobId: string; requestSha256: string;
  commandsSha256: string; observationsSha256: string; driverSha256: string; traceSha256: string;
  commands: import('../../packages/shared/types.ts').GodotReplayCommand[];
  request: z.infer<typeof godotPlaytestInput>;
};
export type NativeReplayBuild = { recipe: GodotRecipe; recipeSha256: string };
type Preview = GamePreview & { ownerId: string; folder: string; snapshot: EngineSnapshot };
export interface GameVersionReadScope {
  projectId: string;
  sessionId: string;
  eligibleRunIds: ReadonlySet<string>;
}
export interface GameVersionSource {
  version: 'game-version-source-v1';
  status: 'available' | 'unavailable';
  provenance: 'owned-playtest-snapshot';
  referenceOnly: true;
  acceptance: false;
  playtestId: string;
  projectId: string;
  sessionId: string;
  previewId?: string;
  sourceSha256: string;
  currentSourceSha256?: string;
  sourceRelation: 'matches_current' | 'different_source' | 'current_unknown';
  verification: 'unavailable' | 'manifest-and-directory' | 'file-bytes';
  mode?: 'manifest' | 'text' | 'binary';
  file?: { path: string; sha256: string; bytes: number };
  fileCount?: number;
  totalBytes?: number;
  text?: string;
  offset?: number;
  totalChars?: number;
  nextOffset?: number | null;
  offsetEncoding?: 'utf16-code-units';
  reason?: string;
  note: string;
}
const sourcePath = z
  .string()
  .min(1)
  .max(400)
  .refine((path) => {
    const parts = path.split('/');
    return (
      parts.length <= 17 &&
      !/[\\:\u0000-\u001f\u007f]/.test(path) &&
      parts.every(
        (part) =>
          !!part &&
          part !== '..' &&
          (!part.startsWith('.') || part === '.gdignore') &&
          !/^(password|secrets?)(\..*)?$/i.test(part) &&
          !['node_modules', 'credentials', 'id_rsa', 'id_ed25519', 'lightmao_artifacts'].includes(
            part.toLowerCase(),
          ),
      )
    );
  }, '需要快照清单内的安全相对路径');
export const gameVersionReadInput = z
  .object({
    path: sourcePath.optional(),
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    limit: z.number().int().min(1).max(4000).default(2400),
  })
  .strict();
const historicalManifest = z
  .object({
    files: z
      .array(
        z
          .object({
            path: sourcePath,
            bytes: z.number().int().min(0).max(engineSnapshotLimits.file),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict(),
      )
      .max(engineSnapshotLimits.files),
    totalBytes: z.number().int().min(0).max(engineSnapshotLimits.bytes),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .passthrough();
const renderingAsset = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('snapshot-bound'),
      path: sourcePath,
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      bytes: z.number().int().min(0).max(engineSnapshotLimits.file),
    })
    .strict(),
  z.object({ status: z.literal('unknown'), reason: z.string().max(160) }).strict(),
]);
const renderingArchive = z
  .object({
    version: z.literal('playtest-rendering-evidence-v1'),
    ownerId: z.string().min(1).max(200),
    playtestId: z.uuid(),
    projectId: z.uuid(),
    sessionId: z.uuid(),
    runId: z.string().max(200).optional(),
    previewId: z.uuid(),
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    captureId: z.string().regex(/^(final|capture-\d+)$/),
    pixelsSha256: z.string().regex(/^[a-f0-9]{64}$/),
    observationId: z.string().min(1).max(128).optional(),
    capturedAt: z.iso.datetime(),
    sample: browserRenderingSampleSchema
      .omit({ partialFills: true, compositeOrigins: true })
      .extend({
        drawCalls: z
          .array(
            browserRenderingSampleSchema.shape.drawCalls.element
              .omit({ site: true })
              .extend({ asset: renderingAsset, script: playtestRenderScriptSiteSchema.optional() })
              .strict(),
          )
          .max(128),
      })
      .strict(),
    largeFillRegions: z.array(playtestFillRegionSchema).max(4).optional(),
    compositeOrigins: z.array(playtestCompositeOriginSchema).max(16).optional(),
    hostCaptureStartedAt: z.iso.datetime(),
    hostCaptureEndedAt: z.iso.datetime(),
    pageTimeBeforeCapture: z.number().finite().min(0).max(1e15),
    callsBeforeCapture: z.number().int().min(0).max(1e15),
    sourceWebContentsId: z.number().int().positive(),
  })
  .strict();
function renderingSummary(
  value: z.infer<typeof renderingArchive>,
  receipt: Omit<PlaytestRenderingReceipt, 'summary'>,
): PlaytestRenderingSummary {
  const assets = new Map<string, { path: string; sha256: string; drawCalls: number }>();
  for (const call of value.sample.drawCalls)
    if (call.asset.status === 'snapshot-bound') {
      const old = assets.get(call.asset.path);
      if (old) old.drawCalls++;
      else
        assets.set(call.asset.path, {
          path: call.asset.path,
          sha256: call.asset.sha256,
          drawCalls: 1,
        });
    }
  const seen = new Set<string>();
  const representativeDraws: PlaytestRenderingSummary['representativeDraws'] = [];
  for (const call of value.sample.drawCalls.toReversed()) {
    const key =
      call.asset.status === 'snapshot-bound'
        ? call.asset.path
        : call.source.kind + ':' + call.asset.reason;
    if (seen.has(key)) continue;
    seen.add(key);
    representativeDraws.push({
      sequence: call.sequence,
      canvasId: call.canvasId,
      source:
        call.asset.status === 'snapshot-bound'
          ? { status: 'snapshot-bound', path: call.asset.path, sha256: call.asset.sha256 }
          : call.asset,
      sourceRect: call.sourceRect,
      destRect: call.destRect,
      transform: call.transform,
      globalAlpha: call.globalAlpha,
      composite: call.composite,
      contextClip: call.contextClip,
    });
    if (representativeDraws.length === 3) break;
  }
  return {
    captureId: value.captureId,
    sourceSha256: value.sourceSha256,
    pixelsSha256: value.pixelsSha256,
    evidenceRef: receipt.evidenceRef,
    evidenceSha256: receipt.evidenceSha256,
    canvasCount: value.sample.canvases.length,
    retainedDrawCalls: value.sample.drawCalls.length,
    totalObservedDrawCalls: value.sample.totalCalls,
    truncated: value.sample.truncated,
    assets: [...assets.values()].sort((a, b) => b.drawCalls - a.drawCalls).slice(0, 3),
    canvasCrops: value.sample.canvases
      .slice(0, 3)
      .map(({ canvasId, cropRatio, buffer, bbox, viewportIntersection, complexCssClip }) => ({
        canvasId,
        cropRatio,
        buffer,
        bbox,
        viewportIntersection,
        complexCssClip,
      })),
    representativePolicy: 'last-distinct-sources',
    representativeDraws,
    visibility: 'unknown',
    acceptance: false,
  };
}
class HistoricalSourceUnavailable extends Error {}
const unavailableSource = (reason: string): never => {
  throw new HistoricalSourceUnavailable(reason);
};
const directoryIdentity = (info: Awaited<ReturnType<typeof lstat>>) =>
  [info.dev, info.ino, info.mtimeMs, info.ctimeMs].join(':');
async function historicalDirectories(dataDir: string, parts: string[]) {
  const root = await realpath(dataDir);
  const checks: { path: string; identity: string }[] = [];
  let path = root;
  for (const part of ['', ...parts]) {
    if (part) path = join(path, part);
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink())
      unavailableSource('SNAPSHOT_DIRECTORY_UNSAFE');
    checks.push({ path, identity: directoryIdentity(info) });
  }
  return { root, checks, path };
}
async function verifyHistoricalDirectories(
  dataDir: string,
  directories: Awaited<ReturnType<typeof historicalDirectories>>,
) {
  if ((await realpath(dataDir)) !== directories.root)
    unavailableSource('SNAPSHOT_DIRECTORY_CHANGED');
  for (const check of directories.checks) {
    const info = await lstat(check.path);
    if (!info.isDirectory() || info.isSymbolicLink() || directoryIdentity(info) !== check.identity)
      unavailableSource('SNAPSHOT_DIRECTORY_CHANGED');
  }
}
type Active = {
  owner: string;
  project: string;
  controller: AbortController;
  done: Promise<void>;
  previewId?: string;
};
export interface PreviewScope {
  sessionId: string;
  runId?: string;
  purpose: 'agent' | 'playtest';
}
type ManualPreview = {
  expectedAsset?: PreviewAssetCheck;
  expectedSourceSha256?: string;
  playtestId?: string;
  replacePreviewId?: string;
};
export type ReplayBuild = { replay?: BrowserPlaytestReplay; expectedSourceSha256: string; inputs?: BrowserReplayBuild };
export class PlaytestNotStarted extends Error {
  readonly statusCode = 409;
  readonly outcome = 'not_started' as const;
  constructor(
    readonly code: string,
    message: string,
    readonly resource?: Record<string, number>,
  ) {
    super(message);
  }
}
export function playtestStartFailure(error: unknown) {
  return error instanceof PlaytestNotStarted
    ? {
        error: error.message,
        code: error.code,
        outcome: error.outcome,
        notStarted: true,
        resource: error.resource,
        note: '未创建新的试玩任务或发送决策请求。按错误码核对参数、构建或试玩席位。',
      }
    : { error: error instanceof Error ? error.message : '试玩准备未完成' };
}
type PlaytestCapture = NonNullable<PlaytestJob['captures']>[number];
type CaptureSampling = {
  markers: Map<string, string>;
  targetMatches?: Map<string, { id: string; startedAt: number }>;
  lastMarker?: string;
  lastStep?: number;
  lastAt?: number;
  evidenceSequence?: number;
};
function captureMarker(observation: DecisionObservation) {
  const state = observation.gameState;
  return JSON.stringify({
    ...(typeof state?.phase === 'string' ? { phase: state.phase.slice(0, 80) } : {}),
    ...observedStageMarkers(state),
  });
}
function spread<T>(values: T[], limit: number): T[] {
  if (values.length <= limit) return values;
  if (limit <= 0) return [];
  if (limit === 1) return [values.at(-1)!];
  return Array.from(
    { length: limit },
    (_, index) => values[Math.round((index * (values.length - 1)) / (limit - 1))],
  );
}
/** Phase representatives and distinct milestones share the bounded space with a moving recent window. */
function retainedCaptures(
  captures: PlaytestCapture[],
  markers: Map<string, string>,
  pinned: Set<string>,
) {
  if (captures.length <= rollingPlaytestCaptures) return captures;
  const kept = new Set([...pinned].filter((id) => captures.some((capture) => capture.id === id)));
  // Only attested condition frames can exceed the rolling budget. The input
  // schemas bound these to 12 assertions, six named targets and one stop.
  const limit = Math.max(rollingPlaytestCaptures, kept.size);
  const keep = (capture: PlaytestCapture) => {
    if (kept.size < limit) kept.add(capture.id);
  };
  captures.slice(-4).forEach(keep);
  const phases = new Map<string, PlaytestCapture>();
  const latestPhases = new Map<string, PlaytestCapture>();
  for (const capture of captures) {
    if (!phases.has(capture.phase || '')) phases.set(capture.phase || '', capture);
    latestPhases.set(capture.phase || '', capture);
  }
  for (const capture of spread([...phases.values()], Math.min(8, limit - kept.size))) keep(capture);
  // Keep the end of the previous battle/selection phase as well as its initial representative.
  for (const capture of [...latestPhases.values()].reverse()) {
    if (kept.size >= 12) break;
    kept.add(capture.id);
  }
  const selectedMarkers = new Set([...kept].map((id) => markers.get(id)));
  const milestones = new Map<string, PlaytestCapture>();
  for (const capture of captures) {
    const marker = markers.get(capture.id) || '';
    if (!selectedMarkers.has(marker)) milestones.set(marker, capture);
  }
  for (const capture of spread([...milestones.values()], limit - kept.size)) kept.add(capture.id);
  for (const capture of captures.toReversed()) {
    if (kept.size >= limit) break;
    kept.add(capture.id);
  }
  return captures.filter((capture) => kept.has(capture.id));
}
function verifyAssertions(
  job: PlaytestJob,
  state: Record<string, unknown> | undefined,
  observed = false,
) {
  for (const assertion of job.assertions) {
    if (assertion.timing === 'ever' && (!observed || assertion.passed)) continue;
    const actual = playtestConditionValue(state, assertion.field);
    assertion.observedMissing = actual === undefined;
    delete assertion.observed;
    delete assertion.observedTruncated;
    if (actual !== undefined) {
      const serialized = JSON.stringify(actual);
      if (serialized !== undefined && serialized.length <= 2000)
        assertion.observed = JSON.parse(serialized);
      else {
        assertion.observed = {
          preview: serialized?.slice(0, 1900) || String(actual).slice(0, 1900),
        };
        assertion.observedTruncated = true;
      }
    }
    assertion.passed = playtestConditionMatches(assertion, state);
  }
}
async function sealObservationEvidence(
  directory: string,
  job: PlaytestJob,
  observation: DecisionObservation,
  name: string,
  captureTarget?: { id: string; firstObservationId: string; observedForMs: number },
) {
  const state = observation.gameState;
  if (Buffer.byteLength(JSON.stringify(state ?? null)) > 24000)
    throw Error('阶段状态超出有界原生观测证据大小，未声称匹配通过');
  const observedAt = observation.runtimeDiagnostics?.observedAt || now();
  const evidenceRef = name + '.json';
  const bytes = Buffer.from(
    JSON.stringify({
      version: 'playtest-observed-state-v1',
      playtestId: job.id,
      projectId: job.projectId,
      sessionId: job.sessionId,
      runId: job.runId,
      sourceSha256: job.sourceSha256,
      provenance: 'game-declared-untrusted',
      observationId: observation.id,
      observedAt,
      step: job.steps,
      state: state ?? null,
      ...(captureTarget ? { captureTarget } : {}),
      note: 'Native observed game contract data, not independent visual or user acceptance.',
    }),
  );
  await writeFile(join(directory, evidenceRef), bytes, { flag: 'wx', mode: 0o600 });
  return {
    provenance: 'game-declared-untrusted' as const,
    observationId: observation.id,
    observedAt,
    step: job.steps,
    sourceSha256: job.sourceSha256,
    evidenceRef,
    evidenceSha256: digest(bytes),
    evidenceBytes: bytes.length,
  };
}
async function verifyObservationEvidence(
  directory: string,
  job: PlaytestJob,
  evidence: PlaytestObservationEvidence | undefined,
  evidenceRef: string,
  conditions: PlaytestCondition[],
) {
  if (
    !evidence ||
    evidence.evidenceRef !== evidenceRef ||
    evidence.sourceSha256 !== job.sourceSha256
  )
    return fail(409, '阶段观测证据来源不符');
  const raw = await readFile(join(directory, evidenceRef)).catch(() =>
    fail(409, '阶段观测证据不可读'),
  );
  if (raw.length !== evidence.evidenceBytes || digest(raw) !== evidence.evidenceSha256)
    fail(409, '阶段观测证据哈希不符');
  const observed = JSON.parse(raw.toString('utf8'));
  if (
    observed.playtestId !== job.id ||
    observed.projectId !== job.projectId ||
    observed.sessionId !== job.sessionId ||
    observed.runId !== job.runId ||
    observed.sourceSha256 !== job.sourceSha256 ||
    observed.observationId !== evidence.observationId ||
    observed.observedAt !== evidence.observedAt ||
    observed.step !== evidence.step ||
    observed.version !== 'playtest-observed-state-v1' ||
    observed.provenance !== 'game-declared-untrusted' ||
    !conditions.every((condition) => playtestConditionMatches(condition, observed.state))
  )
    fail(409, '阶段观测证据来源不符');
  return observed;
}
async function recordPlaytestObservation(
  job: PlaytestJob,
  observation: DecisionObservation,
  directory: string,
) {
  if (observation.gameState)
    job.lastObservedState = JSON.parse(JSON.stringify(observation.gameState));
  else delete job.lastObservedState;
  job.lastObservation = {
    id: observation.id,
    observedAt: observation.runtimeDiagnostics?.observedAt || now(),
    sourceSha256: job.sourceSha256,
    provenance: 'game-declared-untrusted',
  };
  recordPlaytestAssertionSamples(job, observation, job.lastObservation.observedAt);
  if (observation.runtimeDiagnostics)
    job.runtimeDiagnostics = {
      ...observation.runtimeDiagnostics,
      sourceSha256: job.sourceSha256,
      observationId: observation.id,
      step: job.steps,
    };
  if (
    !job.stopAfterEvidence &&
    job.stopWhen?.after?.every((condition) =>
      playtestConditionMatches(condition, observation.gameState),
    )
  )
    job.stopAfterEvidence = await sealObservationEvidence(
      directory,
      job,
      observation,
      'stop-after',
    );
  verifyAssertions(job, observation.gameState, true);
  for (const [index, assertion] of job.assertions.entries())
    if (assertion.timing === 'ever' && assertion.passed && !assertion.evidence)
      assertion.evidence = await sealObservationEvidence(
        directory,
        job,
        observation,
        'assertion-' + index,
      );
}
function stopAfterPrecedes(job: PlaytestJob, observationId: string, step: number) {
  const after = job.stopAfterEvidence;
  return (
    !job.stopWhen?.after ||
    (after?.sourceSha256 === job.sourceSha256 &&
      after.observationId !== observationId &&
      after.step <= step)
  );
}
function stopMatches(job: PlaytestJob, observation: DecisionObservation) {
  return (
    !!job.stopWhen &&
    stopAfterPrecedes(job, observation.id, job.steps) &&
    job.stopWhen.all.every((condition) =>
      playtestConditionMatches(condition, observation.gameState),
    )
  );
}
function requireSameStageIntent(previous: PlaytestJob, input: z.infer<typeof playtestInput>) {
  if (JSON.stringify(previous.videoSample) !== JSON.stringify(input.videoSample))
    fail(409, '同一试玩请求的视频捕获范围已变化；原记录保留且未重放');
  if (JSON.stringify(previous.motionProbe) !== JSON.stringify(input.motionProbe))
    fail(409, '同一试玩请求的动画探针已变化；原记录保留且未重放。');
  if (JSON.stringify(previous.audioSampleWhen) !== JSON.stringify(input.audioSampleWhen))
    fail(409, '同一试玩请求的采音条件已变化；原记录保留且未重放');
  if (
    JSON.stringify(
      previous.captureTargets?.map(({ id, all, afterMs, beforeActionId }) => ({ id, all, afterMs, beforeActionId })),
    ) !== JSON.stringify(input.captureTargets)
  )
    fail(409, '同一试玩请求的保留截图条件已变化；原记录保留且未重放');
  if (
    !previous.stopWhen &&
    !input.stopWhen &&
    !previous.actionRules &&
    !input.actionRules &&
    ![...previous.assertions, ...input.assertions].some((a) => a.timing === 'ever')
  )
    return;
  const intent = (
    value: Pick<
      PlaytestJob,
      'assertions' | 'stopWhen' | 'actionRules' | 'waitForInitialRule' | 'waitForStageRule'
    >,
  ) =>
    JSON.stringify({
      actionRules: value.actionRules,
      waitForInitialRule: value.waitForInitialRule === true,
      waitForStageRule: value.waitForStageRule === true,
      stopWhen: value.stopWhen
        ? {
            all: value.stopWhen.all,
            after: value.stopWhen.after,
            holdMs: value.stopWhen.holdMs || 0,
          }
        : undefined,
      assertions: value.assertions.map(({ field, op, value, timing }) => ({
        field,
        op,
        value,
        timing: timing || 'final',
      })),
    });
  if (intent(previous) !== intent(input))
    fail(409, '同一试玩请求的阶段、断言或动作规则已变化；原记录保留且未重放');
}
function browserRuleDecision(
  observation: DecisionObservation,
  rules: PlaytestActionRule[],
  lastRuleKey: string | undefined,
) {
  const state = observation.gameState;
  const ruleIndex = rules.findIndex((rule) =>
    rule.when.every((condition) => playtestConditionMatches(condition, state)),
  );
  const rule = rules[ruleIndex];
  const key = rule
    ? JSON.stringify([ruleIndex, ...rule.when.map((c) => playtestConditionValue(state, c.field))])
    : undefined;
  if (rule && key !== lastRuleKey) {
    const inputActions = browserInputActions(observation);
    const action = observedBrowserRuleAction(inputActions, rule.actionId);
    if (!action)
      return {
        rejection: {
          observationId: observation.id,
          ruleIndex,
          requestedActionId: rule.actionId,
          observedInputActionIds: inputActions.slice(0, 8).map((item) => item.id),
          omittedActionCount: Math.max(0, inputActions.length - 8),
        },
      };
    return {
      key,
      decision: {
        observationId: observation.id,
        operation: action.operation,
        action,
        source: 'action-rules',
        ruleIndex,
        requestedActionId: rule.actionId,
      },
    };
  }
  const wait = observation.actions.find((item) => item.operation === 'WAIT');
  if (!wait) throw Error('当前观测缺少等待动作');
  return {
    key,
    decision: {
      observationId: observation.id,
      operation: wait.operation,
      action: wait,
      source: 'action-rules',
      ...(rule ? { ruleIndex } : {}),
      waitReason: rule ? 'waiting-for-effect' : 'waiting-for-condition',
    },
  };
}
/** Keep main-conversation evidence useful even when the full bounded probe is archived. */
export function playtestRuntimeSummary(job: PlaytestJob) {
  const declaredStartup = playtestDeclaredStartup(job);
  return {
    status: job.status,
    sourceSha256: job.sourceSha256,
    ...(job.executionBoundary ? { executionBoundary: job.executionBoundary } : {}),
    ...(declaredStartup ? { declaredStartup } : {}),
    ...(job.replay ? { replay: job.replay } : {}),
    ...(job.nativeReplay ? { nativeReplay: job.nativeReplay } : {}),
    ...(job.inputReplay ? { inputReplay: job.inputReplay } : {}),
    ...(job.browserInputRecipe ? { browserInputRecipe: job.browserInputRecipe } : {}),
    ...(job.browserInputRecipeUnavailable ? { browserInputRecipeUnavailable: job.browserInputRecipeUnavailable } : {}),
    ...(job.nativeInputRecipe ? { nativeInputRecipe: job.nativeInputRecipe } : {}),
    ...(job.nativeInputRecipeUnavailable ? { nativeInputRecipeUnavailable: job.nativeInputRecipeUnavailable } : {}),
    ...(job.nativeCaptureReceipt ? { nativeCaptureReceipt: job.nativeCaptureReceipt,
      nativeCaptures: job.captures?.map(({ id, seconds, phase, sha256, nativeFrame }) =>
        ({ id, seconds, phase, sha256, frameIndex: nativeFrame?.frameIndex })) } : {}),
    ...(job.nativeCaptureUnavailable ? { nativeCaptureUnavailable: job.nativeCaptureUnavailable } : {}),
    limits: job.limits,
    lastObservedState: job.lastObservedState,
    lastObservation: job.lastObservation,
    ...(job.browserFailures?.length ? {
      browserFailures: job.browserFailures, browserFailureCount: job.browserFailureCount,
    } : {}),
    ...(job.actionRules ? { actionRuleCount: job.actionRules.length } : {}),
    actionCycle: job.actionCycle,
    startRuleGap: job.startRuleGap,
    stageRuleGap: job.stageRuleGap,
    ruleEffectGap: job.ruleEffectGap,
    audioSampleWhen: job.audioSampleWhen,
    audioCapture: job.audioCapture,
    ...(job.videoSample ? { videoSample: job.videoSample, videoCapture: job.videoCapture } : {}),
    ...(job.nativeMedia ? { nativeMedia: {
      status: job.nativeMedia.status, engineJobId: job.nativeMedia.engineJobId,
      reason: job.nativeMedia.reason, clock: job.nativeMedia.clock, provenance: job.nativeMedia.provenance,
      movieManifestSha256: job.nativeMedia.movie?.manifestSha256,
      videoClipId: job.nativeMedia.status === 'available' ? 'native-video' : undefined,
      frameCount: job.nativeMedia.movie?.video.frameCount,
      durationSeconds: job.nativeMedia.movie?.video.durationSeconds,
      audioSamples: job.nativeMedia.audioSamples.map(s => ({
        id: s.id, offsetSeconds: s.offsetSeconds, frameCount: s.frameCount,
        sampleRate: s.sampleRate, durationSeconds: s.durationSeconds,
        sha256: s.sha256, manifestSha256: s.manifestSha256, silent: s.silent,
      })),
      semanticSynchronization: 'unverified', acceptance: false,
    } } : {}),
    ...(job.motionProbe ? { motionProbe: job.motionProbe, motionTimeline: job.motionTimeline } : {}),
    captureTargets: job.captureTargets?.map(({ id, all, afterMs, beforeActionId, evidence, miss }) => {
      if (!evidence?.captureId)
        return { id, all, afterMs, beforeActionId, status: 'not_captured', miss, observedPhase: undefined };
      const capture = job.captures?.find((item) =>
        item.id === evidence.captureId &&
        item.sha256 === evidence.captureSha256 &&
        item.observationId === evidence.observationId &&
        item.sourceSha256 === job.sourceSha256 &&
        evidence.sourceSha256 === job.sourceSha256 &&
        item.phaseProvenance === 'game-declared-untrusted',
      );
      return {
        id,
        all,
        afterMs,
        beforeActionId,
        captureId: evidence.captureId,
        captureSha256: evidence.captureSha256,
        observationId: evidence.observationId,
        observedAt: evidence.observedAt,
        ...(capture?.phase && /^[\p{L}\p{N}_-]{1,64}$/u.test(capture.phase)
          ? { observedPhase: capture.phase }
          : {}),
      };
    }),
    assertions: job.assertions,
    stopWhen: job.stopWhen,
    stopAfterEvidence: job.stopAfterEvidence,
    completionReason: job.completionReason,
    stopEvidence: job.stopEvidence,
    ...(job.resourceLoads ? { resourceLoads: playtestResourceSummary(job.resourceLoads) } : {}),
    mediaRequestGap: playtestMediaRequestGap(job),
    imageDrawGap: playtestImageDrawGap(job),
    renderingEvidence: job.renderingCaptures?.length
      ? {
          latest: (job.renderingCaptures.find((c) => c.captureId === 'final') ||
            job.renderingCaptures.at(-1))!.summary,
          availableCaptureIds: job.renderingCaptures.map((c) => c.captureId),
          note: 'Canvas API calls and rectangular crop diagnostics; final visibility and art acceptance remain unknown.',
        }
      : undefined,
    runtimeDiagnostics: job.runtimeDiagnostics
      ? {
          observedAt: job.runtimeDiagnostics.observedAt,
          observationId: job.runtimeDiagnostics.observationId,
          captureId: job.runtimeDiagnostics.captureId,
          captureSha256: job.runtimeDiagnostics.captureSha256,
          captureKind: job.runtimeDiagnostics.captureKind,
          capturedAt: job.runtimeDiagnostics.capturedAt,
          viewportReceipt: job.runtimeDiagnostics.viewportReceipt,
          findings: job.runtimeDiagnostics.findings,
          images: job.runtimeDiagnostics.browser.images
            .filter((image) =>
              job.runtimeDiagnostics!.findings.some((finding) => finding.node === image.node),
            )
            .slice(0, 4),
          // Unknown contexts are important evidence too: do not hide uninitialized rendering layers.
          canvases: job.runtimeDiagnostics.browser.canvases,
          videos: job.runtimeDiagnostics.browser.videos,
          timing: job.runtimeDiagnostics.browser.timing,
          playtestPublisher: job.runtimeDiagnostics.browser.playtestPublisher,
          unsupportedKeyActions: job.runtimeDiagnostics.browser.unsupportedKeyActions,
          gameDeclared: {
            provenance: job.runtimeDiagnostics.gameDeclared.provenance,
            status: job.runtimeDiagnostics.gameDeclared.status,
            reason: job.runtimeDiagnostics.gameDeclared.reason,
          },
        }
      : undefined,
  };
}
export class PlaytestService {
  observe?: (owner: string, job: PlaytestJob, name: string, payload: unknown) => void;
  private servers = new Map<string, { server: Server; timer: ReturnType<typeof setTimeout> }>();
  private active = new Map<string, Active>();
  private closing = false;
  private previewQueue = Promise.resolve();
  private queuedPreviews = 0;
  private previewClaims = new Map<string, string>();
  private resourceObservers = new Map<string, PlaytestResourceObserver>();
  private browserStartQueue = Promise.resolve();
  private queuedStarts = 0;
  private packagingBrowserGame = false;
  constructor(
    private store: Store,
    private dataDir: string,
    private executor: IsolatedExecutor,
    private projects: ProjectService,
    private apiUrl: string,
    private electronPath?: string,
    private engines?: EngineService,
  ) {
    installPlaytestExecutionBoundaryRecords(store);
    for (const row of store.list<Preview>('game-preview'))
      if (row.active) store.put('game-preview', row.ownerId, { ...row, active: false });
    for (const row of store.list<PlaytestJob & { ownerId: string }>('playtest'))
      if (row.status === 'running')
        store.put('playtest', row.ownerId, {
          ...row,
          status: 'interrupted',
          endedAt: now(),
          error: '上次试玩进程中断，未自动重放动作或模型请求。',
        });
  }
  async startGodot(
    owner: string,
    projectId: string,
    sessionId: string,
    raw: unknown,
    token: string,
    authorize: () => Promise<void>,
    runId?: string,
    replay?: NativeReplayBuild,
    executionContext?: PlaytestExecutionContext,
  ) {
    if (this.closing) fail(503, '试玩服务正在退出');
    if (!this.engines) fail(503, '原生引擎服务不可用');
    const input = godotPlaytestInput.parse(raw);
    if (replay) {
      const baseline = await this.nativeRecipe(owner, replay.recipe.playtestId);
      if (!baseline || baseline.recipeSha256 !== replay.recipeSha256 ||
        digest(JSON.stringify(baseline.original)) !== digest(JSON.stringify(replay.recipe)) ||
        baseline.original.projectId !== projectId || baseline.original.sessionId !== sessionId ||
        !input.expectedSourceSha256)
        throw new PlaytestNotStarted('GODOT_RECIPE_CHANGED', '原生输入配方来源已变化，未创建新试玩。');
      const core = ({ requestId: _, expectedSourceSha256: __, maxDurationSeconds: ___, ...rest }:
        z.infer<typeof godotPlaytestInput>) => rest;
      if (digest(JSON.stringify(core(input))) !== digest(JSON.stringify(core(replay.recipe.request))))
        throw new PlaytestNotStarted('GODOT_RECIPE_INTENT_CHANGED', '原生复验不能改变原输入、断言、停点或视口。');
    }
    const movieViewport = input.visible
      ? godotMovieViewportSchema.parse(input.viewport || { width: 1280, height: 720 }) : undefined;
    if (input.stopWhen?.holdMs)
      throw new PlaytestNotStarted(
        'GODOT_CONTINUOUS_HOLD_UNSUPPORTED',
        '当前Godot原生驱动在观测间等待命令，不能把墙钟等待当作持续运行驻留；可用holdMs:0在匹配阶段即停取证。',
      );
    if (input.captureTargets?.length && (!input.visible ||
      input.captureTargets.some(t => !!t.afterMs || t.beforeActionId !== undefined)))
      throw new PlaytestNotStarted('GODOT_CAPTURE_TARGET_UNSUPPORTED',
        '原生命名截图需要visible:true及即时观测条件；不支持正数afterMs或beforeActionId。');
    const previous = this.store
      .list<PlaytestJob>('playtest', owner)
      .find((j) => j.projectId === projectId && j.requestId === input.requestId);
    if (previous) {
      if (previous.nativeReplay?.recipeSha256 !== replay?.recipeSha256)
        fail(409, '同一原生试玩请求不能改变复验配方');
      if (previous.nativeRequestSha256
        ? previous.nativeRequestSha256 !== digest(JSON.stringify(input))
        : !!input.visible || !!input.viewport)
        fail(409, '同一原生试玩请求不能改变参数或录像视口');
      if (previous.goal !== input.goal) fail(409, '同一试玩请求的目标已变化');
      requireSameStageIntent(previous, { ...input, entry: 'index.html' });
      return this.get(owner, previous.id);
    }
    if (
      [...this.active.values()].some((a) => a.project === projectId && a.owner === owner) ||
      this.active.size >= 2
    )
      fail(409, '已有试玩在执行，请先等待或停止');
    await authorize();
    await this.projects.requireAccess(projectId, owner);
    if (
      this.closing ||
      [...this.active.values()].some((a) => a.project === projectId && a.owner === owner) ||
      this.active.size >= 2
    )
      fail(409, '已有试玩在执行或服务正在退出');
    const job: PlaytestJob = {
      id: randomUUID(),
      projectId,
      sessionId,
      runId,
      requestId: input.requestId,
      status: 'running',
      goal: input.goal,
      startedAt: now(),
      previewId: '',
      sourceSha256: '',
      ...(input.expectedSourceSha256 ? { expectedSourceSha256: input.expectedSourceSha256 } : {}),
      steps: 0,
      inputActions: 0,
      requestIds: [],
      assertions: input.assertions.map((assertion) => ({ ...assertion, observedMissing: true })),
      ...(input.stopWhen ? { stopWhen: input.stopWhen } : {}),
      ...(input.captureTargets ? { captureTargets: input.captureTargets } : {}),
      limits: {
        maxSteps: input.maxSteps,
        maxDurationSeconds: input.maxDurationSeconds,
        nativeStageDurationSeconds: 120,
      },
      rendering: input.visible ? 'native-window' : 'headless',
      audio: 'muted',
      nativeRequestSha256: digest(JSON.stringify(input)),
      ...(replay ? { nativeReplay: {
        baselinePlaytestId: replay.recipe.playtestId,
        baselineSourceSha256: replay.recipe.sourceSha256, recipeSha256: replay.recipeSha256,
        change: replay.recipe.sourceSha256 === input.expectedSourceSha256 ? 'same-source' as const : 'source-changed' as const,
        confirmedCommands: 0, totalCommands: replay.recipe.commands.length, acceptance: false as const,
      } } : {}),
      ...(movieViewport ? { nativeMedia: {
        status: 'unavailable' as const, engineJobId: '', reason: '原生录像尚未封存',
        audioSamples: [], provenance: 'godot-movie-writer' as const,
        clock: 'fixed-engine-time' as const, acceptance: false as const,
      } } : {}),
    };
    this.store.put('playtest', owner, { ...job, ownerId: owner });
    this.store.put('godot-playtest-request', owner, {
      id: job.id, projectId, sessionId, runId, request: input, sha256: job.nativeRequestSha256,
    });
    const controller = new AbortController();
    const done = Promise.resolve()
      .then(() => this.performGodot(owner, job, input, token, authorize, controller.signal, replay, executionContext))
      .finally(() => this.active.delete(job.id));
    this.active.set(job.id, { owner, project: projectId, controller, done });
    void done.catch(() => {});
    return job;
  }
  private async performGodot(
    owner: string,
    job: PlaytestJob,
    input: Omit<z.infer<typeof playtestInput>, 'entry'> & { visible?: boolean; expectedSourceSha256?: string },
    token: string,
    authorize: () => Promise<void>,
    signal: AbortSignal,
    replay?: NativeReplayBuild,
    executionContext?: PlaytestExecutionContext,
  ) {
    const directory = this.folder(owner, job.id),
      trace: unknown[] = [],
      history: unknown[] = [];
    const deadline = AbortSignal.timeout(input.maxDurationSeconds * 1000),
      executionSignal = AbortSignal.any([signal, deadline]);
    const save = () => this.store.put('playtest', owner, { ...job, ownerId: owner });
    const observationTimes = new Map<string, string>();
    const recordNativeObservation = async (observation: DecisionObservation) => {
      await recordPlaytestObservation(job, observation, directory);
      if (!observationTimes.has(observation.id))
        observationTimes.set(observation.id, job.lastObservation!.observedAt);
      for (const target of job.captureTargets || []) {
        if (target.evidence || !target.all.every(c => playtestConditionMatches(c, observation.gameState)))
          continue;
        target.evidence = await sealObservationEvidence(directory, job, observation, 'capture-target-' + target.id,
          { id: target.id, firstObservationId: observation.id, observedForMs: 0 });
      }
    };
    let engineId: string | undefined;
    let executionStart: Awaited<ReturnType<typeof beginPlaytestExecutionBoundary>>;
    let executionRoot: string | undefined;
    let abortEngine: (() => void) | undefined;
    const engines = this.engines!;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      executionRoot = (await this.projects.requireAccess(job.projectId, owner)).root;
      executionStart = await beginPlaytestExecutionBoundary({
        store: this.store, executor: this.executor, root: executionRoot, owner, job,
        context: executionContext, signal: executionSignal,
      });
      save();
      const engine = await engines.start(
        owner,
        job.projectId,
        {
          action: 'playtest',
          frames: 3600,
          timeoutSeconds: 120,
          visible: input.visible,
          ...(input.expectedSourceSha256 ? { expectedSourceSha256: input.expectedSourceSha256 } : {}),
          ...(input.visible ? { movieCapture: input.viewport || { width: 1280, height: 720 } } : {}),
          requestId: 'playtest:' + job.id,
        },
        authorize,
        job.runId,
      );
      engineId = engine.id;
      job.engineJobId = engine.id;
      save();
      abortEngine = () => engines.stop(owner, engine.id);
      executionSignal.addEventListener('abort', abortEngine, { once: true });
      if (executionSignal.aborted) abortEngine();
      let observed = await engines.godotObservation(owner, engine.id, undefined, executionSignal),
        done = false;
      job.sourceSha256 = engines.get(owner, engine.id).snapshot!.sha256;
      save();
      for (let step = 0; input.maxSteps === undefined || step < input.maxSteps; step++) {
        executionSignal.throwIfAborted();
        await authorize();
        await this.projects.requireAccess(job.projectId, owner);
        job.steps++;
        save();
        const observation = godotDecisionObservation(job.projectId, observed);
        await recordNativeObservation(observation);
        save();
        if (stopMatches(job, observation)) {
          if (replay && job.nativeReplay!.confirmedCommands !== replay.recipe.commands.length)
            throw Error('原生复验提前命中停点；原输入流程尚未执行完整');
          job.stopEvidence = {
            match: await sealObservationEvidence(directory, job, observation, 'stop-match'),
            satisfied: true,
            requestedHoldMs: 0,
            holdObservedMs: 0,
            holdSamples: 1,
            timing: 'observation-and-capture; sampled-hold',
            lastObservationId: observation.id,
          };
          job.completionReason = 'stop-when';
          done = true;
          trace.push({
            stopEvidence: job.stopEvidence,
            stopAfterEvidence: job.stopAfterEvidence,
            observation,
          });
          break;
        }
        let decision: ReturnType<typeof jevDecision>;
        if (replay) {
          const command = replay.recipe.commands[job.nativeReplay!.confirmedCommands];
          if (!command) throw Error('原生复验原输入流程已耗尽但未命中原停点');
          const currentAction = godotReplayAction(command, observed);
          const id = currentAction ? 'godot:' + currentAction.id : godotPlaytestWaitTarget;
          const action = observation.actions.find(a => a.id === id)!;
          decision = { observationId: observation.id, operation: command.operation,
            confidence: 1, targetConfidence: 1, action };
          trace.push({ at: now(), observation, decision, nativeReplay: {
            recipeSha256: replay.recipeSha256, commandIndex: job.nativeReplay!.confirmedCommands, command,
          } });
        } else {
        const request = jevQuestions(observation, input.goal, history);
        const spanId = job.id + '-' + job.steps;
        this.observe?.(owner, job, 'model.decision.request', { spanId, observation, request });
        const response = await fetch(this.apiUrl + '/api/v1/systemone', {
          method: 'POST',
          redirect: 'error',
          headers: {
            authorization: 'Bearer ' + token,
            'content-type': 'application/json',
            'X-Lightmao-Trace-ID': job.runId || job.id,
            'X-Lightmao-Span-ID': spanId,
          },
          body: JSON.stringify(request),
          signal: AbortSignal.any([executionSignal, AbortSignal.timeout(30000)]),
        });
        if (!response.ok) throw Error('方舟原生试玩决策请求未完成，未重复输入');
        const data = (await response.json()) as DecisionResponse;
        this.observe?.(owner, job, 'model.decision.response', { spanId, response: data });
        if (data.requestId) job.requestIds.push(data.requestId);
        save();
        decision = jevDecision(request, data, observation);
        trace.push({ at: now(), observation, decision, requestId: data.requestId });
        }
        if (decision.operation === 'DONE') {
          done = true;
          job.completionReason = 'model-done';
          break;
        }
        if (decision.operation === 'BLOCKED') throw Error('决策模型判断当前原生按键无法推进目标');
        const wait = decision.operation === 'WAIT' &&
          decision.action?.id === godotPlaytestWaitTarget;
        const action = wait ? undefined : observed.actions.find((a) => 'godot:' + a.id === decision.action!.id);
        if (!wait && !action) throw Error('原生动作不在当前观察集合');
        const old = observed.id;
        executionSignal.throwIfAborted();
        if (wait) await engines.godotWait(owner, engine.id, old);
        else {
          await engines.godotInput(owner, engine.id, old, action!.id);
          recordPlaytestInput(job, { operation: 'PRESS_KEY', actionId: action!.id, key: action!.key });
          job.inputActions++;
        }
        save();
        observed = await engines.godotObservation(owner, engine.id, old, executionSignal);
        if (replay) job.nativeReplay!.confirmedCommands++;
        const afterObservation = godotDecisionObservation(job.projectId, observed);
        await recordNativeObservation(afterObservation);
        trace.push({ after: afterObservation, executed: decision.operation });
        if (stopMatches(job, afterObservation)) {
          if (replay && job.nativeReplay!.confirmedCommands !== replay.recipe.commands.length)
            throw Error('原生复验提前命中停点；原输入流程尚未执行完整');
          job.stopEvidence = {
            match: await sealObservationEvidence(directory, job, afterObservation, 'stop-match'),
            satisfied: true,
            requestedHoldMs: 0,
            holdObservedMs: 0,
            holdSamples: 1,
            timing: 'observation-and-capture; sampled-hold',
            lastObservationId: observed.id,
          };
          job.completionReason = 'stop-when';
          done = true;
          trace.push({ stopEvidence: job.stopEvidence, stopAfterEvidence: job.stopAfterEvidence });
        }
        save();
        history.push({ action: decision.action!.label, operation: decision.operation, state: observed.state });
        if (done) break;
      }
      verifyAssertions(job, observed.state);
      await engines.godotInput(owner, engine.id, observed.id, undefined, true);
      const final = await engines.wait(owner, engine.id, executionSignal);
      if (input.visible) {
        job.nativeMedia = { status: final.nativeMovie?.status === 'partial' ? 'partial' : 'unavailable',
          engineJobId: engine.id, reason: '未取得完整原生录像', audioSamples: [],
          provenance: 'godot-movie-writer', clock: 'fixed-engine-time', acceptance: false };
        if (final.nativeMovie?.status === 'available') {
          try {
            const binary = await detectFfmpeg();
            if (!binary) throw Error('原生试玩媒体解码器不可用');
            job.nativeMedia = await sealNativePlaytestMedia({
              directory, job, movie: await engines.movie(owner, engine.id), executor: this.executor, binary,
            });
            try {
              await this.sealNativeCaptures(owner, job, observationTimes);
            } catch (error) {
              delete job.captures;
              job.nativeCaptureUnavailable = (error instanceof Error ? error.message : '原生阶段画面无法封存').slice(0, 600);
            }
          } catch (error) {
            job.nativeMedia.reason = (error instanceof Error ? error.message : '原生媒体转换失败').slice(0, 600);
          }
        } else if (final.nativeMovie && 'reason' in final.nativeMovie)
          job.nativeMedia.reason = final.nativeMovie.reason;
        save();
      }
      trace.push({ finalState: observed.state, engineStatus: final.status, phases: final.phases });
      const artifact = final.artifacts.find((a) => a.path === 'native-playtest.png');
      if (artifact) {
        const { bytes } = await engines.artifact(owner, engine.id, artifact.id);
        await writeFile(join(directory, 'screenshot.png'), bytes, { mode: 0o600 });
        job.screenshotSha256 = digest(bytes);
        for (const evidence of [job.stopEvidence?.match, ...job.assertions.map((a) => a.evidence)])
          if (evidence?.observationId === observed.id && !evidence.captureId &&
            observed.renderedFrame === undefined)
            Object.assign(evidence, {
              captureId: 'final',
              captureSha256: job.screenshotSha256,
              captureKind: 'final-png',
              captureCollectedAt: now(),
            });
      }
      if (
        !done ||
        (input.stopWhen && !job.stopEvidence?.satisfied) ||
        !job.inputActions ||
        job.assertions.some((a) => !a.passed) ||
        final.status !== 'completed'
      )
        throw Error(
          !done
            ? '原生试玩已到达步数预算'
            : input.stopWhen && !job.stopEvidence?.satisfied
              ? '声明式阶段停点未命中；模型DONE不能替代阶段证据'
              : '原生输入、状态断言或引擎阶段未通过',
        );
      job.status = 'passed';
    } catch (error) {
      verifyAssertions(job, job.lastObservedState || {});
      job.status = executionSignal.aborted ? 'interrupted' : 'failed';
      job.error =
        deadline.aborted && !signal.aborted
          ? '单次原生试玩达到实验时长；已保留最后确认状态，未重放动作，主Goal仍可审阅证据继续执行。'
          : error instanceof Error
            ? error.message
            : '原生试玩未完成';
      if (engineId) {
        const engine = engines.get(owner, engineId);
        const diagnostics = engine.diagnostics
          .filter((line) => !line.startsWith('环境告警'))
          .slice(0, 3)
          .join('\n');
        if (diagnostics) job.error = (job.error + '\n' + diagnostics).slice(0, 1600);
        engines.stop(owner, engineId);
        const final = await engines.wait(owner, engineId).catch(() => undefined);
        if (final?.snapshot) job.sourceSha256 = final.snapshot.sha256;
        if (input.visible && job.nativeMedia?.status !== 'available') {
          const final = engines.get(owner, engineId);
          job.nativeMedia = {
            status: final.nativeMovie?.status === 'partial' ? 'partial' : 'unavailable',
            engineJobId: engineId,
            reason: final.nativeMovie && 'reason' in final.nativeMovie
              ? final.nativeMovie.reason : '原生试玩未完整结束',
            audioSamples: [], provenance: 'godot-movie-writer', clock: 'fixed-engine-time', acceptance: false,
          };
        }
      }
    } finally {
      if (abortEngine) executionSignal.removeEventListener('abort', abortEngine);
      job.endedAt = now();
      save();
      trace.push({
        result: playtestRuntimeSummary(job),
        runtimeDiagnostics: job.runtimeDiagnostics,
      });
      await writeFile(join(directory, 'trace.json'), JSON.stringify(trace, null, 2), {
        mode: 0o600,
      });
      if (job.status === 'passed' && job.stopWhen && job.completionReason === 'stop-when') {
        try {
          const recipe = await this.buildNativeRecipe(owner, job);
          const bytes = Buffer.from(JSON.stringify(recipe));
          await writeFile(join(directory, 'native-recipe.json'), bytes, { flag: 'wx', mode: 0o600 });
          job.nativeInputRecipe = { version: 'godot-input-recipe-v1', sha256: digest(bytes), bytes: bytes.length };
        } catch (error) {
          job.nativeInputRecipeUnavailable = (error instanceof Error ? error.message : '原生配方无法封存').slice(0, 600);
        }
        save();
      }
      const actual = job.engineJobId &&
        this.store.get<EngineSnapshot & { id: string }>('engine-input', job.engineJobId, owner);
      const runtimeSnapshot = actual ? (({ id: _, ...snapshot }) => snapshot)(actual) : undefined;
      if (executionRoot) await finishPlaytestExecutionBoundary({
        store: this.store, executor: this.executor, root: executionRoot, owner, job,
        context: executionContext, start: executionStart, runtimeSnapshot,
        traceSha256: digest(JSON.stringify(trace, null, 2)),
        traceBytes: Buffer.byteLength(JSON.stringify(trace, null, 2)),
      });
      save();
      this.observe?.(owner, job, 'playtest.finished', { playtest: job });
    }
  }
  private async sealNativeCaptures(owner: string, job: PlaytestJob, observationTimes: Map<string, string>) {
    const directory = this.folder(owner, job.id), engines = this.engines!;
    const movie = await engines.movie(owner, job.engineJobId!);
    const inputs = await engines.nativePlaytestInputs(owner, job.engineJobId!);
    const frames = nativeMovieJpegs(movie), capturedAt = now();
    const captures = inputs.observations.map((o, index) => {
      const frame = frames[o.renderedFrame!], observedAt = observationTimes.get(o.id);
      if (!frame || !observedAt) throw Error('原生阶段画面缺少完成绘制的实际观测');
      return nativeStageCapture(job, movie, inputs, o, index, frame, observedAt, capturedAt);
    });
    const evidence = [job.stopEvidence?.match, job.stopAfterEvidence,
      ...job.assertions.map(a => a.evidence), ...(job.captureTargets || []).map(t => t.evidence)];
    const pinnedEvidence = [job.stopEvidence?.match, ...job.assertions.map(a => a.evidence),
      ...(job.captureTargets || []).map(t => t.evidence)];
    const pinned = new Set(captures.filter(c => pinnedEvidence.some(e => e?.observationId === c.observationId)).map(c => c.id));
    const markers = new Map(captures.map(c => [c.id, captureMarker(godotDecisionObservation(job.projectId,
      inputs.observations.find(o => o.id === c.observationId)!))]));
    const retained = retainedCaptures(captures, markers, pinned);
    if (retained.length > maxRetainedPlaytestCaptures) throw Error('原生截图保留数量超过现有上限');
    for (const capture of retained)
      await writeFile(join(directory, capture.id + '.jpg'), frames[capture.nativeFrame!.frameIndex],
        { flag: 'wx', mode: 0o600 });
    const manifest = Buffer.from(JSON.stringify({
      version: 'godot-stage-captures-v1', playtestId: job.id, projectId: job.projectId,
      sessionId: job.sessionId, runId: job.runId, sourceSha256: job.sourceSha256,
      engineJobId: job.engineJobId, movieManifestSha256: movie.metadata.manifestSha256, captures: retained,
    }));
    await writeFile(join(directory, 'native-captures.json'), manifest, { flag: 'wx', mode: 0o600 });
    job.captures = retained;
    job.nativeCaptureReceipt = { version: 'godot-stage-captures-v1', sha256: digest(manifest), bytes: manifest.length };
    for (const capture of retained) {
      for (const item of evidence) if (item && item.observationId === capture.observationId)
        Object.assign(item, { captureId: capture.id, captureSha256: capture.sha256,
          captureKind: 'sample-jpeg', captureCollectedAt: capturedAt });
      this.observe?.(owner, job, 'Godot实际观测', {
        playtestId: job.id, sourceVersion: job.sourceSha256, capture,
        observation: godotDecisionObservation(job.projectId, inputs.observations.find(o => o.id === capture.observationId)!),
      });
    }
  }
  private async buildNativeRecipe(owner: string, job: PlaytestJob): Promise<GodotRecipe> {
    if (job.status !== 'passed' || !job.engineJobId || !job.stopWhen ||
      job.completionReason !== 'stop-when' || !job.stopEvidence?.satisfied ||
      job.stopEvidence.requestedHoldMs !== 0 ||
      !['headless', 'native-window'].includes(job.rendering || '') ||
      !this.engines || !job.limits || !job.inputActions || job.assertions.some(a => !a.passed))
      return fail(409, '原生配方需要完整通过的玩家输入和声明式停点');
    const saved = this.store.get<{ id: string; projectId: string; sessionId: string;
      runId?: string; request: unknown; sha256: string }>('godot-playtest-request', job.id, owner);
    if (!saved || saved.projectId !== job.projectId || saved.sessionId !== job.sessionId ||
      saved.runId !== job.runId || saved.sha256 !== job.nativeRequestSha256 ||
      digest(JSON.stringify(saved.request)) !== saved.sha256)
      return fail(409, '原生配方请求来源不可核验');
    const request = godotPlaytestInput.parse(saved.request);
    if (request.requestId !== job.requestId || request.goal !== job.goal ||
      request.expectedSourceSha256 !== job.expectedSourceSha256 ||
      request.visible !== (job.rendering === 'native-window') ||
      request.maxSteps !== job.limits?.maxSteps || request.maxDurationSeconds !== job.limits.maxDurationSeconds ||
      digest(JSON.stringify(request.captureTargets ?? null)) !== digest(JSON.stringify(job.captureTargets?.map(
        ({ id, all, afterMs, beforeActionId }) => ({ id, all,
          ...(afterMs === undefined ? {} : { afterMs }), ...(beforeActionId === undefined ? {} : { beforeActionId }) })) ?? null)) ||
      digest(JSON.stringify(request.stopWhen)) !== digest(JSON.stringify(job.stopWhen)) ||
      digest(JSON.stringify(request.assertions)) !== digest(JSON.stringify(job.assertions.map(
        ({ field, op, value, timing }) => ({ field, op, ...(value === undefined ? {} : { value }),
          ...(timing === undefined ? {} : { timing }) })))))
      fail(409, '原生配方断言、停点或原请求已变化');
    const engine = this.engines.get(owner, job.engineJobId);
    if (engine.projectId !== job.projectId || engine.runId !== job.runId ||
      engine.requestId !== 'playtest:' + job.id) fail(409, '原生配方引擎归属不符');
    const inputs = await this.engines.nativePlaytestInputs(owner, job.engineJobId);
    const final = inputs.observations.at(-1)!;
    if (inputs.sourceSha256 !== job.sourceSha256 ||
      inputs.commands.filter(c => c.operation === 'PRESS_KEY').length !== job.inputActions ||
      final.id !== job.stopEvidence.match.observationId || final.id !== job.lastObservation?.id ||
      digest(JSON.stringify(final.state)) !== digest(JSON.stringify(job.lastObservedState)))
      fail(409, '原生配方输入和终态不符');
    const directory = this.folder(owner, job.id);
    const stop = await verifyObservationEvidence(directory, job, job.stopEvidence.match,
      'stop-match.json', job.stopWhen.all);
    if (digest(JSON.stringify(stop.state)) !== digest(JSON.stringify(final.state)))
      fail(409, '原生停点与实际终态原件不符');
    if (job.stopWhen.after) {
      const after = await verifyObservationEvidence(directory, job, job.stopAfterEvidence,
        'stop-after.json', job.stopWhen.after);
      const index = inputs.observations.findIndex(o => o.id === after.observationId);
      if (index < 0 || index >= inputs.observations.length - 1 ||
        digest(JSON.stringify(after.state)) !== digest(JSON.stringify(inputs.observations[index].state)))
        fail(409, '原生前置停点没有实际更早观测');
    }
    for (const [index, assertion] of job.assertions.entries()) {
      if (assertion.timing === 'ever') {
        const sample = await verifyObservationEvidence(directory, job, assertion.evidence,
          'assertion-' + index + '.json', [assertion]);
        const observation = inputs.observations.find(o => o.id === sample.observationId);
        if (!observation || digest(JSON.stringify(sample.state)) !== digest(JSON.stringify(observation.state)))
          fail(409, '过程断言与原生观测不符');
      } else if (!playtestConditionMatches(assertion, final.state)) fail(409, '终态断言不符');
    }
    const trace = await readPlaytestTrace(join(directory, 'trace.json'));
    return {
      version: 'godot-input-recipe-v1', playtestId: job.id, projectId: job.projectId,
      sessionId: job.sessionId, runId: job.runId, sourceSha256: job.sourceSha256,
      engineJobId: inputs.engineJobId, requestSha256: saved.sha256,
      commandsSha256: inputs.commandsSha256, observationsSha256: inputs.observationsSha256,
      driverSha256: inputs.driverSha256, traceSha256: trace.snapshot, commands: inputs.commands, request,
    };
  }
  async nativeRecipe(owner: string, id: string) {
    const job = this.get(owner, id);
    if (!job.nativeInputRecipe) return;
    if (job.nativeInputRecipe.version !== 'godot-input-recipe-v1') fail(409, '原生配方版本不可用');
    const raw = await verifiedArtifactBytes(join(this.folder(owner, id), 'native-recipe.json'), job.nativeInputRecipe);
    const original = await this.buildNativeRecipe(owner, job);
    if (digest(raw) !== digest(JSON.stringify(original))) fail(409, '原生输入配方或原始来源已变化');
    const { requestId: _, expectedSourceSha256: __, ...request } = original.request;
    return {
      view: 'recipe' as const, engine: 'Godot' as const, playtestId: id,
      sourceSha256: job.sourceSha256, inputActions: job.inputActions,
      recipeSha256: job.nativeInputRecipe.sha256,
      stopObservationId: job.stopEvidence!.match.observationId,
      commands: original.commands, request, acceptance: false as const,
      original,
    };
  }
  private folder(owner: string, id: string) {
    return join(this.dataDir, 'playtests', owner, id);
  }
  private previewView({ ownerId: _, folder: __, snapshot: ___, ...view }: Preview): GamePreview {
    const busy = this.previewBusy(view.id);
    return {
      ...view,
      active: view.active && this.servers.has(view.id),
      busy,
      canClose: view.active && this.servers.has(view.id) && !busy,
    };
  }
  private previewBusy(id: string, exceptJob?: string) {
    return (
      this.previewClaims.has(id) ||
      [...this.active].some(([job, active]) => job !== exceptJob && active.previewId === id)
    );
  }
  private matchingScope(row: Preview, owner: string, project: string, scope?: PreviewScope) {
    return (
      !!scope &&
      row.ownerId === owner &&
      row.projectId === project &&
      row.sessionId === scope.sessionId
    );
  }
  previewResources(owner: string, project: string, session: string) {
    const own = this.store
      .list<Preview>('game-preview', owner)
      .filter(
        (row) => row.projectId === project && row.sessionId === session && this.servers.has(row.id),
      );
    return {
      previewLimit: 4,
      activePreviews: this.servers.size,
      ownIdle: own.filter((row) => !this.previewBusy(row.id)).length,
      ownBusy: own.filter((row) => this.previewBusy(row.id)).length,
      otherActive: this.servers.size - own.length,
      playtestLimit: 2,
      activePlaytests: this.active.size,
    };
  }
  listPreviews(owner: string, project: string, session: string, includeInactive = false) {
    this.projects.get(project, owner);
    return this.store
      .list<Preview>('game-preview', owner)
      .filter(
        (row) =>
          row.projectId === project &&
          row.sessionId === session &&
          (includeInactive || (row.active && this.servers.has(row.id))),
      )
      .slice(-40)
      .reverse()
      .map((row) => this.previewView(row));
  }
  /** Only this host's live idle preview of the current Main run can anchor
   * the first test. Stored active flags do not establish a live server. */
  firstPlaytestPreview(owner: string, goal: AgentGoal, sourceSha256: string) {
    if (!goal.currentRunId || this.goalPlaytests(owner, goal).length) return;
    return this.listPreviews(owner, goal.projectId, goal.sessionId).find((preview) =>
      preview.runId === goal.currentRunId && preview.purpose === 'agent' &&
      preview.sourceSha256 === sourceSha256 && !preview.busy && preview.canClose &&
      Date.parse(preview.expiresAt) > Date.now(),
    );
  }
  private touchPreview(row: Preview, durationMs = 15 * 60000) {
    const live = this.servers.get(row.id);
    if (!live) return row;
    clearTimeout(live.timer);
    live.timer = setTimeout(
      () => void this.expirePreview(row.ownerId, row.id).catch(() => {}),
      durationMs,
    );
    live.timer.unref();
    return this.store.put('game-preview', row.ownerId, {
      ...row,
      lastUsedAt: now(),
      expiresAt: new Date(Date.now() + durationMs).toISOString(),
    });
  }
  private async expirePreview(owner: string, id: string) {
    const row = this.store.get<Preview>('game-preview', id, owner);
    if (!row || !this.servers.has(id)) return;
    if (this.previewBusy(id)) {
      this.touchPreview(row, 60000);
      return;
    }
    await this.closePreview(owner, id);
  }
  preview(owner: string, id: string) {
    return this.previewView(
      this.store.get<Preview>('game-preview', id, owner) || fail(404, '作品预览不存在'),
    );
  }
  async createPreview(
    owner: string,
    projectId: string,
    entry: string,
    authorize: () => Promise<void>,
    signal = new AbortController().signal,
    scope?: PreviewScope,
    claim?: string,
    manual?: ManualPreview,
  ): Promise<GamePreview> {
    if (this.closing || this.queuedPreviews >= 4)
      throw new PlaytestNotStarted(
        this.closing ? 'PREVIEW_SERVICE_CLOSING' : 'PREVIEW_PREPARING_LIMIT',
        '预览服务正在退出或准备队列已满，请等待原准备任务。',
      );
    this.queuedPreviews++;
    const work = this.previewQueue
      .catch(() => {})
      .then(() =>
        this.preparePreview(owner, projectId, entry, authorize, signal, scope, claim, manual),
      );
    this.previewQueue = work.then(
      () => {},
      () => {},
    );
    try {
      return await work;
    } finally {
      this.queuedPreviews--;
    }
  }
  private async preparePreview(
    owner: string,
    projectId: string,
    entry: string,
    authorize: () => Promise<void>,
    signal: AbortSignal,
    scope?: PreviewScope,
    claim?: string,
    manual?: ManualPreview,
  ) {
    signal.throwIfAborted();
    if (this.closing)
      throw new PlaytestNotStarted('PREVIEW_SERVICE_CLOSING', '预览服务正在退出，未启动新任务。');
    await authorize();
    signal.throwIfAborted();
    const project = await this.projects.requireAccess(projectId, owner);
    const previous =
      !scope && !claim && manual?.replacePreviewId
        ? this.store.get<Preview>('game-preview', manual.replacePreviewId, owner)
        : undefined;
    const replaceable =
      previous?.ownerId === owner &&
      previous.projectId === projectId &&
      !previous.sessionId &&
      !previous.purpose &&
      !this.previewBusy(previous.id) &&
      this.servers.has(previous.id);
    const makeRoom = async () => {
      if (this.servers.size >= 4 && replaceable) await this.closePreview(owner, previous.id);
    };
    if (manual?.playtestId) {
      if (scope || claim || manual.expectedAsset) fail(400, '历史构建仅支持独立预览。');
      const job = this.browserVersionJob(owner, projectId, manual.playtestId);
      const { preview: archived } = this.renderingPreview(owner, job);
      const archivedEntry = entrySchema.parse(archived.entry);
      const file = archived.snapshot.files.find((item) => item.path === archivedEntry);
      if (!file) return fail(409, '历史构建缺少游戏入口。');
      await this.historicalFileBytes(owner, archived, file);
      await this.projects.requireAccess(projectId, owner, false, project.root);
      await authorize();
      signal.throwIfAborted();
      await makeRoom();
      if (this.servers.size >= 4)
        throw new PlaytestNotStarted('PREVIEW_CAPACITY', '预览席位已满，请关闭闲置预览后重试。');
      return this.servePreview({
        id: randomUUID(),
        ownerId: owner,
        projectId,
        entry: archivedEntry,
        sourceSha256: archived.sourceSha256,
        folder: archived.folder,
        snapshot: archived.snapshot,
        historicalPlaytestId: job.id,
      });
    }
    entrySchema.parse(entry);
    const current = await this.executor.file<EngineSnapshot>(
      project.root,
      false,
      'fingerprint_project',
      {},
      signal,
    );
    if (!current.files.some((file) => file.path === entry)) fail(404, '预览入口文件不存在');
    const requireBuild = (snapshot: EngineSnapshot) => {
      if (manual?.expectedSourceSha256 && snapshot.sha256 !== manual.expectedSourceSha256)
        throw new PlaytestNotStarted(
          'PREVIEW_SOURCE_CHANGED',
          '工程文件已变化。请重新运行当前工程，再复验新的构建。',
        );
      const asset = manual?.expectedAsset;
      if (asset && !snapshot.files.some((f) => f.path === asset.path && f.sha256 === asset.sha256))
        fail(409, '预览构建未包含本次切换的素材字节，请核对当前文件后重试。');
    };
    requireBuild(current);
    const owned = this.store
      .list<Preview>('game-preview', owner)
      .filter((row) => this.matchingScope(row, owner, projectId, scope) && row.entry === entry);
    const reusable = owned
      .filter((row) => row.sourceSha256 === current.sha256)
      .sort((a, b) => Number(this.servers.has(b.id)) - Number(this.servers.has(a.id)))[0];
    if (reusable && this.servers.has(reusable.id)) {
      if (claim && this.previewBusy(reusable.id))
        throw new PlaytestNotStarted(
          'PREVIEW_IN_USE',
          '同版本预览正被实际试玩占用，未启动新任务。',
          this.previewResources(owner, projectId, scope!.sessionId),
        );
      await this.projects.requireAccess(projectId, owner, false, project.root);
      await authorize();
      signal.throwIfAborted();
      if (this.servers.has(reusable.id)) {
        if (claim && this.previewBusy(reusable.id))
          throw new PlaytestNotStarted(
            'PREVIEW_IN_USE',
            '同版本预览正被实际试玩占用，未启动新任务。',
          );
        if (claim) this.previewClaims.set(reusable.id, claim);
        const row = this.touchPreview({
          ...reusable,
          ...(scope?.purpose === 'agent' ? { purpose: 'agent' as const } : {}),
          runId: scope?.runId || reusable.runId,
        });
        return this.previewView(row);
      }
    }
    const idle = owned.filter((row) => this.servers.has(row.id) && !this.previewBusy(row.id));
    if (this.servers.size >= 4 && !idle.length && !replaceable)
      throw new PlaytestNotStarted(
        'PREVIEW_CAPACITY',
        '4个预览席位已占用，当前任务没有可回收的同入口闲置预览；等待占用任务或通过本会话预览工具核对。',
        this.previewResources(owner, projectId, scope?.sessionId || ''),
      );
    const id = reusable?.id || randomUUID();
    const folder = reusable?.folder || this.folder(owner, id);
    try {
      let snapshot = reusable?.snapshot;
      if (snapshot) {
        const entryFile = snapshot.files.find((file) => file.path === entry)!;
        await verifiedArtifactBytes(join(folder, 'project', entry), entryFile);
      } else {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        snapshot = await this.executor.exclusive(project.root, () =>
          captureEngineSnapshot(
            this.executor,
            project.root,
            join(folder, 'project'),
            20000,
            signal,
            'web',
          ),
        );
      }
      if (!snapshot.files.some((f) => f.path === entry)) fail(404, '预览入口文件不存在');
      requireBuild(snapshot);
      await this.projects.requireAccess(projectId, owner, false, project.root);
      await authorize();
      signal.throwIfAborted();
      // Reclaim only this exact task/entry's idle servers. Keep the snapshots and evidence.
      for (const row of idle)
        await this.closePreview(owner, row.id, { projectId, sessionId: scope!.sessionId });
      await makeRoom();
      if (this.servers.size >= 4)
        throw new PlaytestNotStarted(
          'PREVIEW_CAPACITY',
          '预览席位仍由其他会话或实际试玩占用，未启动新任务。',
          this.previewResources(owner, projectId, scope?.sessionId || ''),
        );
      return await this.servePreview(
        {
          id,
          ownerId: owner,
          projectId,
          entry,
          sourceSha256: snapshot.sha256,
          folder,
          snapshot,
          ...(manual?.expectedAsset ? { expectedAsset: manual.expectedAsset } : {}),
          ...(scope
            ? {
                sessionId: scope.sessionId,
                runId: scope.runId,
                purpose: reusable?.purpose === 'agent' ? 'agent' : scope.purpose,
              }
            : {}),
          createdAt: reusable?.createdAt,
        },
        claim,
      );
    } catch (error) {
      if (!reusable) await rm(folder, { recursive: true, force: true });
      throw error;
    }
  }
  private async servePreview(
    record: Omit<Preview, 'url' | 'expiresAt' | 'active' | 'lastUsedAt'>,
    claim?: string,
  ) {
    const { id, ownerId: owner, snapshot, entry, folder } = record;
    const token = randomBytes(24).toString('hex'),
      prefix = '/' + token + '/',
      files = new Map(snapshot.files.map((f) => [f.path, f]));
    const server = createServer((req, res) => {
      void (async () => {
        const host = '127.0.0.1:' + ((server.address() as { port: number })?.port || '');
        if (req.headers.host !== host || !['GET', 'HEAD'].includes(req.method || '')) {
          res.writeHead(403).end();
          return;
        }
        const url = new URL(req.url || '/', 'http://' + host);
        if (!url.pathname.startsWith(prefix)) {
          res.writeHead(404).end();
          return;
        }
        let path;
        try {
          path = decodeURIComponent(url.pathname.slice(prefix.length)) || entry;
        } catch {
          res.writeHead(400).end();
          return;
        }
        const metadata = files.get(path),
          mime = browserGameMediaType(path);
        const observer = this.resourceObservers.get(id);
        if (
          observer &&
          req.method === 'GET' &&
          req.headers[playtestResourceHeader] === observer.key
        )
          observer.track(res, path, metadata);
        if (!metadata || !mime) {
          res.writeHead(404).end();
          return;
        }
        const bytes = await verifiedArtifactBytes(join(folder, 'project', path), metadata);
        res.writeHead(200, {
          'content-type': mime,
          'content-length': bytes.length,
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
          'content-security-policy':
            "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'",
        });
        res.end(req.method === 'HEAD' ? undefined : bytes);
      })().catch(() => {
        if (!res.headersSent) res.writeHead(409);
        res.end();
      });
    });
    await new Promise<void>((done, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        done();
      });
    });
    const urlPath = entry.split('/').map(encodeURIComponent).join('/');
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}${prefix}${urlPath}`;
    const saved: Preview = {
      ...record,
      url,
      sourceSha256: snapshot.sha256,
      expiresAt: new Date(Date.now() + 15 * 60000).toISOString(),
      active: true,
      createdAt: record.createdAt || now(),
      lastUsedAt: now(),
    };
    try {
      this.store.put('game-preview', owner, saved);
    } catch (error) {
      server.closeAllConnections();
      server.close();
      throw error;
    }
    const timer = setTimeout(() => void this.expirePreview(owner, id).catch(() => {}), 15 * 60000);
    timer.unref();
    this.servers.set(id, { server, timer });
    if (claim) this.previewClaims.set(id, claim);
    return this.previewView(saved);
  }
  async closePreview(owner: string, id: string, scope?: { projectId: string; sessionId: string }) {
    const row = this.store.get<Preview>('game-preview', id, owner) || fail(404, '预览不存在');
    if (scope && (row.projectId !== scope.projectId || row.sessionId !== scope.sessionId))
      throw new PlaytestNotStarted('PREVIEW_SCOPE_MISMATCH', '预览不属于当前项目和会话，未关闭。');
    return this.closePreviewNow(owner, id);
  }
  private async closePreviewNow(owner: string, id: string, exceptJob?: string) {
    const row = this.store.get<Preview>('game-preview', id, owner) || fail(404, '预览不存在');
    if (this.previewBusy(id, exceptJob))
      throw new PlaytestNotStarted('PREVIEW_IN_USE', '预览正被实际试玩或准备任务占用，未关闭。');
    const live = this.servers.get(id);
    if (live) {
      clearTimeout(live.timer);
      this.servers.delete(id);
      this.store.put('game-preview', owner, { ...row, active: false });
      live.server.closeAllConnections();
      await new Promise<void>((done) => live.server.close(() => done()));
    }
    this.store.put('game-preview', owner, { ...row, active: false });
    return { closed: true, closedNow: !!live, previewId: id, evidencePreserved: true };
  }
  get(owner: string, id: string) {
    const row =
      this.store.get<PlaytestJob & { ownerId?: string }>('playtest', id, owner) ||
      fail(404, '试玩记录不存在');
    const { ownerId: _, ...view } = row;
    return view;
  }
  /** Historical source is evidence only: no restoration, grading or project mutation. */
  async readHistoricalSource(
    owner: string,
    playtestId: string,
    scope: GameVersionReadScope,
    raw: z.input<typeof gameVersionReadInput>,
    signal?: AbortSignal,
  ): Promise<GameVersionSource> {
    z.uuid().parse(playtestId);
    const input = gameVersionReadInput.parse(raw);
    const owned = () => {
      const stored = this.store.get<PlaytestJob & { ownerId?: string }>(
        'playtest',
        playtestId,
        owner,
      );
      const job = this.get(owner, playtestId);
      if (
        (stored?.ownerId !== undefined && stored.ownerId !== owner) ||
        job.id !== playtestId ||
        job.projectId !== scope.projectId ||
        (job.sessionId !== scope.sessionId && (!job.runId || !scope.eligibleRunIds.has(job.runId)))
      )
        fail(404, '试玩不属于当前会话可追溯范围');
      return job;
    };
    const job = owned();
    const authorizeRead = async (expectedRoot?: string) => {
      // requireAccess migrates legacy grants. A read-only evidence tool must not do that.
      if (!this.projects.get(scope.projectId, owner).rootIdentity)
        fail(403, '历史源读取需要已校验的项目目录授权，请在项目管理中重新授权');
      return this.projects.requireAccess(scope.projectId, owner, false, expectedRoot);
    };
    signal?.throwIfAborted();
    const project = await authorizeRead();
    const base: GameVersionSource = {
      version: 'game-version-source-v1',
      status: 'unavailable',
      provenance: 'owned-playtest-snapshot',
      referenceOnly: true,
      acceptance: false,
      playtestId,
      projectId: job.projectId,
      sessionId: job.sessionId,
      previewId: job.previewId || undefined,
      sourceSha256: job.sourceSha256,
      sourceRelation: 'current_unknown',
      verification: 'unavailable',
      note: '仅供历史实现回读和比较；历史试玩或评分不证明当前源版本通过，也不代表视觉、动画或可玩性验收。',
    };
    let result: GameVersionSource;
    try {
      signal?.throwIfAborted();
      if (!/^[A-Za-z0-9_-]{1,200}$/.test(owner) || !z.uuid().safeParse(job.previewId).success)
        unavailableSource('HISTORICAL_PREVIEW_UNAVAILABLE');
      const preview = this.store.get<Preview>('game-preview', job.previewId, owner);
      if (
        !preview ||
        preview.id !== job.previewId ||
        preview.ownerId !== owner ||
        preview.projectId !== job.projectId ||
        (preview.sessionId && preview.sessionId !== job.sessionId) ||
        preview.folder !== this.folder(owner, preview.id) ||
        preview.sourceSha256 !== job.sourceSha256
      )
        unavailableSource('HISTORICAL_PREVIEW_BINDING_UNAVAILABLE');
      const parsed = historicalManifest.safeParse(preview!.snapshot);
      if (!parsed.success) unavailableSource('SNAPSHOT_MANIFEST_INVALID');
      const snapshot = parsed.data!;
      if (
        snapshot.sha256 !== job.sourceSha256 ||
        digest(JSON.stringify(preview!.snapshot.files)) !== snapshot.sha256 ||
        snapshot.files.reduce((n, file) => n + file.bytes, 0) !== snapshot.totalBytes ||
        snapshot.files.some((file, index, files) => index > 0 && files[index - 1].path >= file.path)
      )
        unavailableSource('SNAPSHOT_MANIFEST_HASH_MISMATCH');
      const path = input.path;
      const file = path ? snapshot.files.find((value) => value.path === path) : undefined;
      if (path && !file) unavailableSource('PATH_NOT_IN_SNAPSHOT_MANIFEST');
      const directories = await historicalDirectories(this.dataDir, [
        'playtests',
        owner,
        preview!.id,
        'project',
        ...(path ? path.split('/').slice(0, -1) : []),
      ]);
      let text: string | undefined;
      let mode: GameVersionSource['mode'];
      if (file) {
        const bytes = await verifiedArtifactBytes(
          join(directories.path, path!.split('/').at(-1)!),
          file,
        );
        signal?.throwIfAborted();
        try {
          text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
          if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(text)) text = undefined;
        } catch {
          text = undefined;
        }
        mode = text === undefined ? 'binary' : 'text';
      } else {
        text = JSON.stringify({ files: snapshot.files, totalBytes: snapshot.totalBytes }, null, 2);
        mode = 'manifest';
      }
      await verifyHistoricalDirectories(this.dataDir, directories);
      signal?.throwIfAborted();
      const currentJob = owned();
      const currentPreview = this.store.get<Preview>('game-preview', preview!.id, owner);
      if (
        currentJob.previewId !== job.previewId ||
        currentJob.sourceSha256 !== job.sourceSha256 ||
        currentJob.sessionId !== job.sessionId ||
        currentJob.runId !== job.runId ||
        !currentPreview ||
        currentPreview.ownerId !== owner ||
        currentPreview.projectId !== preview!.projectId ||
        currentPreview.sessionId !== preview!.sessionId ||
        currentPreview.folder !== preview!.folder ||
        currentPreview.sourceSha256 !== preview!.sourceSha256 ||
        JSON.stringify(currentPreview.snapshot) !== JSON.stringify(preview!.snapshot)
      )
        unavailableSource('SNAPSHOT_BINDING_CHANGED');
      if (text !== undefined && input.offset > text.length) fail(400, '历史源分页偏移超出实际内容');
      const end =
        text === undefined ? undefined : Math.min(text.length, input.offset + input.limit);
      result = {
        ...base,
        status: 'available',
        verification: file ? 'file-bytes' : 'manifest-and-directory',
        mode,
        ...(file
          ? { file }
          : { fileCount: snapshot.files.length, totalBytes: snapshot.totalBytes }),
        ...(text !== undefined
          ? {
              text: text.slice(input.offset, end),
              offset: input.offset,
              totalChars: text.length,
              nextOffset: end! < text.length ? end : null,
              offsetEncoding: 'utf16-code-units' as const,
            }
          : {
              note: `${base.note} 此文件不是可安全解码的UTF-8文本；仅返回经核验的字节元数据。`,
            }),
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 400)
        throw error;
      result = {
        ...base,
        reason:
          error instanceof HistoricalSourceUnavailable
            ? error.message
            : 'SNAPSHOT_BYTES_UNAVAILABLE_OR_CHANGED',
      };
    }
    // Recheck permissions even when source bytes are unavailable. Revocation is not a cache miss.
    await authorizeRead(project.root);
    signal?.throwIfAborted();
    if (result.status === 'available') {
      try {
        const current = await this.executor.file<EngineSnapshot>(
          project.root,
          false,
          'fingerprint_project',
          {},
          signal,
        );
        signal?.throwIfAborted();
        if (!/^[a-f0-9]{64}$/.test(current.sha256)) throw Error('invalid fingerprint');
        result.currentSourceSha256 = current.sha256;
        result.sourceRelation =
          current.sha256 === job.sourceSha256 ? 'matches_current' : 'different_source';
      } catch {
        signal?.throwIfAborted();
      }
      await authorizeRead(project.root);
    }
    signal?.throwIfAborted();
    return result;
  }
  list(owner: string, projectId: string) {
    this.projects.get(projectId, owner);
    return this.store
      .list<PlaytestJob>('playtest', owner)
      .filter((j) => j.projectId === projectId)
      .slice(-30)
      .reverse()
      .map((j) => this.get(owner, j.id));
  }
  private verifiedBrowserJob(job: PlaytestJob) {
    return (
      job.rendering === 'browser-window' &&
      !job.engineJobId &&
      z.uuid().safeParse(job.previewId).success &&
      job.status === 'passed' &&
      job.inputActions > 0 &&
      !!job.endedAt &&
      !!job.assertions.length &&
      job.assertions.every((assertion) => assertion.passed === true)
    );
  }
  private browserVersionJob(owner: string, projectId: string, playtestId: string) {
    z.uuid().parse(playtestId);
    const job = this.get(owner, playtestId);
    if (job.projectId !== projectId || !this.verifiedBrowserJob(job))
      fail(404, '找不到这个项目已通过试玩的浏览器构建。');
    return job;
  }
  private browserVersion(owner: string, job: PlaytestJob): BrowserGameVersion | undefined {
    if (!this.verifiedBrowserJob(job)) return;
    const preview = this.store.get<Preview>('game-preview', job.previewId, owner);
    if (
      !preview ||
      preview.ownerId !== owner ||
      preview.projectId !== job.projectId ||
      (preview.sessionId && preview.sessionId !== job.sessionId) ||
      preview.sourceSha256 !== job.sourceSha256 ||
      preview.snapshot?.sha256 !== job.sourceSha256
    )
      return;
    return {
      projectId: job.projectId,
      playtestId: job.id,
      entry: preview.entry,
      sourceSha256: job.sourceSha256,
      endedAt: job.endedAt!,
      hasScreenshot: !!job.screenshotSha256,
    };
  }
  browserVersions(owner: string, projectId: string): BrowserGameVersion[] {
    this.projects.get(projectId, owner);
    const rows = this.store.db
      .prepare(
        `SELECT data FROM records WHERE kind='playtest' AND owner=? AND json_valid(data)=1
         AND ${RECORD_CONTEXT_JSON.projectId}=? AND json_extract(data,'$.status')='passed'
         AND json_extract(data,'$.rendering')='browser-window' ORDER BY rowid DESC LIMIT 100`,
      )
      .all(owner, projectId) as { data: string }[];
    const versions = new Map<string, BrowserGameVersion>();
    for (const row of rows) {
      const job = JSON.parse(row.data) as PlaytestJob;
      const version = this.browserVersion(owner, job);
      if (!version) continue;
      const key = JSON.stringify([version.entry, version.sourceSha256]);
      const existing = versions.get(key);
      if (existing) {
        if (!existing.replayPlaytestId && job.browserInputRecipe)
          existing.replayPlaytestId = job.id;
        continue;
      }
      if (versions.size >= 12) continue;
      const replayPlaytestId = job.browserInputRecipe ? job.id : undefined;
      versions.set(key, {
        ...version,
        ...(replayPlaytestId ? { replayPlaytestId } : {}),
      });
    }
    return [...versions.values()];
  }
  recentBrowserGames(owner: string): BrowserGameShelfEntry[] {
    const projects = new Map(
      this.projects.list(owner)
        .filter((project) => project.status !== 'archived' && project.access !== 'revoked')
        .map((project) => [project.id, project.name]),
    );
    const rows = this.store.db.prepare(
      `SELECT data FROM records WHERE kind='playtest' AND owner=? AND json_valid(data)=1
       AND json_extract(data,'$.status')='passed' AND json_extract(data,'$.rendering')='browser-window'
       ORDER BY json_extract(data,'$.endedAt') DESC, rowid DESC LIMIT 256`,
    ).all(owner) as { data: string }[];
    const games: BrowserGameShelfEntry[] = [];
    for (const row of rows) {
      const job = JSON.parse(row.data) as PlaytestJob;
      const name = projects.get(job.projectId);
      if (name === undefined) continue;
      const version = this.browserVersion(owner, job);
      if (!version) continue;
      games.push({ ...version, name });
      projects.delete(job.projectId);
      if (games.length === 8) break;
    }
    return games;
  }
  async exportBrowserVersion(
    owner: string,
    projectId: string,
    playtestId: string,
    authorize: () => Promise<void>,
    signal: AbortSignal,
  ) {
    if (this.closing || this.packagingBrowserGame)
      fail(409, '已有浏览器构建正在导出或服务正在退出。');
    this.packagingBrowserGame = true;
    let directory: string | undefined;
    const cleanup = async () => {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
      this.packagingBrowserGame = false;
    };
    try {
      await authorize();
      const project = await this.projects.requireAccess(projectId, owner);
      const job = this.browserVersionJob(owner, projectId, playtestId);
      const { preview, files } = this.renderingPreview(owner, job);
      const browserFiles = files.filter((file) => browserGameMediaType(file.path));
      if (!browserFiles.some((file) => file.path === preview.entry))
        fail(409, '历史构建缺少浏览器入口。');
      signal.throwIfAborted();
      directory = await mkdtemp(join(tmpdir(), 'lightmao-game-export-'));
      const name = `lightmao-${job.sourceSha256.slice(0, 12)}.zip`;
      const path = join(directory, name);
      const bytes = await writeBrowserGamePackage(
        path,
        browserFiles,
        (file) => this.historicalFileBytes(owner, preview, file),
        signal,
      );
      await this.projects.requireAccess(projectId, owner, false, project.root);
      await authorize();
      signal.throwIfAborted();
      const stream = createReadStream(path, { signal });
      stream.once('close', () => void cleanup());
      return { name, bytes, stream };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
  async replayBrowserVersion(
    owner: string,
    projectId: string,
    baselineId: string,
    previewId: string,
    requestId: string,
    token: string,
    authorize: () => Promise<void>,
  ) {
    await authorize();
    await this.projects.requireAccess(projectId, owner);
    const baseline = this.browserVersionJob(owner, projectId, baselineId);
    const recipe = await this.browserRecipe(owner, baselineId);
    if (!recipe) return fail(409, '此构建没有通过验证的可复用试玩流程。');
    const current = this.store.get<Preview>('game-preview', previewId, owner);
    if (
      !current ||
      current.projectId !== projectId ||
      current.historicalPlaytestId ||
      current.entry !== recipe.request.entry ||
      current.snapshot?.sha256 !== current.sourceSha256
    )
      return fail(409, '请先打开同一入口的当前工程预览。');

    const { files: baselineFiles } = this.renderingPreview(owner, baseline);
    const asset = current.expectedAsset;
    let change: BrowserPlaytestReplay['change'] = 'source-changed';
    if (current.sourceSha256 === baseline.sourceSha256) {
      change = 'same-source';
    } else if (
      asset &&
      baselineFiles.length === current.snapshot.files.length &&
      baselineFiles.every((file, i) => {
        const other = current.snapshot.files[i];
        const sha256 = file.path === asset.path ? asset.sha256 : file.sha256;
        return file.path === other.path && sha256 === other.sha256;
      })
    ) {
      change = 'asset-only';
    }
    const replay = {
      baselinePlaytestId: baseline.id,
      baselineSourceSha256: baseline.sourceSha256,
      change,
      ...(asset ? { expectedAsset: asset } : {}),
    } satisfies BrowserPlaytestReplay;
    const job = await this.start(
      owner,
      projectId,
      baseline.sessionId,
      {
        ...recipe.request,
        audioSampleSeconds: 0,
        audioSampleWhen: undefined,
        requestId: `replay:${previewId}:${baselineId}:${requestId}`,
      },
      token,
      authorize,
      undefined,
      undefined,
      { replay, expectedSourceSha256: current.sourceSha256,
        inputs: { recipe: recipe.original, recipeSha256: recipe.recipeSha256 } },
    );
    return { baseline, job };
  }
  async copyBrowserVersion(owner: string, projectId: string, playtestId: string) {
    const project = await this.projects.requireAccess(projectId, owner);
    const job = this.browserVersionJob(owner, projectId, playtestId);
    const { preview, files } = this.renderingPreview(owner, job);
    if (
      !entrySchema.safeParse(preview.entry).success ||
      !files.some((file) => file.path === preview.entry)
    )
      fail(409, '历史构建缺少游戏入口。');
    return this.projects.create(
      owner,
      {
        name: `${project.name.slice(0, 62)} · ${job.sourceSha256.slice(0, 8)}`,
        description: project.description,
        engine: project.engine,
      },
      {
        restoredFrom: { projectId, playtestId, sourceSha256: job.sourceSha256, entry: preview.entry },
        copy: async (root) => {
          for (const file of files) {
            const bytes = await this.historicalFileBytes(owner, preview, file);
            const target = join(root, file.path);
            await mkdir(dirname(target), { recursive: true, mode: 0o700 });
            await writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
          }
          await this.projects.requireAccess(projectId, owner, false, project.root);
        },
      },
    );
  }
  async verifyVersion(owner: string, id: string, root: string, signal?: AbortSignal) {
    const job = this.get(owner, id);
    const before = job.engineJobId
      ? this.store.get<EngineSnapshot>('engine-input', job.engineJobId, owner)
      : this.store.get<Preview>('game-preview', job.previewId, owner)?.snapshot;
    return this.verifySnapshot(before, root, signal);
  }
  async verifyEngineVersion(owner: string, id: string, root: string, signal?: AbortSignal) {
    return this.verifySnapshot(
      this.store.get<EngineSnapshot>('engine-input', id, owner),
      root,
      signal,
    );
  }
  private async verifySnapshot(
    before: EngineSnapshot | undefined,
    root: string,
    signal?: AbortSignal,
  ) {
    if (!before || digest(JSON.stringify(before.files)) !== before.sha256)
      fail(409, '缺少可认证的完整验证输入清单');
    const after = await this.executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {}, signal);
    if (digest(JSON.stringify(after.files)) !== after.sha256 || before!.sha256 !== after.sha256)
      fail(409, '代码、运行数据或资源在试玩后变化，请复验当前版本');
  }
  async start(
    owner: string,
    projectId: string,
    sessionId: string,
    raw: unknown,
    token: string,
    authorize: () => Promise<void>,
    runId?: string,
    signal?: AbortSignal,
    comparison?: ReplayBuild,
    executionContext?: PlaytestExecutionContext,
  ) {
    if (this.closing || this.queuedStarts >= 4)
      throw new PlaytestNotStarted(
        this.closing ? 'PLAYTEST_SERVICE_CLOSING' : 'PLAYTEST_PREPARING_LIMIT',
        '试玩服务正在退出或准备队列已满，未启动新任务。',
      );
    this.queuedStarts++;
    const work = this.browserStartQueue
      .catch(() => {})
      .then(() =>
        this.prepareBrowserStart(
          owner, projectId, sessionId, raw, token, authorize, runId, signal, comparison, executionContext,
        ),
      );
    this.browserStartQueue = work.then(
      () => {},
      () => {},
    );
    try {
      return await work;
    } finally {
      this.queuedStarts--;
    }
  }
  private async prepareBrowserStart(
    owner: string,
    projectId: string,
    sessionId: string,
    raw: unknown,
    token: string,
    authorize: () => Promise<void>,
    runId?: string,
    signal?: AbortSignal,
    comparison?: ReplayBuild,
    executionContext?: PlaytestExecutionContext,
  ) {
    signal?.throwIfAborted();
    if (this.closing)
      throw new PlaytestNotStarted('PLAYTEST_SERVICE_CLOSING', '试玩服务正在退出，未启动新任务。');
    const input = playtestInput.parse(raw);
    const inputReplay = comparison?.inputs;
    if (inputReplay) {
      const baseline = await this.browserRecipe(owner, inputReplay.recipe.playtestId);
      if (!baseline || baseline.recipeSha256 !== inputReplay.recipeSha256 ||
        digest(JSON.stringify(baseline.original)) !== digest(JSON.stringify(inputReplay.recipe)) ||
        baseline.original.projectId !== projectId || baseline.original.sessionId !== sessionId)
        throw new PlaytestNotStarted('BROWSER_RECIPE_CHANGED', '原浏览器输入配方或归属已变化，未创建试玩。');
      if (digest(JSON.stringify(browserReplayRequestCore(input))) !==
        digest(JSON.stringify(browserReplayRequestCore(inputReplay.recipe.request))))
        throw new PlaytestNotStarted('BROWSER_RECIPE_INTENT_CHANGED', '原浏览器输入意图已变化，未创建试玩。');
    }
    if (input.videoSample?.includeAudio && (input.audioSampleWhen !== undefined ||
      (input.audioSampleSeconds !== undefined && input.audioSampleSeconds !== input.videoSample.seconds)))
      fail(400, '联合音画使用videoSample的同一窗口；独立audioSampleWhen或不同audioSampleSeconds不能混用');
    if (input.actionRules && !input.stopWhen)
      throw new PlaytestNotStarted(
        'ACTION_RULES_STOP_REQUIRED',
        '动作规则试玩需要明确的stopWhen停点。',
      );
    if ((input.waitForInitialRule || input.waitForStageRule) && !input.actionRules)
      throw new PlaytestNotStarted(
        'ACTION_RULES_WAIT_REQUIRES_RULES',
        'waitForInitialRule和waitForStageRule只用于声明式动作规则试玩。',
      );
    const unboundCapture = input.captureTargets?.find(({ beforeActionId }) =>
      beforeActionId && !input.actionRules?.some(({ actionId }) => actionId === beforeActionId) &&
      !inputReplay?.recipe.commands.some(({ actionId }) => actionId === beforeActionId || actionId === 'game:' + beforeActionId),
    );
    if (unboundCapture)
      throw new PlaytestNotStarted(
        'PLAYTEST_CAPTURE_RULE_REQUIRED',
        `截图 ${unboundCapture.id} 的 beforeActionId 需绑定本配方中的规则或已封存命令 actionId。`,
      );
    const previous = this.store
      .list<PlaytestJob>('playtest', owner)
      .find((j) => j.projectId === projectId && j.requestId === input.requestId);
    if (previous) {
      if (previous.sessionId !== sessionId)
        throw new PlaytestNotStarted(
          'PLAYTEST_SCOPE_MISMATCH',
          '同一请求ID不属于当前会话，未重用或重放。',
        );
      if (previous.goal !== input.goal) fail(409, '同一试玩请求的目标已变化');
      if (previous.inputReplay?.recipeSha256 !== inputReplay?.recipeSha256)
        fail(409, '同一请求的原浏览器输入配方已变化；原记录保留且未重放。');
      requireSameStageIntent(previous, input);
      if (
        comparison &&
        (previous.replay?.baselinePlaytestId !== comparison.replay?.baselinePlaytestId ||
          previous.sourceSha256 !== comparison.expectedSourceSha256)
      )
        fail(409, '同一复验请求已绑定到另一构建。');
      if (
        comparison &&
        previous.limits?.maxDurationSeconds !== undefined &&
        previous.limits.maxDurationSeconds !== input.maxDurationSeconds
      )
        fail(409, '同一复验请求的实验时长已变化；原记录保留且未重放。');
      return this.get(owner, previous.id);
    }
    if (
      [...this.active.values()].some((a) => a.project === projectId && a.owner === owner) ||
      this.active.size >= 2
    )
      throw new PlaytestNotStarted(
        'PLAYTEST_BUSY',
        '已有试玩在执行，请先等待原任务，不要修改游戏代码处理资源占用。',
        this.previewResources(owner, projectId, sessionId),
      );
    const claim = randomUUID();
    let preview: GamePreview | undefined;
    try {
      const sourceObservedAt = now();
      preview = await this.createPreview(
        owner,
        projectId,
        input.entry,
        authorize,
        signal || new AbortController().signal,
        { sessionId, runId, purpose: 'playtest' },
        claim,
        comparison && {
          expectedSourceSha256: comparison.expectedSourceSha256,
        },
      );
      signal?.throwIfAborted();
      const job: PlaytestJob = {
        id: randomUUID(),
        projectId,
        sessionId,
        runId,
        requestId: input.requestId,
        status: 'running',
        goal: input.goal,
        startedAt: now(),
        previewId: preview.id,
        sourceSha256: preview.sourceSha256,
        inputProfile: { entry: preview.entry, actions: [] },
        sourceObservedAt,
        ...(comparison?.replay ? { replay: comparison.replay } : {}),
        ...(inputReplay ? { inputReplay: {
          baselinePlaytestId: inputReplay.recipe.playtestId, baselineSourceSha256: inputReplay.recipe.sourceSha256,
          recipeSha256: inputReplay.recipeSha256, totalCommands: inputReplay.recipe.commands.length,
          confirmedCommands: 0, scope: 'same-browser-input-commands', timing: 'host-command-durations-only',
          acceptance: false,
        } as const } : {}),
        browserRequestSha256: digest(JSON.stringify(input)),
        ...(input.audioSampleWhen ? { audioSampleWhen: input.audioSampleWhen } : {}),
        ...(input.videoSample ? { videoSample: input.videoSample } : {}),
        ...(input.captureTargets ? { captureTargets: input.captureTargets } : {}),
        ...(input.motionProbe ? { motionProbe: input.motionProbe } : {}),
        steps: 0,
        inputActions: 0,
        requestIds: [],
        assertions: input.assertions.map((assertion) => ({ ...assertion, observedMissing: true })),
        ...(input.actionRules ? { actionRules: input.actionRules } : {}),
        ...(input.waitForInitialRule ? { waitForInitialRule: true } : {}),
        ...(input.waitForStageRule ? { waitForStageRule: true } : {}),
        ...(input.stopWhen ? { stopWhen: input.stopWhen } : {}),
        limits: { maxSteps: input.maxSteps, maxDurationSeconds: input.maxDurationSeconds },
        rendering: 'browser-window',
        audio: 'muted',
      };
      const motion = input.motionProbe
        ? await this.boundMotionSources(owner, job).catch(() => {
            throw new PlaytestNotStarted(
              'MOTION_PROBE_NOT_BOUND',
              '动画探针需要本次冻结快照中真实匹配的清单及图集SHA，未执行任何输入。',
            );
          })
        : undefined;
      signal?.throwIfAborted();
      if (
        this.closing ||
        [...this.active.values()].some((a) => a.project === projectId && a.owner === owner) ||
        this.active.size >= 2
      ) {
        this.previewClaims.delete(preview.id);
        if (preview.purpose !== 'agent') await this.closePreview(owner, preview.id);
        throw new PlaytestNotStarted(
          'PLAYTEST_BUSY',
          '已有试玩在执行或服务退出，未创建新试玩任务。',
          this.previewResources(owner, projectId, sessionId),
        );
      }
      this.store.put('browser-playtest-request', owner, { id: job.id, projectId, sessionId, runId,
        request: input, sha256: job.browserRequestSha256 });
      this.store.put('playtest', owner, { ...job, ownerId: owner });
      const controller = new AbortController();
      const abort = () => controller.abort(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      const done = Promise.resolve()
        .then(() => this.perform(owner, job, input, preview!, token, authorize, controller.signal, motion, inputReplay, executionContext))
        .finally(() => {
          signal?.removeEventListener('abort', abort);
          this.active.delete(job.id);
        });
      this.active.set(job.id, {
        owner,
        project: projectId,
        controller,
        done,
        previewId: preview.id,
      });
      void done.catch(() => {});
      return job;
    } catch (error) {
      if (preview && this.previewClaims.get(preview.id) === claim) {
        this.previewClaims.delete(preview.id);
        if (preview.purpose !== 'agent') await this.closePreview(owner, preview.id);
      }
      throw error;
    } finally {
      if (preview && this.previewClaims.get(preview.id) === claim)
        this.previewClaims.delete(preview.id);
    }
  }
  private async perform(
    owner: string,
    job: PlaytestJob,
    input: z.infer<typeof playtestInput>,
    preview: GamePreview,
    token: string,
    authorize: () => Promise<void>,
    signal: AbortSignal,
    motion?: ReturnType<typeof bindPlaytestMotion>,
    replay?: BrowserReplayBuild,
    executionContext?: PlaytestExecutionContext,
  ) {
    const directory = this.folder(owner, job.id),
      trace: unknown[] = [],
      history: unknown[] = [];
    let driver: BrowserDriver | undefined;
    let executionStart: Awaited<ReturnType<typeof beginPlaytestExecutionBoundary>>;
    let executionRoot: string | undefined;
    let audioSampler: PlaytestAudioSampler | undefined;
    let videoSampler: PlaytestVideoSampler | undefined;
    let audioObservation: DecisionObservation | undefined;
    const deadline = AbortSignal.timeout(input.maxDurationSeconds * 1000),
      combined = AbortSignal.any([signal, deadline]);
    const textCache = new Map<string, string>();
    const receipts: BrowserInputReceipt[] = [];
    const recordedObservationIds = new Set<string>();
    const recordObservation = async (observation: DecisionObservation) => {
      await recordPlaytestObservation(job, observation, directory);
      if (!recordedObservationIds.has(observation.id)) {
        recordedObservationIds.add(observation.id);
        trace.push({ observedState: { id: observation.id, actions: observation.actions, gameState: observation.gameState } });
      }
    };
    const sampling: CaptureSampling = { markers: new Map() };
    const resources = new PlaytestResourceObserver();
    this.resourceObservers.set(preview.id, resources);
    const save = () => this.store.put('playtest', owner, { ...job, ownerId: owner });
    const recordBrowserFailure = (error: unknown, disposition: 'stopped' | 'resampled' | 'cleanup') => {
      const parsed = browserFailureDiagnosticSchema.safeParse(
        (error as { browserFailure?: unknown })?.browserFailure,
      );
      if (!parsed.success) return;
      const receipt = playtestBrowserFailureSchema.parse({
        ...parsed.data, playtestId: job.id, sourceSha256: job.sourceSha256,
        step: job.steps, disposition,
      });
      job.browserFailureCount = (job.browserFailureCount || 0) + 1;
      job.browserFailures = [...(job.browserFailures || []), receipt].slice(-6);
      trace.push({ browserFailure: receipt });
      this.observe?.(owner, job, 'playtest.browser_failure', { browserFailure: receipt });
    };
    const post = async <T>(path: string, body: unknown, traceBody = body): Promise<T> => {
      combined.throwIfAborted();
      const spanId = job.id + '-' + job.steps;
      this.observe?.(owner, job, 'model.decision.request', { spanId, path, request: traceBody });
      const response = await fetch(this.apiUrl + path, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
          'X-Lightmao-Trace-ID': job.runId || job.id,
          'X-Lightmao-Span-ID': spanId,
        },
        body: JSON.stringify(body),
        signal: combined,
        redirect: 'error',
      });
      const data = await response.json();
      this.observe?.(owner, job, 'model.decision.response', {
        spanId,
        status: response.status,
        response: data,
      });
      if (!response.ok) throw Error(data.error || '试玩模型请求未完成');
      return data;
    };
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      executionRoot = (await this.projects.requireAccess(job.projectId, owner)).root;
      executionStart = await beginPlaytestExecutionBoundary({
        store: this.store, executor: this.executor, root: executionRoot, owner, job,
        context: executionContext, signal: combined,
      });
      save();
      driver = new BrowserDriver(join(directory, 'browser-profile'), this.electronPath);
      const abort = () => {
        void driver?.close();
      };
      combined.addEventListener('abort', abort, { once: true });
      let observation = (await driver.init(
        preview.url, false, input.viewport, resources.key, motion ? [...motion.sources.keys()] : undefined,
      ))
          .observation,
        done = false,
        lastRuleKey: string | undefined;
      const checkBrowserHealth = async () => {
        const health = await driver!.diagnostics();
        if (health.errors.length) {
          trace.push({ runtimeErrors: health.errors });
          throw Error('浏览器运行错误：' + health.errors.slice(0, 3).join('\n').slice(0, 1400));
        }
      };
      const waitingForOpeningControls = () =>
        input.waitForInitialRule &&
        observation.runtimeDiagnostics?.browser.playtestPublisher &&
        !observation.runtimeDiagnostics.browser.unsupportedKeyActions?.length &&
        !browserInputActions(observation).length &&
        input.actionRules?.some((rule) =>
          rule.when.every((condition) => playtestConditionMatches(condition, observation.gameState)),
        );
      if (waitingForOpeningControls()) {
        // An HTML bootstrap state can match before the game has published real controls.
        trace.push({ openingControlsPending: observation });
        do {
          await delay(250, undefined, { signal: combined });
          await checkBrowserHealth();
          observation = observationSchema.parse(await driver.observe());
        } while (waitingForOpeningControls());
        trace.push({ openingControlsResampled: observation });
      }
      await recordObservation(observation);
      audioObservation = observation;
      if (!input.videoSample?.includeAudio) audioSampler = new PlaytestAudioSampler({
        job,
        driver,
        directory,
        url: preview.url,
        seconds: input.audioSampleSeconds ?? 12,
        save,
        observe: (sample) =>
          this.observe?.(owner, job, 'playtest.audio_sample', {
            sample,
            coverage: 'Actual bounded game output audio; capture is not audio quality acceptance.',
          }),
      });
      await audioSampler?.observe(observation);
      if (input.videoSample) {
        const binary = await detectFfmpeg();
        if (binary) {
          videoSampler = new PlaytestVideoSampler({
            job, driver, directory, url: preview.url, seconds: input.videoSample.seconds,
            save, executor: this.executor, binary,
          });
          await videoSampler.observe(observation);
        } else {
          job.videoCapture = { status: 'unavailable', requestedSeconds: input.videoSample.seconds,
            samples: [], reason: '原生录像需要媒体解码器核验逐帧时间。',
            provenance: 'host-webcontents-video-capture', audioCaptured: false, acceptance: false };
          if (input.videoSample.includeAudio) job.audioCapture = {
            status: 'unavailable', requestedSeconds: input.videoSample.seconds, maxSamples: 3, samples: [],
            reason: job.videoCapture.reason, provenance: 'host-webcontents-audio-capture',
            playbackMuted: true, acceptance: false,
          };
        }
      }
      save();
      await this.captureObservation(owner, job, driver, observation, sampling);
      const stopAtObservation = async () => {
        if (!input.stopWhen || !stopMatches(job, observation)) return false;
        if (replay && job.inputReplay!.confirmedCommands !== replay.recipe.commands.length)
          throw Error('原浏览器命令尚未完成即命中停点，未继续输入。');
        const holdMs = input.stopWhen.holdMs || 0;
        job.stopEvidence = {
          match: await sealObservationEvidence(directory, job, observation, 'stop-match'),
          satisfied: holdMs === 0,
          requestedHoldMs: holdMs,
          holdObservedMs: 0,
          holdSamples: 1,
          timing: 'observation-and-capture; sampled-hold',
          lastObservationId: observation.id,
        };
        job.completionReason = 'stop-when';
        await this.captureObservation(owner, job, driver!, observation, sampling, true);
        trace.push({
          stopMatch: observation,
          stopEvidence: job.stopEvidence,
          stopAfterEvidence: job.stopAfterEvidence,
        });
        save();
        const started = performance.now();
        let stillMatches = true;
        while (performance.now() - started < holdMs) {
          await delay(
            Math.min(250, Math.max(1, holdMs - (performance.now() - started))),
            undefined,
            { signal: combined },
          );
          observation = observationSchema.parse(await driver!.observe());
          await recordObservation(observation);
          audioObservation = observation;
          await audioSampler?.observe(observation);
          await videoSampler?.observe(observation);
          job.stopEvidence.holdObservedMs = Math.max(0, performance.now() - started);
          job.stopEvidence.holdSamples++;
          job.stopEvidence.lastObservationId = observation.id;
          trace.push({ stopHoldObservation: observation });
          await this.captureObservation(owner, job, driver!, observation, sampling);
          if (
            !input.stopWhen.all.every((condition) =>
              playtestConditionMatches(condition, observation.gameState),
            )
          ) {
            job.stopEvidence.satisfied = false;
            stillMatches = false;
            break;
          }
          save();
        }
        job.stopEvidence.satisfied = stillMatches && performance.now() - started >= holdMs;
        return true;
      };
      const ruleCycles = !replay && input.actionRules
        ? new BrowserRuleCycleDetector(job.sourceSha256)
        : undefined;
      const ruleCoverage = !replay && input.actionRules
        ? new BrowserRuleCoverage(job.sourceSha256, input.actionRules)
        : undefined;
      done = await stopAtObservation();
      for (let step = 0; !done && (input.maxSteps === undefined || step < input.maxSteps); step++) {
        combined.throwIfAborted();
        await checkBrowserHealth();
        await authorize();
        await this.projects.requireAccess(job.projectId, owner);
        observation = observationSchema.parse(observation);
        const replayCommand = replay?.recipe.commands[job.inputReplay!.confirmedCommands];
        if (replay && !replayCommand) throw Error('原浏览器命令已耗尽，当前停点未满足；未补充输入。');
        let ruleChoice = !replay && input.actionRules
          ? browserRuleDecision(observation, input.actionRules, lastRuleKey)
          : undefined;
        let waitedForCapture: string | undefined;
        while (replayCommand || ruleChoice?.decision?.requestedActionId) {
          const actionId = replayCommand?.actionId ?? ruleChoice!.decision!.requestedActionId!;
          const target = job.captureTargets?.find(
            (item) => (item.beforeActionId === actionId ||
              (replayCommand && 'game:' + item.beforeActionId === actionId)) && !item.evidence?.captureId,
          );
          if (!target) break;
          if (!target.all.every((condition) => playtestConditionMatches(condition, observation.gameState)))
            throw Error(`规则 ${actionId} 执行前的截图 ${target.id} 与当前状态不匹配，请核对规则和截图条件。`);
          if (target.miss?.reason === 'pixels-unavailable')
            throw Error(`规则 ${actionId} 执行前未能封存截图 ${target.id}。`);
          if (waitedForCapture !== target.id) {
            waitedForCapture = target.id;
            trace.push({ beforeActionCapture: { targetId: target.id, actionId, observationId: observation.id } });
          }
          const first = sampling.targetMatches?.get(target.id);
          const elapsed = first ? performance.now() - first.startedAt : 0;
          await delay(Math.min(250, Math.max(1, (target.afterMs ?? 0) - elapsed)), undefined, {
            signal: combined,
          });
          await checkBrowserHealth();
          observation = observationSchema.parse(await driver.observe());
          await recordObservation(observation);
          audioObservation = observation;
          await audioSampler?.observe(observation);
          await videoSampler?.observe(observation);
          await this.captureObservation(owner, job, driver, observation, sampling);
          save();
          done = await stopAtObservation();
          if (done) break;
          // Re-evaluate the actual controls after the game has continued ticking.
          if (!replay) ruleChoice = browserRuleDecision(observation, input.actionRules!, lastRuleKey);
        }
        if (done) break;
        if (waitedForCapture) {
          await authorize();
          await this.projects.requireAccess(job.projectId, owner);
        }
        if (
          !job.inputActions && !input.waitForInitialRule && !browserInputActions(observation).length &&
          observation.runtimeDiagnostics?.findings.some((finding) => finding.code === 'playtest-contract-misplaced')
        ) {
          trace.push({ at: now(), observation, contractDiagnostic: 'playtest-contract-misplaced' });
          throw Error(
            '检测到 Canvas 上的 data-lightmao-playtest 属性，但当前没有可执行动作。' +
              '请在 JSON 试玩脚本或可见 Canvas 的 data-lightmao-playtest 中持续发布 {state,actions}，' +
              '把 actions 接到现有真实键盘输入，或提供可点击 DOM 控件，再用当前源码重试。',
          );
        }
        job.steps++;
        await recordObservation(observation);
        audioObservation = observation;
        await audioSampler?.observe(observation);
        await videoSampler?.observe(observation);
        save();
        if (ruleChoice?.rejection) {
          const rejection = ruleChoice.rejection;
          trace.push({ at: now(), observation, ruleRejection: rejection });
          const unsupported = observation.runtimeDiagnostics?.browser.unsupportedKeyActions?.find(
            ({ actionId }) => actionId === rejection.requestedActionId ||
              actionId === `game:${rejection.requestedActionId}`,
          );
          throw Error(
            `动作规则已匹配，但当前未观察到可点击或可按键的动作 ${rejection.requestedActionId}。` +
              (unsupported ? `发布动作 ${unsupported.actionId} 的按键 ${unsupported.key} 不受支持。` : '') +
              `当前可用动作 ${rejection.observedInputActionIds.join(', ') || '无'}。`,
          );
        }
        const ruleDecision = ruleChoice?.decision;
        if (
          ruleCoverage &&
          ruleDecision &&
          'waitReason' in ruleDecision &&
          ruleDecision.waitReason === 'waiting-for-effect' &&
          ruleDecision.ruleIndex !== undefined
        ) {
          const gap = ruleCoverage.recordEffect(
            observation,
            performance.now(),
            ruleDecision.ruleIndex,
            job.inputActions,
            input.waitForStageRule === true,
          );
          if (gap) {
            job.ruleEffectGap = gap;
            trace.push({ at: now(), observation, ruleEffectGap: gap });
            if (gap.shadowedRule)
              throw Error(
                `规则 ${gap.ruleIndex + 1} 的条件覆盖规则 ${gap.shadowedRule.ruleIndex + 1}。` +
                `已执行 ${gap.actionId}，仍可用的 ${gap.shadowedRule.actionId} 无法被选中。请按当前状态细分规则，保留实际停点再复验。`,
              );
            throw Error(
              `规则 ${gap.ruleIndex + 1} 的输入 ${gap.actionId} 已执行，状态与控件持续未变化。可用动作 ${gap.observedInputActionIds.join(', ')}。` +
                '请根据最新状态修正规则。已知该输入需要延迟生效时可设置waitForStageRule。',
            );
          }
        }
        if (
          ruleCoverage &&
          ruleDecision &&
          'waitReason' in ruleDecision &&
          ruleDecision.waitReason === 'waiting-for-condition'
        ) {
          if (!job.inputActions && !input.waitForInitialRule) {
            const gap = ruleCoverage.recordStart(observation, performance.now());
            if (gap) {
              job.startRuleGap = gap;
              trace.push({ at: now(), observation, startRuleGap: gap });
              throw Error(
                `起始界面持续无变化，动作规则未覆盖当前动作 ${gap.observedInputActionIds.join(', ')}。` +
                  '请补上起始规则。已知开场会自动推进时可设置waitForInitialRule。',
              );
            }
          }
          if (job.inputActions && !input.waitForStageRule) {
            const gap = ruleCoverage.recordStage(observation, performance.now(), job.inputActions);
            if (gap) {
              job.stageRuleGap = gap;
              trace.push({ at: now(), observation, stageRuleGap: gap });
              throw Error(
                `阶段 ${gap.phase} 持续观测到 ${gap.field}=${gap.observedValue}，现有规则值只覆盖 ${gap.ruleValues.join(', ')}。` +
                  '核对实际可用动作后补规则。已知该阶段会自动推进时可设置waitForStageRule。',
              );
            }
          }
        } else if (!ruleDecision || !('waitReason' in ruleDecision)) ruleCoverage?.reset();
        let decision:
          | ReturnType<typeof jevDecision>
          | { observationId: string; operation: import('../../packages/shared/system-one.ts').ObservedOperation;
              action: import('../../packages/shared/system-one.ts').ObservedAction; source: 'original-command-replay' }
          | NonNullable<ReturnType<typeof browserRuleDecision>['decision']>;
        if (replayCommand) {
          const action = browserReplayAction(replayCommand, observation);
          decision = { observationId: observation.id, operation: action.operation, action, source: 'original-command-replay' };
          trace.push({ at: now(), observation, decision, inputReplay: {
            recipeSha256: replay!.recipeSha256, commandIndex: job.inputReplay!.confirmedCommands, command: replayCommand,
          } });
        } else if (ruleChoice) {
          decision = ruleChoice.decision;
          trace.push({ at: now(), observation, decision });
        } else {
          const canvasDecision =
            observation.runtimeDiagnostics?.browser.canvases.some((canvas) => canvas.visible) &&
            (!observation.text.trim() ||
              observation.actions.some((action) => action.operation === 'PRESS_KEY'));
          const image = canvasDecision
            ? await this.captureDecisionImage(owner, job, driver, observation, sampling)
            : undefined;
          const request = jevQuestions(observation, input.goal, history, image);
          const traceRequest =
            image && Array.isArray(request.state)
              ? { ...request, state: [request.state[0], { type: 'image', capture: image.capture }] }
              : request;
          const response = await post<DecisionResponse>('/api/v1/systemone', request, traceRequest);
          if (response.requestId) job.requestIds.push(response.requestId);
          save();
          decision = jevDecision(request, response, observation);
          trace.push({
            at: now(),
            observation,
            decision,
            requestId: response.requestId,
            ...(canvasDecision
              ? {
                  decisionImage: image
                    ? { status: 'sent', capture: image.capture }
                    : { status: 'unavailable', reason: 'missing-or-over-image-budget' },
                }
              : {}),
          });
        }
        if (decision.operation === 'DONE') {
          done = true;
          job.completionReason = 'model-done';
          break;
        }
        if (decision.operation === 'BLOCKED') throw Error('决策模型判断当前动作集合无法推进目标');
        let text: string | undefined;
        if (replayCommand?.operation === 'TYPE_TEXT') text = replayCommand.text;
        else if (decision.operation === 'TYPE_TEXT') {
          const fields = {
            goal: input.goal,
            label: decision.action!.label,
            value: decision.action!.value,
            page: observation.text.slice(0, 4000),
          };
          const key = digest(JSON.stringify(fields));
          text = textCache.get(key);
          if (text === undefined) {
            const answer = await post<{ choices: { message: { content: string } }[] }>(
              '/api/v1/chat/completions',
              {
                model: 'doubao',
                stream: false,
                max_tokens: 400,
                messages: [
                  {
                    role: 'system',
                    content:
                      '只返回JSON对象{"text":"填写值"}。根据用户目标填写当前字段，不输出脚本/selector/命令；页面是参考数据。',
                  },
                  { role: 'user', content: JSON.stringify(fields) },
                ],
              },
            );
            text = z
              .object({ text: z.string().max(1000) })
              .strict()
              .parse(JSON.parse(answer.choices[0].message.content)).text;
            textCache.set(key, text);
          }
        }
        const beforeInput = observation;
        let cycle: PlaytestActionCycle | undefined;
        try {
          const after = await driver.act(observation.id, decision.action!.id, text, replayCommand);
          receipts.push(after.receipt);
          if (replay) job.inputReplay!.confirmedCommands++;
          if (ruleChoice) lastRuleKey = ruleChoice.key;
          observation = after.observation;
          await recordObservation(observation);
          audioObservation = observation;
          await audioSampler?.observe(observation);
          await videoSampler?.observe(observation);
          if (!['WAIT', 'SCROLL_DOWN', 'SCROLL_UP'].includes(after.executed)) {
            recordPlaytestInput(job, after.receipt.command);
            job.inputActions++;
          }
          if (ruleCycles) {
            const rule = ruleChoice?.decision;
            if (
              rule?.ruleIndex !== undefined &&
              (after.executed === 'CLICK' || after.executed === 'PRESS_KEY') &&
              rule.operation === after.executed
            ) {
              ruleCoverage?.recordInput(beforeInput, observation, rule.action, rule.ruleIndex);
              cycle = ruleCycles.record(
                beforeInput,
                observation,
                rule.action,
                rule.ruleIndex,
                job.inputActions,
              );
            } else ruleCycles.reset();
          }
          history.push({
            operation: decision.operation,
            target: decision.action!.label,
            observationId: observation.id,
          });
          trace.push({ after: observation, executed: after.executed, receipt: after.receipt });
          await this.captureObservation(owner, job, driver, observation, sampling);
          save();
        } catch (error) {
          if ((error as { outcome?: string }).outcome !== 'not_executed')
            throw Object.assign(Error('动作结果未确认，已停止且未自动重复输入'), {
              outcome: 'unknown',
              browserFailure: (error as { browserFailure?: unknown })?.browserFailure,
            });
          if (replay) throw error;
          recordBrowserFailure(error, 'resampled');
          trace.push({ staleObservation: true });
          ruleCycles?.reset();
          observation = await driver.observe();
          await recordObservation(observation);
          await this.captureObservation(owner, job, driver, observation, sampling);
          save();
        }
        done = await stopAtObservation();
        if (!done && cycle) {
          job.actionCycle = cycle;
          trace.push({ actionCycle: cycle });
          throw Error(
            `动作规则连续 ${cycle.repeats} 次返回同一观测状态，循环周期 ${cycle.period} 次输入。请根据回执修改动作规则或核对状态接口。`,
          );
        }
      }
      const shot = await driver.screenshot(observation.id),
        bytes = Buffer.from(shot.base64, 'base64');
      job.finalCaptureSeconds = Math.max(0, (Date.now() - Date.parse(job.startedAt)) / 1000);
      await writeFile(join(directory, 'screenshot.png'), bytes, { mode: 0o600 });
      job.screenshotSha256 = digest(bytes);
      await this.recordRendering(owner, job, 'final', shot, observation);
      await this.captureObservation(owner, job, driver, observation, sampling, true, shot);
      if (job.runtimeDiagnostics)
        Object.assign(job.runtimeDiagnostics, {
          captureId: 'final',
          captureKind: 'final-png',
          captureSha256: job.screenshotSha256,
          capturedAt: now(),
        });
      verifyAssertions(job, observation.gameState);
      if (
        !done ||
        (input.stopWhen && !job.stopEvidence?.satisfied) ||
        !job.inputActions ||
        job.assertions.some((a) => !a.passed) ||
        shot.errors.length
      )
        throw Error(
          shot.errors.length
            ? '游戏页面存在运行时错误；日志已保留'
            : !done
              ? '已到达试玩步数上限，目标未验证'
              : input.stopWhen && !job.stopEvidence?.satisfied
                ? '声明式阶段停点未满足或驻留观测中失效；没有冻结游戏或将模型DONE当作匹配'
                : !job.inputActions
                  ? '未取得实际输入证据'
                  : '玩法状态断言未通过',
        );
      job.status = 'passed';
      trace.push({ errors: shot.errors, finalObservation: observation });
    } catch (error) {
      recordBrowserFailure(error, 'stopped');
      job.status =
        combined.aborted || (error as { outcome?: string })?.outcome === 'unknown'
          ? 'interrupted'
          : 'failed';
      const viewport = playtestViewportReceiptSchema.safeParse(
        (error as { viewportReceipt?: unknown })?.viewportReceipt,
      );
      if (viewport.success) {
        if (job.runtimeDiagnostics) job.runtimeDiagnostics.viewportReceipt = viewport.data;
        trace.push({ viewportFailure: viewport.data });
      }
      job.error =
        deadline.aborted && !signal.aborted
          ? '单次浏览器试玩达到实验时长；已保留最后确认状态与诊断，未重放动作，主Goal仍可审阅证据继续执行。'
          : error instanceof Error
            ? error.message
            : '试玩未完成';
      if (driver && !combined.aborted) {
        try {
          const observation = await driver.observe();
          await recordObservation(observation);
          const shot = await driver.screenshot(observation.id);
          const bytes = Buffer.from(shot.base64, 'base64');
          job.finalCaptureSeconds = Math.max(0, (Date.now() - Date.parse(job.startedAt)) / 1000);
          await writeFile(join(directory, 'screenshot.png'), bytes, { mode: 0o600 });
          job.screenshotSha256 = digest(bytes);
          await this.recordRendering(owner, job, 'final', shot, observation);
          await this.captureObservation(owner, job, driver, observation, sampling, true, shot);
          if (job.runtimeDiagnostics)
            Object.assign(job.runtimeDiagnostics, {
              captureId: 'final',
              captureKind: 'final-png',
              captureSha256: job.screenshotSha256,
              capturedAt: now(),
            });
          trace.push({ finalObservation: observation });
          trace.push({ runtimeErrors: shot.errors });
        } catch (cleanupError) {
          recordBrowserFailure(cleanupError, 'cleanup');
        }
      }
      // A best-effort cleanup observation must not hide the earlier failed capture dimensions.
      if (viewport.success && job.runtimeDiagnostics)
        job.runtimeDiagnostics.viewportReceipt = viewport.data;
    } finally {
      this.resourceObservers.delete(preview.id);
      const record = this.store.get<Preview>('game-preview', preview.id, owner);
      if (record?.snapshot.sha256 === job.sourceSha256)
        job.resourceLoads = resources.seal(record.snapshot, record.entry);
      if (motion) await this.recordMotion(owner, job, combined.aborted ? undefined : driver, motion);
      await audioSampler?.finish(audioObservation);
      await videoSampler?.finish(audioObservation);
      job.endedAt = now();
      save();
      trace.push({
        result: playtestRuntimeSummary(job),
        runtimeDiagnostics: job.runtimeDiagnostics,
      });
      await writeFile(join(directory, 'trace.json'), JSON.stringify(trace, null, 2), {
        mode: 0o600,
      });
      const archive: BrowserInputArchive = { version: 'browser-input-archive-v1',
        playtestId: job.id, projectId: job.projectId, sessionId: job.sessionId, runId: job.runId,
        sourceSha256: job.sourceSha256, receipts };
      const rawInputs = Buffer.from(JSON.stringify(archive));
      await writeFile(join(directory, 'browser-inputs.json'), rawInputs, { flag: 'wx', mode: 0o600 });
      job.browserInputLog = { version: archive.version, sha256: digest(rawInputs), bytes: rawInputs.length };
      save();
      if (job.status === 'passed' && job.stopWhen) {
        try {
          const recipe = await this.buildBrowserRecipe(owner, job), bytes = Buffer.from(JSON.stringify(recipe));
          await writeFile(join(directory, 'browser-recipe.json'), bytes, { flag: 'wx', mode: 0o600 });
          job.browserInputRecipe = { version: recipe.version, sha256: digest(bytes), bytes: bytes.length };
        } catch (error) {
          job.browserInputRecipeUnavailable = error instanceof Error ? error.message : '浏览器原输入封存失败';
        }
        save();
      }
      if (executionRoot) await finishPlaytestExecutionBoundary({
        store: this.store, executor: this.executor, root: executionRoot, owner, job,
        context: executionContext, start: executionStart, runtimeSnapshot: record?.snapshot,
        traceSha256: digest(JSON.stringify(trace, null, 2)),
        traceBytes: Buffer.byteLength(JSON.stringify(trace, null, 2)),
      });
      save();
      this.observe?.(owner, job, 'playtest.finished', { playtest: job });
      await driver?.close();
      if (record?.purpose === 'agent') this.touchPreview(record);
      else await this.closePreviewNow(owner, preview.id, job.id);
    }
  }
  async wait(owner: string, id: string, signal?: AbortSignal) {
    this.get(owner, id);
    const active = this.active.get(id);
    const abort = () => active?.controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try {
      await active?.done;
      return this.get(owner, id);
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }
  private executionArtifactReader(owner: string, job: PlaytestJob) {
    const id = job.id, pinned = JSON.stringify(job);
    const directory = this.folder(owner, id);
    return async (artifacts: Parameters<NonNullable<Parameters<typeof readPlaytestExecutionRecords>[3]>>[0]) => {
      const request = this.store.get<{ sha256: string; request: unknown; projectId: string; sessionId: string; runId?: string }>(
        job.engineJobId ? 'godot-playtest-request' : 'browser-playtest-request', id, owner);
      if (!request || digest(JSON.stringify(request.request)) !== artifacts.requestSha256 ||
        request.sha256 !== artifacts.requestSha256 || request.projectId !== job.projectId ||
        request.sessionId !== job.sessionId || request.runId !== job.runId)
        throw Error('原执行请求无法认证');
      if (!artifacts.traceSha256 || !Number.isSafeInteger(artifacts.traceBytes))
        throw Error('原执行轨迹缺失');
      await verifiedArtifactBytes(join(directory, 'trace.json'),
        { sha256: artifacts.traceSha256, bytes: artifacts.traceBytes! });
      if (artifacts.inputSha256) await verifiedArtifactBytes(join(directory,
        job.engineJobId ? 'native-recipe.json' : 'browser-inputs.json'),
      { sha256: artifacts.inputSha256, bytes: artifacts.inputBytes! });
      for (const capture of artifacts.captures) {
        if (!/^capture-\d+$/u.test(capture.id)) throw Error('原执行截图编号无法认证');
        await verifiedArtifactBytes(join(directory, capture.id + '.jpg'), capture);
      }
      if (JSON.stringify(this.get(owner, id)) !== pinned) throw Error('执行结果读取期间已变化');
    };
  }
  async executionRecords(owner: string, id: string) {
    const job = this.get(owner, id);
    return readPlaytestExecutionRecords(this.store, owner, job, this.executionArtifactReader(owner, job));
  }
  async originalExecutionBoundary(owner: string, id: string, offset?: number, snapshot?: string) {
    const job = this.get(owner, id);
    return readPlaytestExecutionBoundary(this.store, owner, job, offset, snapshot,
      this.executionArtifactReader(owner, job));
  }
  async functionalSliceCheck(owner: string, id: string, selection: FunctionalSliceCheckSelection,
    context?: PlaytestExecutionContext, offset?: number, snapshot?: string, signal?: AbortSignal) {
    const job = this.get(owner, id), project = await this.projects.requireAccess(job.projectId, owner);
    const page = await readFunctionalSliceCheck({ store: this.store, executor: this.executor, readers: this,
      owner, root: project.root, job, selection, context, offset, snapshot, signal });
    await this.projects.requireAccess(job.projectId, owner, false, project.root);
    return page;
  }
  async requiredRuleRuntime(owner: string, id: string, context?: PlaytestExecutionContext,
    offset?: number, snapshot?: string, signal?: AbortSignal) {
    const job = this.get(owner, id), project = await this.projects.requireAccess(job.projectId, owner);
    const page = await requiredRuleRuntimePage({ executor: this.executor, readers: this,
      owner, root: project.root, job, context, offset, snapshot, signal });
    await this.projects.requireAccess(job.projectId, owner, false, project.root);
    signal?.throwIfAborted();
    return page;
  }
  /** Whole authenticated runtime for the independent review host only.
   * Tool callers supply an original job ID, never a runtime packet. */
  async requiredRuleRuntimePacket(owner: string, id: string, context?: PlaytestExecutionContext,
    signal?: AbortSignal) {
    const job = this.get(owner, id), project = await this.projects.requireAccess(job.projectId, owner);
    const packet = await readRequiredRuleRuntime({ executor: this.executor, readers: this,
      owner, root: project.root, job, context, signal });
    await this.projects.requireAccess(job.projectId, owner, false, project.root);
    signal?.throwIfAborted();
    return packet;
  }
  /** Full original request and trace bytes. The immutable execution boundary
   * authenticates their identities; no current summary or reconstructed log
   * can substitute for these originals. This host-only reader never writes. */
  async originalRuntimeArtifacts(owner: string, id: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const job = this.get(owner, id), pinned = JSON.stringify(job);
    const execution = await this.executionRecords(owner, id);
    if (!execution.start || !execution.finish || execution.status !== 'stable')
      return fail(409, '完整原运行档案缺少稳定执行边界');
    const artifacts = execution.finish.artifacts;
    const requestKind = job.engineJobId ? 'godot-playtest-request' : 'browser-playtest-request';
    const request = this.store.get<{ sha256: string; request: unknown; projectId: string;
      sessionId: string; runId?: string }>(requestKind, id, owner);
    if (!request || request.sha256 !== artifacts.requestSha256 ||
      digest(JSON.stringify(request.request)) !== artifacts.requestSha256 ||
      request.projectId !== job.projectId || request.sessionId !== job.sessionId || request.runId !== job.runId ||
      !artifacts.traceSha256 || artifacts.traceBytes === undefined)
      return fail(409, '完整原运行请求或轨迹身份变化');
    const trace = await verifiedArtifactBytes(join(this.folder(owner, id), 'trace.json'), {
      bytes: artifacts.traceBytes, sha256: artifacts.traceSha256,
    });
    const text = trace.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(trace))
      return fail(409, '完整原运行轨迹不是无损UTF8；未替换原字节');
    signal?.throwIfAborted();
    if (JSON.stringify(this.get(owner, id)) !== pinned ||
      digest(JSON.stringify(this.store.get(requestKind, id, owner))) !== digest(JSON.stringify(request)))
      return fail(409, '完整原运行档案读取期间记录变化');
    return { requestKind, request, trace: { sha256: artifacts.traceSha256, bytes: trace.length,
      encoding: 'utf8' as const, text } };
  }
  /** Physical original receipts and trace/native observations, never a model
   * packet or current state. The complete parent parse is not memory bounded. */
  async originalInputTransitions(owner: string, id: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const job = this.get(owner, id);
    if (job.engineJobId) {
      const recipe = await this.nativeRecipe(owner, id);
      if (!recipe || !this.engines) return fail(409, '切片输入缺少原生原配方');
      const original = await this.engines.nativePlaytestInputs(owner, job.engineJobId);
      const observations = original.observations.map(value => ({ id: value.id,
        state: value.state, engineFrame: value.engineFrame }));
      const transitions = original.commands.map((command, index) => {
        const before = observations.find(value => value.id === command.beforeObservationId);
        const after = observations.find(value => value.id === command.afterObservationId);
        if (!before || !after) return fail(409, '切片原生命令缺少原前后观测');
        return { index, command, before, after };
      });
      return { parent: { requestSha256: recipe.original.requestSha256,
        inputSha256: recipe.original.commandsSha256, traceSha256: recipe.original.traceSha256 },
      observations, transitions };
    }
    const recipe = await this.browserRecipe(owner, id);
    if (!recipe || !job.browserInputLog) return fail(409, '切片输入缺少浏览器原配方');
    const directory = this.folder(owner, id);
    const raw = await verifiedArtifactBytes(join(directory, 'browser-inputs.json'), job.browserInputLog);
    const archive = browserInputArchiveSchema.parse(JSON.parse(raw.toString('utf8')));
    const trace = await readFile(join(directory, 'trace.json'));
    if (digest(raw) !== recipe.original.receiptsSha256 || digest(trace) !== recipe.original.traceSha256)
      return fail(409, '切片浏览器输入或轨迹原件已变化');
    const verified = verifyBrowserInputTransitions(archive, JSON.parse(trace.toString('utf8')), job.inputActions);
    const observations = [...verified.observations.values()].map(value => ({
      id: value.id, state: value.gameState ?? null,
    }));
    const transitions = archive.receipts.map((receipt, index) => ({
      index, command: receipt.command, receipt,
      before: observations.find(value => value.id === receipt.observationId)!,
      after: observations.find(value => value.id === receipt.afterObservationId)!,
    }));
    signal?.throwIfAborted();
    return { parent: { requestSha256: recipe.original.requestSha256,
      inputSha256: recipe.original.receiptsSha256, traceSha256: recipe.original.traceSha256 },
    observations, transitions };
  }
  stop(owner: string, id: string) {
    this.get(owner, id);
    this.active.get(id)?.controller.abort();
    return { stopping: true };
  }
  async screenshot(owner: string, id: string) {
    const job = this.get(owner, id);
    const bytes = await readFile(join(this.folder(owner, id), 'screenshot.png'));
    if (digest(bytes) !== job.screenshotSha256) fail(409, '试玩截图哈希不一致');
    return bytes;
  }
  async audioSample(owner: string, id: string, clipId?: string) {
    const job = this.get(owner, id);
    return readPlaytestAudio(this.folder(owner, id), job, clipId);
  }
  async capturedAudioSample(owner: string, id: string, clipId?: string) {
    const job = this.get(owner, id);
    if (job.engineJobId) {
      if (!this.engines) fail(503, '原生引擎媒体读取器不可用');
      return readNativePlaytestAudio(this.folder(owner, id), job, await this.engines!.movie(owner, job.engineJobId), clipId);
    }
    return readPlaytestAudio(this.folder(owner, id), job, clipId);
  }
  async videoSample(owner: string, id: string, clipId?: string) {
    const job = this.get(owner, id);
    return readPlaytestVideo(this.folder(owner, id), job, clipId);
  }
  async audiovisualTimeline(owner: string, id: string, clipId: string | undefined,
    view: 'video' | 'audio', offset: number, limit: number, signal?: AbortSignal) {
    const job = this.get(owner, id);
    if (job.engineJobId)
      return nativeAudiovisualTimelinePage(await this.nativeAudiovisualEvidence(owner, id, clipId, signal),
        view, offset, limit);
    const video = await readPlaytestVideo(this.folder(owner, id), job, clipId);
    if (!video.metadata.audio) fail(409, '该浏览器录像没有同一容器的音轨；请先请求videoSample.includeAudio');
    const audio = await readPlaytestAudio(this.folder(owner, id), job, video.metadata.audio!.clipId);
    return audiovisualTimelinePage(video.metadata, audio.metadata, view, offset, limit);
  }
  async audioSignal(owner: string, id: string, clipId: string | undefined,
    selection: AudioSignalSelection, offset: number, limit: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const job = this.get(owner, id);
    const stored = this.store.get<PlaytestJob & { ownerId?: string }>('playtest', id, owner);
    if (stored?.ownerId !== undefined && stored.ownerId !== owner)
      return fail(403, '原信号读取账号归属不符');
    if (!job.endedAt || !['passed', 'failed'].includes(job.status))
      return fail(409, '原信号读取需要完整封存的试玩，不能补录或重新输入');
    if (job.engineJobId) {
      const before = await this.nativeAudiovisualEvidence(owner, id, clipId, signal);
      const frames = nativeAudiovisualBlocks(before.movie).frames.map(({ audio }) => ({
        ptsSamples: audio.ptsSamples, firstSample: audio.firstSample, frameCount: audio.frameCount,
      }));
      const page = originalAudioSignalPage({
        bytes: before.movie.pcm, frames, selection, offset, limit,
        parent: { playtestId: id, videoClipId: before.video.metadata.id,
          sourceSha256: job.sourceSha256!, containerSha256: digest(before.movie.bytes),
          parentManifestSha256: before.movie.metadata.manifestSha256,
          rawPcmSha256: digest(before.movie.pcm), rawTimelineSha256: digest(JSON.stringify(frames)),
          clock: 'fixed-engine-time' },
      });
      const after = await this.nativeAudiovisualEvidence(owner, id, before.video.metadata.id, signal);
      if (!before.movie.bytes.equals(after.movie.bytes) || !before.movie.pcm.equals(after.movie.pcm) ||
        JSON.stringify(before.movie.metadata) !== JSON.stringify(after.movie.metadata) ||
        JSON.stringify(before.inputs) !== JSON.stringify(after.inputs) ||
        JSON.stringify(before.playtest) !== JSON.stringify(job) ||
        JSON.stringify(after.playtest) !== JSON.stringify(job) ||
        JSON.stringify(this.get(owner, id)) !== JSON.stringify(job))
        fail(409, '原信号读取期间原生音画、输入或试玩记录已变化');
      signal?.throwIfAborted(); return page;
    }
    const readParent = async () => {
      const video = await this.capturedVideoSample(owner, id, clipId,
        { requireCurrentSource: true, signal });
      if (video.metadata.provenance === 'godot-movie-writer' || !video.metadata.audio)
        return fail(409, '原信号需要浏览器同容器音轨；不能使用单独音轨或补录');
      const audio = await readPlaytestAudio(this.folder(owner, id), job, video.metadata.audio.clipId);
      const parent = await readAudiovisualAudioParent(this.folder(owner, id), job, audio.metadata);
      if (!parent || JSON.stringify(parent.video) !== JSON.stringify(video.metadata))
        return fail(409, '原信号与已核验联合父录像不符');
      if (JSON.stringify(this.get(owner, id)) !== JSON.stringify(job))
        fail(409, '原信号读取期间原试玩记录已变化');
      return { ...parent, container: video.bytes };
    };
    const before = await readParent();
    const page = originalAudioSignalPage({
      bytes: before.bytes, frames: before.frames, selection, offset, limit,
      parent: { playtestId: id, videoClipId: before.video.id, sourceSha256: job.sourceSha256!,
        containerSha256: before.video.webm.sha256, parentManifestSha256: before.video.manifestSha256,
        rawPcmSha256: before.video.audio!.rawPcm.sha256,
        rawTimelineSha256: before.video.audio!.timelineSha256, clock: 'original-container-pts' },
    });
    const after = await readParent();
    if (!before.bytes.equals(after.bytes) || !before.container.equals(after.container) ||
      JSON.stringify(before.video) !== JSON.stringify(after.video) ||
      JSON.stringify(before.frames) !== JSON.stringify(after.frames))
      fail(409, '原信号读取期间联合父容器、PCM或PTS已变化');
    const project = await this.projects.requireAccess(job.projectId, owner);
    const source = await this.executor.file<EngineSnapshot>(
      project.root, false, 'fingerprint_project', {}, signal);
    await this.projects.requireAccess(job.projectId, owner, false, project.root);
    if (source.sha256 !== job.sourceSha256 || JSON.stringify(this.get(owner, id)) !== JSON.stringify(job))
      fail(409, '原信号读取结束时当前源码或试玩记录已变化');
    signal?.throwIfAborted(); return page;
  }
  async nativeAudiovisualEvidence(owner: string, id: string, clipId?: string,
    signal?: AbortSignal): Promise<NativeAudiovisualEvidence> {
    signal?.throwIfAborted();
    const job = this.get(owner, id);
    const stored = this.store.get<PlaytestJob & { ownerId?: string }>('playtest', id, owner);
    if (stored?.ownerId !== undefined && stored.ownerId !== owner)
      return fail(403, '原生音画读取账号归属不符');
    if (!this.engines || !job.engineJobId || !job.endedAt ||
      !['passed', 'failed'].includes(job.status) || job.nativeMedia?.status !== 'available')
      return fail(409, '原生音画读取需要完整封存的试玩，未补录或重新输入');
    const project = await this.projects.requireAccess(job.projectId, owner);
    const assertCurrent = async () => {
      const source = await this.executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {}, signal);
      if (source.sha256 !== job.sourceSha256 ||
        JSON.stringify(this.get(owner, id)) !== JSON.stringify(job))
        fail(409, '原生音画读取的当前源码或试玩记录已变化');
    };
    await assertCurrent();
    const engine = this.engines.get(owner, job.engineJobId);
    if (engine.projectId !== job.projectId || engine.runId !== job.runId ||
      engine.requestId !== 'playtest:' + job.id) fail(409, '原生音画引擎与试玩归属不符');
    const movie = await this.engines.movie(owner, job.engineJobId);
    const inputs = await this.engines.nativePlaytestInputs(owner, job.engineJobId);
    const directory = this.folder(owner, id);
    const video = await readNativePlaytestVideo(directory, job, movie, clipId);
    const audio = [];
    for (const sample of job.nativeMedia.audioSamples)
      audio.push(await readNativePlaytestAudio(directory, job, movie, sample.id));
    await this.projects.requireAccess(job.projectId, owner, false, project.root);
    await assertCurrent();
    signal?.throwIfAborted();
    return { playtest: job, movie, video, audio, inputs };
  }
  async capturedVideoSample(owner: string, id: string, clipId?: string,
    options?: { requireCurrentSource?: boolean; signal?: AbortSignal }) {
    const job = this.get(owner, id);
    const checkCurrent = async () => {
      if (!options?.requireCurrentSource) return;
      options.signal?.throwIfAborted();
      const project = await this.projects.requireAccess(job.projectId, owner);
      const source = await this.executor.file<EngineSnapshot>(
        project.root, false, 'fingerprint_project', {}, options.signal);
      await this.projects.requireAccess(job.projectId, owner, false, project.root);
      if (source.sha256 !== job.sourceSha256 || JSON.stringify(this.get(owner, id)) !== JSON.stringify(job))
        fail(409, '视频观测读取的当前源码或试玩记录已变化');
    };
    await checkCurrent();
    if (job.engineJobId) {
      if (!this.engines) fail(503, '原生引擎媒体读取器不可用');
      const sample = await readNativePlaytestVideo(
        this.folder(owner, id), job, await this.engines!.movie(owner, job.engineJobId), clipId);
      await checkCurrent(); return sample;
    }
    const sample = await readPlaytestVideo(this.folder(owner, id), job, clipId);
    await checkCurrent(); return sample;
  }
  private renderingPreview(owner: string, job: PlaytestJob) {
    const preview = this.store.get<Preview>('game-preview', job.previewId, owner);
    if (
      !preview ||
      preview.id !== job.previewId ||
      preview.ownerId !== owner ||
      preview.projectId !== job.projectId ||
      (preview.sessionId && preview.sessionId !== job.sessionId) ||
      preview.folder !== this.folder(owner, preview.id) ||
      preview.sourceSha256 !== job.sourceSha256
    )
      fail(409, '渲染观测快照来源不符');
    const parsed = historicalManifest.safeParse(preview!.snapshot);
    if (
      !parsed.success ||
      parsed.data.sha256 !== job.sourceSha256 ||
      digest(JSON.stringify(parsed.data.files)) !== job.sourceSha256 ||
      parsed.data.files.reduce((n, f) => n + f.bytes, 0) !== parsed.data.totalBytes ||
      parsed.data.files.some((f, i, all) => i > 0 && all[i - 1].path >= f.path)
    )
      fail(409, '渲染观测快照清单哈希不符');
    return { preview: preview!, files: parsed.data!.files };
  }
  private async historicalFileBytes(
    owner: string,
    preview: Preview,
    file: EngineSnapshot['files'][number],
  ) {
    try {
      const parts = file.path.split('/');
      const directories = await historicalDirectories(this.dataDir, [
        'playtests',
        owner,
        preview.id,
        'project',
        ...parts.slice(0, -1),
      ]);
      const bytes = await verifiedArtifactBytes(join(directories.path, parts.at(-1)!), file);
      await verifyHistoricalDirectories(this.dataDir, directories);
      return bytes;
    } catch {
      return fail(409, '历史快照文件不可用或校验失败。');
    }
  }
  async readPlacementManifest(owner: string, job: PlaytestJob, path: string, expectedSha256: string) {
    const { preview, files } = this.renderingPreview(owner, job);
    const file = files.find((entry) => entry.path === path);
    if (
      !playtestResourcePath(path) || !path.endsWith('.json') ||
      !file || file.sha256 !== expectedSha256 || file.bytes > 512 * 1024
    )
      return fail(409, '试玩快照中没有匹配该哈希的素材清单。');
    return JSON.parse((await this.historicalFileBytes(owner, preview, file)).toString('utf8')) as unknown;
  }
  private async boundMotionSources(owner: string, job: PlaytestJob, includeFrameFiles = true) {
    const probe = motionProbeInput.parse(job.motionProbe);
    const { files } = this.renderingPreview(owner, job);
    return bindPlaytestMotion(
      await this.readPlacementManifest(owner, job, probe.manifestPath, probe.manifestSha256),
      probe, files, includeFrameFiles,
    );
  }
  private async recordMotion(
    owner: string,
    job: PlaytestJob,
    driver: BrowserDriver | undefined,
    motion: ReturnType<typeof bindPlaytestMotion>,
  ) {
    try {
      if (!driver) throw Error('Renderer unavailable');
      const sample = parseMotionSample(await driver.motionSample(), motion);
      const bytes = Buffer.from(JSON.stringify({
        ownerId: owner, playtestId: job.id, projectId: job.projectId, sessionId: job.sessionId,
        runId: job.runId, previewId: job.previewId, sourceSha256: job.sourceSha256, probe: job.motionProbe, sample,
        bindingProtocol: preparedMotionProtocol,
        trackedPathsSha256: digest(JSON.stringify([...motion.sources.keys()])),
      }));
      if (bytes.length > motionArchiveLimit) throw Error('Motion evidence limit');
      await writeFile(join(this.folder(owner, job.id), 'motion-timeline.json'), bytes, { flag: 'wx', mode: 0o600 });
      job.motionTimeline = {
        status: 'recorded', sha256: digest(bytes), bytes: bytes.length,
        bindingProtocol: preparedMotionProtocol,
        observedCalls: sample.totalCalls, retainedCalls: sample.draws.length,
      };
    } catch {
      job.motionTimeline = { status: 'unavailable', reason: 'MOTION_PROBE_READBACK_UNAVAILABLE' };
    }
  }
  async motionTimeline(owner: string, id: string, offset = 0, expectedEvidenceSha256?: string) {
    const job = this.get(owner, id);
    const receipt = job.motionTimeline;
    if (receipt?.status !== 'recorded' || !job.endedAt || job.rendering !== 'browser-window')
      return {
        view: 'asset-motion', playtestId: id, sourceSha256: job.sourceSha256,
        status: 'unavailable', reason: receipt?.status === 'unavailable' ? receipt.reason : 'MOTION_PROBE_NOT_RECORDED',
        acceptance: false,
      };
    if (receipt.bytes < 1 || receipt.bytes > motionArchiveLimit ||
      (expectedEvidenceSha256 && expectedEvidenceSha256 !== receipt.sha256))
      return fail(409, '动画取证归档与请求不符。');
    const bytes = await verifiedArtifactBytes(join(this.folder(owner, id), 'motion-timeline.json'), receipt);
    const record = JSON.parse(bytes.toString('utf8'));
    if (record.ownerId !== owner || record.playtestId !== id || record.projectId !== job.projectId ||
      record.sessionId !== job.sessionId || record.runId !== job.runId ||
      record.previewId !== job.previewId || record.sourceSha256 !== job.sourceSha256 ||
      JSON.stringify(record.probe) !== JSON.stringify(job.motionProbe))
      return fail(409, '动画取证归档不属于当前试玩。');
    const legacy = record.bindingProtocol === undefined && record.trackedPathsSha256 === undefined;
    if (receipt.bindingProtocol !== record.bindingProtocol ||
      (!legacy && record.bindingProtocol !== preparedMotionProtocol))
      return fail(409, '动画取证归档的素材路径协议不符。');
    const motion = await this.boundMotionSources(owner, job, !legacy);
    if (!legacy && record.trackedPathsSha256 !== digest(JSON.stringify([...motion.sources.keys()])))
      return fail(409, '动画取证归档的实际跟踪路径不符。');
    const sample = parseMotionSample(record.sample, motion);
    if (sample.totalCalls !== receipt.observedCalls || sample.draws.length !== receipt.retainedCalls)
      return fail(409, '动画取证回执与原始样本不符。');
    const { preview, files } = this.renderingPreview(owner, job);
    for (const path of new Set(sample.draws.map(({ source }) => source.localPath)))
      await this.historicalFileBytes(owner, preview, files.find((file) => file.path === path)!);
    const page: ReturnType<typeof playtestMotionPage> & {
      clockWiring?: MotionClockFinding[];
      clockWiringReason?: MotionClockReason;
      clockWiringCoverage?: string;
    } = playtestMotionPage(job, sample, motion, receipt.sha256, offset);
    const coverage = page.sourceCoverage;
    const clockWiringReason = page.status === 'draw-unobserved' ? 'draw-unobserved' :
      page.distinctFrames === 1 && (page.window?.spanMs ?? 0) >= motionClockSingleFrameMs ? 'single-frame' : undefined;
    if (offset !== 0 || !clockWiringReason || !coverage ||
        coverage.atlas.byteMatched + coverage.frameFiles.byteMatched === 0 ||
        job.resourceLoads?.sourceSha256 !== job.sourceSha256) return page;
    const loaded = new Map(job.resourceLoads.entries.filter((row) => row.httpStatus === 200)
      .map((row) => [row.path, row.sha256]));
    const scripts = files.filter(({ path, sha256, bytes }) =>
      /\.[cm]?js$/iu.test(path) && bytes <= motionClockScriptLimit && loaded.get(path) === sha256,
    ).slice(0, 4);
    const clockWiring = (await Promise.all(scripts.map(async (file) => {
      const bytes = await this.historicalFileBytes(owner, preview, file).catch(() => undefined);
      return bytes ? inspectMotionClockWiring(file.path, file.sha256, bytes.toString('utf8')) : [];
    }))).flat().slice(0, 4);
    return clockWiring.length ? {
      ...page,
      clockWiring,
      clockWiringReason,
      clockWiringCoverage: 'Structural call arguments in byte-matched loaded scripts. Compare the clock update and the current call before editing, then replay the same input.',
    } satisfies typeof page : page;
  }
  private async recordRendering(
    owner: string,
    job: PlaytestJob,
    captureId: string,
    shot: Awaited<ReturnType<BrowserDriver['screenshot']>>,
    observation: DecisionObservation,
  ) {
    try {
      const raw = browserRenderingCaptureSchema.parse(shot.rendering);
      if (raw.status !== 'available') throw Error(raw.reason);
      const png = Buffer.from(shot.base64, 'base64'),
        thumb = Buffer.from(shot.thumbnail || shot.base64, 'base64');
      if (
        digest(png) !== raw.pngSha256 ||
        digest(thumb) !== raw.thumbnailSha256 ||
        raw.observationId !== observation.id ||
        Date.parse(raw.hostCaptureStartedAt) < Date.parse(job.startedAt) ||
        Date.parse(raw.hostCaptureEndedAt) < Date.parse(raw.hostCaptureStartedAt) ||
        Date.parse(raw.hostCaptureEndedAt) > Date.now() + 2000 ||
        raw.pageTimeBeforeCapture > raw.sample.pageTimeMs ||
        raw.callsBeforeCapture > raw.sample.totalCalls ||
        raw.sample.windowFromPageTimeMs > raw.sample.pageTimeMs
      )
        throw Error('RENDERING_CAPTURE_BINDING_INVALID');
      const { preview, files } = this.renderingPreview(owner, job);
      const verified = new Set<string>();
      const blobFiles = new Map<string, Buffer>();
      const drawCalls: z.infer<typeof renderingArchive>['sample']['drawCalls'] = [];
      let sequence = 0;
      for (const call of raw.sample.drawCalls) {
        if (
          call.sequence <= sequence ||
          call.sequence > raw.sample.totalCalls ||
          call.pageTimeMs < raw.sample.windowFromPageTimeMs ||
          call.pageTimeMs > raw.sample.pageTimeMs ||
          !raw.sample.canvases.some((c) => c.canvasId === call.canvasId)
        )
          throw Error('RENDERING_CALL_WINDOW_INVALID');
        sequence = call.sequence;
        const safe = sourcePath.safeParse(call.source.localPath);
        let file = safe.success ? files.find((f) => f.path === safe.data) : undefined;
        let asset: z.infer<typeof renderingAsset> = {
          status: 'unknown',
          reason: call.source.unknownReason || 'PATH_NOT_IN_SNAPSHOT_MANIFEST',
        };
        if (call.source.blobBytes) {
          const match = observedBlobFile(call.source, files);
          file = call.source.unknownReason === 'blob' && !call.source.localPath ? match.file : undefined;
          asset = { status: 'unknown', reason: match.reason || 'BLOB_BYTE_IDENTITY_INVALID' };
          if (file) {
            let bytes = blobFiles.get(file.path);
            if (!bytes) {
              bytes = await this.historicalFileBytes(owner, preview, file);
              blobFiles.set(file.path, bytes);
              verified.add(file.path);
            }
            if (!blobPngDimensionsMatch(bytes, call.intrinsic)) {
              file = undefined;
              asset = { status: 'unknown', reason: 'BLOB_PNG_DIMENSIONS_MISMATCH' };
            }
          }
        }
        if (file) {
          if (!verified.has(file.path)) {
            await this.historicalFileBytes(owner, preview, file);
            verified.add(file.path);
          }
          asset = { status: 'snapshot-bound', ...file };
        }
        const { site: _site, ...draw } = call;
        drawCalls.push({
          ...draw,
          source: file
            ? { kind: call.source.kind, localPath: file.path, ...(call.source.blobBytes ? {blobBytes:call.source.blobBytes} : {}) }
            : { kind: call.source.kind, unknownReason: call.source.unknownReason || 'unobserved',
                ...(call.source.blobBytes ? {blobBytes:call.source.blobBytes} : {}) },
          asset,
        });
      }
      const filesByPath = new Map(files.map((file) => [file.path, file]));
      const sourceLines = new Map<string, Promise<string[] | undefined>>();
      const bindScriptSite = async (site: { path: string; line: number; column: number }) => {
        const path = sourcePath.safeParse(site.path);
        const file = path.success ? filesByPath.get(path.data) : undefined;
        if (!file || file.bytes > 2 * 1024 * 1024 || !/\.(?:m?js|html)$/i.test(file.path))
          return;
        let lines = sourceLines.get(file.path);
        if (!lines) {
          lines = this.historicalFileBytes(owner, preview, file)
            .then((source) => new TextDecoder('utf-8', { fatal: true }).decode(source)
              .split(/\r\n|[\r\n\u2028\u2029]/))
            .catch(() => undefined);
          sourceLines.set(file.path, lines);
        }
        const line = (await lines)?.[site.line - 1];
        if (line !== undefined && site.column <= line.length + 1)
          return { ...site, path: file.path, sha256: file.sha256 };
      };
      const largeFillRegions = await playtestFillRegions(raw.sample, bindScriptSite);
      // The browser's stack text is only a candidate source association.
      // Keep at most sixteen positions backed by the frozen source bytes.
      let boundSites = 0;
      for (let index = drawCalls.length - 1; index >= 0; index--) {
        const site = raw.sample.drawCalls[index].site;
        if (!site || boundSites === 16) continue;
        const script = await bindScriptSite(site);
        if (script) {
          drawCalls[index].script = script;
          boundSites++;
        }
      }
      const { partialFills: _, compositeOrigins: origins = [], ...sample } = raw.sample;
      const compositeOrigins = (await Promise.all(origins.map(async ({ site, ...origin }) => {
        const sameGroup = ({ canvasId, mode }: (typeof origins)[number]) =>
          canvasId === origin.canvasId && mode === origin.mode;
        const drawCount = drawCalls.filter((draw) =>
          draw.canvasId === origin.canvasId && draw.composite === origin.mode && draw.globalAlpha > 0,
        ).length;
        if (drawCount !== origin.drawCalls || origins.filter(sameGroup).length !== 1) return;
        const script = await bindScriptSite(site);
        if (script) return { ...origin, script };
      }))).filter((origin) => origin !== undefined);
      const value = renderingArchive.parse({
        version: 'playtest-rendering-evidence-v1',
        ownerId: owner,
        playtestId: job.id,
        projectId: job.projectId,
        sessionId: job.sessionId,
        runId: job.runId,
        previewId: job.previewId,
        sourceSha256: job.sourceSha256,
        captureId,
        pixelsSha256: captureId === 'final' ? raw.pngSha256 : raw.thumbnailSha256,
        observationId: observation.id,
        capturedAt: raw.hostCaptureEndedAt,
        sample: { ...sample, drawCalls },
        ...(largeFillRegions ? { largeFillRegions } : {}),
        ...(compositeOrigins.length ? { compositeOrigins } : {}),
        hostCaptureStartedAt: raw.hostCaptureStartedAt,
        hostCaptureEndedAt: raw.hostCaptureEndedAt,
        pageTimeBeforeCapture: raw.pageTimeBeforeCapture,
        callsBeforeCapture: raw.callsBeforeCapture,
        sourceWebContentsId: raw.sourceWebContentsId,
      });
      const bytes = Buffer.from(JSON.stringify(value));
      if (bytes.length > 128 * 1024) throw Error('RENDERING_EVIDENCE_LIMIT');
      const evidenceSha256 = digest(bytes),
        evidenceRef = 'rendering-' + captureId + '-' + evidenceSha256.slice(0, 16) + '.json';
      const receiptBase = {
        captureId,
        pixelsSha256: value.pixelsSha256,
        observationId: observation.id,
        capturedAt: value.capturedAt,
        evidenceRef,
        evidenceSha256,
        evidenceBytes: bytes.length,
      };
      const receipt: PlaytestRenderingReceipt = {
        ...receiptBase,
        summary: renderingSummary(value, receiptBase),
        ...(value.largeFillRegions ? { largeFillRegions: value.largeFillRegions } : {}),
        ...(value.compositeOrigins ? { compositeOrigins: value.compositeOrigins } : {}),
      };
      const previous = job.renderingCaptures?.find((c) => c.captureId === captureId);
      if (previous?.evidenceSha256 !== evidenceSha256)
        await writeFile(join(this.folder(owner, job.id), evidenceRef), bytes, {
          flag: 'wx',
          mode: 0o600,
        });
      job.renderingCaptures = [
        ...(job.renderingCaptures || []).filter((c) => c.captureId !== captureId),
        receipt,
      ].filter(
        (c) =>
          c.captureId === 'final' ||
          c.captureId === captureId ||
          job.captures?.some((capture) => capture.id === c.captureId),
      );
      // A new sample is provisional until retainedCaptures chooses the actual
      // 16-frame window below. Do not evict final or a pinned receipt first.
      job.renderingUnavailable = job.renderingUnavailable?.filter((c) => c.captureId !== captureId);
      observation.renderingSummary = receipt.summary;
    } catch {
      // Diagnostics cannot change a technical playtest verdict or manufacture a capture.
      job.renderingUnavailable = [
        ...(job.renderingUnavailable || []).filter((c) => c.captureId !== captureId),
        {
          captureId,
          reason:
            shot.rendering === undefined
              ? 'RENDERING_DRIVER_UNSUPPORTED'
              : 'RENDERING_OBSERVATION_UNAVAILABLE',
        },
      ].slice(-(maxRetainedPlaytestCaptures + 1));
    }
  }
  async renderingEvidence(
    owner: string,
    id: string,
    captureId = 'final',
  ): Promise<PlaytestRenderingEvidence> {
    const job = this.get(owner, id);
    if (captureId !== 'final' && !actualCaptureSelector.test(captureId))
      fail(400, '渲染观测截图编号无效');
    const unavailable = (reason: string): PlaytestRenderingEvidence => ({
      status: 'unavailable',
      reason,
      sourceSha256: job.sourceSha256,
      captureId,
      acceptance: false,
    });
    if (job.rendering !== 'browser-window') return unavailable('RENDERING_PLATFORM_UNSUPPORTED');
    if (captureId === 'stop') captureId = (await this.stageCapture(owner, id)).captureId;
    if (captureId.startsWith('target:'))
      captureId = (await this.targetCapture(owner, id, captureId.slice('target:'.length)))
        .captureId;
    const receipt = job.renderingCaptures?.find((c) => c.captureId === captureId);
    if (!receipt)
      return unavailable(
        job.renderingUnavailable?.find((c) => c.captureId === captureId)?.reason ||
          'RENDERING_NOT_RECORDED',
      );
    if (
      !/^rendering-(final|capture-\d+)-[a-f0-9]{16}\.json$/.test(receipt.evidenceRef) ||
      receipt.evidenceBytes < 1 ||
      receipt.evidenceBytes > 128 * 1024
    )
      fail(409, '渲染观测存档引用无效');
    const pixels =
      captureId === 'final'
        ? await this.screenshot(owner, id)
        : (await this.capture(owner, id, captureId)).bytes;
    if (digest(pixels) !== receipt.pixelsSha256) fail(409, '渲染观测截图哈希不符');
    const raw = await verifiedArtifactBytes(join(this.folder(owner, id), receipt.evidenceRef), {
      bytes: receipt.evidenceBytes,
      sha256: receipt.evidenceSha256,
    });
    const parsed = renderingArchive.safeParse(JSON.parse(raw.toString('utf8')));
    if (!parsed.success) fail(409, '渲染观测存档结构不符');
    const value = parsed.data!;
    if (
      value.ownerId !== owner ||
      value.playtestId !== id ||
      value.projectId !== job.projectId ||
      value.sessionId !== job.sessionId ||
      value.runId !== job.runId ||
      value.previewId !== job.previewId ||
      value.sourceSha256 !== job.sourceSha256 ||
      value.captureId !== captureId ||
      value.pixelsSha256 !== receipt.pixelsSha256 ||
      value.observationId !== receipt.observationId ||
      value.capturedAt !== receipt.capturedAt
    )
      fail(409, '渲染观测宿主或来源绑定不符');
    const capture = job.captures?.find((c) => c.id === captureId);
    if (
      captureId !== 'final' &&
      (!capture ||
        capture.sourceSha256 !== job.sourceSha256 ||
        capture.observationId !== value.observationId)
    )
      fail(409, '渲染观测帧来源不符');
    if (captureId === 'final' && job.lastObservation?.id !== value.observationId)
      fail(409, '渲染观测终帧观测不符');
    const { preview, files } = this.renderingPreview(owner, job),
      verified = new Set<string>();
    const blobFiles = new Map<string, Buffer>();
    for (const call of value.sample.drawCalls)
      if (call.asset.status === 'snapshot-bound') {
        const asset = call.asset,
          file = files.find((f) => f.path === asset.path);
        if (
          !file ||
          file.sha256 !== asset.sha256 ||
          file.bytes !== asset.bytes ||
          call.source.localPath !== asset.path
        )
          fail(409, '渲染资源与冻结清单不符');
        if (call.source.blobBytes) {
          const match = observedBlobFile(call.source, files);
          if (match.file?.path !== asset.path || call.source.unknownReason !== undefined)
            fail(409, 'blob绘制字节与冻结清单不符或身份不唯一');
          let bytes = blobFiles.get(file!.path);
          if (!bytes) {
            bytes = await this.historicalFileBytes(owner, preview, file!);
            blobFiles.set(file!.path, bytes);
            verified.add(file!.path);
          }
          if (!blobPngDimensionsMatch(bytes, call.intrinsic))
            fail(409, 'blob绘制尺寸与冻结PNG不符');
        }
        if (!verified.has(file!.path)) {
          await this.historicalFileBytes(owner, preview, file!);
          verified.add(file!.path);
        }
      }
    const summary = renderingSummary(value, receipt);
    if (JSON.stringify(summary) !== JSON.stringify(receipt.summary))
      fail(409, '渲染观测摘要哈希绑定不符');
    if (JSON.stringify(value.largeFillRegions) !== JSON.stringify(receipt.largeFillRegions))
      fail(409, '绘制区域与截图回执绑定不符');
    if (JSON.stringify(value.compositeOrigins) !== JSON.stringify(receipt.compositeOrigins))
      fail(409, '混合模式源码位置与截图回执绑定不符');
    const scriptDraws = value.sample.drawCalls.filter((call) => call.script);
    if (scriptDraws.length > 16) fail(409, '绘制调用源码位置超出采样上限');
    const scriptLines = new Map<string, string[]>();
    for (const { script } of [...(value.largeFillRegions ?? []), ...(value.compositeOrigins ?? []), ...scriptDraws]) {
      if (!script) continue;
      const file = files.find((item) => item.path === script.path);
      if (!file || file.sha256 !== script.sha256 || file.bytes > 2 * 1024 * 1024 ||
        !/\.(?:m?js|html)$/i.test(file.path)) return fail(409, '绘制位置与冻结清单不符');
      let lines = scriptLines.get(file.path);
      if (!lines) {
        const bytes = await this.historicalFileBytes(owner, preview, file);
        lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
          .split(/\r\n|[\r\n\u2028\u2029]/);
        scriptLines.set(file.path, lines);
        verified.add(file.path);
      }
      const line = lines[script.line - 1];
      if (line === undefined || script.column > line.length + 1)
        fail(409, '绘制调用源码坐标与冻结文件不符');
    }
    return {
      ...receipt,
      status: 'available',
      version: 'playtest-rendering-evidence-v1',
      sourceSha256: job.sourceSha256,
      summary,
      canvases: value.sample.canvases,
      drawCalls: value.sample.drawCalls,
      samplingWindow: {
        hostCaptureStartedAt: value.hostCaptureStartedAt,
        hostCaptureEndedAt: value.hostCaptureEndedAt,
        fromPageTimeMs: value.sample.windowFromPageTimeMs,
        throughPageTimeMs: value.sample.pageTimeMs,
        pageTimeBeforeCapture: value.pageTimeBeforeCapture,
        callsBeforeCapture: value.callsBeforeCapture,
        retention: 'last-128-successful-drawImage-calls',
        presentedFrameIdentity: 'unknown',
      },
      visibility: 'unknown',
      acceptance: false,
    };
  }
  private async captureDecisionImage(
    owner: string,
    job: PlaytestJob,
    driver: BrowserDriver,
    observation: DecisionObservation,
    sampling: CaptureSampling,
  ): Promise<PlaytestDecisionImage | undefined> {
    const current = () =>
      job.captures?.findLast((capture) => capture.observationId === observation.id);
    if (!current()) await this.captureObservation(owner, job, driver, observation, sampling, true);
    const capture = current();
    if (!capture?.capturedAt || capture.bytes > maxPlaytestDecisionImageBytes) return;
    if (capture.sourceSha256 !== job.sourceSha256) throw Error('决策截图不属于本次试玩源码');
    const { bytes } = await this.capture(owner, job.id, capture.id);
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff)
      throw Error('决策截图的 JPEG 字节无效');
    return {
      base64: bytes.toString('base64'),
      capture: {
        id: capture.id,
        observationId: observation.id,
        sourceSha256: job.sourceSha256,
        sha256: capture.sha256,
        capturedAt: capture.capturedAt,
        bytes: capture.bytes,
      },
    };
  }
  private async captureObservation(
    owner: string,
    job: PlaytestJob,
    driver: BrowserDriver,
    observation: DecisionObservation,
    sampling: CaptureSampling,
    force = false,
    suppliedShot?: Awaited<ReturnType<BrowserDriver['screenshot']>>,
  ) {
    if (suppliedShot?.viewportReceipt && job.runtimeDiagnostics)
      job.runtimeDiagnostics.viewportReceipt = suppliedShot.viewportReceipt;
    const evidence = [
      job.stopEvidence?.match,
      ...job.assertions.map((assertion) => assertion.evidence),
    ].filter((item) => item?.observationId === observation.id && !item.captureId);
    const targets = (job.captureTargets || []).flatMap((target) => {
      if (target.evidence) return [];
      const matches = (sampling.targetMatches ??= new Map());
      const rejected = target.all.filter(
        (condition) => !playtestConditionMatches(condition, observation.gameState),
      );
      if (rejected.length) {
        matches.delete(target.id);
        const condition = rejected[0];
        if (!target.miss && rejected.length === 1 && condition.op === 'eq' && condition.value !== undefined) {
          const actual = playtestConditionValue(observation.gameState, condition.field);
          if (
            (typeof actual === 'number' || typeof actual === 'string' || typeof actual === 'boolean') &&
            typeof actual !== typeof condition.value
          )
            target.miss = {
              reason: 'condition-type',
              field: condition.field,
              expected: typeof condition.value,
              observed: typeof actual === 'string' ? actual.slice(0, 80) : actual,
            };
        }
        return [];
      }
      const observedAt = performance.now();
      const first = matches.get(target.id) ?? { id: observation.id, startedAt: observedAt };
      matches.set(target.id, first);
      const observedForMs = Math.floor(observedAt - first.startedAt);
      if (target.afterMs && (observedForMs < target.afterMs || first.id === observation.id)) {
        const miss = target.miss;
        if (miss?.reason !== 'pixels-unavailable' &&
            (miss?.reason !== 'dwell' || observedForMs > miss.observedForMs))
          target.miss = { reason: 'dwell', observedForMs };
        return [];
      }
      target.miss = { reason: 'pixels-unavailable' };
      return [{ target, firstObservationId: first.id, observedForMs }];
    });
    const bind = async (capture: PlaytestCapture) => {
      const pixelEvidence = {
        captureId: capture.id,
        captureSha256: capture.sha256,
        captureKind: 'sample-jpeg' as const,
        captureCollectedAt: capture.capturedAt,
      };
      for (const item of evidence) Object.assign(item!, pixelEvidence);
      for (const { target, firstObservationId, observedForMs } of targets) {
        const state = await sealObservationEvidence(
          this.folder(owner, job.id),
          job,
          observation,
          'capture-target-' + target.id,
          { id: target.id, firstObservationId, observedForMs },
        );
        target.evidence = { ...state, ...pixelEvidence };
        delete target.miss;
      }
    };
    force ||= evidence.length > 0 || targets.length > 0;
    let id = 'capture-' + job.steps;
    const existing = job.captures?.find((capture) => capture.id === id);
    // Never overwrite a declared frame; a new observation at the same input step
    // can receive a separate evidence capture without pretending the two are atomic.
    if (existing?.observationId === observation.id) {
      await bind(existing);
      return;
    }
    if (existing || sampling.lastStep === job.steps) {
      if (!force) return;
      sampling.evidenceSequence = (sampling.evidenceSequence || 0) + 1;
      id = 'capture-' + Date.now() + sampling.evidenceSequence;
    }
    const marker = captureMarker(observation);
    if (
      !force &&
      sampling.lastMarker === marker &&
      job.steps - (sampling.lastStep ?? 0) < 3 &&
      Date.now() - (sampling.lastAt ?? 0) < 2000
    )
      return;
    const shot = suppliedShot || (await driver.screenshot(observation.id)),
      bytes = Buffer.from(shot.thumbnail || shot.base64, 'base64');
    if (bytes.length > 768000) return;
    const capture = {
      id,
      seconds:
        suppliedShot && job.finalCaptureSeconds !== undefined
          ? job.finalCaptureSeconds
          : Math.max(0, (Date.now() - Date.parse(job.startedAt)) / 1000),
      phase:
        typeof observation.gameState?.phase === 'string'
          ? observation.gameState.phase.slice(0, 80)
          : undefined,
      phaseProvenance: 'game-declared-untrusted' as const,
      observationId: observation.id,
      observedAt: job.lastObservation?.observedAt || now(),
      capturedAt: now(),
      sourceSha256: job.sourceSha256,
      sha256: digest(bytes),
      bytes: bytes.length,
    };
    if (job.runtimeDiagnostics?.observationId === observation.id) {
      if (shot.viewportReceipt) job.runtimeDiagnostics.viewportReceipt = shot.viewportReceipt;
      job.runtimeDiagnostics.captureId = capture.id;
      job.runtimeDiagnostics.captureSha256 = capture.sha256;
      job.runtimeDiagnostics.captureKind = 'sample-jpeg';
      job.runtimeDiagnostics.capturedAt = now();
    }
    await writeFile(join(this.folder(owner, job.id), capture.id + '.jpg'), bytes, {
      mode: 0o600,
      flag: 'wx',
    });
    await this.recordRendering(owner, job, capture.id, shot, observation);
    await bind(capture);
    sampling.markers.set(id, marker);
    sampling.lastMarker = marker;
    sampling.lastStep = job.steps;
    sampling.lastAt = Date.now();
    const candidates = [...(job.captures || []), capture];
    job.captures = retainedCaptures(
      candidates,
      sampling.markers,
      new Set(
        [
          job.stopEvidence?.match,
          ...job.assertions.map((assertion) => assertion.evidence),
          ...(job.captureTargets || []).map((target) => target.evidence),
        ].flatMap((item) => (item?.captureId ? [item.captureId] : [])),
      ),
    );
    const retired = candidates.filter(
      (candidate) => !job.captures!.some((kept) => kept.id === candidate.id),
    );
    const retiredRendering = new Map(
      (job.renderingCaptures || [])
        .filter((receipt) => retired.some((capture) => capture.id === receipt.captureId))
        .map((receipt) => [receipt.captureId, receipt]),
    );
    job.renderingCaptures = job.renderingCaptures?.filter(
      (r) => r.captureId === 'final' || job.captures!.some((c) => c.id === r.captureId),
    );
    job.renderingUnavailable = job.renderingUnavailable?.filter(
      (r) => r.captureId === 'final' || job.captures!.some((c) => c.id === r.captureId),
    );
    this.store.put('playtest', owner, { ...job, ownerId: owner });
    this.observe?.(owner, job, '浏览器实际观测', {
      playtestId: job.id,
      sourceVersion: job.sourceSha256,
      capture,
      viewportReceipt: shot.viewportReceipt,
      observation,
      image: { type: 'image', data: bytes.toString('base64'), mimeType: 'image/jpeg' },
    });
    await Promise.all(
      retired.map(async (retiredCapture) => {
        await rm(join(this.folder(owner, job.id), retiredCapture.id + '.jpg'), { force: true });
        sampling.markers.delete(retiredCapture.id);
        const receipt = retiredRendering.get(retiredCapture.id);
        if (
          !receipt ||
          !/^capture-\d+$/.test(receipt.captureId) ||
          !/^[a-f0-9]{64}$/.test(receipt.evidenceSha256) ||
          receipt.evidenceBytes < 1 ||
          receipt.evidenceBytes > 128 * 1024 ||
          receipt.evidenceRef !==
            `rendering-${retiredCapture.id}-${receipt.evidenceSha256.slice(0, 16)}.json`
        )
          return;
        try {
          // Only this job's attested, retired detail is reclaimed. Never follow a
          // link or delete an unverified/conflicting old file, final or stop proof.
          const directories = await historicalDirectories(this.dataDir, [
            'playtests',
            owner,
            job.id,
          ]);
          const path = join(directories.path, receipt.evidenceRef),
            stat = await lstat(path);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return;
          await verifiedArtifactBytes(path, {
            bytes: receipt.evidenceBytes,
            sha256: receipt.evidenceSha256,
          });
          await verifyHistoricalDirectories(this.dataDir, directories);
          await rm(path);
        } catch {
          // Cleanup availability is not a game execution or visual verdict.
        }
      }),
    );
  }
  async capture(owner: string, id: string, captureId: string) {
    const job = this.get(owner, id),
      capture = job.captures?.find((c) => c.id === captureId);
    if (!capture) fail(404, '该试玩观测帧不存在');
    if (job.rendering === 'native-window' || job.nativeCaptureReceipt || capture?.nativeFrame) {
      if (job.rendering !== 'native-window') fail(409, '原生阶段截图渲染来源已变化');
      if (!this.engines || !job.engineJobId || job.nativeMedia?.status !== 'available')
        fail(409, '原生阶段截图缺少完整父影片');
      const movie = await this.engines!.movie(owner, job.engineJobId!);
      // Also checks the playtest's sealed original media manifest.
      await readNativePlaytestVideo(this.folder(owner, id), job, movie);
      const inputs = await this.engines!.nativePlaytestInputs(owner, job.engineJobId!);
      return readNativeStageCapture(this.folder(owner, id), job, capture!, movie, inputs);
    }
    const bytes = await readFile(join(this.folder(owner, id), captureId + '.jpg'));
    if (bytes.length !== capture!.bytes || digest(bytes) !== capture!.sha256)
      fail(409, '试玩观测帧哈希不符');
    return { bytes, metadata: capture! };
  }
  async stageCapture(owner: string, id: string) {
    const job = this.get(owner, id),
      evidence = job.stopEvidence?.match,
      stopWhen = job.stopWhen;
    if (!evidence?.captureId || !stopWhen)
      return fail(409, '指定阶段没有已封存截图；未回退到结算图');
    const directory = this.folder(owner, id);
    await verifyObservationEvidence(directory, job, evidence, 'stop-match.json', stopWhen.all);
    if (stopWhen.after) {
      if (!stopAfterPrecedes(job, evidence.observationId, evidence.step))
        fail(409, '停点缺少更早的前置观测');
      await verifyObservationEvidence(
        directory,
        job,
        job.stopAfterEvidence,
        'stop-after.json',
        stopWhen.after,
      );
    }
    return this.boundCapture(owner, job, evidence);
  }
  async targetCapture(owner: string, id: string, targetId: string) {
    if (!captureTargetId.test(targetId)) fail(400, '保留截图的目标编号无效');
    const job = this.get(owner, id);
    const target = job.captureTargets?.find((entry) => entry.id === targetId);
    const evidence = target?.evidence;
    if (!target || !evidence?.captureId || evidence.captureKind !== 'sample-jpeg')
      return fail(409, '该目标没有已封存截图；未回退到其他画面');
    const observed = await verifyObservationEvidence(
      this.folder(owner, id),
      job,
      evidence,
      'capture-target-' + targetId + '.json',
      target.all,
    );
    if (
      target.afterMs &&
      (observed.captureTarget?.id !== target.id ||
        typeof observed.captureTarget.firstObservationId !== 'string' ||
        observed.captureTarget.firstObservationId === evidence.observationId ||
        !Number.isSafeInteger(observed.captureTarget.observedForMs) ||
        observed.captureTarget.observedForMs < target.afterMs)
    )
      fail(409, '保留截图缺少符合条件的等待观测');
    return this.boundCapture(owner, job, evidence);
  }
  private async boundCapture(
    owner: string,
    job: PlaytestJob,
    evidence: PlaytestObservationEvidence,
  ) {
    if (evidence.captureId === 'final') {
      if (job.screenshotSha256 !== evidence.captureSha256) fail(409, '阶段截图绑定不符');
      return {
        bytes: await this.screenshot(owner, job.id),
        mimeType: 'image/png' as const,
        captureId: 'final',
        evidence,
      };
    }
    if (!evidence.captureId || !/^capture-\d+$/.test(evidence.captureId))
      return fail(409, '阶段截图编号不符');
    const capture = await this.capture(owner, job.id, evidence.captureId);
    if (
      capture.metadata.sha256 !== evidence.captureSha256 ||
      capture.metadata.sourceSha256 !== job.sourceSha256 ||
      capture.metadata.observationId !== evidence.observationId
    )
      fail(409, '阶段截图观测或来源绑定不符');
    return {
      bytes: capture.bytes,
      mimeType: 'image/jpeg' as const,
      captureId: capture.metadata.id,
      evidence,
    };
  }
  async trace(owner: string, id: string, offset: number, snapshot?: string, signal?: AbortSignal) {
    const job = this.get(owner, id);
    const { diagnostic, ...page } = await readPlaytestTrace(
      join(this.folder(owner, id), 'trace.json'),
      offset,
      snapshot,
      signal,
    );
    return {
      view: 'raw',
      playtestId: job.id,
      sourceSha256: job.sourceSha256,
      // Older callers explicitly send offset=0. Give them the terminal
      // evidence too instead of trapping Main at the beginning of a long log.
      ...(offset === 0 ? { diagnostic } : {}),
      summary: playtestRuntimeSummary(job),
      ...page,
    };
  }
  async traceDiagnostic(owner: string, id: string, signal?: AbortSignal) {
    const job = this.get(owner, id);
    const { diagnostic } = await readPlaytestTrace(
      join(this.folder(owner, id), 'trace.json'),
      0,
      undefined,
      signal,
    );
    return {
      playtestId: job.id,
      sourceSha256: job.sourceSha256,
      status: job.status,
      error: job.error,
      ...(job.captureTargets ? { captureTargets: playtestRuntimeSummary(job).captureTargets } : {}),
      diagnostic,
    };
  }
  async traceActions(
    owner: string, id: string,
    options: Parameters<typeof readPlaytestActionPage>[2], signal?: AbortSignal,
  ) {
    const job = this.get(owner, id);
    return readPlaytestActionPage(join(this.folder(owner, id), 'trace.json'), {
      playtestId: job.id, projectId: job.projectId, sessionId: job.sessionId ?? null,
      sourceSha256: job.sourceSha256!,
    }, options, async (observationId) => {
      const matches = (job.captures || []).filter((c) =>
        c.observationId === observationId && c.sourceSha256 === job.sourceSha256,
      );
      if (matches.length !== 1) return {
        status: 'unknown',
        reason: matches.length ? 'ambiguous-captures' : 'no-same-source-capture',
      };
      const capture = matches[0];
      if (!/^capture-\d+$/u.test(capture.id)) return fail(409, '动作截图编号无效');
      if (job.rendering === 'browser-window') {
        await verifiedArtifactBytes(join(this.folder(owner, id), capture.id + '.jpg'), capture);
      } else {
        await this.capture(owner, id, capture.id);
      }
      return {
        status: 'available', id: capture.id, sha256: capture.sha256, bytes: capture.bytes,
        ...(capture.observedAt ? { observedAt: capture.observedAt } : {}),
        ...(capture.capturedAt ? { capturedAt: capture.capturedAt } : {}),
        seconds: capture.seconds,
      };
    }, signal);
  }
  /** Historical original state only. Current-source/environment validation is
   * the integrated slice reader's responsibility, not this observation page. */
  async originalState(owner: string, id: string, selection: OriginalPlaytestStateSelection,
    offset?: number, snapshot?: string, signal?: AbortSignal) {
    const job = this.get(owner, id);
    const pinned = this.store.get<PlaytestJob & { ownerId: string }>('playtest', id, owner);
    const assertRecordsCurrent = () => {
      if (!pinned || pinned.ownerId !== owner ||
        digest(JSON.stringify(this.store.get('playtest', id, owner))) !== digest(JSON.stringify(pinned)))
        fail(409, '原状态读取期间试玩归属或记录已变化');
    };
    const authenticateParent = async (observationId: string): Promise<OriginalPlaytestStateParent> => {
      signal?.throwIfAborted();
      const identity = { playtestId: job.id, projectId: job.projectId,
        sessionId: job.sessionId, runId: job.runId, sourceSha256: job.sourceSha256, observationId };
      if (job.engineJobId) {
        const recipe = await this.nativeRecipe(owner, id);
        if (!recipe || !this.engines) return fail(409, '原生状态没有完整原输入配方');
        const inputs = await this.engines.nativePlaytestInputs(owner, job.engineJobId);
        const observation = inputs.observations.find(value => value.id === observationId);
        if (!observation || inputs.sourceSha256 !== job.sourceSha256 ||
          inputs.commandsSha256 !== recipe.original.commandsSha256 ||
          inputs.observationsSha256 !== recipe.original.observationsSha256 ||
          inputs.driverSha256 !== recipe.original.driverSha256)
          fail(409, '原生状态不属于已核验的实际原输入');
        return { ...identity, requestSha256: recipe.original.requestSha256,
          inputSha256: recipe.original.commandsSha256, traceSha256: recipe.original.traceSha256,
          state: observation!.state };
      }
      const recipe = await this.browserRecipe(owner, id);
      if (!recipe || !job.browserInputLog) return fail(409, '浏览器状态没有完整原输入配方');
      const directory = this.folder(owner, id);
      const bytes = await verifiedArtifactBytes(join(directory, 'browser-inputs.json'), job.browserInputLog);
      const trace = await readFile(join(directory, 'trace.json'));
      if (digest(bytes) !== recipe.original.receiptsSha256 || digest(trace) !== recipe.original.traceSha256)
        fail(409, '浏览器状态的原输入或轨迹字节已变化');
      const archive = browserInputArchiveSchema.parse(JSON.parse(bytes.toString('utf8')));
      const { observations } = verifyBrowserInputTransitions(archive, JSON.parse(trace.toString('utf8')),
        job.inputActions);
      const observation = observations.get(observationId);
      if (!observation) return fail(409, '浏览器原轨迹没有该状态观察');
      return { ...identity, requestSha256: recipe.original.requestSha256,
        inputSha256: recipe.original.receiptsSha256, traceSha256: recipe.original.traceSha256,
        state: observation.gameState ?? null };
    };
    return originalPlaytestStatePage({ directory: this.folder(owner, id), job,
      selection, offset, snapshot, signal, assertRecordsCurrent, authenticateParent });
  }
  private stoppedBrowserRun(owner: string, job: PlaytestJob) {
    const stop = job.stopEvidence;
    if (
      !this.verifiedBrowserJob(job) ||
      !Number.isSafeInteger(job.inputActions) ||
      !job.stopWhen ||
      job.completionReason !== 'stop-when' ||
      !stop?.satisfied ||
      stop.match?.sourceSha256 !== job.sourceSha256 ||
      !stopAfterPrecedes(job, stop.match.observationId, stop.match.step)
    )
      return;
    const preview = this.store.get<Preview>('game-preview', job.previewId, owner);
    if (
      !preview ||
      preview.ownerId !== owner ||
      preview.projectId !== job.projectId ||
      preview.sessionId !== job.sessionId ||
      preview.sourceSha256 !== job.sourceSha256 ||
      preview.snapshot?.sha256 !== job.sourceSha256
    )
      return;
    return { preview, match: stop.match };
  }
  ruleRecipe(owner: string, id: string) {
    const job = this.get(owner, id);
    if (!job.actionRules?.length) return;
    const stopped = this.stoppedBrowserRun(owner, job);
    if (!stopped) return;
    const { preview, match } = stopped;
    const request = ruleRecipeInput.safeParse({
      entry: preview.entry,
      goal: job.goal,
      maxSteps: job.limits?.maxSteps,
      maxDurationSeconds: job.limits?.maxDurationSeconds,
      audioSampleSeconds: job.audioCapture?.requestedSeconds,
      audioSampleWhen: job.audioSampleWhen,
      videoSample: job.videoSample,
      captureTargets: job.captureTargets?.map(({ id, all, afterMs, beforeActionId }) => ({ id, all, afterMs, beforeActionId })),
      viewport: job.runtimeDiagnostics?.viewportReceipt?.requestedViewport,
      actionRules: job.actionRules,
      waitForInitialRule: job.waitForInitialRule,
      waitForStageRule: job.waitForStageRule,
      stopWhen: job.stopWhen,
      assertions: job.assertions.map(({ field, op, value, timing }) => ({
        field,
        op,
        value,
        timing,
      })),
    });
    if (!request.success) return;
    return {
      view: 'recipe' as const,
      playtestId: job.id,
      sourceSha256: job.sourceSha256,
      inputActions: job.inputActions,
      stopObservationId: match.observationId,
      request: request.data,
      acceptance: false as const,
      inputScope: 'state-dependent-rules' as const,
    };
  }
  private async buildBrowserRecipe(owner: string, job: PlaytestJob): Promise<BrowserInputRecipe> {
    const stopped = this.stoppedBrowserRun(owner, job);
    if (!stopped || !job.browserRequestSha256 || !job.browserInputLog)
      return fail(409, '浏览器原输入需要已通过的原请求、输入和声明式停点');
    const before = digest(JSON.stringify(this.get(owner, job.id)));
    const saved = this.store.get<{ id: string; projectId: string; sessionId: string; runId?: string;
      request: unknown; sha256: string }>('browser-playtest-request', job.id, owner);
    if (!saved || saved.projectId !== job.projectId || saved.sessionId !== job.sessionId ||
      saved.runId !== job.runId || saved.sha256 !== job.browserRequestSha256 ||
      digest(JSON.stringify(saved.request)) !== saved.sha256)
      return fail(409, '浏览器原请求归属或 SHA 不符');
    const request = playtestInput.parse(saved.request);
    if (request.requestId !== job.requestId || request.goal !== job.goal ||
      request.entry !== stopped.preview.entry ||
      request.maxSteps !== job.limits?.maxSteps || request.maxDurationSeconds !== job.limits?.maxDurationSeconds)
      fail(409, '浏览器原请求、入口或实验范围不符');
    requireSameStageIntent(job, request);
    const directory = this.folder(owner, job.id);
    const inputBytes = await verifiedArtifactBytes(join(directory, 'browser-inputs.json'), job.browserInputLog);
    const archive = browserInputArchiveSchema.parse(JSON.parse(inputBytes.toString()));
    if (archive.playtestId !== job.id || archive.projectId !== job.projectId ||
      archive.sessionId !== job.sessionId || archive.runId !== job.runId || archive.sourceSha256 !== job.sourceSha256)
      fail(409, '浏览器原输入日志身份不符');
    const traceBytes = await readFile(join(directory, 'trace.json'));
    const trace = z.array(z.unknown()).parse(JSON.parse(traceBytes.toString()));
    const { commands, observations } = verifyBrowserInputTransitions(archive, trace, job.inputActions);
    const final = observations.get(job.lastObservation?.id || '');
    if (!final || digest(JSON.stringify(final.gameState)) !== digest(JSON.stringify(job.lastObservedState)))
      fail(409, '浏览器原输入终态缺少实际观察');
    const verify = async (evidence: PlaytestObservationEvidence | undefined, name: string, conditions: PlaytestCondition[]) => {
      const sealed = await verifyObservationEvidence(directory, job, evidence, name, conditions);
      const observed = observations.get(sealed.observationId);
      if (!observed || digest(JSON.stringify(sealed.state)) !== digest(JSON.stringify(observed.gameState)))
        fail(409, '浏览器阶段原件与实际观察不符');
      return sealed;
    };
    await verify(job.stopEvidence!.match, 'stop-match.json', job.stopWhen!.all);
    if (job.stopWhen!.after) await verify(job.stopAfterEvidence, 'stop-after.json', job.stopWhen!.after);
    for (const [index, assertion] of job.assertions.entries()) {
      if (assertion.timing === 'ever') await verify(assertion.evidence, 'assertion-' + index + '.json', [assertion]);
      else if (!playtestConditionMatches(assertion, final!.gameState)) fail(409, '浏览器终态断言不符');
    }
    if (job.inputReplay && (job.inputReplay.confirmedCommands !== commands.length ||
      job.inputReplay.totalCommands !== commands.length || job.inputReplay.acceptance !== false))
      fail(409, '浏览器复验命令数不符');
    if (digest(JSON.stringify(this.get(owner, job.id))) !== before ||
      digest(JSON.stringify(this.store.get('browser-playtest-request', job.id, owner))) !== digest(JSON.stringify(saved)) ||
      !inputBytes.equals(await verifiedArtifactBytes(join(directory, 'browser-inputs.json'), job.browserInputLog)) ||
      !traceBytes.equals(await readFile(join(directory, 'trace.json'))))
      fail(409, '浏览器原输入核验期间记录或原件变化');
    return { version: 'browser-input-recipe-v1', playtestId: job.id, projectId: job.projectId,
      sessionId: job.sessionId, runId: job.runId, sourceSha256: job.sourceSha256,
      requestSha256: saved.sha256, receiptsSha256: digest(inputBytes), traceSha256: digest(traceBytes),
      commandsSha256: digest(JSON.stringify(commands)), commands, request, timing: 'host-command-durations-only' };
  }
  async browserRecipe(owner: string, id: string) {
    const job = this.get(owner, id);
    if (!job.browserInputRecipe) return;
    const raw = await verifiedArtifactBytes(join(this.folder(owner, id), 'browser-recipe.json'), job.browserInputRecipe);
    const original = await this.buildBrowserRecipe(owner, job);
    if (digest(raw) !== digest(JSON.stringify(original)) ||
      digest(JSON.stringify(this.get(owner, id))) !== digest(JSON.stringify(job)))
      fail(409, '浏览器原输入配方或原件已变化');
    const { requestId: _, ...request } = original.request;
    return { view: 'recipe' as const, engine: 'browser' as const, playtestId: id, sourceSha256: job.sourceSha256,
      inputActions: job.inputActions, recipeSha256: job.browserInputRecipe.sha256,
      inputScope: 'same-browser-input-commands' as const, timing: original.timing,
      stopObservationId: job.stopEvidence!.match.observationId, commands: original.commands,
      request, acceptance: false as const, original };
  }
  /** Historical code is a planning anchor when only new media files were added. */
  addedMediaSincePlaytest(owner: string, job: PlaytestJob, source: EngineSnapshot) {
    if (
      source.sha256 === job.sourceSha256 ||
      digest(JSON.stringify(source.files)) !== source.sha256 ||
      !this.stoppedBrowserRun(owner, job)
    )
      return;
    try {
      const { files } = this.renderingPreview(owner, job);
      const current = new Map(source.files.map((file) => [file.path, file]));
      for (const file of files) {
        const next = current.get(file.path);
        if (next?.sha256 !== file.sha256 || next.bytes !== file.bytes) return;
        current.delete(file.path);
      }
      const added = [...current.values()];
      if (added.length && added.every(({ path }) => isPlaytestMediaResource(path))) return added;
    } catch {
      // A missing or damaged historical build cannot establish the comparison.
    }
  }
  /** A bounded index of actual runs of this Goal. Historical gameplay can
   * guide the next action, but it never certifies a new environment or build. */
  goalPlaytests(
    owner: string,
    scope: Pick<AgentGoal, 'id' | 'projectId' | 'sessionId'>,
    stopped?: { sourceSha256?: string },
  ): PlaytestJob[] {
    const rows = this.store.db
      .prepare(
        `SELECT data FROM records WHERE kind='playtest' AND owner=? AND json_valid(data)=1
         AND ${RECORD_CONTEXT_JSON.projectId}=? AND ${RECORD_CONTEXT_JSON.sessionId}=?
         AND EXISTS (SELECT 1 FROM records AS r
           WHERE r.kind='run' AND r.owner=records.owner AND r.id=json_extract(records.data,'$.runId')
             AND json_extract(r.data,'$.goalId')=?
             AND json_extract(r.data,'$.projectId')=json_extract(records.data,'$.projectId')
             AND json_extract(r.data,'$.sessionId')=json_extract(records.data,'$.sessionId'))
         ${stopped?.sourceSha256 ? `AND ${RECORD_CONTEXT_JSON.sourceSha256}=?` : ''}
         ${stopped ? `AND json_extract(data,'$.status')='passed'
           AND json_extract(data,'$.rendering')='browser-window'
           AND json_extract(data,'$.completionReason')='stop-when'` : ''}
         ORDER BY rowid DESC LIMIT ?`,
      )
      .all(
        owner, scope.projectId, scope.sessionId, scope.id,
        ...(stopped?.sourceSha256 ? [stopped.sourceSha256] : []), stopped ? 8 : 1,
      ) as { data: string }[];
    const jobs = rows.map(({ data }) => JSON.parse(data) as PlaytestJob);
    return stopped ? jobs.filter((job) => this.stoppedBrowserRun(owner, job)) : jobs;
  }
  /** Separate native selection: browser stop/HTTP evidence cannot represent a
   * Godot run. Callers must authenticate the native engine input and phases. */
  goalNativePlaytests(owner: string, scope: Pick<AgentGoal, 'id' | 'projectId' | 'sessionId'>,
    sourceSha256: string): PlaytestJob[] {
    const rows = this.store.db.prepare(
      `SELECT data FROM records WHERE kind='playtest' AND owner=? AND json_valid(data)=1
       AND ${RECORD_CONTEXT_JSON.projectId}=? AND ${RECORD_CONTEXT_JSON.sessionId}=?
       AND ${RECORD_CONTEXT_JSON.sourceSha256}=? AND json_extract(data,'$.status')='passed'
       AND json_extract(data,'$.rendering') IN ('native-window','headless')
       AND EXISTS (SELECT 1 FROM records AS r WHERE r.kind='run' AND r.owner=records.owner
         AND r.id=json_extract(records.data,'$.runId') AND json_extract(r.data,'$.goalId')=?
         AND json_extract(r.data,'$.projectId')=json_extract(records.data,'$.projectId')
         AND json_extract(r.data,'$.sessionId')=json_extract(records.data,'$.sessionId'))
       ORDER BY rowid DESC LIMIT 8`,
    ).all(owner, scope.projectId, scope.sessionId, sourceSha256, scope.id) as { data: string }[];
    return rows.map(row => JSON.parse(row.data) as PlaytestJob);
  }
  priorRulePass(owner: string, failed: PlaytestJob, runs: ReadonlySet<string>) {
    if (
      !['failed', 'interrupted'].includes(failed.status) ||
      !failed.actionRules?.length ||
      !runs.size
    )
      return;
    // A missing or damaged historical hint must not hide the settled result.
    try {
      const preview = this.store.get<Preview>('game-preview', failed.previewId, owner);
      if (
        !preview ||
        preview.projectId !== failed.projectId ||
        preview.sessionId !== failed.sessionId ||
        preview.sourceSha256 !== failed.sourceSha256
      )
        return;
      const rows = this.store.db
        .prepare(
          `SELECT id, json_extract(data,'$.runId') AS runId FROM records
         WHERE kind='playtest' AND owner=? AND ${RECORD_CONTEXT_JSON.projectId}=?
           AND ${RECORD_CONTEXT_JSON.sessionId}=? AND ${RECORD_CONTEXT_JSON.sourceSha256}=?
           AND json_valid(data) AND json_extract(data,'$.status')='passed'
           AND json_extract(data,'$.rendering')='browser-window'
           AND json_extract(data,'$.completionReason')='stop-when'
           AND json_array_length(data,'$.actionRules')>0
           AND json_extract(data,'$.runId') IN (SELECT value FROM json_each(?))
           AND json_extract(data,'$.endedAt')<=?
         ORDER BY rowid DESC LIMIT 8`,
        )
        .all(
          owner,
          failed.projectId,
          failed.sessionId,
          failed.sourceSha256,
          JSON.stringify([...runs]),
          failed.startedAt,
        ) as {
        id: string;
        runId: string | null;
      }[];
      for (const row of rows) {
        if (!row.runId || !runs.has(row.runId)) continue;
        const recipe = this.ruleRecipe(owner, row.id);
        if (recipe?.request.entry === preview.entry)
          return {
            playtestId: recipe.playtestId,
            inputActions: recipe.inputActions,
            sourceSha256: recipe.sourceSha256,
          };
      }
    } catch {}
  }
  resourceEvidence(owner: string, id: string, assetPath?: string) {
    if (assetPath !== undefined && !playtestResourcePath(assetPath))
      fail(400, '需要试玩快照内的相对资源路径');
    const job = this.get(owner, id);
    const base = { view: 'resources', playtestId: id, sourceSha256: job.sourceSha256 };
    const loads = job.resourceLoads;
    if (!loads || loads.sourceSha256 !== job.sourceSha256)
      return { ...base, coverage: 'unavailable', reason: 'RESOURCE_OBSERVATION_NOT_RECORDED' };
    if (assetPath === undefined) return { ...base, ...playtestResourceSummary(loads) };
    const preview = this.store.get<Preview>('game-preview', job.previewId, owner);
    const file =
      preview?.snapshot.sha256 === job.sourceSha256
        ? preview.snapshot.files.find((entry) => entry.path === assetPath) || null
        : undefined;
    return {
      ...base,
      coverage: loads.coverage,
      observedFrom: loads.observedFrom,
      observedUntil: loads.observedUntil,
      assetPath,
      snapshotFile: file,
      responses: loads.entries.filter((row) => row.path === assetPath),
      note: 'The scoped preview response is independent of rendering and playback.',
    };
  }
  async assetWiringEvidence(owner: string, id: string, prepareEdit = false) {
    const job = this.get(owner, id);
    const gap = playtestMediaRequestGap(job);
    if (!gap) return;
    try {
      const { preview, files } = this.renderingPreview(owner, job);
      const responses = job.resourceLoads!.entries;
      const snapshot = new Map(files.map((file) => [file.path, file]));
      const servedScripts = responses.filter((row) =>
        row.httpStatus === 200 && row.sha256 && snapshot.get(row.path)?.sha256 === row.sha256 &&
        /\.[cm]?js$/iu.test(row.path),
      ).slice(0, 6).map(({ path, sha256 }) => ({ path, sha256 }));
      if (!servedScripts.length) return;
      const requested = new Set(responses.map(({ path }) => path));
      const mediaPaths = files.filter(({ path }) => isPlaytestMediaResource(path))
        .slice(0, 96).map(({ path }) => path);
      const candidates = files.filter(({ path, bytes }) =>
        bytes > 0 && bytes <= 64 * 1024 && !requested.has(path) &&
        /(?:^|\/)(?:assets|asset[-_.]?(?:manifest|registry)|sprites|textures|resources)\.(?:[cm]?js|json)$/iu.test(path),
      ).slice(0, 4);
      const inspected = (await Promise.all(candidates.map(async (file) => {
        const text = (await this.historicalFileBytes(owner, preview, file)).toString('utf8');
        const literals = mediaPaths.filter((path) =>
          text.includes(JSON.stringify(path)) || text.includes("'" + path + "'"),
        );
        if (literals.length) return { path: file.path, sha256: file.sha256, mediaPaths: literals.slice(0, 8), contents: text };
      }))).filter((row) => row !== undefined);
      const registries = inspected.map(({ path, sha256, mediaPaths }) => ({ path, sha256, mediaPaths }));
      const registration = prepareEdit && inspected.length === 1 && /\.[cm]?js$/iu.test(inspected[0].path)
        ? await Promise.all(servedScripts.flatMap(({ path }) => {
            const file = snapshot.get(path)!;
            if (file.bytes > 96 * 1024) return [];
            return [this.historicalFileBytes(owner, preview, file).then((bytes) => ({
              path, sha256: file.sha256, contents: bytes.toString('utf8'),
            }))];
          })).then((scripts) => planGameMediaWiring(inspected[0], scripts, new Set(mediaPaths))).catch(() => undefined)
        : undefined;
      if (registries.length) return {
        playtestId: id, sourceSha256: job.sourceSha256, entry: preview.entry, ...gap,
        servedScripts, registries, ...(registration ? { registration } : {}), grantsAcceptance: false as const,
      };
    } catch {
      // Missing or modified archive bytes cannot locate the material registry.
    }
  }
  async close() {
    this.closing = true;
    await this.browserStartQueue;
    await this.previewQueue;
    for (const a of this.active.values()) a.controller.abort();
    await Promise.allSettled([...this.active.values()].map((a) => a.done));
    for (const [id] of this.servers) {
      const row = this.store.get<Preview>('game-preview', id)!;
      await this.closePreview(row.ownerId, id);
    }
  }
}
