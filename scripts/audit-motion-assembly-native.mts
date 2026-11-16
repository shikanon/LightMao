import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));

/** Reopen original databases read-only, authenticate native traces and bytes,
 * never run a candidate, migrate Store, repair evidence or submit a request. */
export async function auditAutomaticMotionPlan(path: string) {
  path = resolve(path);
  const evidenceBytes = await readFile(path), e = JSON.parse(evidenceBytes.toString());
  assert.equal(e.protocol, 'lightmao-native-automatic-motion-plan-v1');
  assert.deepEqual(e.errors, []); assert.equal(e.syntheticBackendCandidates, true);
  assert.equal(e.seededMotionPlan, false); assert.equal(e.paidCalls, 0);
  assert.equal(e.fullGoalComplete, false); assert.equal(e.grantsAcceptance, false);
  const mixedBatch = e.boundary === 'mixed-batch';
  assert(['three', 'web', 'wrong-key', 'reference-change', 'entry-lease', 'mixed-batch'].includes(e.boundary));
  assert.equal(e.engine, e.boundary === 'web' || mixedBatch ? 'Web' : 'Three.js');
  if (mixedBatch && e.sourceFiles) {
    assert.deepEqual(e.exitSourceFiles, e.sourceFiles);
    for (const file of e.sourceFiles)
      assert.equal(hash(await readFile(resolve(file.path))), file.sha256);
  }
  const runtime = e.runtime.mode === 'frozen-release'
    ? await authenticateReferenceRuntime(e.runtime.root, e.runtime.sha256) : undefined;
  if (runtime) {
    assert.equal(e.exitAuthentication.sha256, runtime.sha256);
    assert.equal(e.runtime.fileCount, runtime.fileCount);
  }
  const root = dirname(path), agentPath = join(root, 'agent/local.sqlite'), apiPath = join(root, 'api/server.sqlite');
  const before = await Promise.all([agentPath, apiPath].map(async p => hash(await readFile(p))));
  const agent = new DatabaseSync(agentPath, { readOnly: true }), api = new DatabaseSync(apiPath, { readOnly: true });
  agent.exec('BEGIN'); api.exec('BEGIN');
  const rows = (kind: string, db = agent) => (db.prepare(
    'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
  ).all(kind, e.owner) as { data: string }[]).map(r => JSON.parse(r.data));
  const get = (kind: string, id: string, db = agent) => {
    const r = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, e.owner) as { data: string } | undefined;
    assert(r, kind + ':' + id); return JSON.parse(r.data);
  };
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef);
    assert.equal(hash(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
    return JSON.parse(p.text);
  };
  const operation = (id: string) => {
    const d = rows('tool-detail').find(d => d.toolCallId === id); assert(d, id);
    const p = get('tool-payload', d.id);
    assert.equal(hash(p.text), d.sha256);
    const archive = JSON.parse(p.text); assert.equal(archive.isError, d.isError);
    return { detail: d, archive, result: archive.isError ? undefined : JSON.parse(archive.result.content[0].text) };
  };
  const projectBytes = async (file: { path: string; sha256: string; bytes?: number }) => {
    assert(!file.path.includes('..') && !file.path.startsWith('/'));
    const bytes = await readFile(join(e.projectRoot, file.path));
    assert.equal(hash(bytes), file.sha256); if (file.bytes !== undefined) assert.equal(bytes.length, file.bytes);
    return bytes;
  };
  let summary: any;
  try {
    const events = rows('trace-event'), heads = rows('trace-head'); let archives = 0, payloads = 0;
    for (const head of heads) {
      let previous = '';
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      for (const [i, event] of chain.entries()) {
        const { hash: seal, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(digest(body), seal); previous = seal;
        if (event.payloadRef) { payload(event); payloads++; }
        if (event.kind === 'tool.finished' && event.toolDetailRef) {
          const d = get('tool-detail', event.toolDetailRef), p = get('tool-payload', d.id);
          assert.equal(hash(p.text), d.sha256); assert.equal(d.name, event.name);
          assert.equal(d.id, hash(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
          assert.equal(JSON.parse(p.text).isError, d.isError); archives++;
        }
      }
      assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
    }
    for (const [key, kind] of [['traces', 'trace-event'], ['traceHeads', 'trace-head'],
      ['tracePayloads', 'trace-payload'], ['details', 'tool-detail'], ['toolPayloads', 'tool-payload']] as const)
      for (const record of e[key]) assert.deepEqual(record, get(kind, record.id));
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
      const http = events.filter(v => v.kind === 'model.http_request' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(http.length, 1);
      assert.equal(payload(http[0]).requestBody.sha256, gateway.sha256);
      assert.equal(payload(http[0]).requestBody.bytes, gateway.bytes);
    }
    assert.equal(e.runIds.length, 5);
    for (const id of e.runIds) {
      const run = get('run', id);
      assert.equal(run.goalId, e.goal.id); assert.equal(run.status, 'completed');
      assert(run.referenceIds.includes(e.reference.id));
    }
    const task = get('subagent-task', e.taskId);
    assert.equal(task.status, 'reported'); assert.equal(task.changes.length, mixedBatch ? 1 : 2);
    assert.equal(task.goalBinding.goalId, e.goal.id); assert.equal(task.goalBinding.contractHash, e.goal.contractHash);
    const branchRoot = join(root, 'agent/collaboration', e.owner, task.id, 'project');
    const baseline = await snapshotEngineProject(task.baselineRoot, false, false);
    const branch = await snapshotEngineProject(branchRoot, false, false);
    assert.equal(baseline.sha256, task.baseSha256); assert.equal(branch.sha256, task.branchSha256);
    const media: any[] = [];
    for (const change of task.changes) {
      const bytes = await readFile(join(branchRoot, change.path)); assert.equal(hash(bytes), change.after);
      await assert.rejects(readFile(join(e.projectRoot, change.path)), { code: 'ENOENT' });
      const manifest = JSON.parse(bytes.toString());
      assert.equal(manifest.assets.length, mixedBatch ? 2 : 1);
      for (const m of manifest.assets) {
        const job = get('generation', m.backend.jobId, api);
        assert.equal(job.sessionId, task.id); assert.equal(job.projectId, e.projectId); assert.equal(job.status, 'completed');
        assert.equal(get('subagent-execution-attempt', job.requestId.split(':')[0]).taskId, task.id);
        assert.equal(job.sourceReferenceAssetId, m.source.referenceAssetId);
        assert.equal(job.sourceReferenceSha256, m.source.referenceSha256);
        const asset = get('asset', m.backend.assetId, api);
        assert.equal(asset.sha256, m.backend.sha256);
        assert.deepEqual(asset.object, { driver: 'local', key: e.owner + '/' + asset.id });
        const object = await readFile(join(root, 'api/objects', asset.object.key));
        assert.equal(hash(object), asset.sha256); assert.equal(object.length, asset.size);
        media.push({ m, job, asset });
      }
    }
    const image = media.find(v => v.job.kind === 'image'), video = media.find(v => v.job.kind === 'video');
    assert(image && video); assert.equal(video.job.sourceReferenceAssetId, image.asset.id);
    assert.equal(video.job.sourceReferenceSha256, image.asset.sha256);
    assert.deepEqual(image.m.placement.drawRect, [6, 6, 8, 18]);
    const originalExport = operation('native-reference');
    assert.equal(originalExport.detail.name, 'export_reference_frame'); assert.deepEqual(originalExport.result, e.exported);
    assert.equal(e.exported.manifest.resolution, 'native'); assert.equal(e.exported.manifest.sourceSha256, e.reference.sha256);
    const { ownerId: referenceOwner, ...reference } = get('reference-media', e.reference.id);
    assert.equal(referenceOwner, e.owner); assert.deepEqual(reference, e.reference);
    const originalVideo = await readFile(join(root, 'agent/reference-media', hash(e.owner), reference.id, 'original'));
    assert.equal(hash(originalVideo), reference.sha256); assert.equal(originalVideo.length, reference.bytes);
    const exportedAsset = get('asset', e.exported.asset.id, api);
    const exportedBytes = await readFile(join(root, 'api/objects', exportedAsset.object.key));
    assert.equal(hash(exportedBytes), e.exported.asset.sha256); assert.equal(exportedBytes.length, e.exported.asset.size);
    assert.equal(image.job.sourceReferenceSha256, e.exported.asset.sha256);
    const exportIntent = get('reference-frame-export-intent', e.exported.asset.id);
    assert.deepEqual(exportIntent.manifest, e.exported.manifest);
    assert.equal(exportIntent.status, 'completed'); assert.equal(exportIntent.projectId, e.projectId);
    assert.equal(exportIntent.sessionId, e.sessionId);
    const grant = get('reference-derived-asset-grant', e.exported.asset.id);
    assert.deepEqual(grant.manifest, e.exported.manifest);
    if (e.boundary === 'reference-change') assert.equal(grant.manifestSha256, '0'.repeat(64));
    else assert.equal(grant.manifestSha256, digest(grant.manifest));
    const pixels = operation('child-pixels'), pair = operation('child-pair'), review = operation('child-review');
    assert.equal(pixels.result.source.sha256, image.asset.sha256);
    assert.equal(pixels.result.qa.visibilityPassed, true); assert.equal(pair.result.id, e.reviewId);
    assert.equal(review.result.status, 'completed'); assert.deepEqual(review.result.inputManifest, pair.result.inputManifest);
    const nativeReview = get('perception-job', e.reviewId, api);
    assert.equal(nativeReview.status, 'completed'); assert.equal(nativeReview.sourceVersion, image.asset.sha256);
    assert.equal(nativeReview.referenceVersion, e.exported.asset.sha256);
    const perceptionRequest = get('perception-request', e.reviewId, api);
    const { sha256: requestSeal, ...requestRecord } = perceptionRequest;
    assert.equal(digest(requestRecord), requestSeal);
    assert.equal(e.perceptionBodies.length, 1);
    const wire = e.perceptionBodies[0]; assert.equal(hash(wire.body), wire.sha256);
    assert.equal(perceptionRequest.requestBodySha256, wire.sha256);
    const images = JSON.parse(wire.body).messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : [])
      .filter((p: any) => p.type === 'image_url').map((p: any) => Buffer.from(p.image_url.url.split(',')[1], 'base64'));
    assert.deepEqual(images.map((bytes: Buffer) => hash(bytes)), nativeReview.inputManifest.map((v: any) => v.sha256));
    for (const id of ['import-anchor', 'import-video']) {
      const imported = operation(id); assert.equal(imported.detail.isError, false);
      await projectBytes(imported.result);
    }
    if (mixedBatch) {
      const handoff = operation('child-anchor'), anchor = operation('import-anchor'), imported = operation('import-video');
      assert.equal(handoff.detail.name, 'write_game_asset_handoff');
      assert.equal(handoff.archive.arguments.entries.length, 2);
      assert.equal(handoff.result.assets, 2);
      assert.equal(handoff.result.path, task.changes[0].path);
      assert.equal(handoff.result.sha256, task.changes[0].after);
      assert.deepEqual(anchor.archive.receivedArguments, { assetId: image.asset.id });
      assert.deepEqual(imported.archive.receivedArguments, {});
      assert.equal(anchor.archive.arguments.jobId, image.job.id);
      assert.equal(imported.archive.arguments.jobId, video.job.id);
      const continuation = events.filter(v => v.kind === 'goal.asset_handoff_focus.selected')
        .map(v => ({ event: v, focus: payload(v) })).filter(v => v.focus.batchContinuation);
      assert.equal(continuation.length, 1);
      const { event, focus } = continuation[0];
      assert.equal(focus.mode, 'import'); assert.equal(focus.manifestSha256, handoff.result.sha256);
      assert.equal(focus.batchContinuation.presentCandidateCount, 1);
      assert.deepEqual(focus.batchContinuation.landed, [{
        jobId: image.job.id, assetId: image.asset.id, sha256: image.asset.sha256,
        path: anchor.result.path, importRef: anchor.detail.id,
      }]);
      assert.equal(focus.candidates.length, 1); assert.equal(focus.candidates[0].jobId, video.job.id);
      const nextRequest = requests.find(v => v.traceId === event.traceId && v.sequence > event.sequence);
      assert(nextRequest);
      const actual = payload(nextRequest);
      assert.equal(actual.tool_choice.function.name, 'import_generated_asset');
      assert.deepEqual(actual.tools[0].function.parameters, {
        type: 'object', properties: {}, additionalProperties: false,
      });
      assert(JSON.stringify(actual.messages).includes('batchContinuation'));
      const currentGoal = get('agent-goal', e.goal.id);
      const initialKey = digest(['game-asset-handoff-focus', currentGoal.id, currentGoal.contractHash,
        task.id, handoff.result.sha256, 'LIGHTMAO_GAME_ASSET_HANDOFF_FOCUS_V4', 'host-bound-video-import-v1']);
      assert.equal(focus.key, digest([initialKey, 'mixed-generation-batch-import-v1',
        [[image.job.id, image.asset.id, image.asset.sha256]]]));
      assert.equal(get('game-asset-handoff-focus', focus.key).runId, event.traceId);
    }
    const preparation = operation('native-extraction'); assert.deepEqual(preparation.result, e.prepared);
    assert.equal(e.prepared.sourceSha256, video.asset.sha256); assert.equal(e.prepared.technicalPassed, true);
    for (const file of e.prepared.committedFiles) await projectBytes(file);
    const { ownerId: playtestOwner, ...playtest } = get('playtest', e.playtest.id);
    assert.equal(playtestOwner, e.owner); assert.deepEqual(playtest, e.playtest);
    assert.equal(playtest.status, 'passed'); assert.equal(playtest.rendering, 'browser-window');
    assert.equal(playtest.inputActions, 1); assert.equal(playtest.completionReason, 'stop-when');
    assert(playtest.assertions.every((v: any) => v.passed)); assert.equal(playtest.lastObservedState.counter, 1);
    const playRoot = join(root, 'agent/playtests', e.owner, playtest.id);
    const screenshot = await readFile(join(playRoot, 'screenshot.png'));
    assert.equal(hash(screenshot), playtest.screenshotSha256);
    const inputTrace = await readFile(join(playRoot, 'trace.json')), trace = JSON.parse(inputTrace.toString());
    assert(trace.some((v: any) => v.executed === 'PRESS_KEY' && v.after.gameState.counter === 1));
    const loads = playtest.resourceLoads;
    assert.equal(loads.sourceSha256, playtest.sourceSha256); assert.equal(loads.coverage, 'observed');
    assert.equal(loads.pendingRequests, 0); assert.equal(loads.omittedRequests, 0);
    assert(!loads.entries.some((v: any) => v.path === e.prepared.manifestPath || /atlas-\d+\.png$/u.test(v.path)));
    for (const file of loads.entries) { assert.equal(file.httpStatus, 200); await projectBytes(file); }
    const source = await snapshotEngineProject(e.projectRoot, false, false);
    const goal = get('agent-goal', e.goal.id), plan = get('agent-plan', e.sessionId);
    assert.equal(goal.objective, e.originalPlan.objective); assert.equal(goal.contractHash, e.goal.contractHash);
    assert.notEqual(goal.status, 'completed'); assert.deepEqual(goal.acceptanceAnchors, e.originalPlan.acceptanceAnchors);
    const selected = events.filter(v => v.kind === 'goal.asset_handoff_focus.selected' &&
      v.traceId === e.runIds.at(-1)).map(v => ({ event: v, focus: payload(v) }))
      .filter(v => v.focus.mode === 'assembly-plan' && v.focus.assemblyPlan.motion);
    const claims = rows('game-asset-motion-plan');
    const success = ['three', 'web', 'mixed-batch'].includes(e.boundary), admissible = success || e.boundary === 'wrong-key';
    assert.equal(selected.length, admissible ? 1 : 0); assert.equal(claims.length, admissible ? 1 : 0);
    const planBodies = e.upstreamBodies.filter((v: any) => v.phase === 'plan').map((v: any) => JSON.parse(v.body));
    if (admissible) {
      const { event, focus } = selected[0], step = focus.assemblyPlan.steps[0], claim = claims[0];
      assert.equal(focus.key, e.proposed.key); assert.deepEqual(focus.assemblyPlan.steps, e.proposed.steps);
      assert.equal(claim.id, step.id); assert.equal(claim.runId, e.runIds.at(-1)); assert.equal(claim.taskId, e.taskId);
      assert.equal(claim.goalId, goal.id); assert.equal(claim.contractHash, goal.contractHash);
      assert.equal(claim.stepDefinition, digest([step.id, step.text, step.acceptance,
        step.editTarget.path, step.editTarget.symbol, step.editTarget.contextPaths]));
      const nextRequest = requests.find(v => v.traceId === event.traceId && v.sequence > event.sequence);
      assert(nextRequest); assert.equal(payload(nextRequest).tool_choice.function.name, 'update_plan');
      assert.equal(focus.sourceVersion, playtest.sourceSha256);
      assert.equal(focus.assemblyPlan.motion.referenceAnchor.referenceAssetId, e.exported.asset.id);
      assert.deepEqual(focus.assemblyPlan.motion.referenceAnchor.placement.drawRect, [6, 6, 8, 18]);
      assert.deepEqual(focus.assemblyPlan.motion.fullFrameDrawRect, [0, 0, 32, 32]);
      assert.equal(e.proposed.engine, e.engine); assert.equal(e.proposed.grantsAcceptance, false);
      assert(!e.proposed.instruction.includes(e.engine === 'Three.js' ? 'canvas-runtime' : 'three-runtime'));
      const update = operation('automatic-plan');
      assert.equal(update.detail.isError, !success);
      if (success) {
        assert.deepEqual(update.archive.receivedArguments, { assemblyPlanKey: focus.key });
        assert.deepEqual(update.archive.arguments, { steps: focus.assemblyPlan.steps });
        assert.deepEqual(plan, e.admittedPlan); assert.deepEqual(plan.steps, focus.assemblyPlan.steps);
        assert.equal(plan.revision, e.originalPlan.revision + 1);
        const installed = operation('automatic-install'); assert.deepEqual(installed.result, e.installed);
        assert.equal(installed.archive.arguments.mode, e.engine === 'Three.js' ? 'three-runtime' : 'canvas-runtime');
        assert.equal(installed.result.manifestSha256, e.prepared.manifestSha256);
        await projectBytes(installed.result);
        assert(JSON.stringify(planBodies[2].messages).includes(installed.result.sha256));
        assert.equal(planBodies.length, 3);
      } else {
        assert.deepEqual(plan, e.originalPlan); assert.equal(planBodies.length, 2);
        assert(JSON.stringify(planBodies[1].messages).includes('[工具失败]'));
        assert.equal(e.installed, undefined);
      }
    } else {
      assert.deepEqual(plan, e.originalPlan); assert.equal(planBodies.length, 1);
      assert.equal(e.installed, undefined);
      if (e.boundary === 'entry-lease') assert(rows('shared-lease').some(v =>
        v.holder === 'independent-writer' && v.path === 'src/game.js' && !v.releasedAt));
    }
    assert.equal(rows('playtest').length, 1);
    assert.equal(await readFile(join(e.projectRoot, 'src/game.js'), 'utf8'),
      await readFile(join(task.baselineRoot, 'src/game.js'), 'utf8'));
    summary = { boundary: e.boundary, evidencePath: path, evidenceSha256: hash(evidenceBytes), runtime,
      events: events.length, payloads, archives, requests: requests.length,
      originalDatabasesUnchanged: true, traceChainsAuthenticated: true, actualHttpBodiesAuthenticated: true,
      inputTraceSha256: hash(inputTrace), screenshotSha256: playtest.screenshotSha256,
      automaticPlanAdmitted: success, proposedPlanRejected: e.boundary === 'wrong-key',
      moduleInstalled: success, seededMotionPlan: false, paidCalls: 0, fullGoalComplete: false, grantsAcceptance: false,
      ...(mixedBatch ? { mixedBatchContinuationAuthenticated: true, sourceFiles: e.sourceFiles } : {}),
      finalSourceSha256: source.sha256 };
    agent.exec('COMMIT'); api.exec('COMMIT');
  } catch (error) { agent.exec('ROLLBACK'); api.exec('ROLLBACK'); throw error; }
  finally { agent.close(); api.close(); }
  assert.deepEqual(await Promise.all([agentPath, apiPath].map(async p => hash(await readFile(p)))), before);
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: {
    evidence: { type: 'string', multiple: true }, output: { type: 'string' },
  } });
  assert(values.output && values.evidence?.length);
  const cases = [];
  for (const path of values.evidence) cases.push(await auditAutomaticMotionPlan(path));
  const report = { protocol: 'lightmao-automatic-motion-plan-native-audit-v1', cases,
    readOnlyOriginalDatabasesAuthenticated: true, paidCalls: 0, fullGoalComplete: false, grantsAcceptance: false };
  await writeFile(resolve(values.output), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ output: resolve(values.output), cases: cases.length,
    events: cases.reduce((n, c) => n + c.events, 0), archives: cases.reduce((n, c) => n + c.archives, 0) }));
}
