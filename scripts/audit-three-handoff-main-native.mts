import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';

// Original native evidence only. Never construct Store, migrate databases,
// execute the candidate, resume a model, or change evaluated project files.
const { values } = parseArgs({ options: {
  evidence: { type: 'string', multiple: true }, output: { type: 'string' },
} });
assert(values.output && values.evidence?.length);
const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const cases: any[] = [];
for (const path of values.evidence) {
  const bytes = await readFile(resolve(path)), e = JSON.parse(bytes.toString());
  assert.equal(e.protocol, 'lightmao-native-three-handoff-main-fixture-v1');
  assert.deepEqual(e.errors, []);
  assert.equal(e.fullGoalComplete, false); assert.equal(e.grantsAcceptance, false);
  assert.equal(e.paidCalls, 0);
  assert.equal(e.syntheticBackendCandidate, true);
  assert.equal(e.scopedAssemblyAuthorizationFixture, true);
  assert.equal(e.automaticAssemblyAdmissionVerified, false);
  const runtime = e.runtime.mode === 'frozen-release'
    ? await authenticateReferenceRuntime(e.runtime.root, e.runtime.sha256) : undefined;
  if (runtime) {
    assert.equal(runtime.fileCount, e.runtime.fileCount);
    assert.equal(e.exitAuthentication.sha256, runtime.sha256);
  }
  const dbPath = join(dirname(resolve(path)), 'agent/local.sqlite'), dbBefore = hash(await readFile(dbPath));
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('BEGIN');
  const rows = (kind: string) => (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
    .all(kind, e.owner) as { data: string }[]).map(row => JSON.parse(row.data));
  const get = (kind: string, id: string) => {
    const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, e.owner) as { data: string } | undefined;
    assert(row, kind + ':' + id); return JSON.parse(row.data);
  };
  const payload = (event: any) => {
    const raw = get('trace-payload', event.payloadRef);
    assert.equal(hash(raw.text), raw.sha256);
    assert.equal(event.payloadSha256, raw.sha256);
    return JSON.parse(raw.text);
  };
  try {
    let archives = 0, payloadCount = 0;
    const events = rows('trace-event'), heads = rows('trace-head');
    for (const head of heads) {
      let previous = '';
      const chain = events.filter(event => event.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      for (const [i, event] of chain.entries()) {
        const { hash: seal, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(hash(JSON.stringify(body)), seal); previous = seal;
        if (event.payloadRef) { payload(event); payloadCount++; }
        if (event.kind === 'tool.finished' && event.toolDetailRef) {
          const detail = get('tool-detail', event.toolDetailRef), raw = get('tool-payload', detail.id);
          assert.equal(hash(raw.text), detail.sha256);
          assert.equal(detail.id, hash(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
          assert.equal(detail.name, event.name);
          assert.equal(JSON.parse(raw.text).isError, detail.isError);
          archives++;
        }
      }
      assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
    }
    for (const [key, kind] of [['traces', 'trace-event'], ['traceHeads', 'trace-head'],
      ['tracePayloads', 'trace-payload'], ['details', 'tool-detail'], ['toolPayloads', 'tool-payload']] as const)
      for (const record of e[key]) assert.deepEqual(record, get(kind, record.id));
    const requests = events.filter(event => event.kind === 'model.request');
    assert.equal(requests.length, e.upstreamBodies.length);
    assert.equal(requests.length, e.gatewayBodies.length);
    for (const [index, event] of requests.entries()) {
      const upstream = e.upstreamBodies[index], gateway = e.gatewayBodies[index];
      for (const wire of [upstream, gateway]) {
        assert.equal(hash(wire.body), wire.sha256);
        assert.equal(Buffer.byteLength(wire.body), wire.bytes);
      }
      const actual = JSON.parse(upstream.body), received = JSON.parse(gateway.body), declared = payload(event);
      for (const key of ['messages', 'tools', 'tool_choice', 'max_tokens', 'parallel_tool_calls']) {
        assert.deepEqual(actual[key], received[key]); assert.deepEqual(received[key], declared[key]);
      }
      const http = events.filter(item => item.kind === 'model.http_request' &&
        item.traceId === event.traceId && item.spanId === event.spanId);
      assert.equal(http.length, 1);
      assert.equal(payload(http[0]).requestBody.sha256, gateway.sha256);
      assert.equal(payload(http[0]).requestBody.bytes, gateway.bytes);
    }
    const task = get('subagent-task', e.taskId);
    assert.equal(task.status, 'reported');
    assert.deepEqual(task.changes, e.originalTask.changes);
    const baseline = await snapshotEngineProject(task.baselineRoot, false, false);
    assert.equal(baseline.sha256, task.baseSha256);
    const branchRoot = join(dirname(resolve(path)), 'agent/collaboration', e.owner, task.id, 'project');
    const branch = await snapshotEngineProject(branchRoot, false, false);
    assert.equal(branch.sha256, task.branchSha256);
    const originalSource = await readFile(join(task.baselineRoot, 'src/game.js'), 'utf8');
    assert.equal(await readFile(join(e.projectRoot, 'src/game.js'), 'utf8'),
      e.boundary === 'main-change' ? '// concurrent Main source\n' : originalSource);
    const sealed = task.changes[0];
    const privateManifest = await readFile(join(branchRoot, sealed.path));
    assert.equal(hash(privateManifest), sealed.after);
    assert.equal(task.goalBinding.goalId, e.goal.id);
    const media = JSON.parse(privateManifest.toString()).assets[0];
    const backendPath = join(dirname(resolve(path)), 'api/server.sqlite');
    const backendBefore = hash(await readFile(backendPath));
    const backend = new DatabaseSync(backendPath, { readOnly: true });
    backend.exec('BEGIN');
    try {
      const backendRecord = (kind: string, id: string) => {
        const row = backend.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
          .get(kind, id, e.owner) as { data: string } | undefined;
        assert(row); return JSON.parse(row.data);
      };
      const job = backendRecord('generation', media.backend.jobId);
      const asset = backendRecord('asset', media.backend.assetId);
      assert.equal(job.ownerId, e.owner); assert.equal(job.projectId, e.projectId);
      assert.equal(job.sessionId, task.id); assert.equal(job.kind, 'video'); assert.equal(job.status, 'completed');
      assert.equal(get('subagent-execution-attempt', job.requestId.split(':')[0]).taskId, task.id);
      assert.equal(job.asset.sha256, media.backend.sha256);
      assert.equal(job.sourceReferenceAssetId, media.source.referenceAssetId);
      assert.equal(job.sourceReferenceSha256, media.source.referenceSha256);
      assert.equal(asset.sha256, media.backend.sha256); assert.equal(asset.mime, 'video/mp4');
      assert.deepEqual(asset.object, { driver: 'local', key: e.owner + '/' + asset.id });
      const video = await readFile(join(dirname(resolve(path)), 'api/objects', asset.object.key));
      assert.equal(hash(video), asset.sha256); assert.equal(video.length, asset.size);
      backend.exec('COMMIT');
    } catch (error) { backend.exec('ROLLBACK'); throw error; }
    finally { backend.close(); }
    assert.equal(hash(await readFile(backendPath)), backendBefore);
    const imported = e.details.find((detail: any) => detail.toolCallId === 'native-main-import');
    const extraction = e.details.find((detail: any) => detail.toolCallId === 'native-main-extraction');
    assert(imported && extraction && !imported.isError && !extraction.isError);
    const importValue = JSON.parse(JSON.parse(get('tool-payload', imported.id).text).result.content[0].text);
    const extractionArchive = JSON.parse(get('tool-payload', extraction.id).text);
    assert.deepEqual(JSON.parse(extractionArchive.result.content[0].text), e.prepared);
    assert.equal(importValue.sha256, media.backend.sha256);
    assert.equal(importValue.jobId, media.backend.jobId);
    assert.equal(hash(await readFile(join(e.projectRoot, importValue.path))), importValue.sha256);
    assert.equal(e.prepared.sourceSha256, media.backend.sha256);
    for (const file of e.prepared.committedFiles) {
      const currentBytes = await readFile(join(e.projectRoot, file.path));
      if (e.boundary === 'manifest-change' && file.path === e.prepared.manifestPath) {
        assert.notEqual(hash(currentBytes), file.sha256);
        assert.equal(hash(currentBytes.subarray(0, currentBytes.length - 1)), file.sha256);
      } else if (e.boundary === 'atlas-change' && /\/atlas-\d{3}\.png$/u.test(file.path)) {
        assert.equal(currentBytes.toString(), 'concurrent atlas bytes');
        assert.notEqual(hash(currentBytes), file.sha256);
      } else assert.equal(hash(currentBytes), file.sha256);
    }
    const focusEvents = events.filter(event => event.traceId === e.mainRunId &&
      event.kind === 'goal.asset_handoff_focus.selected').map(payload);
    const focused = focusEvents.filter(event => event.mode === 'motion-runtime');
    assert.equal(focused.length, 1);
    const focus = focused[0], operation = e.details.find((detail: any) => detail.toolCallId === 'native-main-install');
    assert(operation);
    assert.equal(focus.runtime.args.mode, 'three-runtime');
    assert.equal(focus.runtime.args.sourcePath, e.prepared.manifestPath);
    assert.equal(focus.runtime.args.expectedSourceSha256, e.prepared.manifestSha256);
    assert.equal(focus.manifestSha256, sealed.after);
    const claim = get('game-asset-handoff-focus', focus.key);
    assert.equal(claim.runId, e.mainRunId);
    assert.equal(claim.taskId, e.taskId);
    const currentGoal = get('agent-goal', e.goal.id), currentPlan = get('agent-plan', e.sessionId);
    if (e.boundary === 'goal-change') {
      assert.notEqual(currentGoal.contractHash, task.goalBinding.contractHash);
      assert(currentGoal.userConstraints.some((c: any) => c.text ===
        '新增原生边界验证约束：先核对最新角色动作，再接入。'));
    } else assert.equal(currentGoal.contractHash, task.goalBinding.contractHash);
    if (e.boundary === 'plan-path-change') {
      assert.equal(currentPlan.revision, e.scopedPlan.revision + 1);
      assert.equal(currentPlan.steps.find((s: any) => s.id.startsWith('motion-assembly-')).editTarget.path,
        'src/another-entry.js');
    } else assert.deepEqual(currentPlan, e.scopedPlan);
    if (e.boundary === 'permission-change') assert.equal(get('project', e.projectId).access, 'read');
    if (e.boundary === 'lease-change') assert(rows('shared-lease').some((lease: any) =>
      lease.projectId === e.projectId && lease.holder === 'independent-fixture-writer' &&
      lease.path === focus.runtime.args.outputDir + '/' && !lease.releasedAt));
    const wires = e.upstreamBodies.filter((wire: any) => ['install', 'after-drift'].includes(wire.phase))
      .map((wire: any) => JSON.parse(wire.body));
    const focusedIndex = wires.findIndex((wire: any) => wire.messages.some((m: any) =>
      m.role === 'system' && m.content.includes('LIGHTMAO_GAME_ASSET_MOTION_RUNTIME_V1')));
    assert(focusedIndex >= 0 && wires[focusedIndex + 1]);
    assert.deepEqual(wires[focusedIndex].tools.map((tool: any) => tool.function.name), ['prepare_game_asset']);
    assert.equal(wires[focusedIndex].tool_choice.function.name, 'prepare_game_asset');
    const next = JSON.stringify(wires[focusedIndex + 1].messages);
    if (e.boundary === 'valid') {
      assert.equal(operation.isError, false);
      const archive = JSON.parse(get('tool-payload', operation.id).text);
      assert.deepEqual(archive.receivedArguments, {});
      assert.deepEqual(archive.arguments, focus.runtime.args);
      assert.deepEqual(JSON.parse(archive.result.content[0].text), e.installed);
      assert(next.includes(e.installed.sha256) && next.includes('loadThreeAtlas'));
      assert.equal(hash(await readFile(join(e.projectRoot, e.installed.path))), e.installed.sha256);
      for (const file of e.installed.atlasFiles)
        assert.equal(hash(await readFile(join(e.projectRoot, file.path))), file.sha256);
      assert.deepEqual(get('agent-plan', e.sessionId), e.scopedPlan);
    } else {
      assert.equal(operation.isError, true);
      assert(next.includes('[工具失败]'));
      await assert.rejects(readFile(join(e.projectRoot, focus.runtime.path)), { code: 'ENOENT' });
    }
    if (['main-change', 'manifest-change', 'atlas-change'].includes(e.boundary)) {
      assert(e.nextRunId && e.nextRunId !== e.mainRunId);
      const nextRun = get('run', e.nextRunId);
      assert.equal(nextRun.goalId, e.goal.id);
      assert.equal(nextRun.status, 'completed');
      assert.equal(e.upstreamBodies.filter((wire: any) => wire.phase === 'after-drift').length, 1);
    }
    assert.equal(get('run', e.mainRunId).status, 'completed');
    assert.equal(get('agent-goal', e.goal.id).objective, e.scopedPlan.objective);
    assert.notEqual(get('agent-goal', e.goal.id).status, 'completed');
    assert.equal(rows('playtest').length, 0);
    cases.push({ boundary: e.boundary, evidencePath: resolve(path), evidenceSha256: hash(bytes),
      runtime, events: events.length, payloads: payloadCount, archives, requests: requests.length,
      fullGatewayBytesAuthenticated: true, originalDatabaseUnchanged: true,
      scopedAssemblyAuthorizationFixture: true, automaticAssemblyAdmissionVerified: false,
      moduleInstalled: e.boundary === 'valid', grantsAcceptance: false });
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  finally { db.close(); }
  assert.equal(hash(await readFile(dbPath)), dbBefore);
}
const report = {
  protocol: 'lightmao-three-handoff-main-native-audit-v1', cases,
  readOnlyOriginalDatabasesAuthenticated: true, paidCalls: 0,
  fullGoalComplete: false, automaticAssemblyAdmissionVerified: false, grantsAcceptance: false,
};
await writeFile(resolve(values.output), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), cases: cases.length,
  events: cases.reduce((sum, c) => sum + c.events, 0), archives: cases.reduce((sum, c) => sum + c.archives, 0) }));
