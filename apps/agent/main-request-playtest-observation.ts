import type { AgentGoal, AgentPlan, PlaytestJob } from '../../packages/shared/types.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { ReferenceMediaService } from './reference-media.ts';
import type { readNativeReferenceCrop } from './reference-frame-tools.ts';
import type { gameMediaInventory } from './game-media-inventory.ts';
import type { PlaytestService } from './playtests.ts';
import type { MotionClockObservation } from './playtest-motion-wiring.ts';
import { PLAYTEST_REUSE_IMAGE_LIMIT, playtestReuseObservation } from './playtest-rendering-context.ts';
import { playtestAudioRecipe } from './playtest-audio-recipe.ts';
import { browserReferenceRepairSite } from './goal-execution-focus.ts';
import { activePlanStep, planCompletionBinding } from './structured-plan.ts';
import { preparationRecord, type MainPreparationRecord } from './main-request-preparation.ts';

type ReuseObservation = NonNullable<Awaited<ReturnType<typeof playtestReuseObservation>>> & {
  motionClock?: MotionClockObservation;
};
export interface MainPlaytestObservationCache {
  priorRulePasses: Map<string, ReturnType<PlaytestService['priorRulePass']>>;
  replayHint?: { key: string; replayOf?: string };
  reuse?: { playtestId: string; observation?: ReuseObservation; audioComparison?: ReturnType<typeof playtestAudioRecipe>;
    records?: MainPreparationRecord[] };
  wiring?: { id: string; evidence: Awaited<ReturnType<PlaytestService['assetWiringEvidence']>> };
}
export interface MainPlaytestObservationInput {
  ownerId: string;
  projectId: string;
  goal: AgentGoal;
  plan?: AgentPlan;
  source?: EngineSnapshot;
  latestProbe?: PlaytestJob;
  progressReport: boolean;
  runIds: ReadonlySet<string>;
  tools: string[];
  inventory?: ReturnType<typeof gameMediaInventory>;
  selectedReferences: ReferenceMedia[];
  audioReference?: ReferenceMedia;
  references: Pick<ReferenceMediaService, 'placementOverview'>;
  playtests: Pick<PlaytestService, 'priorRulePass' | 'goalPlaytests' | 'ruleRecipe' |
    'renderingEvidence' | 'motionTimeline' | 'assetWiringEvidence'>;
  readHandoffReference: (assetId: string) => ReturnType<typeof readNativeReferenceCrop>;
  agentToken: string;
  signal: AbortSignal;
  cache: MainPlaytestObservationCache;
  onRecord?: (record: MainPreparationRecord) => void;
  onReuse?: (observation: ReuseObservation) => void;
  onAudioRecipe?: (recipe: NonNullable<ReturnType<typeof playtestAudioRecipe>>) => void;
  onWiring?: (evidence: NonNullable<Awaited<ReturnType<PlaytestService['assetWiringEvidence']>>>) => void;
}

/** Read existing host evidence, retaining the original per-run caches and read
 * bounds. Diagnostics are not plan receipts, quality scores or progress. */
