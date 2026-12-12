import { mkdir, writeFile, readFile, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { loadReferenceRuntime, authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { diagnoseReferenceGoal } from './diagnose-reference-goal.ts';
import { auditReferenceGameColdStart, referenceGameFileHash } from './reference-game-cold-start.ts';
import { referenceResumeBackend } from './reference-game-backend.ts';
import { stopReferenceGameHost } from './reference-game-host-stop.ts';
import { createReferenceGameRelay } from './reference-game-relay.ts';
import { readReferenceProviderProbeCharges } from './reference-provider-probes.ts';
import { newVerificationRun } from './verification-output.mjs';
import { seedAudioEndpoint } from '../apps/api/seed-audio.ts';
import {
  benchmarkRoot, referenceBenchmarkOptions, referenceGamePromptForEngine, referenceGameRunPayload, referenceGameTeam,
  referenceGameInitialAdmission,
  referenceGoalIsSettled, referenceContinuationLimit, referenceContinuationCaps,
} from './reference-game-benchmark.ts';

// The Agent produces the game. This verifier supplies no mechanics, code, assets or repairs.
const options = referenceBenchmarkOptions();
const { createApi, createLocalAgent, snapshotEngineProject, hasVisualAssessmentAttempt,
  identity: evaluatedRuntime } = await loadReferenceRuntime(options.runtimeRoot, options.runtimeSha256);
if (!options.preflightOnly) {
  try { process.loadEnvFile(resolve(benchmarkRoot, '.env')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!process.env.ARK_API_KEY) throw Error('Configure server Ark credentials');
}
const previous = options.resume
  ? JSON.parse(await readFile(join(options.resume, 'receipt.json'), 'utf8')) : undefined;
if (previous?.evaluatedRuntime?.mode === 'frozen-release' &&
  (evaluatedRuntime.mode !== 'frozen-release' ||
    evaluatedRuntime.sha256 !== previous.evaluatedRuntime.sha256))
  throw Error('Continuation must load the originally authenticated frozen runtime');
if (previous) Object.assign(previous, await readReferenceProviderProbeCharges(options.resume, previous));
if (previous && (!previous.coldStartProtocol || !previous.firstRunId))
  throw Error('Resume requires an audited cold-start case with a confirmed original run');
const id = previous?.id || randomUUID();
const dir = options.resume || options.output || await newVerificationRun('reference-game');
if (options.output) await mkdir(dir, { mode: 0o700 }); // Exclusive; never reuse state silently.
const gallery = previous?.gallery || join(dir, 'captures');
const apiDataDir = join(dir, 'api'), localDataDir = join(dir, 'agent');
const accountPath = join(dir, 'account.private.json');
const receipt = previous || {
  id, dir, gallery,
  coldStartProtocol: 'lightmao-reference-cold-start-v1',
  startedAt: new Date().toISOString(),
  caps: options.caps,
  counts: Object.fromEntries(Object.keys(options.caps).map((key) => [key, 0])),
  requests: [], results: [], passed: false,
};
receipt.invocations ||= [];
// Older receipts retained only the latest invocation's runtime identity.
// Preserve that known snapshot before replacing the top-level convenience view;
// earlier invocations without a snapshot remain explicitly unknown.
if (previous && receipt.invocations.length) {
  const lastInvocation = receipt.invocations.at(-1);
  if (!lastInvocation.framework && receipt.framework)
    lastInvocation.framework = structuredClone(receipt.framework);
  if (!lastInvocation.limitReached && receipt.limitReached)
    lastInvocation.limitReached = structuredClone(receipt.limitReached);
  // Legacy routing may predate a failed invocation's authentication. Do not
  // attribute it to that invocation without its own selection receipt.
}
receipt.invocation = {
  mode: options.preflightOnly ? 'preflight-only' : options.scoreOnly ? 'score-only'
    : previous ? 'continuation' : 'cold-start',
  independentAttempt: false,
  maxMinutes: options.maxMinutes,
  at: new Date().toISOString(),
  initialCounts: { ...receipt.counts },
};
receipt.invocations.push(receipt.invocation);
receipt.evaluatedRuntime = evaluatedRuntime;
receipt.invocation.evaluatedRuntime = structuredClone(evaluatedRuntime);
receipt.frameworkRole = evaluatedRuntime.mode === 'frozen-release'
  ? 'Working-tree evaluator and source provenance; evaluatedRuntime identifies the actually loaded frozen release'
  : 'Working-tree evaluated runtime and evaluator sources';
if (previous) {
  // Continuations retain original cumulative limits; --caps is an explicit new total.
  Object.assign(receipt, referenceContinuationCaps(receipt.caps, receipt.counts, options.capOverrides));
  receipt.invocation.initialCounts = { ...receipt.counts };
  receipt.limitReached = referenceContinuationLimit(receipt.limitReached, receipt.counts, receipt.caps);
  receipt.passed = false;
  delete receipt.error;
  delete receipt.terminationReason;
  delete receipt.endedAt;
}
receipt.invocation.caps = { ...receipt.caps };
receipt.requests ||= [];
const save = (() => {
  let pending = Promise.resolve();
  return () => {
    const bytes = JSON.stringify(receipt, null, 2);
    pending = pending.then(async () => {
      await writeFile(join(dir, 'receipt.next.json'), bytes, { mode: 0o600 });
      await rename(join(dir, 'receipt.next.json'), join(dir, 'receipt.json'));
    });
    return pending;
  };
})();
receipt.framework = {};
for (const path of [
  'apps/agent/server.ts', 'apps/agent/goal-coordinator.ts',
  'apps/agent/long-horizon.ts', 'apps/agent/goal-observer.ts',
  'packages/shared/long-horizon.ts', 'apps/agent/goal-execution-focus.ts',
  'apps/agent/first-playtest-focus.ts',
  'apps/agent/game-reference-policy.ts', 'scripts/diagnose-reference-goal.ts',
  'apps/agent/game-contract-format.ts', 'apps/agent/game-collaboration-orchestrator.ts',
  'apps/agent/game-source-dependencies.ts',
  'apps/agent/game-asset-declarations.ts', 'apps/agent/game-asset-coverage.ts',
  'apps/agent/game-layer-review-page.ts',
  'apps/agent/game-contract-review.ts', 'apps/agent/reference-window-contract.ts',
  'apps/agent/game-contract-correction.ts',
  'apps/agent/game-contract-review-protocol.ts',
  'apps/agent/game-contract-review-guidance.ts',
  'apps/agent/game-contract-audio-evidence.ts',
  'apps/agent/assessment-sampling.ts', 'apps/agent/reference-score-stages.ts',
  'apps/agent/game-contract-progress.ts', 'apps/agent/main-progress-context.ts',
  'apps/agent/main-preflight-focus.ts',
  'apps/agent/main-request-intake.ts', 'apps/agent/subagent-verification-disposition.ts',
  'apps/agent/subagent-intake.ts', 'apps/agent/subagent-disposition.ts',
  'apps/agent/subagent-disposition-work-host.ts', 'apps/agent/subagent-source-delivery-context.ts',
  'apps/agent/subagent-source-submission.ts', 'apps/agent/subagent-source-contract.ts',
  'apps/agent/subagent-source-delivery-focus.ts',
  'apps/agent/subagent-source-integration-focus.ts',
  'apps/agent/subagent-delivery-scope.ts', 'apps/agent/collaboration-tools.ts',
  'packages/shared/collaboration.ts',
  'apps/agent/file-edit-batch.ts', 'apps/agent/sandbox.ts', 'apps/agent/file-worker.ts',
  'apps/agent/module-link-analysis.ts', 'apps/agent/project-module-links.ts',
  'apps/agent/module-link-context.ts', 'apps/agent/capability-loader.ts',
  'packages/shared/game-request-mode.ts', 'packages/shared/catalog.ts',
  'apps/api/server.ts',
  'apps/agent/game-contract-gate.ts', 'dist/runtime/file-worker.cjs',
  'apps/agent/main-change-receipt.ts',
  'apps/agent/game-asset-fidelity.ts', 'apps/agent/game-layer-work.ts', 'apps/agent/asset-remediation.ts',
  'apps/agent/game-asset-handoff-focus.ts',
  'apps/agent/game-asset-tools.ts', 'apps/api/game-art-skill-migration.ts',
  'apps/agent/goal-perception-isolation.ts', 'apps/agent/conversation-attachments.ts',
  'apps/agent/perception-result-inbox.ts',
  'apps/api/perception.ts',
  'packages/shared/audio-fidelity-review.ts', 'packages/shared/perception.ts',
  'apps/agent/reference-media.ts', 'apps/agent/perception-tools.ts',
  'apps/agent/reference-frame-tools.ts', 'apps/agent/reference-scope-recovery.ts',
  'apps/agent/video-observation-summary.ts',
  'apps/agent/tool-context.ts', 'apps/agent/source-page-context.ts', 'apps/agent/project-search.ts',
  'apps/agent/generation-prompt-review-context.ts', 'apps/agent/game-visual-production-scope.ts',
  'apps/agent/audio-fidelity-acceptance.ts',
  'apps/agent/playtest-audio-window.ts', 'packages/shared/playtest-audio-window.ts',
  'apps/agent/audio-continuity-diagnostic.ts',
  'apps/agent/audio-fidelity-coverage.ts', 'apps/agent/reference-audio-timeline.ts',
  'apps/agent/audio-coverage-handoff.ts',
  'apps/agent/reference-audio-window.ts', 'apps/agent/media-runtime.ts', 'packages/shared/wav.ts',
  'apps/agent/perception-intent-reconciliation.ts',
  'apps/agent/video-evidence.ts', 'apps/agent/video-observation.ts', 'apps/agent/video-inbox-binding.ts',
  'apps/agent/playtest-video.ts', 'packages/shared/video-evidence.ts', 'packages/shared/playtest-video.ts',
  'apps/agent/browser-driver.ts', 'apps/agent/playtests.ts', 'apps/agent/playtest-tools.ts',
  'apps/agent/playtest-assertion-sampling.ts',
  'packages/shared/browser-runtime-assets.ts',
  'apps/desktop/playtest-worker.cjs', 'apps/desktop/playtest-video-recorder.cjs',
  'apps/desktop/playtest-video-preload.cjs', 'apps/desktop/playtest-video-recorder.html',
  'apps/desktop/playtest-audio-preload.cjs', 'apps/desktop/playtest-audio-recorder.cjs',
  'apps/desktop/playtest-audio-recorder.html',
  'apps/agent/conversation-context.ts', 'apps/agent/conversation-summary-lineage.ts',
  'apps/agent/conversation-summary-authority.ts',
  'apps/agent/goal-supervisor-protocol.ts', 'dist/runtime/goal-supervisor-worker.cjs',
  'apps/agent/goal-review-host.ts', 'packages/shared/types.ts',
  'apps/agent/collaboration.ts', 'apps/agent/subagent-recovery.ts',
  'apps/agent/workflows.ts', 'apps/agent/goal-loop-child-transition.ts',
  'packages/shared/game-development-skills.ts',
  'packages/shared/agent-model-routing.ts', 'scripts/verify-reference-game-live.mjs',
  'scripts/reference-game-benchmark.ts', 'scripts/verification-output.mjs',
  'scripts/reference-game-backend.ts',
  'scripts/reference-game-relay.ts', 'apps/api/seed-audio.ts',
  'scripts/reference-provider-probes.ts',
  'scripts/reference-game-host-stop.ts',
  'packages/shared/game-engines.ts', 'packages/shared/frontend-development-skills.ts',
  'packages/shared/expert-teams.ts', 'apps/agent/game-team-prompt.ts',
  'apps/agent/frontend-engine-tools.ts', 'apps/agent/frontend-engine-runtime.ts',
  'apps/agent/web-guidance.ts', 'apps/agent/web-guidance-tools.ts',
  'apps/agent/engines.ts', 'scripts/build-frontend-engines.mjs',
  'apps/agent/godot-playtest-protocol.ts', 'apps/agent/godot-playtest-harness.ts',
  'apps/agent/native-graphics-policy.ts', 'apps/agent/isolation.ts',
  'apps/agent/engine-runner.ts',
  'apps/agent/godot-movie.ts', 'apps/agent/godot-playtest-media.ts', 'packages/shared/godot-movie.ts',
  'apps/agent/engine-worker.ts', 'dist/agent/engine-worker.js',
  'apps/agent/project-engine-detection.ts', 'apps/agent/evaluation-runtime.ts',
  'scripts/reference-game-runtime.mjs', 'scripts/freeze-agent-runtime.mjs', 'scripts/build.mjs',
  'scripts/build-web-guidance.mjs', 'dist/runtime/frontend/threejs/manifest.json',
  'dist/runtime/frontend/threejs/three.mjs', 'dist/runtime/web-guidance/provenance.json',
]) receipt.framework[path] = await referenceGameFileHash(join(benchmarkRoot, path));
receipt.invocation.framework = { ...receipt.framework };
await save();
console.log(JSON.stringify({ receipt: join(dir, 'receipt.json'), mode: receipt.invocation.mode }));
const upstream = options.preflightOnly ? undefined
  : new URL(process.env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3');
let api, local, headers, owner, session, project;
let allowProvider = false, deadline = Infinity;
const relay = createReferenceGameRelay({
  state: receipt, save, allowProvider: () => allowProvider, deadline: () => deadline,
  arkBase: upstream, arkKey: options.preflightOnly ? undefined : process.env.ARK_API_KEY,
  audioEndpoint: options.preflightOnly ? undefined : new URL(seedAudioEndpoint),
  audioKey: options.preflightOnly ? undefined : process.env.DOUBAO_VOICE_API_KEY,
});
await new Promise((done) => relay.listen(0, '127.0.0.1', done));
async function call(method, url, payload) {
  const response = await local.app.inject({ method, url, headers,
    ...(payload === undefined ? {} : { payload }) });
  if (response.statusCode >= 300) throw Error(`${method} ${url}: HTTP ${response.statusCode}`);
  return response.json();
}
function collect() {
  if (!local || !owner || !session || !project) return;
  receipt.workflow = local.workflows.view(owner, session.id);
  receipt.failureRecovery = local.workflows.failureRecovery(owner, session.id);
  receipt.runs = local.store.list('run', owner).filter((r) => r.sessionId === session.id);
  receipt.playtests = local.playtests.list(owner, project.id);
  receipt.perception = api.perception.list(owner, project.id);
  receipt.generations = api.store.list('generation', owner)
    .filter((job) => job.projectId === project.id)
    .map(({ id, kind, model, status, createdAt, updatedAt }) => ({ id, kind, model, status, createdAt, updatedAt }));
}
verifyCase: try {
  const endpoint = previous
    ? referenceResumeBackend(previous, join(localDataDir, 'local.sqlite'))
    : { host: '127.0.0.1', port: 0 };
  api = await createApi({
    dataDir: apiDataDir, demo: false,
    arkKey: 'backend-only-local-relay',
    arkBase: `http://127.0.0.1:${relay.address().port}/api/v3`,
    modelId: process.env.ARK_MODEL_ID,
    decisionModelId: process.env.ARK_SYSTEM_ONE_MODEL_ID,
    visionModelId: process.env.ARK_VISION_MODEL_ID,
    audioModelId: process.env.ARK_AUDIO_MODEL_ID,
    voiceKey: !options.preflightOnly && process.env.DOUBAO_VOICE_API_KEY ? 'backend-only-audio-relay' : undefined,
    voiceEndpoint: `http://127.0.0.1:${relay.address().port}/api/v3/tts/create`,
    imageModelId: process.env.ARK_IMAGE_MODEL_ID,
    videoModelId: process.env.ARK_VIDEO_MODEL_ID,
  });
  await api.app.listen({ host: endpoint.host, port: endpoint.port });
  receipt.backendUrl = `http://127.0.0.1:${api.app.server.address().port}`;
  local = await createLocalAgent({
    dataDir: localDataDir,
    apiUrl: receipt.backendUrl,
    tickMs: 60000,
    ffmpegPath: process.env.LIGHTMAO_FFMPEG_PATH,
  });
  const credentials = previous ? JSON.parse(await readFile(accountPath, 'utf8'))
    : { email: id + '@benchmark.invalid', password: randomBytes(32).toString('hex') };
  if (!previous && !options.preflightOnly)
    await writeFile(accountPath, JSON.stringify(credentials), { flag: 'wx', mode: 0o600 });
  const auth = await api.app.inject({
    method: 'POST', url: '/api/auth/' + (previous ? 'login' : 'register'),
    payload: previous ? credentials : { ...credentials, name: 'Reference benchmark' },
  });
  if (auth.statusCode >= 300) throw Error('Isolated authentication failed: ' + auth.statusCode);
  const login = auth.json();
  owner = login.user.id;
  headers = { authorization: 'Bearer ' + login.token };
  if (previous && previous.owner !== owner) throw Error('Resume account differs from original case');
  receipt.owner = owner;
  const selection = await api.app.inject({ method: 'GET', url: '/api/model-selection', headers });
  if (selection.statusCode !== 200) throw Error('Could not read model selection');
  const selected = await api.app.inject({
    method: 'PATCH', url: '/api/model-selection', headers,
    payload: { mode: 'smart', revision: selection.json().revision },
  });
  if (selected.statusCode !== 200) throw Error('Could not select smart model routing');
  receipt.modelRouting = selected.json();
  receipt.invocation.modelRouting = structuredClone(receipt.modelRouting);
  if (!previous)
    receipt.beforeProjectCreation = await auditReferenceGameColdStart({ apiDataDir, localDataDir, owner });
  project = previous ? receipt.project : await call('POST', '/local/projects', {
    name: '录屏复刻验证', engine: options.engine,
    expertTeamId: referenceGameTeam(options.engine),
    description: '由 LightMao 根据用户录屏自主开发并验证',
  });
  session = previous ? await call('GET', '/local/sessions/' + receipt.sessionId)
    : await call('POST', '/local/sessions', { projectId: project.id, title: '根据录屏开发游戏' });
  receipt.project = project;
  if (previous && options.explicitEngine && project.engine !== options.engine)
    throw Error('Selected engine differs from original case');
  receipt.engine = project.engine;
  receipt.expertTeamId = project.expertTeamId ?? null;
  if (!previous && receipt.expertTeamId !== referenceGameTeam(project.engine))
    throw Error('The selected game production team was not set on the benchmark project');
  receipt.sessionId = session.id;
  if (previous && options.explicitReference &&
    await referenceGameFileHash(options.reference) !== previous.reference.sha256)
    throw Error('Selected reference differs from original case');
  const referenceSha256 = previous ? previous.reference.sha256 : await referenceGameFileHash(options.reference);
  const reference = previous ? receipt.reference
    : await local.references.importSelectedFile(owner, project.id, options.reference);
  receipt.reference = await local.references.wait(owner, reference.id);
  if (receipt.reference.status !== 'ready') throw Error('Reference preparation failed');
  if (!previous) {
    receipt.referenceInput = options.reference;
    receipt.coldStartGate = await auditReferenceGameColdStart({
      apiDataDir, localDataDir, owner,
      inputs: { projectId: project.id, sessionId: session.id, referenceId: reference.id, sourceSha256: referenceSha256 },
    });
    receipt.prompt = referenceGamePromptForEngine(project.engine);
    receipt.promptSha256 = createHash('sha256').update(receipt.prompt).digest('hex');
  }
  await save();
  if (options.preflightOnly) {
    receipt.preflightPassed = true;
    receipt.terminationReason = 'preflight-completed';
    break verifyCase;
  }
  // The unchanged cold-start gate precedes any native engine grant.
  if (!previous && project.engine === 'Godot') {
    const configured = process.env.LIGHTMAO_TEST_GODOT_PATH ||
      resolve(benchmarkRoot, '.lightmao/tools/godot/4.7.2/Godot.app');
    const grant = await local.engines.prepare(owner, project.id, configured);
    const connection = await local.engines.confirm(owner, project.id, grant.grantId);
    const enabled = await api.app.inject({ method: 'PATCH', url: '/api/plugins/godot',
      headers, payload: { installed: true, enabled: true } });
    if (enabled.statusCode !== 200) throw Error('Could not enable authorized Godot plugin');
    receipt.engineRuntime = { version: connection.version, sha256: connection.sha256 };
  }
  await mkdir(gallery, { recursive: true, mode: 0o700 });
  if (receipt.limitReached) {
    receipt.terminationReason = receipt.limitReached.reason;
    break verifyCase;
  }
  deadline = Date.now() + options.maxMinutes * 60000;
  allowProvider = true;
  if (previous && !options.scoreOnly) {
    const old = local.workflows.goal(owner, session.id);
    if (!old || old.status === 'completed') throw Error('No unfinished Goal to resume');
    // Refresh the existing account's authorization for the same persisted API
    // before the scheduler performs its authenticated recovery probes.
    await call('POST', '/local/authorization', {});
    await call('POST', `/local/sessions/${session.id}/goal/control`, {
      action: 'resume', revision: old.revision,
    });
    receipt.invocation.goalId = old.id;
    // A waiting recovery must reconcile original effects before Main can begin.
    // The ordinary Agent scheduler owns dispatch; do not POST a duplicate run.
    await local.tick();
  }
  if (!options.scoreOnly) {
    if (!previous) {
      const url = `/local/sessions/${session.id}/runs`;
      const payload = referenceGameRunPayload(reference.id, project.engine);
      receipt.initialSubmission = {
        method: 'POST', url, payload,
        payloadSha256: createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
        at: new Date().toISOString(),
      };
      await save();
      const started = await call('POST', url, payload);
      receipt.firstRunId = started.id;
      const admitted = local.workflows.goal(owner, session.id);
      receipt.initialAdmission = {
        at: new Date().toISOString(),
        ...referenceGameInitialAdmission(started, admitted, payload, referenceGameTeam(project.engine)),
        hostLimits: { maxMinutes: options.maxMinutes, caps: { ...receipt.caps } },
      };
      await save();
      if (!receipt.initialAdmission.valid)
        throw Error('Full-game request did not enter the selected expert team and native strict automatic Goal');
    }
    receipt.invocation.independentAttempt = !previous;
    await save();
    let last = 0;
    for (;;) {
      await delay(1800);
      await local.tick();
      collect();
      const goal = receipt.workflow.goal;
      if (Date.now() - last > 20000) {
        console.log(JSON.stringify({ progress: {
          status: goal?.status, rounds: goal?.rounds, counts: receipt.counts,
          tools: receipt.runs.reduce((n, r) => n + r.toolCount, 0),
          playtests: receipt.playtests.map(({ id, status, inputActions }) => ({ id, status, inputActions })),
          noProgress: goal?.runtime?.noProgressCheckpoints,
        } }));
        last = Date.now();
        await save();
      }
      if (referenceGoalIsSettled(goal, receipt.failureRecovery)) {
        receipt.terminationReason = 'goal-' + goal.status;
        break;
      }
      if (Date.now() >= deadline || receipt.limitReached) {
        receipt.terminationReason = receipt.limitReached?.reason || 'wall-time';
        receipt.invocation.hostStop = {
          ...await stopReferenceGameHost(local.app, localDataDir),
          trigger: receipt.terminationReason,
          at: new Date().toISOString(),
        };
        break;
      }
    }
  }
  collect();
  const source = await snapshotEngineProject(project.root, false, false);
  receipt.finalSource = source;
  const candidates = receipt.playtests.filter((p) =>
    p.sourceSha256 === source.sha256 && p.screenshotSha256 && p.inputActions > 0);
  const candidate = candidates.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)).at(-1);
  // Only the explicit score-only continuation can submit on the verifier's behalf.
  // Unknown/failed attempts must be reconciled through their existing identities.
  if (options.scoreOnly && candidate && !hasVisualAssessmentAttempt(local.store, owner, project.id, {
    sourceSha256: source.sha256, referenceSha256: reference.sha256,
  })) {
    await local.references.evaluate(owner, project.id, reference.id, candidate.id,
      login.token, session.id, receipt.firstRunId, local.playtests);
  }
  collect();
  receipt.visualAssessment = receipt.perception.filter((job) =>
    job.purpose === 'score' && job.sourceVersion === source.sha256 &&
    job.referenceVersion === reference.sha256).sort((a, b) =>
      Date.parse(a.createdAt) - Date.parse(b.createdAt)).at(-1);
  receipt.passed = receipt.workflow.goal?.status === 'completed' &&
    candidate?.status === 'passed' && receipt.visualAssessment?.status === 'completed' &&
    receipt.visualAssessment.visualScore >= (receipt.workflow.goal?.visualMinScore ?? options.minScore);
  for (const job of receipt.playtests) {
    if (job.screenshotSha256)
      await writeFile(join(gallery, job.id + '.png'), await local.playtests.screenshot(owner, job.id));
    for (const capture of job.captures || [])
      await writeFile(join(gallery, job.id + '-' + capture.id + '.jpg'),
        (await local.playtests.capture(owner, job.id, capture.id)).bytes);
  }
  if (!receipt.passed) process.exitCode = 1;
} catch (error) {
  receipt.error = error.message;
  receipt.terminationReason ||= 'error';
  process.exitCode = 1;
} finally {
  collect();
  receipt.stateSnapshot = {
    at: new Date().toISOString(),
    phase: 'before-service-shutdown',
    note: 'Workflow, run and media views above precede cancellation settling; diagnostic.json records post-shutdown state.',
  };
  await local?.app.close();
  await api?.app.close();
  relay.closeAllConnections();
  await new Promise((done) => relay.close(() => done()));
  if (receipt.workflow?.goal) {
    try {
      const diagnostic = diagnoseReferenceGoal({
        localDb: join(localDataDir, 'local.sqlite'), apiDb: join(apiDataDir, 'server.sqlite'),
        owner, goalId: receipt.workflow.goal.id,
      });
      await writeFile(join(dir, 'diagnostic.json'), JSON.stringify(diagnostic, null, 2), { mode: 0o600 });
      receipt.diagnosticPath = join(dir, 'diagnostic.json');
      receipt.diagnosticPhase = 'after-service-shutdown';
      receipt.diagnosticAt = diagnostic.at;
      delete receipt.diagnosticUnavailable;
    } catch { receipt.diagnosticUnavailable = true; }
  }
  receipt.endedAt = new Date().toISOString();
  if (options.runtimeRoot) {
    try {
      receipt.invocation.runtimeExitAuthentication = await authenticateReferenceRuntime(
        options.runtimeRoot, options.runtimeSha256);
    } catch (error) {
      receipt.error = error.message;
      receipt.passed = false;
      receipt.terminationReason = 'evaluated-runtime-changed';
      process.exitCode = 1;
    }
  }
  Object.assign(receipt.invocation, {
    endedAt: receipt.endedAt, terminationReason: receipt.terminationReason,
    finalCounts: { ...receipt.counts }, passed: receipt.passed,
    ...(receipt.limitReached ? { limitReached: { ...receipt.limitReached } } : {}),
    ...(receipt.error ? { error: receipt.error } : {}),
  });
  await save();
  console.log(JSON.stringify({
    receipt: join(dir, 'receipt.json'), preflightPassed: receipt.preflightPassed,
    passed: receipt.passed, invocation: receipt.invocation.mode,
    counts: receipt.counts, terminationReason: receipt.terminationReason,
    visualScore: receipt.visualAssessment?.visualScore, error: receipt.error,
  }));
}
