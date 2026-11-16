import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { parseArgs } from 'node:util';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';
import type { Store } from '../packages/shared/store.ts';
import type { GenerationJob } from '../packages/shared/types.ts';
import { gameMediaInventory } from '../apps/agent/game-media-inventory.ts';
import { gameAssetGodotMotionWiring } from '../apps/agent/game-asset-handoff-focus.ts';
import { readCurrentGodotMotionEntry } from '../apps/agent/game-godot-motion-assembly.ts';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
const { values } = parseArgs({ options: { evidence: { type: 'string' }, output: { type: 'string' } } });
assert(values.evidence && values.output, '--evidence and --output are required');
const path = resolve(values.evidence), evidenceBytes = await readFile(path);
const e = JSON.parse(evidenceBytes.toString());
assert.equal(e.protocol, 'lightmao-native-automatic-motion-plan-v1');
assert.equal(e.boundary, 'godot'); assert.equal(e.engine, 'Godot'); assert.deepEqual(e.errors, []);
assert.equal(e.syntheticBackendCandidates, true); assert.equal(e.seededMotionPlan, false);
assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false); assert.equal(e.grantsAcceptance, false);
assert.equal(e.runtime.mode, 'working-tree'); assert.deepEqual(e.exitSourceFiles, e.sourceFiles);
for (const file of e.sourceFiles) assert.equal(hash(await readFile(resolve(file.path))), file.sha256);
const root = dirname(path), dbPaths = [join(root, 'agent/local.sqlite'), join(root, 'api/server.sqlite')];
const databaseBefore = await Promise.all(dbPaths.map(async p => hash(await readFile(p))));
const agent = new DatabaseSync(dbPaths[0], { readOnly: true }), api = new DatabaseSync(dbPaths[1], { readOnly: true });
agent.exec('BEGIN'); api.exec('BEGIN');
const rows = (kind: string, db = agent) => (db.prepare(
  'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
).all(kind, e.owner) as { data: string }[]).map(r => JSON.parse(r.data));
const get = (kind: string, id: string, db = agent) => {
  const row = db.prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
    .get(kind, e.owner, id) as { data: string } | undefined;
  assert(row, kind + ':' + id); return JSON.parse(row.data);
};
const details = rows('tool-detail');
const operation = (id: string) => {
  const detail = details.find(d => d.toolCallId === id); assert(detail, id);
  const archiveBytes = get('tool-payload', detail.id).text;
  assert.equal(detail.id, hash(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
  assert.equal(hash(archiveBytes), detail.sha256);
  const archive = JSON.parse(archiveBytes); assert.equal(archive.isError, false); assert.equal(detail.isError, false);
  return { detail, archive, result: JSON.parse(archive.result.content.filter((c: any) => c.type === 'text')
    .map((c: any) => c.text).join('\n')) };
};
const projectBytes = async (file: { path: string; sha256: string; bytes?: number }) => {
  assert(!file.path.startsWith('/') && !file.path.split('/').includes('..'));
  const bytes = await readFile(join(e.projectRoot, file.path));
  assert.equal(hash(bytes), file.sha256);
  if (file.bytes !== undefined) assert.equal(bytes.length, file.bytes);
  return bytes;
};
let result: object;
try {
  const events = rows('trace-event'), heads = rows('trace-head');
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef);
    assert.equal(hash(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
    return JSON.parse(p.text);
  };
  for (const head of heads) {
    const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, event] of chain.entries()) {
      const { hash: sealed, ...body } = event;
      assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
      assert.equal(digest(body), sealed); previous = sealed;
      if (event.payloadRef) payload(event);
      if (event.toolDetailRef) {
        const d = get('tool-detail', event.toolDetailRef);
        assert.equal(hash(get('tool-payload', d.id).text), d.sha256);
      }
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  const requests = events.filter(v => v.kind === 'model.request');
  assert.equal(requests.length, e.upstreamBodies.length); assert.equal(requests.length, e.gatewayBodies.length);
  for (const [i, event] of requests.entries()) {
    const upstream = e.upstreamBodies[i], gateway = e.gatewayBodies[i];
    for (const wire of [upstream, gateway]) {
      assert.equal(hash(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    }
    const received = JSON.parse(gateway.body), sent = JSON.parse(upstream.body), recorded = payload(event);
    for (const key of ['messages', 'tools', 'tool_choice', 'max_tokens', 'parallel_tool_calls']) {
      assert.deepEqual(sent[key], received[key]); assert.deepEqual(received[key], recorded[key]);
    }
    const http = events.find(v => v.kind === 'model.http_request' && v.traceId === event.traceId && v.spanId === event.spanId);
    assert(http); assert.equal(payload(http).requestBody.sha256, gateway.sha256);
  }
  const goal = get('agent-goal', e.goal.id), plan = get('agent-plan', e.sessionId);
  assert.equal(goal.objective, e.originalPlan.objective); assert.notEqual(goal.status, 'completed');
  assert.equal(goal.contractHash, e.goal.contractHash);
  assert.deepEqual(goal.acceptanceAnchors, e.originalPlan.acceptanceAnchors);
  assert.deepEqual(plan, e.finalPlan ?? e.admittedPlan);
  assert.deepEqual(e.admittedPlan.steps, e.proposed.steps);
  for (const id of e.runIds) {
    const run = get('run', id); assert.equal(run.goalId, goal.id); assert.equal(run.status, 'completed');
  }
  const claim = rows('game-asset-motion-plan');
  assert.equal(claim.length, 1); const step = plan.steps[0];
  assert.equal(claim[0].id, step.id);
  assert.equal(claim[0].runId, operation('automatic-plan').detail.runId);
  assert.equal(claim[0].stepDefinition, digest([step.id, step.text, step.acceptance,
    step.editTarget.path, step.editTarget.symbol, step.editTarget.contextPaths]));
  const update = operation('automatic-plan');
  assert.deepEqual(update.archive.receivedArguments, { assemblyPlanKey: e.proposed.key });
  assert.deepEqual(update.archive.arguments, { steps: e.proposed.steps });
  const focusedWire = e.upstreamBodies.map((w: any) => JSON.parse(w.body)).find((b: any) =>
    b.messages.some((m: any) => typeof m.content === 'string' && m.content.includes('LIGHTMAO_GAME_ASSET_MOTION_ASSEMBLY_V2')));
  assert(focusedWire); assert.equal(focusedWire.tool_choice.function.name, 'update_plan');
  assert.deepEqual(focusedWire.tools.map((t: any) => t.function.name), ['update_plan']);
  assert.equal(e.proposed.motion.godot.runtimeConsumption, 'unknown');
  assert(!details.some(d => d.toolCallId === 'automatic-install'));
  const imported = operation('import-video');
  await projectBytes(imported.result);
  assert.equal(imported.archive.arguments.jobId, e.video.id);
  const video = get('generation', e.video.id, api), image = get('generation', e.image.id, api);
  assert.equal(video.status, 'completed'); assert.equal(image.status, 'completed');
  assert.equal(video.sessionId, e.taskId); assert.equal(image.sessionId, e.taskId);
  assert.equal(video.sourceReferenceAssetId, image.layers[1].asset.id);
  assert.equal(video.sourceReferenceSha256, image.layers[1].asset.sha256);
  assert.equal(image.sourceReferenceSha256, e.exported.asset.sha256);
  const exported = operation('native-reference').result;
  assert.deepEqual(exported, e.exported); assert.equal(exported.manifest.resolution, 'native');
  const grant = get('reference-derived-asset-grant', exported.asset.id);
  assert.equal(grant.manifestSha256, digest(grant.manifest)); assert.deepEqual(grant.manifest, exported.manifest);
  const pair = get('perception-job', e.reviewId, api);
  assert.equal(pair.status, 'completed'); assert.equal(pair.referenceVersion, exported.asset.sha256);
  assert.equal(pair.sourceVersion, video.sourceReferenceSha256);
  const preparation = operation('native-extraction');
  assert.deepEqual(preparation.result, e.prepared); assert.equal(e.prepared.sourceSha256, video.asset.sha256);
  assert.equal(preparation.archive.arguments.kind, 'ultimate_video');
  assert.equal(preparation.archive.arguments.usage, 'animation'); assert.equal(e.prepared.technicalPassed, true);
  for (const file of e.prepared.committedFiles) await projectBytes(file);
  const manifest = JSON.parse((await projectBytes({
    path: e.prepared.manifestPath, sha256: e.prepared.manifestSha256,
  })).toString());
  assert.equal(manifest.frames.length, 4); assert.equal(manifest.fps, 4);
  const helper = e.proposed.motion.godot.helper;
  await projectBytes(helper);
  const entryBefore = operation('godot-entry').result;
  assert.equal(entryBefore.sourceSnapshotSha256, e.playtest.sourceSha256);
  assert.equal(e.proposed.motion.godot.inspection.ref, operation('godot-entry').detail.id);
  assert.equal(e.proposed.motion.godot.inspection.sha256, operation('godot-entry').detail.sha256);
  assert.equal(entryBefore.modules.find((m: any) => m.path === 'main.gd').sha256, hash(e.godotSource));
  assert(!entryBefore.resources.some((r: any) => r.consumerStaticEntryReachable && r.target === helper.path));
  const edit = operation('godot-event-edit');
  assert.equal(edit.archive.arguments.oldText, e.godotSource); assert.equal(edit.archive.arguments.newText, e.godotWired);
  assert.equal(edit.archive.arguments.expectedSha256, hash(e.godotSource));
  await projectBytes({ path: 'main.gd', sha256: hash(e.godotWired) });
  const entryAfter = operation('godot-entry-after').result;
  assert.equal(entryAfter.sourceSnapshotSha256, e.nativeAfter.sourceSha256);
  assert(entryAfter.resources.some((r: any) => r.consumerStaticEntryReachable && r.target === helper.path && r.exists));
  assert(entryAfter.resources.some((r: any) => r.consumerStaticEntryReachable && r.target === e.prepared.manifestPath && r.exists));
  const resumeAudit = [];
  if (e.godotResume) {
    assert.equal(e.syntheticPlanStatusTransitions, true);
    const definition = (s: any) => digest([s.id, s.text, s.acceptance,
      s.editTarget?.path, s.editTarget?.symbol, s.editTarget?.contextPaths]);
    for (const intermediate of [e.pausedPlan, e.resumedPlan, e.repeatPendingPlan, e.finalPlan]) {
      assert.equal(intermediate.goalId, goal.id); assert.equal(intermediate.contractHash, goal.contractHash);
      assert.deepEqual(intermediate.steps.map(definition), e.admittedPlan.steps.map(definition));
    }
    assert.equal(e.pausedPlan.steps[0].status, 'pending');
    assert.equal(e.resumedPlan.steps[0].status, 'in_progress');
    assert.equal(e.repeatPendingPlan.steps[0].status, 'pending');
    assert.equal(e.finalPlan.steps[0].status, 'in_progress');
    const resumed = operation('godot-resume-plan');
    assert.deepEqual(resumed.archive.receivedArguments, { assemblyPlanKey: e.godotResume.assemblyPlanKey });
    assert.deepEqual(resumed.archive.arguments, { steps: e.resumedPlan.steps });
    assert.equal(e.godotResume.nativeEntry.runtimeConsumption, 'unknown');
    assert.equal(e.godotResume.nativeEntry.engineJobId, e.playtest.engineJobId);
    const resumeClaim = get('game-asset-handoff-focus', e.godotResume.assemblyPlanKey);
    assert.equal(resumeClaim.runId, resumed.detail.runId);
    assert.equal(resumeClaim.sourceVersion, e.playtest.sourceSha256);
    assert.equal(rows('game-asset-handoff-focus').filter(r => r.id === resumeClaim.id).length, 1);
    const resumeEvents = events.filter(v => v.kind === 'goal.asset_handoff_focus.selected' &&
      payload(v).key === resumeClaim.id);
    assert.equal(resumeEvents.length, 1);
    assert.equal(resumeEvents[0].name, '从同版原生输入恢复封存动画接线');
    const selected = payload(resumeEvents[0]);
    assert.equal(selected.assemblyPlan.resume, true); assert.equal(selected.assemblyPlan.engine, 'Godot');
    assert.equal(selected.grantsAcceptance, false);
    const modelChoice = operation('godot-model-select-step');
    assert.deepEqual(modelChoice.archive.receivedArguments ?? modelChoice.archive.arguments, modelChoice.archive.arguments);
    assert.deepEqual(modelChoice.archive.arguments.steps, e.finalPlan.steps);
    const nativeWires = e.upstreamBodies.map((w: any) => JSON.parse(w.body));
    const wiring = (b: any) => b.messages.filter((m: any) => m.role === 'system')
      .flatMap((m: any) => String(m.content).split('\n'))
      .map((line: string) => { try { return JSON.parse(line); } catch { return undefined; } })
      .find((v: any) => v?.protocol === 'LIGHTMAO_GAME_GODOT_MOTION_WIRING_V1');
    const resumeWire = nativeWires.find((b: any) => wiring(b)?.assemblyPlanKey === resumeClaim.id);
    assert(resumeWire); assert.equal(resumeWire.tool_choice.function.name, 'update_plan');
    assert.deepEqual(resumeWire.tools.map((t: any) => t.function.name), ['update_plan']);
    assert.deepEqual(wiring(resumeWire), e.godotResume);
    assert.equal(e.godotResume.stepId, step.id);
    assert.equal(e.godotResume.target.sha256, hash(e.godotSource));
    assert.equal(e.godotResume.helper.sha256, helper.sha256);
    assert.equal(e.godotResume.manifest.sha256, e.prepared.manifestSha256);
    assert(nativeWires.some((b: any) => {
      const w = wiring(b);
      return w?.stepStatus === 'pending' && w.sourceVersion === resumeClaim.sourceVersion && !w.assemblyPlanKey;
    }));
    const source = e.godotBoundarySource;
    assert.equal(source.sha256, digest(source.files)); assert.equal(source.sha256, e.playtest.sourceSha256);
    assert.deepEqual(source.files, get('engine-input', e.playtest.engineJobId).files);
    const task = get('subagent-task', e.taskId);
    assert.equal(e.godotDelivery.taskSha256, digest(task));
    assert.equal(e.godotDelivery.taskId, task.id); assert.equal(e.godotDelivery.goalId, goal.id);
    assert.equal(e.godotDelivery.contractHash, goal.contractHash);
    for (const handoff of e.godotDelivery.gameAssetHandoffs) {
      const delivered = e.godotDelivery.files.find((f: any) => f.path === handoff.path);
      assert.equal(delivered.afterSha256, handoff.sha256); assert.equal(delivered.mainRelation, 'matches_before');
      const child = task.changes.find((f: any) => f.path === handoff.path);
      assert(child); assert.equal(child.after, handoff.sha256);
    }
    const readStore = {
      db: agent,
      get(kind: string, id: string, owner: string) {
        const row = agent.prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
          .get(kind, owner, id) as { data: string } | undefined;
        return row && JSON.parse(row.data);
      },
    } as unknown as Store;
    const contextRunIds = new Set<string>([...e.runIds, task.runtimeAttempt?.id || task.id]);
    const inventory = gameMediaInventory({ store: readStore, ownerId: e.owner, projectId: e.projectId,
      sessionId: e.sessionId, goalId: goal.id, runIds: contextRunIds, referenceIds: [e.reference.id], source,
      jobs: rows('generation', api) as GenerationJob[] });
    const prepared = inventory.scopedGodotMotionByManifest(e.prepared.manifestPath, source);
    assert(prepared?.eventClock); assert.equal(prepared.helper.sha256, helper.sha256);
    const scope = { goalId: goal.id, contractHash: goal.contractHash, projectId: e.projectId, sessionId: e.sessionId };
    // Reproduce the before-claim read view without inserting records or
    // changing SQLite. Keep the authentic initial assembly claim throughout.
    const beforeClaim = { get<T>(kind: string, id: string, owner: string): T | undefined {
      return kind === 'game-asset-handoff-focus' && id === resumeClaim.id ? undefined : readStore.get<T>(kind, id, owner);
    } };
    const base: Parameters<typeof gameAssetGodotMotionWiring>[0] = {
      store: beforeClaim, owner: e.owner, goalId: goal.id, contractHash: goal.contractHash,
      source, scope, plan: e.pausedPlan, inventory, deliveries: [e.godotDelivery],
      tools: ['read_file', 'edit_file', 'update_plan'], canImport: () => false,
      readReference: () => undefined, readPrepared: inventory.scopedPreparedMotionByManifest,
      readGodotPrepared: inventory.scopedGodotMotionByManifest, readPlaytest: () => e.playtest,
      readGodotEntry: () => readCurrentGodotMotionEntry({ store: readStore, owner: e.owner, source,
        scope, runIds: contextRunIds }), canEdit: () => true,
    };
    const expected = new Map<string, [boolean, boolean]>([
      ['pending-current-native', [true, true]], ['unclaimed-repeat-is-stable', [true, true]],
      ['missing-current-entry', [true, false]], ['missing-native-input', [true, false]],
      ['stale-native-source', [true, false]], ['foreign-plan', [false, false]],
      ['changed-step-definition', [false, false]], ['no-edit-tool', [false, false]],
      ['no-plan-tool', [true, false]], ['unsupported-api-adapter', [false, false]],
      ['entry-lease', [false, false]], ['changed-helper', [false, false]],
      ['changed-native-frame', [false, false]], ['claimed-key-cannot-repeat', [true, false]],
    ]);
    assert.equal(e.godotBoundaries.length, expected.size);
    assert.equal(new Set(e.godotBoundaries.map((b: any) => b.boundary)).size, expected.size);
    for (const declared of e.godotBoundaries) {
      const input = { ...base };
      if (declared.boundary === 'missing-current-entry') input.readGodotEntry = () => undefined;
      if (declared.boundary === 'missing-native-input') input.readPlaytest = () => undefined;
      if (declared.boundary === 'stale-native-source')
        input.readPlaytest = () => ({ ...e.playtest, sourceSha256: hash('stale') });
      if (declared.boundary === 'foreign-plan') input.plan = { ...base.plan, goalId: 'foreign' };
      if (declared.boundary === 'changed-step-definition') input.plan = { ...base.plan,
        steps: base.plan.steps.map((s, i) => i === 0 ? { ...s, acceptance: 'changed' } : s) };
      if (declared.boundary === 'no-edit-tool') input.tools = ['read_file', 'update_plan'];
      if (declared.boundary === 'no-plan-tool') input.tools = ['read_file', 'edit_file'];
      if (declared.boundary === 'unsupported-api-adapter')
        input.readGodotPrepared = () => ({ ...prepared, eventClock: false });
      if (declared.boundary === 'entry-lease') input.canEdit = () => false;
      if (declared.boundary === 'claimed-key-cannot-repeat') input.store = readStore;
      if (declared.source) {
        assert.equal(declared.source.sha256, digest(declared.source.files));
        const changed = declared.source.files.filter((f: any) =>
          source.files.find((s: any) => s.path === f.path)?.sha256 !== f.sha256);
        assert.equal(changed.length, 1);
        const original = await projectBytes(source.files.find((f: any) => f.path === changed[0].path));
        assert.equal(changed[0].sha256, hash(Buffer.concat([original, Buffer.from('changed')])));
        assert.equal(changed[0].bytes, original.length + 7);
        assert(declared.boundary === 'changed-helper' ? changed[0].path === prepared.helper.path :
          changed[0].sha256 !== prepared.firstVisibleFrame.sha256 && changed[0].path.endsWith('.png'));
        input.source = declared.source;
      }
      const actual = gameAssetGodotMotionWiring(input);
      assert.deepEqual([!!actual?.work, !!actual?.resume], expected.get(declared.boundary));
      assert.deepEqual([declared.work, declared.resume], expected.get(declared.boundary));
      if (actual?.resume) assert.equal(actual.resume.key, resumeClaim.id);
      resumeAudit.push({ boundary: declared.boundary, work: !!actual?.work, resume: !!actual?.resume });
    }
  }
  const binary = await detectFfmpeg(); assert(binary);
  const nativeResults = [];
  for (const declared of [e.playtest, e.nativeAfter]) {
    const { ownerId, ...job } = get('playtest', declared.id);
    assert.equal(ownerId, e.owner); assert.deepEqual(job, declared); assert.equal(job.status, 'passed');
    assert.equal(job.rendering, 'native-window'); assert.equal(job.resourceLoads, undefined);
    assert.equal(job.inputActions, 1); assert.equal(job.nativeMedia.status, 'available');
    assert(job.assertions.length && job.assertions.every((a: any) => a.passed));
    const engine = get('engine-job', job.engineJobId), input = get('engine-input', job.engineJobId);
    assert.equal(engine.action, 'playtest'); assert.equal(engine.status, 'completed');
    assert.equal(engine.requestId, 'playtest:' + job.id); assert.equal(engine.runId, job.runId);
    assert.equal(input.sha256, digest(input.files)); assert.equal(input.sha256, job.sourceSha256);
    assert.equal(engine.snapshot.sha256, input.sha256); assert.equal(engine.snapshot.fileCount, input.files.length);
    assert.equal(input.totalBytes, input.files.reduce((n: number, f: any) => n + f.bytes, 0));
    assert(engine.phases.every((p: any) => p.code === 0 && p.errorCount === 0 && p.signal === null));
    assert.equal(input.files.find((f: any) => f.path === 'main.gd').sha256,
      hash(job.id === e.playtest.id ? e.godotSource : e.godotWired));
    const folder = join(root, 'agent/engine-jobs', hash(e.owner), engine.id);
    const originalPath = join(folder, 'movie/original.avi'), original = await readFile(originalPath);
    const receipt = JSON.parse((await readFile(join(folder, 'movie/receipt.json'))).toString());
    assert.equal(receipt.container.sha256, hash(original)); assert.equal(receipt.sourceSha256, input.sha256);
    assert.equal(receipt.driverSha256, get('engine-driver', engine.id).sha256);
    const commands = rows('godot-playtest-input').filter((v: any) => v.jobId === engine.id);
    assert.equal(receipt.commandsSha256, digest(commands)); assert.equal(commands.at(-1).quit, true);
    const observations = rows('godot-playtest-observation').filter((v: any) => v.jobId === engine.id);
    assert.equal(observations[0].state.counter, 0); assert.equal(observations.at(-1).state.counter, 1);
    for (const artifact of engine.artifacts) {
      const bytes = await readFile(join(folder, 'artifacts', artifact.sha256));
      assert.equal(hash(bytes), artifact.sha256); assert.equal(bytes.length, artifact.bytes);
    }
    assert.equal(receipt.clock, 'fixed-engine-time'); assert.equal(receipt.acceptance, false);
    const decoded: SpawnSyncReturns<Buffer> = spawnSync(binary.path, ['-v', 'error', '-xerror', '-i', originalPath,
      '-map', '0:v:0', '-an', '-vf', 'format=rgb24,crop=64:64:128:88',
      '-vsync', '0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { maxBuffer: 4 * 1024 * 1024 });
    assert.equal(decoded.status, 0, decoded.stderr?.toString());
    const rgb = decoded.stdout, stride = 64 * 64 * 3, counts = [];
    assert.equal(rgb.length, receipt.video.frameCount * stride);
    for (let f = 0; f < receipt.video.frameCount; f++) {
      let count = 0;
      for (let p = f * stride; p < (f + 1) * stride; p += 3)
        if (rgb[p] > 140 && rgb[p + 1] < 100 && rgb[p + 2] < 100) count++;
      counts.push(count);
    }
    if (job.id === e.playtest.id) assert(counts.every(n => n === 0));
    else {
      assert.deepEqual(original, await readFile(e.nativePixels.moviePath));
      assert.equal(hash(original), e.nativePixels.movieSha256);
      assert.deepEqual(counts, e.nativePixels.counts); assert.equal(hash(rgb), e.nativePixels.rgbSha256);
      assert.equal(counts[0], 0); assert.equal(counts.at(-1), 0);
      assert(Math.abs(counts.filter(n => n > 80).length - 54) <= 2);
      assert.equal(observations.at(-1).state.visible, false);
      assert.equal(observations.at(-1).state.selected, -1);
    }
    nativeResults.push({ id: job.id, engineJobId: engine.id, sourceSha256: input.sha256,
      movieSha256: hash(original), frames: receipt.video.frameCount, inputActions: job.inputActions,
      redVisibleFrames: counts.filter(n => n > 80).length });
  }
  result = { protocol: 'lightmao-godot-motion-assembly-audit-v1', evidenceSha256: hash(evidenceBytes),
    auditorSha256: hash(await readFile(resolve('scripts/audit-godot-motion-assembly.mts'))),
    sourceFiles: e.sourceFiles, traceEvents: events.length, archives: details.length,
    mainRequests: requests.length, nativeDecisionRequests: e.decisionBodies.length,
    planStep: step.id, helperSha256: helper.sha256, nativeResults, resumeAudit,
    syntheticPlanStatusTransitions: !!e.syntheticPlanStatusTransitions,
    syntheticBackendCandidates: true, scriptedAgentReplies: true, paidCalls: 0,
    fullGoalComplete: false, grantsAcceptance: false };
} finally {
  agent.exec('ROLLBACK'); api.exec('ROLLBACK'); agent.close(); api.close();
}
assert.deepEqual(await Promise.all(dbPaths.map(async p => hash(await readFile(p)))), databaseBefore);
await writeFile(resolve(values.output), JSON.stringify(result!, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), sha256: hash(JSON.stringify(result!, null, 2) + '\n'), ...result! }));