export async function refreshMainPlaytestObservation(o: MainPlaytestObservationInput) {
  const { ownerId: owner, projectId, goal, plan, source, latestProbe: probe,
    playtests, cache, signal } = o;
  const sourceVersion = source?.sha256;
  const sameSource = !!probe && probe.sourceSha256 === sourceVersion;
  const records: MainPreparationRecord[] = [];
  const start = (operation: string, playtestId = probe?.id) => {
    const record = preparationRecord('playtest-observation', 'unavailable', ['observation-refresh-incomplete'],
      { operation, playtestId, sourceVersion, observedSourceVersion: probe?.sourceSha256 });
    records.push(record); o.onRecord?.(record); return record;
  };
  const finish = (record: MainPreparationRecord, status: MainPreparationRecord['status'],
    reasons: string[] = [], facts: MainPreparationRecord['facts'] = {}) =>
    Object.assign(record, { status, reasons: [...new Set(reasons)], facts: { ...record.facts, ...facts } });
  const currentReasons = [
    ...(!sourceVersion ? ['source-snapshot-missing'] : []),
    ...(!probe ? ['playtest-missing'] : []),
    ...(probe && !sameSource ? ['playtest-source-mismatch'] : []),
  ];
  const observationReasons = [...currentReasons,
    ...(probe && probe.status !== 'passed' ? ['passed-playtest-required'] : []),
    ...(o.progressReport ? ['progress-report-request'] : [])];
  const priorRecord = start('prior-rule-pass');
  const readPrior = sameSource && ['failed', 'interrupted'].includes(probe!.status);
  const priorCached = readPrior && cache.priorRulePasses.has(probe!.id);
  if (readPrior && !priorCached)
    cache.priorRulePasses.set(probe!.id, playtests.priorRulePass(owner, probe!, o.runIds));
  const priorRulePass = sameSource ? cache.priorRulePasses.get(probe!.id) : undefined;
  finish(priorRecord, priorCached ? 'reused' : priorRulePass ? 'ready' : 'absent',
    priorRulePass ? [] : [...currentReasons, readPrior ? 'prior-rule-pass-missing' : 'failed-playtest-not-current'],
    { priorPlaytestId: priorRulePass?.playtestId, inputActions: priorRulePass?.inputActions });

  const replayRecord = start('replay-rule');
  const failedReference = source && plan?.goalId === goal.id && plan.contractHash === goal.contractHash &&
    browserReferenceRepairSite(probe, source, activePlanStep(plan, source.sha256, planCompletionBinding(goal))?.editTarget);
  const needsReplay = sourceVersion && !o.progressReport && probe && !failedReference &&
    probe.status !== 'running' && (!sameSource || probe.status !== 'passed');
  const replayCached = needsReplay && cache.replayHint?.key === `${sourceVersion}:${probe.id}`;
  if (needsReplay && !replayCached) {
    const prior = playtests.goalPlaytests(owner, goal, {}).find(job =>
      job.runId && o.runIds.has(job.runId) && playtests.ruleRecipe(owner, job.id));
    cache.replayHint = { key: `${sourceVersion}:${probe.id}`, replayOf: prior?.id };
  }
  const verifiedReplay = needsReplay && cache.replayHint?.replayOf
    ? { replayOf: cache.replayHint.replayOf, expectedSourceSha256: sourceVersion } : undefined;
  finish(replayRecord, replayCached ? 'reused' : verifiedReplay ? 'ready' : 'absent',
    verifiedReplay ? [] : needsReplay ? ['replay-rule-not-found'] : ['replay-not-required'],
    { replayOf: verifiedReplay?.replayOf, failedReferenceRepair: !!failedReference });

  const renderingRecord = start('rendering');
  const motionRecord = start('motion');
  const audioRecord = start('audio');
  if (sameSource && probe!.status === 'passed' && !o.progressReport && cache.reuse?.playtestId !== probe!.id) {
    const inventory = o.inventory?.sourceSha256 === sourceVersion ? o.inventory : undefined;
    const scopedImages = [...(inventory?.recentImageImports() ?? []), ...(inventory?.loadedReferenceLayerImports() ?? [])];
    const overviews = new Map<string, ReturnType<ReferenceMediaService['placementOverview']>>();
    let overviewFailures = 0;
    const failedOverviews = new Set<string>();
    const overviewFor = (referenceId: string) => {
      let overview = overviews.get(referenceId);
      if (!overview) {
        overview = o.references.placementOverview(owner, projectId, referenceId, o.agentToken, signal)
          .catch(() => { overviewFailures++; failedOverviews.add(referenceId); return undefined; });
        overviews.set(referenceId, overview);
      }
      return overview;
    };
    const audioOverview = o.audioReference && overviewFor(o.audioReference.id);
    const imports = await Promise.all([...new Map(scopedImages.map(receipt => [receipt.path, receipt])).values()]
      .slice(0, PLAYTEST_REUSE_IMAGE_LIMIT).map(async receipt => {
        const zIndex = receipt.layerZIndex;
        const media = zIndex !== undefined && inventory?.scopedGeneration(receipt.jobId);
        if (!media || zIndex === undefined || !media.sourceReferenceAssetId ||
          !media.layers?.some(layer => layer.zIndex === zIndex && layer.asset.sha256 === receipt.sha256)) return receipt;
        const reference = o.readHandoffReference(media.sourceReferenceAssetId);
        if (!reference) return receipt;
        // Window frame IDs are local and cannot reuse whole-video labels.
        const matchesOverview = !reference.windowIntentId && o.selectedReferences
          .find(item => item.id === reference.referenceId)?.frames.some(frame =>
            frame.id === reference.frameId && frame.sha256 === reference.referenceFrameSha256);
        if (!matchesOverview) return { ...receipt, referenceLayer: { job: media, reference, zIndex } };
        const stage = (await overviewFor(reference.referenceId))?.hints.find(hint => hint.frameId === reference.frameId);
        return { ...receipt, referenceLayer: { job: media, reference, zIndex, stage } };
      }));
    let renderingReads = 0, renderingFailures = 0;
    const renderingObservation = await playtestReuseObservation(probe!, imports, async captureId => {
      renderingReads++;
      try { return await playtests.renderingEvidence(owner, probe!.id, captureId); }
      catch (error) { renderingFailures++; throw error; }
    }, signal);
    const renderingSamples = renderingObservation?.runtimeImages?.checked.length ?? 0;
    finish(renderingRecord, renderingSamples ? 'ready' : renderingFailures ? 'unavailable' : 'absent',
      renderingSamples ? [] : [renderingFailures ? 'rendering-reader-unavailable' : 'bound-rendering-samples-missing'],
      { imports: imports.length, renderingReads, renderingFailures,
        renderingSamples: renderingObservation?.runtimeImages?.checked.length ?? 0,
        unavailableSamples: renderingObservation?.runtimeImages?.unavailableSamples,
        compositeSamples: renderingObservation?.wideComposite?.length ?? 0 });
    let motionFailed = false;
    const motion = renderingObservation && probe!.motionTimeline?.status === 'recorded' &&
      probe!.motionTimeline.retainedCalls !== 1
      ? await playtests.motionTimeline(owner, probe!.id).catch(() => { motionFailed = true; return undefined; }) : undefined;
    const audioHints = (await audioOverview)?.hints;
    const audioComparison = o.audioReference && audioHints
      ? playtestAudioRecipe(probe!, o.audioReference, audioHints,
        o.tools.includes('run_browser_playtest') && !!playtests.ruleRecipe(owner, probe!.id)) : undefined;
    signal.throwIfAborted();
    const motionClock = motion && 'evidenceSha256' in motion && motion.clockWiring?.length &&
      motion.clockWiringReason && motion.sourceSha256 === sourceVersion && motion.sourceCoverage
      ? { evidenceSha256: motion.evidenceSha256, reason: motion.clockWiringReason,
        observedCalls: motion.observedCalls, distinctFrames: motion.distinctFrames, spanMs: motion.window?.spanMs,
        byteMatchedAtlasFiles: motion.sourceCoverage.atlas.byteMatched,
        byteMatchedFrameFiles: motion.sourceCoverage.frameFiles.byteMatched, findings: motion.clockWiring } : undefined;
    const currentMotion = motion && 'evidenceSha256' in motion && motion.sourceSha256 === sourceVersion ? motion : undefined;
    finish(motionRecord, currentMotion ? 'ready' : motionFailed ? 'unavailable' : 'absent',
      currentMotion ? [] : [motionFailed ? 'motion-reader-unavailable'
        : motion && 'sourceSha256' in motion && motion.sourceSha256 !== sourceVersion ? 'motion-source-mismatch'
        : probe!.motionTimeline?.status === 'recorded' && probe!.motionTimeline.retainedCalls === 1
          ? 'single-motion-call-not-refreshed' : 'motion-observation-unavailable'],
      { evidenceSha256: currentMotion?.evidenceSha256, observedCalls: currentMotion?.observedCalls,
        distinctFrames: currentMotion?.distinctFrames, clockFindings: motionClock?.findings.length ?? 0 });
    finish(audioRecord, audioComparison ? 'ready' : o.audioReference && failedOverviews.has(o.audioReference.id) ? 'unavailable' : 'absent',
      audioComparison ? [] : [!o.audioReference ? 'audio-reference-missing'
        : !audioHints ? 'audio-overview-unavailable' : 'audio-stage-window-unpaired'],
      { recipeAction: audioComparison?.action, referenceId: o.audioReference?.id,
        audioSamples: renderingObservation?.audio.length ?? 0,
        nonSilentSamples: renderingObservation?.audio.filter(a => !a.silent).length ?? 0,
        overviewFailures });
    const observation = renderingObservation && { ...renderingObservation, ...(motionClock ? { motionClock } : {}) };
    cache.reuse = { playtestId: probe!.id, observation, audioComparison,
      records: [renderingRecord, motionRecord, audioRecord].map(record => structuredClone(record)) };
    if (observation) o.onReuse?.(observation);
    if (audioComparison) o.onAudioRecipe?.(audioComparison);
  } else {
    const cached = sameSource && cache.reuse?.playtestId === probe!.id ? cache.reuse : undefined;
    for (const record of [renderingRecord, motionRecord, audioRecord]) {
      const previous = cached?.records?.find(r => r.facts.operation === record.facts.operation);
      finish(record, cached ? 'reused' : 'absent',
        previous?.reasons ?? (cached ? ['cached-observation-detail-unavailable'] : observationReasons),
        { ...previous?.facts, cached: !!cached, originalStatus: previous?.status });
    }
    if (cached) {
      renderingRecord.facts.renderingSamples = cached.observation?.runtimeImages?.checked.length ?? 0;
      motionRecord.facts.clockFindings = cached.observation?.motionClock?.findings.length ?? 0;
      audioRecord.facts.recipeAction = cached.audioComparison?.action;
      audioRecord.facts.audioSamples = cached.observation?.audio.length ?? 0;
    }
  }
  const currentReuse = sameSource && cache.reuse?.playtestId === probe!.id ? cache.reuse : undefined;
  const unusedMedia = o.inventory?.sourceSha256 === sourceVersion
    ? o.inventory?.runtimeResources?.candidatesWithoutObservedRequest : undefined;
  const wiringRun = !o.progressReport && sourceVersion && unusedMedia && (
    sameSource && probe!.status === 'passed' ? probe : playtests.goalPlaytests(owner, goal, { sourceSha256: sourceVersion })[0]);
  const wiringRecord = start('media-wiring', wiringRun ? wiringRun.id : probe?.id);
  const wiringScoped = !!wiringRun && !!wiringRun.runId && o.runIds.has(wiringRun.runId);
  const wiringCached = wiringScoped && cache.wiring?.id === wiringRun.id;
  if (wiringScoped && !wiringCached) {
    const evidence = await playtests.assetWiringEvidence(owner, wiringRun.id, true);
    cache.wiring = { id: wiringRun.id, evidence };
    if (evidence) o.onWiring?.(evidence);
  }
  const assetWiring = wiringRun && cache.wiring?.id === wiringRun.id && cache.wiring.evidence
    ? { ...cache.wiring.evidence, registration: undefined, registrationAvailable: !!cache.wiring.evidence.registration } : undefined;
  finish(wiringRecord, wiringCached ? 'reused' : assetWiring ? 'ready' : 'absent',
    assetWiring ? [] : [o.progressReport ? 'progress-report-request'
      : !unusedMedia ? 'unrequested-imports-not-observed'
      : !wiringScoped ? 'wiring-run-out-of-scope' : 'wiring-registration-not-observed'],
    { unusedMedia: unusedMedia || undefined, registrationAvailable: assetWiring?.registrationAvailable,
      observedSourceVersion: assetWiring?.sourceSha256 });
  const captureDwellGaps = sameSource && probe!.status === 'passed' && probe!.actionRules?.length
    ? probe!.captureTargets?.filter(target =>
      target.miss?.reason === 'dwell' && !target.evidence?.captureId && !target.beforeActionId)
      .map(({ id, all, afterMs, miss }) => ({ id, all, afterMs, miss })) : undefined;
  return { sameSource, priorRulePass, verifiedReplay, reused: currentReuse?.observation,
    audioComparison: currentReuse?.audioComparison, unusedMedia, assetWiring, captureDwellGaps, records };
}
