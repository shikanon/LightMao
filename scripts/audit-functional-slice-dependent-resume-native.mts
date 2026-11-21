// Independent audit: builtins only, no application or fixture helpers.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const canonical = (v: any): string => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.entries(v).filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value)).join(',') + '}' : JSON.stringify(v);
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => p.text ?? '').join('\n') : JSON.stringify(v);
const roots = process.argv.slice(2), results: any[] = [];
assert(roots.length);
for (const selected of roots) {
  const root = await realpath(selected);
  assert(/^\/(?:private\/)?tmp\/lm-slice-main-sdk-native-[\w-]+$/u.test(root));
  const e = JSON.parse(await readFile(join(root, 'evidence.private.json'), 'utf8'));
  assert.equal(e.protocol, 'game-functional-slice-main-sdk-native-v1');
  assert(['child-host-resume', 'child-user-stop-resume'].includes(e.scenario));
  const stopped = e.scenario === 'child-user-stop-resume', count = stopped ? 1 : 2, r = e.recovery;
  assert(e.passed); assert.deepEqual(e.errors, []); assert.equal(e.paidCalls, 0);
  assert.equal(e.originalMainSDKOrganization, true); assert.equal(e.realModelDecisions, 'unverified');
  assert.equal(e.fullGameAcceptance, false); assert.equal(e.grantsAcceptance, false);
  assert.deepEqual(e.identities, e.finalIdentities);
  assert.deepEqual(e.setupPermissions, e.finalPermissions); assert.deepEqual(e.setupPlugins, e.finalPlugins);
  const physical = async (path: string, metadata: any) => {
    const s = await lstat(path); assert(s.isFile() && !s.isSymbolicLink() && s.nlink === 1);
    const b = await readFile(path);
    assert.equal(b.length, metadata.bytes); assert.equal(sha(b), metadata.sha256); return b;
  };
  for (const file of e.identities) {
    const b = await readFile(resolve(file.path));
    assert.equal(b.length, file.bytes); assert.equal(sha(b), file.sha256);
  }
  for (const file of e.installationFiles)
    assert((await physical(join(root, 'installation', file.path), file)).equals(await readFile(resolve(file.path))));
  if (e.runtime === 'dist') for (const path of ['dist/api/server.js', 'dist/agent/server.js',
    'dist/runtime/file-worker.cjs', 'dist/runtime/goal-supervisor-worker.cjs'])
    assert(e.installationFiles.some((file: any) => file.path === path));
  const db = new DatabaseSync(join(root, 'agent/local.sqlite'), { readOnly: true });
  const api = new DatabaseSync(join(root, 'api/server.sqlite'), { readOnly: true });
  try {
    const all = (db.prepare('SELECT kind,id,owner,data FROM records').all() as any[])
      .filter(row => row.owner === e.owner).map(row => ({ ...row, value: JSON.parse(row.data) }));
    const get = (kind: string, id: string) => {
      const rows = all.filter(row => row.kind === kind && row.id === id);
      assert.equal(rows.length, 1, kind + '/' + id); return rows[0].value;
    };
    const unsigned = (record: any, omitId = false) => {
      const { sha256, ...body } = record;
      if (omitId) delete body.id;
      assert.equal(hash(body), sha256); return body;
    };
    const sealed = (kind: string, pointer: any, identityKind = kind) => {
      const record = get(kind, pointer.ref); unsigned(record, true);
      assert.equal(pointer.sha256, record.sha256);
      assert.equal(record.id, hash([identityKind, e.owner, record.sha256])); return record;
    };
    const immutable = (kind: string) => {
      const triggers = (db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger'").all() as any[])
        .filter(row => row.sql.includes("OLD.kind='" + kind + "'"));
      assert.equal(triggers.length, 2);
      assert(triggers.some(row => /BEFORE UPDATE/u.test(row.sql)));
      assert(triggers.some(row => /BEFORE DELETE/u.test(row.sql)));
    };
    for (const original of r.originalRecords) {
      const row = all.find(row => row.kind === original.kind && row.id === original.id);
      assert(row); assert.equal(row.data, original.data); assert.equal(row.owner, original.owner);
      if (original.kind === 'subagent-source-submission')
        sealed(original.kind, { ref: original.id, sha256: row.value.sha256 }, 'subagent-source-submission-v1');
      else immutable(original.kind);
    }
    assert.deepEqual(r.originalRecords, r.finalRecords);
    const task = get('subagent-task', r.afterRestart.task.id), old = get('playtest', r.afterRestart.job.id);
    const producer = all.find(row => row.kind === 'subagent-task' && row.value.role.id === 'gameplay')!.value;
    assert.equal(producer.status, 'merged'); assert.equal(task.role.id, 'framework');
    assert.deepEqual(task, r.afterResume.task); assert.deepEqual(old, r.afterRestart.job);
    assert.equal(old.status, 'interrupted'); assert.equal(old.executionBoundary.status, 'unknown');
    assert.equal(old.inputActions, 1); assert(!old.browserInputRecipe && !old.stopEvidence?.satisfied);
    assert(e.mainRuns.some((run: any) => run.id === task.parentRunId));
    assert.equal(task.projectId, e.project.id);
    assert.equal(task.sessionId, e.session.id);
    for (const key of ['sourceBinding', 'goalBinding', 'contextPackage', 'dependsOn',
      'upstreamDeliveries', 'dependencyPreparation', 'consumedDependencies', 'baseSha256']) {
      assert.deepEqual(task[key], r.beforeStop.task[key]);
      assert.deepEqual(task[key], r.afterRestart.task[key]);
    }
    assert.deepEqual(task.dependsOn, [producer.id]);
    const delivery = sealed('subagent-integrated-delivery-v1', producer.integratedDelivery);
    assert.deepEqual(task.upstreamDeliveries, [{ taskId: producer.id, ref: delivery.id, sha256: delivery.sha256 }]);
    const consumed = sealed('subagent-consumed-dependencies-v1', task.consumedDependencies);
    const preparation = sealed('game-dependency-preparation-v1', task.dependencyPreparation);
    const wait = sealed('game-dependency-wait-v1', preparation.wait);
    assert.equal(wait.taskId, task.id); assert.equal(wait.orchestrationId, task.orchestrationId);
    assert.equal(wait.goalId, task.goalBinding.goalId);
    assert.equal(wait.contractSha256, task.sourceBinding.contractSha256);
    assert.equal(wait.originalSourceSha256, preparation.originalSourceSha256);
    assert.equal(preparation.snapshot.sha256, task.baseSha256);
    assert.equal(hash(preparation.snapshot.files), task.baseSha256);
    assert.deepEqual(preparation.dependsOn, task.dependsOn);
    assert.deepEqual(preparation.upstreamDeliveries, task.upstreamDeliveries);
    const taskBinding = (value: any) => hash({ owner: e.owner, id: value.id,
      projectId: value.projectId, sessionId: value.sessionId, role: value.role,
      objective: value.objective, acceptance: value.acceptance, writePaths: value.writePaths,
      dependsOn: value.dependsOn, goalBinding: value.goalBinding, sourceBinding: value.sourceBinding,
      baseSha256: value.baseSha256, upstreamDeliveries: value.upstreamDeliveries,
      ...(value.dependencyPreparation ? { dependencyPreparation: value.dependencyPreparation } : {}) });
    assert.equal(consumed.taskBindingSha256, taskBinding(task));
    assert.equal(delivery.taskBindingSha256, taskBinding(producer));
    assert.equal(preparation.snapshot.excludedCount, 0); assert.deepEqual(preparation.snapshot.excluded, []);
    assert.equal(preparation.snapshot.totalBytes,
      preparation.snapshot.files.reduce((sum: number, file: any) => sum + file.bytes, 0));
    assert.deepEqual(get('subagent-base', task.id).snapshot, preparation.snapshot);
    const storedTask = JSON.parse((db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get('subagent-task', task.id, e.owner) as any).data);
    assert(storedTask.baselineRoot && (await realpath(storedTask.baselineRoot)).startsWith(root + '/agent/'));
    for (const file of preparation.snapshot.files) await physical(join(storedTask.baselineRoot, file.path), file);
    assert.deepEqual(consumed.deliveries, [delivery]);
    assert.equal(consumed.taskId, task.id); assert.equal(consumed.verification, 'actual-private-snapshot');
    assert.equal(consumed.baselineSha256, task.baseSha256); assert.equal(consumed.grantsAcceptance, false);
    assert.equal(consumed.grantsPermissions, false); assert.equal(preparation.taskId, task.id);
    const goal = get('agent-goal', e.goal.id), main = get('run', r.afterRestart.run.id);
    const continued = get('run', r.continuedRun.id);
    assert.equal(goal.completion, undefined); assert.equal(task.goalBinding.goalId, goal.id);
    assert.equal(main.status, stopped ? 'completed' : 'interrupted');
    assert.notEqual(continued.id, main.id); assert.equal(continued.goalId, goal.id);
    assert.equal(continued.projectId, e.project.id); assert.equal(continued.sessionId, e.session.id);
    const oldAttempt = get('subagent-execution-attempt', old.runId); unsigned(oldAttempt);
    assert.equal(oldAttempt.taskId, task.id); assert.equal(oldAttempt.agentId, task.agentId);
    assert.deepEqual(oldAttempt.attempt, r.afterRestart.task.runtimeAttempt);
    const stop = get('subagent-attempt-stop', r.afterRestart.task.interruptionRef); unsigned(stop);
    assert.equal(stop.taskId, task.id); assert.equal(stop.attemptId, old.runId);
    assert.equal(stop.id, hash({ owner: e.owner, taskId: task.id, attemptId: old.runId }));
    assert.equal(stop.cancellation.origin, stopped ? 'user' : 'host');
    assert.equal(stop.cancellation.code, stopped ? 'USER_CANCELLED_SUBAGENT' : 'SERVICE_SHUTDOWN');
    const jobs = [old];
    if (stopped) {
      assert.equal(task.status, 'cancelled'); assert(task.userStop || task.cancellation?.origin === 'user');
      assert.deepEqual(task.runtimeAttempt, oldAttempt.attempt); assert(!task.sourceSubmission);
      assert.equal(r.resumedSnapshots.length, 0);
      assert.equal(all.filter(row => row.kind === 'subagent-execution-attempt' && row.value.taskId === task.id).length, 1);
      assert.equal(all.filter(row => row.kind === 'subagent-recovery-lineage-v1' && row.value.taskId === task.id).length, 0);
    } else {
      assert.equal(task.status, 'reported');
      const fresh = get('playtest', r.afterResume.job.id); jobs.push(fresh);
      assert.deepEqual(fresh, r.afterResume.job); assert.equal(fresh.status, 'passed');
      assert.notEqual(fresh.id, old.id); assert.notEqual(fresh.runId, old.runId);
      assert.equal(task.runtimeAttempt.previousAttemptId, old.runId);
      assert.equal(task.runtimeAttempt.number, oldAttempt.attempt.number + 1);
      assert.equal(task.activeParentRunId, continued.id); assert.equal(task.runtimeAttempt.parentRunId, continued.id);
      const next = get('subagent-execution-attempt', fresh.runId); unsigned(next);
      assert.deepEqual(next.attempt, task.runtimeAttempt);
      const lineage = get('subagent-recovery-lineage-v1',
        hash(['subagent-recovery-lineage-v1', e.owner, fresh.runId]));
      unsigned(lineage, true); immutable('subagent-recovery-lineage-v1');
      assert.equal(lineage.taskId, task.id); assert.equal(lineage.ownerId, e.owner);
      assert.deepEqual(lineage.previousAttempt, oldAttempt); assert.deepEqual(lineage.attempt, next);
      assert.deepEqual(lineage.previousStop, stop); assert.equal(hash(lineage.previousTask), lineage.previousTaskSha256);
      for (const key of ['sourceBinding', 'goalBinding', 'contextPackage', 'dependsOn',
        'upstreamDeliveries', 'dependencyPreparation', 'consumedDependencies', 'baseSha256'])
        assert.deepEqual(lineage.previousTask[key], task[key]);
      assert.equal(lineage.replayedTools, false); assert.equal(lineage.copiedAcknowledgement, false);
      assert.equal(lineage.grantsAcceptance, false); assert.equal(lineage.grantsPermissions, false);
      assert.equal(next.attempt.resumedFrom, lineage.restoredCheckpoint.ref);
      const checkpoint = (pointer: any) => {
        const c = get('subagent-memory-checkpoint', pointer.ref); unsigned(c, true);
        assert.equal(c.id, c.sha256); assert.equal(c.sha256, pointer.sha256);
        assert.equal(c.bindingSha256, hash(c.binding)); assert.equal(c.binding.ownerId, e.owner);
        assert.equal(c.binding.taskId, task.id); assert.equal(c.binding.actorId, task.agentId); return c;
      };
      const from = checkpoint(lineage.restoredCheckpoint), starting = checkpoint(lineage.startingCheckpoint);
      assert.equal(from.boundary.attemptId, old.runId); assert.equal(starting.boundary.attemptId, fresh.runId);
      assert.equal(starting.previousCheckpointId, from.id); assert.equal(starting.revision, from.revision + 1);
      assert.deepEqual(starting.source, from.source); assert.deepEqual(starting.transcript, from.transcript);
      const transcript = get('subagent-memory-transcript', from.transcript.ref);
      const { id: transcriptId, ...transcriptBody } = unsigned(transcript);
      assert.equal(transcriptId, hash(transcriptBody)); assert.equal(transcript.bindingSha256, from.bindingSha256);
      const chunks = transcript.chunks.map((ref: string) => {
        const chunk = get('subagent-memory-chunk', ref), { id, ...body } = unsigned(chunk);
        assert.equal(id, ref); assert.equal(id, hash(body)); assert.equal(chunk.bindingSha256, from.bindingSha256);
        const b = Buffer.from(chunk.base64, 'base64'); assert.equal(b.toString('base64'), chunk.base64);
        assert.equal(b.length, chunk.bytes); assert.equal(sha(b), chunk.rawSha256); return b;
      });
      const raw = Buffer.concat(chunks);
      assert.equal(raw.length, transcript.bytes); assert.equal(sha(raw), transcript.rawSha256);
      assert.equal(sha(raw), from.transcript.sha256); assert(Array.isArray(JSON.parse(raw.toString())));
      for (const source of [lineage.baseline, lineage.main, lineage.branch])
        assert.equal(hash(source.files), source.sha256);
      assert.equal(lineage.branch.sha256, next.sourceSha256);
      const submission = sealed('subagent-source-submission', task.sourceSubmission, 'subagent-source-submission-v1');
      assert.equal(submission.taskId, task.id); assert.equal(submission.attemptId, fresh.runId);
      assert.equal(fresh.sourceSha256, old.sourceSha256);
    }
    assert.equal(all.filter(row => row.kind === 'playtest').length, count);
    assert.equal(all.filter(row => row.kind.startsWith('playtest-execution-')).length, count * 2);
    const calls: any[] = [];
    for (const [index, wire] of e.wires.entries()) {
      assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
      assert.equal(sha(wire.reply), wire.replySha256);
      const declared = wire.calls ?? [];
      const emitted = wire.reply.split('\n').filter((line: string) => line.startsWith('data: {'))
        .flatMap((line: string) => JSON.parse(line.slice(6)).choices[0].delta.tool_calls ?? []);
      assert.deepEqual(emitted.map((call: any) => ({ id: call.id, name: call.function.name,
        args: JSON.parse(call.function.arguments) })), declared.map(({ id, name, args }: any) => ({ id, name, args })));
      for (const call of declared) {
        assert(JSON.parse(wire.body).tools.some((tool: any) => tool.function.name === call.name));
        calls.push({ wire, index, call });
      }
    }
    const nativeTool = ({ call }: any) => {
      const rows = all.filter(row => row.kind === 'tool-detail' && row.value.toolCallId === call.id);
      assert.equal(rows.length, 1); const detail = rows[0].value, raw = get('tool-payload', detail.id);
      assert.equal(detail.name, call.name); assert.equal(sha(raw.text), detail.sha256);
      const body = JSON.parse(raw.text); assert.deepEqual(body.arguments, call.args);
      return { detail, body };
    };
    const plays = calls.filter(({ call }) => call.name === 'run_browser_playtest');
    assert.equal(plays.length, count); assert(plays.every(({ wire }) => wire.roleId === 'framework'));
    const entryWrite = calls.find(({ wire, call }) => wire.roleId === 'main' && call.name === 'write_file' &&
      call.args.path === 'index.html');
    const contractWrite = calls.find(({ wire, call }) => wire.roleId === 'main' && call.name === 'write_file' &&
      call.args.path === 'docs/game-contract.json');
    assert(entryWrite && contractWrite && entryWrite.index < contractWrite.index);
    assert.equal(entryWrite.call.args.content, e.fixtureSources.entry);
    assert.equal(contractWrite.call.args.content, e.fixtureSources.contract);
    const merge = calls.find(({ call }) => call.name === 'apply_subagent_changes' && call.args.taskId === producer.id);
    assert(merge && merge.index < plays[0].index);
    const disposition = calls.find(({ call }) => call.name === 'record_subagent_disposition' &&
      call.args.taskId === producer.id && call.args.decision === 'integrate_requested');
    const verify = calls.find(({ call }) => call.name === 'verify_subagent_result' && call.args.taskId === producer.id);
    assert(disposition && verify && disposition.index < verify.index && verify.index < merge.index);
    for (const call of [disposition, verify, merge]) assert.equal(nativeTool(call).detail.isError, false);
    const checkpoint = get('shared-checkpoint', delivery.checkpointId);
    assert.equal(checkpoint.status, 'applied'); assert.equal(checkpoint.taskId, producer.id);
    const producerSubmission = sealed('subagent-source-submission', producer.sourceSubmission,
      'subagent-source-submission-v1');
    assert.equal(producerSubmission.attemptId, producer.runtimeAttempt.id);
    const fullFields: string[] = [];
    const specification = get('subagent-task-context-v1', task.contextPackage.ref);
    const { id: packageId, sha256: packageSha256, ...packageBody } = specification;
    assert.equal(hash(packageBody), packageSha256); assert.equal(packageId, packageSha256);
    assert.equal(task.contextPackage.sha256, packageSha256);
    assert.deepEqual(specification.binding, { ownerId: e.owner, projectId: task.projectId,
      sessionId: task.sessionId, taskId: task.id, agentId: task.agentId,
      roleSha256: hash(task.role), objectiveSha256: sha(task.objective), acceptanceSha256: sha(task.acceptance),
      writePathsSha256: hash(task.writePaths), sourceSha256: task.baseSha256,
      goalBinding: task.goalBinding, contractSha256: task.sourceBinding.contractSha256,
      consumedDependencies: task.consumedDependencies, dependencyPreparation: task.dependencyPreparation });
    assert.equal(specification.dataOnly, true); assert.equal(specification.grantsAcceptance, false);
    assert.equal(specification.grantsPermissions, false);
    for (const job of jobs) {
      const fields = e.pages.filter((page: any) => page.taskId === task.id && page.attemptId === job.runId);
      const write = calls.find(({ wire, call }) => wire.taskId === task.id && call.name === 'write_file' &&
        nativeTool({ call }).detail.runId === job.runId);
      assert(write);
      for (const field of ['dependency-preparation', 'consumed-dependencies', 'functional-slices', 'functional-slice:attack']) {
        const pages = fields.filter((item: any) => item.page.field === field);
        const archived = specification.fields.find((item: any) => item.id === field);
        assert(archived); assert.equal(sha(archived.text), archived.sha256);
        assert(pages.length); let offset = 0, full = '';
        for (const item of pages) {
          const request = calls.find(({ call }) => call.id === item.detail.toolCallId);
          assert(request && request.wire.taskId === task.id && request.call.name === 'read_subagent_task_context');
          assert(request.index < write.index);
          assert.equal(request.call.args.packageRef, task.contextPackage.ref);
          const original = nativeTool(request);
          const page = JSON.parse(text(original.body.result.content));
          assert.deepEqual(page, item.page); assert.equal(page.offset, offset);
          assert.equal(page.field, field); assert.equal(page.nextOffset, offset + page.text.length);
          assert.equal(page.sha256, archived.sha256); assert.equal(page.totalChars, archived.text.length);
          const inspection = original.body.result.details.inspection;
          assert.equal(inspection.origin, 'subagent-task-context');
          assert.equal(inspection.ownerId, e.owner); assert.equal(inspection.taskId, task.id);
          assert.equal(inspection.packageRef, packageId); assert.equal(inspection.field, field);
          assert.equal(inspection.fileSha256, archived.sha256);
          assert.equal(inspection.offset, offset); assert.equal(inspection.end, page.nextOffset);
          const navigation = JSON.parse(JSON.parse(request.wire.body).messages.filter((message: any) =>
            message.role === 'system').map((message: any) => text(message.content)).join('\n')
            .split('<role_task_context data_only="true">')[1].split('</role_task_context>')[0]);
          const metadata = navigation.displayedFields.find((value: any) => value.field === field);
          assert(metadata); assert.equal(page.sha256, metadata.sha256); assert.equal(page.totalChars, metadata.totalChars);
          const received = e.wires.some((next: any, i: number) => i > request.index && i <= write.index && next.taskId === task.id &&
            JSON.parse(next.body).messages.some((message: any) => message.role === 'tool' &&
              message.tool_call_id === request.call.id && text(message.content).includes(page.text)));
          assert(received, 'Full original field page is delivered through an actual SDK request');
          full += page.text; offset = page.nextOffset;
        }
        assert.equal(pages.at(-1).page.complete, true);
        assert.equal(offset, pages[0].page.totalChars); assert.equal(sha(full), pages[0].page.sha256);
        assert.equal(full, archived.text);
        if (field === 'functional-slice:attack')
          assert.deepEqual(JSON.parse(full).declaration, e.declaration);
        fullFields.push(job.runId + '/' + field);
      }
      const read = calls.find(({ wire, call }) => wire.taskId === task.id &&
        nativeTool({ call }).detail.runId === job.runId && call.name === 'read_file' &&
        call.args.path === 'gameplay/rules.js');
      assert(read && merge.index < read.index);
      assert.equal(JSON.parse(text(nativeTool(read).body.result.content)), e.fixtureSources.rules);
    }
    for (const [i, job] of jobs.entries()) {
      const start = sealed('playtest-execution-start-v1', job.executionBoundary.start);
      const finish = sealed('playtest-execution-finish-v1', job.executionBoundary.finish);
      const context = start.capture.context, source = start.capture.source;
      assert.equal(finish.outcome, i ? 'passed' : 'interrupted');
      assert.equal(finish.status, i ? 'stable' : 'unknown');
      assert.deepEqual(finish.start, job.executionBoundary.start);
      for (const record of [start, finish]) assert.deepEqual(record.scope,
        { ownerId: e.owner, projectId: task.id, sessionId: task.id, runId: job.runId, playtestId: job.id });
      assert.equal(context.execution.runId, job.runId); assert.equal(context.task.runtimeAttempt.id, job.runId);
      assert.equal(context.execution.ownerId, e.owner); assert.equal(context.execution.projectId, task.id);
      assert.equal(context.execution.sessionId, task.id); assert.equal(context.environmentSha256, hash(context.environment));
      assert.equal(context.grantsPermissions, false); assert.equal(context.grantsAcceptance, false);
      assert.equal(context.wholeGameVerified, false);
      for (const key of ['sourceBinding', 'goalBinding', 'contextPackage', 'dependsOn',
        'upstreamDeliveries', 'dependencyPreparation', 'consumedDependencies', 'baseSha256'])
        assert.deepEqual(context.task[key], task[key]);
      assert.equal(context.contractText, e.fixtureSources.contract); assert.equal(context.sliceCoverage, 'original-declarations');
      assert.equal(context.slices.length, 1);
      const slice = context.slices[0].record;
      assert.deepEqual(sealed('game-functional-slice-contract-v1', { ref: slice.id, sha256: slice.sha256 }), slice);
      assert.equal(slice.orchestrationId, task.orchestrationId); assert.equal(slice.projectId, e.project.id);
      assert.equal(slice.sessionId, e.session.id); assert.equal(slice.goalId, goal.id);
      assert.equal(slice.contractSha256, sha(context.contractText));
      assert.equal(slice.originalSourceSha256, wait.originalSourceSha256);
      assert.equal(slice.goalContractHash, task.goalBinding.contractHash);
      assert.equal(slice.grantsPermissions, false); assert.equal(slice.grantsAcceptance, false);
      assert.deepEqual(slice.definitions.slices[0].declaration, e.declaration);
      assert.deepEqual(context.preparation, { preparation, wait }); assert.deepEqual(context.consumption, consumed);
      assert.deepEqual(context.slices[0].dependencies, []);
      for (const lineage of [context.lineage, context.slices[0].lineage])
        for (const contract of lineage.contracts) {
          assert.deepEqual(get('goal-contract', contract.id), contract); unsigned(contract);
        }
      assert.equal(hash(source.files), source.sha256); assert.equal(source.sha256, job.sourceSha256);
      assert.equal(source.excludedCount, 0); assert.deepEqual(source.excluded, []);
      assert.equal(source.totalBytes, source.files.reduce((sum: number, file: any) => sum + file.bytes, 0));
      const preview = get('game-preview', job.previewId);
      assert.deepEqual(preview.snapshot, source); assert.deepEqual(finish.runtimeSnapshot, source);
      for (const file of source.files) await physical(join(preview.folder, 'project', file.path), file);
      for (const [path, content] of Object.entries({ 'index.html': e.fixtureSources.entry,
        'docs/game-contract.json': e.fixtureSources.contract, 'gameplay/rules.js': e.fixtureSources.rules,
        'runtime/feedback.js': e.fixtureSources.feedback }))
        assert.equal(await readFile(join(preview.folder, 'project', path), 'utf8'), content);
      for (const file of delivery.files)
        assert(source.files.some((current: any) => current.path === file.path &&
          current.bytes === file.bytes && current.sha256 === file.sha256));
      if (i) {
        assert.deepEqual(start.capture.context, finish.capture.context);
        assert.deepEqual(start.capture.source, finish.capture.source);
        assert.deepEqual(start.capture.activityBefore, finish.capture.activityAfter);
      }
      const directory = join(root, 'agent/playtests', e.owner, job.id);
      const request = get('browser-playtest-request', job.id), { requestId, ...parameters } = request.request;
      assert.equal(hash(request.request), job.browserRequestSha256);
      assert.equal(request.sha256, finish.artifacts.requestSha256);
      assert.equal(requestId, job.runId + ':' + plays[i].call.id);
      assert.deepEqual(parameters, plays[i].call.args); assert.equal(nativeTool(plays[i]).detail.runId, job.runId);
      const trace = JSON.parse((await physical(join(directory, 'trace.json'),
        { bytes: finish.artifacts.traceBytes, sha256: finish.artifacts.traceSha256 })).toString());
      const input = JSON.parse((await physical(join(directory, 'browser-inputs.json'), job.browserInputLog)).toString());
      assert.equal(job.browserInputLog.sha256, finish.artifacts.inputSha256);
      assert.equal(input.runId, job.runId); assert.equal(input.projectId, task.id);
      assert.equal(input.sessionId, task.id); assert.equal(input.sourceSha256, source.sha256);
      assert.deepEqual(input.receipts, trace.filter((row: any) => row.executed).map((row: any) => row.receipt));
      assert.equal(input.receipts.length, 1);
      const receipt = input.receipts[0]; assert.equal(receipt.provenance, 'host-browser-rpc');
      assert.equal(receipt.command.operation, 'PRESS_KEY'); assert.equal(receipt.command.key, 'Space');
      assert(receipt.rpcCommandId > 0); assert.notEqual(receipt.observationId, receipt.afterObservationId);
      assert(BigInt(receipt.endedMonotonicNs) >= BigInt(receipt.startedMonotonicNs));
      const executed = trace.find((row: any) => row.receipt?.rpcCommandId === receipt.rpcCommandId);
      const transition = executed.after.recentActions.find((row: any) =>
        row.observationId === receipt.observationId && row.afterObservationId === receipt.afterObservationId);
      assert(transition); assert.equal(transition.beforeGameState.hp, 6); assert.equal(executed.after.gameState.hp, 4);
      assert.equal(job.lastObservedState.hp, 4); assert.equal(job.inputActions, 1);
      assert(job.captures.length > 0);
      for (const capture of job.captures) {
        const jpeg = await physical(join(directory, capture.id + '.jpg'), capture);
        assert.equal(jpeg.readUInt16BE(0), 0xffd8);
      }
      if (i) assert(job.audioCapture.samples.length > 0);
      for (const sample of job.audioCapture?.samples ?? []) {
        const wav = await physical(join(directory, sample.id + '.wav'), sample);
        assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
        await physical(join(directory, sample.id + '.webm'), sample.webm);
        const { manifestSha256, ...body } = sample; assert.equal(hash(body), manifestSha256);
        let offset = 12, maximum = 0;
        while (offset + 8 <= wav.length) {
          const length = wav.readUInt32LE(offset + 4); assert(offset + 8 + length <= wav.length);
          if (wav.toString('ascii', offset, offset + 4) === 'data')
            for (let cursor = offset + 8; cursor + 1 < offset + 8 + length; cursor += 2)
              maximum = Math.max(maximum, Math.abs(wav.readInt16LE(cursor)));
          offset += 8 + length + length % 2;
        }
        if (i) assert(maximum > 300, 'Fresh native PCM contains actual sound');
      }
    }
    if (stopped) {
      const refusal = r.resumeRefusal, selected = calls.find(({ call }) => call.id === refusal.toolCallId);
      assert(selected && selected.call.name === 'resume_subagent'); assert.equal(selected.call.args.taskId, task.id);
      const original = nativeTool(selected); assert(original.detail.isError);
      assert.equal(original.detail.id, refusal.detailRef);
      assert.equal(text(original.body.result.content), refusal.value);
      const delivered = JSON.parse(e.wires[refusal.wireIndex].body).messages.find((message: any) =>
        message.role === 'tool' && message.tool_call_id === refusal.toolCallId);
      assert.equal(text(delivered.content), refusal.received); assert(refusal.received.startsWith('[工具失败]'));
      assert.match(refusal.value, /取消|用户/u);
      assert(!e.wires.some((wire: any) => wire.phase === 'resumed' && wire.taskId === task.id));
    }
    const events = all.filter(row => row.kind === 'trace-event').map(row => row.value);
    const payload = (event: any) => {
      const raw = get('trace-payload', event.payloadRef);
      assert.equal(sha(raw.text), raw.sha256); assert.equal(event.payloadSha256, raw.sha256); return JSON.parse(raw.text);
    };
    for (const head of all.filter(row => row.kind === 'trace-head').map(row => row.value)) {
      const chain = events.filter(event => event.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash: eventHash, ...body } = event;
        assert.equal(hash(body), eventHash); assert.equal(event.sequence, i + 1);
        assert.equal(event.previousHash, previous); if (event.payloadRef) payload(event); previous = eventHash;
      }
      assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
    }
    for (const selected of calls) {
      const { call, wire } = selected, { detail } = nativeTool(selected);
      const starts = events.filter(event => event.kind === 'tool.started' && event.name === call.name &&
        event.traceId === (wire.taskId ?? detail.runId) && event.payloadRef && payload(event).toolCallId === call.id);
      assert.equal(starts.length, 1);
      const finishes = events.filter(event => event.kind === 'tool.finished' && event.name === call.name &&
        event.traceId === starts[0].traceId && event.spanId === starts[0].spanId &&
        event.sequence > starts[0].sequence && event.payloadRef && payload(event).toolCallId === call.id);
      assert.equal(finishes.length, 1); assert.equal(payload(finishes[0]).isError, detail.isError);
      assert.equal(payload(finishes[0]).toolDetailRef, detail.id);
    }
    const transport = (v: any) => JSON.stringify([v.messages, v.tools, v.tool_choice,
      v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls]);
    const unused = new Set<any>(e.wires);
    for (const request of e.gateway) {
      assert.equal(sha(request.body), request.sha256); assert.equal(Buffer.byteLength(request.body), request.bytes);
      const identity = transport(JSON.parse(request.body));
      if (request.responseStatus !== 200) {
        assert.equal(request.responseStatus, 429); assert.equal(sha(request.refusal.body), request.refusal.sha256);
        assert(e.gateway.some((later: any) => later.responseStatus === 200 &&
          transport(JSON.parse(later.body)) === identity)); continue;
      }
      const wire = [...unused].find(wire => transport(JSON.parse(wire.body)) === identity); assert(wire);
      if (wire.roleId === 'contract-review') {
        const authentic = (record: any) => {
          const { sha256, ...body } = record;
          assert.equal(sha(canonical(body)), sha256);
        };
        const response = all.find(row => row.kind === 'game-contract-review-response' &&
          row.value.responseText === wire.reply)?.value;
        assert(response); authentic(response);
        assert.equal(response.httpStatus, 200); assert.equal(response.responseSha256, sha(wire.reply));
        const requestRecord = get('game-contract-review-request', response.id);
        authentic(requestRecord); assert.equal(response.requestSha256, requestRecord.sha256);
        assert.equal(transport(requestRecord.request), identity);
        const result = get('game-contract-review-result', response.id); authentic(result);
        assert.equal(result.requestSha256, requestRecord.sha256);
        assert.equal(result.outcome.requestSha256, requestRecord.sha256);
        assert.equal(result.outcome.responseSha256, response.responseSha256);
        assert.equal(result.outcome.goalId, goal.id);
        assert.equal(result.outcome.contractSha256, sha(e.fixtureSources.contract));
        assert.equal(result.outcome.status, 'approved');
        unused.delete(wire); continue;
      }
      if (wire.roleId === 'summary') {
        const content = wire.reply.split('\n').filter((line: string) => line.startsWith('data: {'))
          .map((line: string) => JSON.parse(line.slice(6)).choices[0].delta.content ?? '').join('');
        const response = all.find(row => row.kind === 'conversation-summary-response' &&
          row.value.text === content)?.value;
        assert(response); unsigned(response); assert.equal(response.textHash, hash(content));
        assert.equal(response.totalChars, content.length); assert.equal(response.bytes, Buffer.byteLength(content));
        const input = get('conversation-summary-input', response.id); unsigned(input);
        assert.equal(response.inputArchiveSha256, input.sha256);
        assert.equal(response.inputHash, input.inputHash);
        assert.equal(response.ownerId, e.owner); assert.equal(response.projectId, e.project.id);
        const messages = JSON.parse(wire.body).messages;
        assert(messages.some((message: any) => message.role === 'user' && text(message.content) === input.text));
        assert(messages.some((message: any) => message.role === 'system' && text(message.content) === input.systemPrompt));
        unused.delete(wire); continue;
      }
      if (wire.roleId === 'goal-review') {
        const content = JSON.parse(wire.reply).choices[0].message.content;
        const response = all.find(row => row.kind === 'goal-review-response' && row.value.text === content &&
          JSON.parse(wire.body).messages.some((message: any) => message.role === 'user' &&
            text(message.content).includes(get('goal-review-input', row.id).text)));
        assert(response); assert.equal(sha(content), response.value.sha256);
        const input = get('goal-review-input', response.id);
        assert.equal(sha(input.text), input.sha256); assert.equal(Buffer.byteLength(input.text), input.bytes);
        assert.equal(input.goalId, goal.id); unused.delete(wire); continue;
      }
      const native = events.find(event => event.kind === 'model.http_request' &&
        payload(event).requestBody?.sha256 === request.sha256 && payload(event).requestBody.bytes === request.bytes);
      assert(native, wire.roleId + ': missing original HTTP request trace ' + request.sha256);
      assert.match(payload(native).endpoint.origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
      assert(events.some(event => event.kind === 'model.request' && event.traceId === native.traceId &&
        event.spanId === native.spanId && transport(payload(event)) === transport(JSON.parse(wire.body))));
      assert(events.some(event => event.kind === 'model.response' && event.traceId === native.traceId &&
        event.spanId === native.spanId && event.sequence > native.sequence && payload(event).status === 200));
      for (const call of wire.calls ?? []) assert(events.some(event => event.kind === 'model.attempt.finished' &&
        event.traceId === native.traceId && event.spanId === native.spanId && event.sequence > native.sequence &&
        payload(event).content.some((part: any) => part.type === 'toolCall' &&
          part.id === call.id && part.name === call.name && hash(part.arguments) === hash(call.args))));
      unused.delete(wire);
    }
    assert.equal(unused.size, 0);
    const apiRows = api.prepare('SELECT kind FROM records').all() as any[];
    assert(!apiRows.some(row => ['generation', 'perception-job'].includes(row.kind)));
    results.push({ root, runtime: e.runtime, scenario: e.scenario, originalRecordsRetained: r.originalRecords.length,
      sourceSubmissionRetention: 'sealed-original-bytes',
      otherOriginalRecordsRetention: 'immutable-trigger-and-original-bytes',
      actualPrivateInputs: count, consumerAttempts: count, fullFields,
      genuineUpstreamMerge: true, originalPreparationAndConsumption: true,
      freshExecution: stopped ? 'vetoed' : 'stable', wholeGameFidelity: 'unverified', grantsAcceptance: false });
  } finally { db.close(); api.close(); }
}
console.log(JSON.stringify({ protocol: 'independent-declared-dependent-resume-audit-v1', results }, null, 2));
