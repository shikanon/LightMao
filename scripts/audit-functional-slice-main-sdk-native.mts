// Independent audit of completed original SQLite, HTTP and physical artifacts.
// Builtins only; no Agent, provider, fixture or application helpers are imported.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const hash = (value: unknown) => sha(JSON.stringify(value));
const text = (value: any): string => typeof value === 'string' ? value : Array.isArray(value)
  ? value.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n') : JSON.stringify(value);
const roots = process.argv.slice(2);
assert(roots.length, 'Supply completed original free Main SDK captures');
const results: any[] = [];
for (const selected of roots) {
  const root = await realpath(selected);
  assert(/^\/(?:private\/)?tmp\/lm-slice-main-sdk-native-[\w-]+$/u.test(root));
  const e = JSON.parse(await readFile(join(root, 'evidence.private.json'), 'utf8'));
  assert.equal(e.protocol, 'game-functional-slice-main-sdk-native-v1');
  const scenario = e.scenario ?? 'complete', scheduled = scenario === 'scheduled-checks';
  const drift = scenario === 'producer-drift' || scenario === 'interface-drift';
  assert(['complete', 'scheduled-checks', 'producer-drift', 'interface-drift'].includes(scenario));
  assert.equal(e.passed, true); assert.deepEqual(e.errors, []);
  assert.equal(e.originalMainSDKOrganization, true); assert.equal(e.realModelDecisions, 'unverified');
  assert.equal(e.fullGameAcceptance, false); assert.equal(e.paidCalls, 0); assert.equal(e.grantsAcceptance, false);
  assert.deepEqual(e.identities, e.finalIdentities);
  assert.deepEqual(e.setupPermissions, e.finalPermissions); assert.deepEqual(e.setupPlugins, e.finalPlugins);
  for (const path of ['apps/agent/isolation.ts', 'apps/agent/file-worker.ts',
    'apps/agent/engine-snapshot.ts', 'apps/agent/project-fingerprint-worker.ts',
    'apps/agent/runtime-identity.ts', 'scripts/build-runtime.mjs',
    'dist/runtime/project-fingerprint-worker.cjs'])
    assert(e.identities.some((identity: any) => identity.path === path),
      'Fingerprint dispatch and full snapshot implementation are authenticated');
  for (const identity of e.identities) {
    const bytes = await readFile(resolve(identity.path));
    assert.equal(bytes.length, identity.bytes); assert.equal(sha(bytes), identity.sha256);
  }
  const physical = async (path: string, metadata: { bytes: number; sha256: string }) => {
    const stat = await lstat(path);
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size === metadata.bytes);
    const bytes = await readFile(path); assert.equal(sha(bytes), metadata.sha256); return bytes;
  };
  for (const file of e.installationFiles) {
    const bytes = await physical(join(root, 'installation', file.path), file);
    assert(bytes.equals(await readFile(resolve(file.path))), 'Actual bundle copied intact');
  }
  if (e.runtime === 'dist') {
    assert(e.installationFiles.some((file: any) => file.path === 'dist/agent/server.js'));
    assert(e.installationFiles.some((file: any) => file.path === 'dist/runtime/goal-supervisor-worker.cjs'),
      'Actual published Goal continuation worker is part of the disposable installation');
    assert(e.installationFiles.some((file: any) => file.path === 'dist/runtime/project-fingerprint-worker.cjs'),
      'Actual published fingerprint worker is part of the disposable installation');
  }
  const db = new DatabaseSync(join(root, 'agent/local.sqlite'), { readOnly: true });
  const api = new DatabaseSync(join(root, 'api/server.sqlite'), { readOnly: true });
  try {
    const all = (db.prepare('SELECT kind,id,owner,data FROM records').all() as any[])
      .map(row => ({ ...row, value: JSON.parse(row.data) }));
    const owned = all.filter(row => row.owner === e.owner);
    const get = (kind: string, id: string) => {
      const rows = owned.filter(row => row.kind === kind && row.id === id);
      assert.equal(rows.length, 1, kind + '/' + id); return rows[0].value;
    };
    const sealed = (kind: string, pointer: { ref: string; sha256: string }, identityKind = kind) => {
      const value = get(kind, pointer.ref), { id, sha256, ...body } = value;
      assert.equal(hash(body), sha256); assert.equal(pointer.sha256, sha256);
      assert.equal(id, hash([identityKind, e.owner, sha256])); return value;
    };
    const run = get('run', e.run.id), goal = get('agent-goal', e.goal.id);
    assert.equal(run.status, 'completed'); assert.equal(run.workMode, 'goal');
    assert.equal(run.projectId, e.project.id); assert.equal(run.sessionId, e.session.id);
    assert(['active', 'reviewing'].includes(goal.status)); assert.equal(goal.completion, undefined);
    assert.equal(run.goalId, goal.id);
    const mainRuns = e.mainRuns.map((value: any) => get('run', value.id));
    assert(mainRuns.every((value: any) => value.status === 'completed' && value.goalId === goal.id));
    const job = get('playtest', e.playtest.id);
    assert.equal(job.status, 'passed'); assert(mainRuns.some((value: any) => value.id === job.runId));
    assert.equal(job.inputActions, 1);
    const start = sealed('playtest-execution-start-v1', job.executionBoundary.start);
    const finish = sealed('playtest-execution-finish-v1', job.executionBoundary.finish);
    assert.equal(finish.status, 'stable'); assert.equal(finish.outcome, 'passed');
    assert.deepEqual(start.capture.source, finish.capture.source);
    assert.deepEqual(start.capture.context, finish.capture.context);
    assert.deepEqual(finish.runtimeSnapshot, start.capture.source);
    const context = start.capture.context;
    assert.equal(context.execution.runId, job.runId);
    assert.equal(context.execution.sessionId, e.session.id);
    assert.equal(context.execution.projectId, e.project.id);
    assert.equal(context.execution.ownerId, e.owner);
    assert.equal(context.environmentSha256, hash(context.environment));
    for (const normative of context.lineage.contracts) {
      assert.deepEqual(get('goal-contract', normative.id), normative);
      const { sha256, ...body } = normative; assert.equal(hash(body), sha256);
    }
    assert.equal(context.slices.length, 1);
    const slice = context.slices[0].record;
    assert.deepEqual(sealed('game-functional-slice-contract-v1', { ref: slice.id, sha256: slice.sha256 }), slice);
    assert.deepEqual(slice.definitions.slices[0].declaration, e.declaration);
    assert.equal(sha(context.contractText), slice.contractSha256);
    assert.equal(context.contractText, e.fixtureSources.contract);
    const preview = get('game-preview', job.previewId), source = finish.runtimeSnapshot;
    assert.deepEqual(preview.snapshot, source); assert.equal(hash(source.files), source.sha256);
    assert.deepEqual(source.excluded, []); assert.equal(source.excludedCount, 0);
    assert.equal(source.totalBytes, source.files.reduce((sum: number, file: any) => sum + file.bytes, 0));
    for (const file of source.files) {
      assert(!file.path.startsWith('/') && !/password|credential|secret/iu.test(file.path));
      await physical(join(preview.folder, 'project', file.path), file);
    }
    const calls = e.wires.flatMap((wire: any, wireIndex: number) =>
      (wire.calls ?? (wire.call ? [wire.call] : [])).map((call: any, callIndex: number) =>
        ({ ...wire, call, wireIndex, callIndex })));
    for (const wire of e.wires) {
      const declared = wire.calls ?? (wire.call ? [wire.call] : []);
      if (!declared.length) continue;
      const original = wire.reply.split('\n').filter((line: string) => line.startsWith('data: {'))
        .flatMap((line: string) => JSON.parse(line.slice(6)).choices[0].delta.tool_calls ?? []);
      assert.deepEqual(original.map((call: any) => ({ id: call.id, name: call.function.name,
        args: JSON.parse(call.function.arguments) })),
      declared.map(({ id, name, args }: any) => ({ id, name, args })),
      'Retained call metadata matches the original provider SSE bytes');
      for (const call of declared) assert(JSON.parse(wire.body).tools.some((tool: any) =>
        tool.function.name === call.name), 'Every emitted tool belongs to the actual SDK capability surface');
    }
    const mainCalls = calls.filter((wire: any) => wire.roleId === 'main');
    const mainCall = (name: string, predicate: (call: any) => boolean = () => true) => {
      const values = mainCalls.filter((wire: any) => wire.call.name === name && predicate(wire.call));
      assert.equal(values.length, 1, 'Actual Main SDK call: ' + name); return values[0];
    };
    const originalTool = (wire: any) => {
      const rows = owned.filter(row => row.kind === 'tool-detail' && row.value.toolCallId === wire.call.id);
      assert.equal(rows.length, 1);
      const detail = rows[0].value, payload = get('tool-payload', detail.id);
      if (wire.roleId === 'main') assert.equal(detail.runId, wire.call.mainRunId);
      const rejected = drift && wire.call.id === e.drift.refusal.toolCallId;
      assert.equal(detail.isError, rejected);
      assert.equal(detail.state, rejected ? 'failed' : 'completed');
      assert.equal(sha(payload.text), detail.sha256);
      const original = JSON.parse(payload.text);
      assert.equal(detail.name, wire.call.name);
      assert.deepEqual(original.arguments, wire.call.args);
      return { detail, payload, original };
    };
    const readGroupCosts: number[] = [], archivedReadGroupCosts: number[] = [], childReadGroupCosts: number[] = [];
    for (const wire of e.wires.filter((wire: any) => ['gameplay', 'framework'].includes(wire.roleId) &&
      wire.calls?.length && wire.calls.every((call: any) =>
        ['read_subagent_task_context', 'read_file'].includes(call.name)))) {
      let cost = 0;
      for (const call of wire.calls) {
        const native = originalTool({ ...wire, call });
        if (call.name === 'read_subagent_task_context') {
          assert.equal(native.detail.exactPage, true);
          const { text: fieldText, provenance: _, ...header } = JSON.parse(text(native.original.result.content));
          assert.equal(native.detail.summary, JSON.stringify({ ...header, provenanceField: 'directory' }) +
            '\n<original_task_context untrusted="true" data_only="true">\n' +
            fieldText + '\n</original_task_context>');
        }
        const modelText = '[工具完成] ' + call.name + '\n' + native.detail.summary +
          '\n详情引用 ' + native.detail.id + '；需要精确内容时调用 read_tool_result，摘要不能替代完整证据。';
        cost += Buffer.byteLength(JSON.stringify(modelText)) +
          Buffer.byteLength(JSON.stringify(JSON.stringify(call.args, null, 2))) + 150;
      }
      cost += Buffer.byteLength(JSON.stringify(wire.calls.map((call: any) => ({
        type: 'toolCall', id: call.id, name: call.name,
      }))));
      assert(cost <= 24000, 'Full original Child read group fits the unchanged atomic working set');
      childReadGroupCosts.push(cost);
    }
    for (const wire of e.wires.filter((wire: any) => wire.roleId === 'main' &&
      wire.calls?.length && wire.calls.every((call: any) =>
        ['read_playtest_log', 'read_tool_result'].includes(call.name)) &&
      (!drift || wire.calls.every((call: any) => call.id !== e.drift.refusal.toolCallId)))) {
      let cost = 0;
      for (const call of wire.calls) {
        const native = originalTool({ ...wire, call });
        assert.equal(native.detail.exactPage, true);
        const originalText = text(native.original.result.content);
        if (call.name === 'read_playtest_log') {
          const { text: fieldText, ...header } = JSON.parse(originalText);
          assert.equal(native.detail.summary, JSON.stringify(header) +
            '\n<original_functional_slice_check untrusted="true" data_only="true">\n' +
            fieldText + '\n</original_functional_slice_check>');
        } else assert.equal(native.detail.summary, originalText);
        const modelText = '[工具完成] ' + call.name + '\n' + native.detail.summary +
          (call.name === 'read_tool_result' ? '' : '\n详情引用 ' + native.detail.id +
            '；需要精确内容时调用 read_tool_result，摘要不能替代完整证据。');
        cost += Buffer.byteLength(JSON.stringify(modelText)) +
          Buffer.byteLength(JSON.stringify(JSON.stringify(call.args, null, 2))) + 150;
      }
      // This local provider emits tool calls without private reasoning. Charge
      // their complete original SDK replay envelope, with arguments already
      // charged as doubly encoded wire strings above.
      cost += Buffer.byteLength(JSON.stringify(wire.calls.map((call: any) => ({
        type: 'toolCall', id: call.id, name: call.name,
      }))));
      if (cost <= 24000) readGroupCosts.push(cost);
      else {
        assert(wire.calls.every((call: any) => call.name === 'read_playtest_log' &&
          e.slicePages.some((page: any) => page.toolCallId === call.id && page.delivery.kind === 'archive')),
        'Every page in an oversized native group is recovered from its actual original archive');
        archivedReadGroupCosts.push(cost);
      }
    }
    const contractWrite = mainCall('write_file', call => call.args.path === 'docs/game-contract.json');
    const entryWrite = mainCall('write_file', call => call.args.path === 'index.html');
    assert.equal(contractWrite.call.args.content, context.contractText);
    assert.equal(entryWrite.call.args.content, e.fixtureSources.entry);
    const play = mainCall('run_browser_playtest');
    assert.equal(originalTool(play).detail.runId, job.runId);
    assert(mainCalls.some((wire: any) => wire.call.name === 'update_plan' &&
      wire.wireIndex < contractWrite.wireIndex), 'Actual Main creates the normative outline before execution');
    assert(contractWrite.wireIndex < entryWrite.wireIndex);
    assert(entryWrite.wireIndex < play.wireIndex);
    if (!drift && !scheduled) assert(e.wires.some((wire: any) => wire.roleId === 'main' && wire.calls?.length > 1 &&
      wire.calls.every((call: any) => call.name === 'read_playtest_log')), 'Actual SDK batches independent scoped reads');
    if (scheduled) {
      const reads = mainCalls.filter((wire: any) => wire.call.name === 'read_playtest_log');
      assert.equal(reads.length, e.slicePages.length);
      assert(reads.length > 16, 'The original native check inspection crosses the unchanged recovery threshold');
      assert(goal.runtime.noProgressCheckpoints >= 16, 'Original page reads retain the actual no-progress counter');
      for (const read of reads) {
        const host = read.hostFocus, binding = host?.functionalSliceRead;
        assert(binding, 'Every check is selected by the actual host request');
        assert.equal(host.grantsAcceptance, false); assert.equal(host.progressGranted, false);
        assert.deepEqual(host.next, { tool: 'read_playtest_log', parameters: read.call.args });
        assert.deepEqual(binding.args, read.call.args);
        assert.equal(binding.goalId, goal.id); assert.equal(binding.contractHash, goal.contractHash);
        assert.equal(binding.environmentVersion, context.environmentSha256);
        assert.equal(binding.contextSha256, hash(context)); assert.equal(binding.jobSha256, hash(job));
        assert.equal(host.key, hash([goal.id, goal.contractHash, source.sha256, context.environmentSha256,
          'functional-slice-read-v1', job.id, hash(context), read.call.args]));
        const claim = get('goal-execution-focus', host.key);
        assert.equal(claim.dispatched, true); assert.deepEqual(claim.functionalSliceRead, binding);
        const body = JSON.parse(read.body);
        assert.equal(body.tool_choice.function.name, 'read_playtest_log');
        assert.equal(body.tools.length, 1); assert.equal(body.parallel_tool_calls, false);
        assert(body.messages.some((message: any) => message.role === 'system' &&
          text(message.content).includes(JSON.stringify(host))));
        for (const [key, value] of Object.entries(read.call.args))
          assert.deepEqual(body.tools[0].function.parameters.properties[key].enum, [value]);
      }
    }
    assert(mainCalls.some((wire: any) => wire.call.name === 'get_subagent_result' && wire.call.args.waitSeconds > 0));
    assert.equal(context.slices[0].dependencies.length, 2);
    for (const dependency of context.slices[0].dependencies) {
      const task = get('subagent-task', dependency.assignment.id);
      assert.equal(task.status, 'merged'); assert(mainRuns.some((value: any) => value.id === task.parentRunId));
      assert.equal(task.sessionId, e.session.id); assert.equal(task.projectId, e.project.id);
      const delivery = sealed('subagent-integrated-delivery-v1', task.integratedDelivery);
      assert.deepEqual(delivery, dependency.delivery);
      const checkpoint = get('shared-checkpoint', delivery.checkpointId);
      assert.equal(checkpoint.status, 'applied'); assert.equal(checkpoint.taskId, task.id);
      for (const file of delivery.files) await physical(join(preview.folder, 'project', file.path), file);
      const submission = sealed('subagent-source-submission', task.sourceSubmission, 'subagent-source-submission-v1');
      assert.equal(submission.taskId, task.id); assert.equal(submission.attemptId, task.runtimeAttempt.id);
      const disposition = mainCall('record_subagent_disposition', call => call.args.taskId === task.id);
      assert.equal(disposition.call.args.decision, 'integrate_requested');
      const verify = mainCall('verify_subagent_result', call => call.args.taskId === task.id);
      const merge = mainCall('apply_subagent_changes', call => call.args.taskId === task.id);
      assert.equal(delivery.verifier.runId, merge.call.mainRunId);
      assert(disposition.wireIndex < verify.wireIndex);
      assert(verify.wireIndex < merge.wireIndex);
      assert(merge.wireIndex < entryWrite.wireIndex);
      if (dependency.consumption) {
        const consumed = sealed('subagent-consumed-dependencies-v1', task.consumedDependencies);
        assert.deepEqual(consumed, dependency.consumption);
        const preparation = sealed('game-dependency-preparation-v1', task.dependencyPreparation);
        assert.equal(preparation.taskId, task.id);
        const producer = context.slices[0].dependencies.find((other: any) => other.assignment.id !== task.id);
        assert.deepEqual(consumed.deliveries, [producer.delivery]);
        const producerMerge = mainCall('apply_subagent_changes', call => call.args.taskId === producer.assignment.id);
        const firstConsumerRequest = e.wires.find((wire: any) => wire.taskId === task.id);
        assert(producerMerge.wireIndex < e.wires.indexOf(firstConsumerRequest));
        const read = calls.find((wire: any) => wire.taskId === task.id &&
          wire.call.name === 'read_file' && wire.call.args.path === 'gameplay/rules.js');
        assert(read); const original = originalTool(read);
        assert.equal(JSON.parse(text(original.original.result.content)), e.fixtureSources.rules);
      }
    }
    const directory = join(root, 'agent/playtests', e.owner, job.id);
    const request = get('browser-playtest-request', job.id);
    assert.equal(hash(request.request), request.sha256); assert.equal(request.sha256, finish.artifacts.requestSha256);
    const trace = JSON.parse((await physical(join(directory, 'trace.json'),
      { bytes: finish.artifacts.traceBytes, sha256: finish.artifacts.traceSha256 })).toString());
    const inputArchive = JSON.parse((await physical(join(directory, 'browser-inputs.json'), job.browserInputLog)).toString());
    assert.equal(inputArchive.sourceSha256, source.sha256);
    assert.deepEqual(inputArchive.receipts, trace.filter((row: any) => row.executed).map((row: any) => row.receipt));
    assert.equal(inputArchive.receipts.length, 1);
    assert.equal(inputArchive.receipts[0].command.operation, 'PRESS_KEY');
    assert.equal(inputArchive.receipts[0].command.key, 'Space');
    assert.equal(inputArchive.receipts[0].provenance, 'host-browser-rpc');
    if (drift) {
      assert.equal(e.checks.length, 0); assert.equal(e.slicePages.length, 1);
      const d = e.drift, page = e.slicePages[0];
      assert.equal(d.oldEvidenceApplicability, 'refused');
      assert.equal(d.semanticInterfaceCompatibility, 'unverified');
      const expectedMutation = scenario === 'producer-drift'
        ? { path: 'gameplay/rules.js', oldText: 'state.hp-=2', newText: 'state.hp-=3' }
        : { path: 'docs/game-contract.json', oldText: '"hp":"number"',
          newText: '"hp":"number; absolute remaining HP after attack"' };
      assert.deepEqual(d.mutation, expectedMutation);
      assert.equal(d.originalMutationSource, scenario === 'producer-drift' ? e.fixtureSources.rules : context.contractText);
      assert.equal(d.currentMutationSource, d.originalMutationSource.replace(d.mutation.oldText, d.mutation.newText));
      const before = JSON.parse(context.contractText);
      assert.equal(before.modules.feedback.dependsOn[0], 'rules');
      assert.equal(before.events.hit.producer.path, 'gameplay/rules.js');
      assert.equal(before.events.hit.consumers[0].path, 'runtime/feedback.js');
      const module = slice.definitions.slices[0].modules.find((value: any) => value.id === 'rules');
      assert(module && module.paths.includes('gameplay/rules.js'));
      const originalPage = calls.find((wire: any) => wire.call.id === page.toolCallId);
      assert(originalPage && originalPage.roleId === 'main');
      assert.equal(page.detailRef, originalTool(originalPage).detail.id);
      assert.deepEqual(JSON.parse(text(originalTool(originalPage).original.result.content)),
        Object.fromEntries(Object.entries(page).filter(([key]) => !['detailRef', 'toolCallId', 'delivery'].includes(key))));
      assert.equal(page.protocol, 'game-functional-slice-check-page-v1');
      assert.equal(page.sourceSha256, source.sha256);
      assert(['partial', 'available'].includes(page.evidenceStatus));
      assert.equal(page.status, 'unknown'); assert.equal(page.grantsAcceptance, false);
      assert.equal(page.offset, 0); assert.equal(page.complete, false);
      assert.equal(page.text.length, 3000); assert.equal(page.nextOffset, 3000);
      assert.deepEqual(page.selection, { sliceId: 'attack', checkId: 'hp' });
      const originalSlice = slice.definitions.slices[0];
      const expectedPrefix = JSON.stringify({
        originalExecution: { start: job.executionBoundary.start, finish: job.executionBoundary.finish },
        originalContract: { ref: slice.id, sha256: slice.sha256 },
        declarationSha256: originalSlice.sha256, declaration: originalSlice.declaration,
        check: originalSlice.declaration.checks.find((value: any) => value.id === 'hp'),
        modules: originalSlice.modules, events: originalSlice.events,
        lineage: context.slices[0].lineage, dependencies: context.slices[0].dependencies,
      }).slice(0, -1);
      assert.equal(page.text.slice(0, Math.min(page.text.length, expectedPrefix.length)),
        expectedPrefix.slice(0, page.text.length), 'Native original head is bound to the actual sealed execution and declaration');
      const observations = new Map<string, any>();
      for (const row of trace) for (const key of ['observation', 'after', 'stopMatch', 'stopHoldObservation',
        'finalObservation', 'openingControlsResampled', 'observedState']) if (row[key]?.id) {
        const prior = observations.get(row[key].id);
        if (prior) assert.deepEqual(prior.gameState, row[key].gameState);
        observations.set(row[key].id, row[key]);
      }
      assert.equal(observations.get(inputArchive.receipts[0].observationId)?.gameState.hp, 6);
      assert.equal(observations.get(inputArchive.receipts[0].afterObservationId)?.gameState.hp, 4);
      assert.deepEqual(originalPage.call.args, { jobId: job.id, view: 'functional-slice',
        sliceSelection: page.selection, offset: 0 });
      const edit = mainCall('edit_file'), read = mainCall('read_file', call => call.args.path === d.mutation.path);
      assert.deepEqual(edit.call.args, { ...d.mutation, expectedSha256: sha(d.originalMutationSource) });
      const nativeRead = originalTool(read);
      assert.equal(JSON.parse(text(nativeRead.original.result.content)), d.originalMutationSource);
      assert.equal(nativeRead.original.result.details.inspection.fileSha256, sha(d.originalMutationSource));
      const rejected = calls.find((wire: any) => wire.call.id === d.refusal.toolCallId);
      assert(rejected && rejected.roleId === 'main'); assert.equal(rejected.call.name, 'read_playtest_log');
      const nativeError = originalTool(rejected);
      assert.equal(nativeError.detail.id, d.refusal.detailRef);
      assert.deepEqual(rejected.call.args, { jobId: job.id, view: 'functional-slice',
        sliceSelection: page.selection, offset: page.nextOffset, snapshot: page.snapshot });
      assert.deepEqual(d.refusal.arguments, rejected.call.args);
      assert.equal(text(nativeError.original.result.content), d.refusal.value);
      assert(d.refusal.value.includes('切片证据所选源码与实际完整索引不符。'));
      const diagnostic = JSON.parse(d.refusal.value);
      assert.equal(diagnostic.code, 'GAME_FUNCTIONAL_SLICE_SOURCE_CHANGED');
      assert.equal(diagnostic.status, 'unknown');
      assert.equal(diagnostic.sourceApplicability, 'refused');
      assert.equal(diagnostic.grantsAcceptance, false);
      assert.equal(diagnostic.grantsPermissions, false);
      assert.equal(diagnostic.wholeGameVerified, false);
      assert.equal(diagnostic.semanticInterfaceCompatibility, 'unverified');
      assert.equal(diagnostic.semanticSynchronization, 'unverified');
      assert.equal(diagnostic.nextAction, 'revalidate_source_and_bindings');
      assert(d.refusal.received.startsWith('[工具失败]'));
      assert(play.wireIndex < originalPage.wireIndex && originalPage.wireIndex < read.wireIndex &&
        read.wireIndex < edit.wireIndex && edit.wireIndex < rejected.wireIndex);
      const delivered = (wire: any, content: string, latest = Infinity) => e.wires.some((next: any, i: number) =>
        i > wire.wireIndex && i <= latest && next.roleId === 'main' && JSON.parse(next.body).messages.some((message: any) =>
          message.role === 'tool' && message.tool_call_id === wire.call.id && text(message.content).includes(content)));
      assert(delivered(originalPage, page.text, edit.wireIndex));
      if (!d.sourceReadRecovery) assert(delivered(read, JSON.stringify(d.originalMutationSource), edit.wireIndex));
      else {
        const r = d.sourceReadRecovery, nativeText = text(nativeRead.original.result.content);
        assert.equal(r.ref, nativeRead.detail.id); assert.equal(r.sourceToolCallId, read.call.id);
        assert(delivered(read, '详情引用 ' + r.ref, edit.wireIndex));
        assert.equal(r.complete, true); assert.equal(r.full, nativeText);
        assert.equal(JSON.parse(r.full), d.originalMutationSource);
        let offset = 0, full = '';
        for (const page of r.pages) {
          const request = calls.find((wire: any) => wire.call.id === page.toolCallId);
          assert(request && request.roleId === 'main' && request.call.name === 'read_tool_result');
          assert(read.wireIndex < request.wireIndex && request.wireIndex < edit.wireIndex);
          assert.deepEqual(request.call.args, { ref: r.ref, view: 'result', offset, limit: 4000 });
          const native = originalTool(request), inspection = native.original.result.details.inspection;
          assert.equal(native.detail.id, page.detailRef);
          assert.equal(inspection.origin, 'tool-archive'); assert.equal(inspection.archiveRef, r.ref);
          assert.equal(inspection.path, 'archive/' + r.ref + '/result');
          assert.equal(inspection.fileSha256, sha(nativeText));
          assert.equal(inspection.totalChars, nativeText.length); assert.equal(inspection.offset, offset);
          assert.equal(inspection.end, Math.min(offset + 4000, nativeText.length));
          assert.equal(page.text, nativeText.slice(offset, inspection.end));
          for (const key of Object.keys(inspection)) assert.deepEqual(page[key], inspection[key]);
          assert(text(native.original.result.content).endsWith('\n' + page.text));
          assert(delivered(request, text(native.original.result.content), edit.wireIndex));
          full += page.text; offset = inspection.end;
        }
        assert.equal(offset, nativeText.length); assert.equal(r.offset, offset); assert.equal(full, nativeText);
      }
      assert(delivered(rejected, d.refusal.received));
      assert(d.refusal.received.includes(JSON.stringify(diagnostic.sourceVersion)));
      assert(d.refusal.received.includes(diagnostic.code));
      assert(delivered(rejected, JSON.stringify(diagnostic.sourceVersion)));
      assert(delivered(rejected, diagnostic.code));
      assert.deepEqual(d.originalRecords, d.finalRecords);
      const immutableKinds = ['playtest-execution-start-v1', 'playtest-execution-finish-v1',
        'game-functional-slice-contract-v1', 'subagent-integrated-delivery-v1',
        'subagent-consumed-dependencies-v1', 'game-dependency-preparation-v1',
        'subagent-task-context-v1', 'subagent-source-submission'];
      const immutable = db.prepare('SELECT kind,id,owner,data FROM records WHERE owner=? AND kind IN (' +
        immutableKinds.map(() => '?').join(',') + ') ORDER BY kind,id').all(e.owner, ...immutableKinds);
      assert.deepEqual(JSON.parse(JSON.stringify(immutable)), d.originalRecords);
      assert.equal(owned.filter(row => row.kind.startsWith('playtest-execution-')).length, 2);
      assert((await realpath(e.project.root)).startsWith(root + '/agent/workspaces/'));
      const currentFiles: any[] = [];
      const inspectCurrent = async (relative = '') => {
        const folder = join(e.project.root, relative), info = await lstat(folder);
        assert(info.isDirectory() && !info.isSymbolicLink());
        for (const name of await readdir(folder)) {
          assert(!/password|credential|secret/iu.test(name), 'Disposable fixture contains no sensitive inputs');
          const path = relative ? relative + '/' + name : name, info = await lstat(join(e.project.root, path));
          assert(!info.isSymbolicLink());
          if (info.isDirectory()) await inspectCurrent(path);
          else {
            assert(info.isFile() && info.nlink === 1);
            const bytes = await readFile(join(e.project.root, path));
            currentFiles.push({ path, bytes: bytes.length, sha256: sha(bytes) });
          }
        }
      };
      await inspectCurrent();
      currentFiles.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      assert.deepEqual(currentFiles, source.files.map((file: any) => file.path === d.mutation.path
        ? { path: file.path, bytes: Buffer.byteLength(d.currentMutationSource), sha256: sha(d.currentMutationSource) } : file));
      assert.notEqual(hash(currentFiles), source.sha256);
      assert.deepEqual(diagnostic.sourceVersion, {
        expectedSourceSha256: source.sha256,
        observedSourceSha256: hash(currentFiles),
        coverage: 'complete-native-source-index',
      });
      if (scenario === 'interface-drift') {
        const asset = e.tasks.find((task: any) => task.role.id === 'assets');
        assert(asset && asset.status === 'verified' && !asset.changes.length);
        assert.equal(asset.sourceSubmission, undefined); assert.equal(asset.assetProduction, undefined);
        assert.equal(asset.integratedDelivery, undefined);
        const actual = get('subagent-task', asset.id);
        assert.deepEqual(actual, asset); assert.equal(actual.baseSha256, actual.branchSha256);
        const verified = mainCall('verify_subagent_result', call => call.args.taskId === asset.id);
        assert(verified.wireIndex < edit.wireIndex);
        assert.equal(originalTool(verified).detail.isError, false);
        const now = JSON.parse(await readFile(join(e.project.root, d.mutation.path), 'utf8'));
        assert.notDeepEqual(now.events.hit.payload, before.events.hit.payload);
        assert.deepEqual(now.modules, before.modules); assert.deepEqual(now.functionalSlices, before.functionalSlices);
        const event = originalSlice.events.find((value: any) => value.id === 'hit');
        assert.deepEqual(event.interface, before.events.hit); assert.equal(event.sha256, hash(before.events.hit));
        assert.notEqual(hash(now.events.hit), event.sha256);
      }
    } else assert.equal(e.checks.length, 3);
    for (const check of e.checks) {
      const selectedPages = e.slicePages.filter((page: any) => page.selection.checkId === check.check.id);
      let full = '', offset = 0;
      for (const page of selectedPages) {
        assert.equal(page.protocol, 'game-functional-slice-check-page-v1');
        assert.equal(page.snapshot, hash(check)); assert.equal(page.offset, offset);
        assert.equal(page.status, 'unknown'); assert.equal(page.grantsAcceptance, false);
        assert(page.text.length <= 3000); full += page.text; offset += page.text.length;
        assert.equal(page.nextOffset, page.complete ? null : offset);
        const original = JSON.parse(get('tool-payload', page.detailRef).text);
        assert.equal(JSON.parse(text(original.result.content)).text, page.text);
        const request = calls.find((wire: any) => wire.call.id === page.toolCallId);
        assert(request && request.roleId === 'main' && request.call.name === 'read_playtest_log');
        assert.deepEqual(request.call.args.sliceSelection, page.selection);
        assert.equal(request.call.args.jobId, job.id); assert.equal(request.call.args.view, 'functional-slice');
        assert.equal(request.call.args.offset, page.offset);
        if (page.offset > 0) assert.equal(request.call.args.snapshot, page.snapshot);
        const native = originalTool(request);
        assert.equal(native.detail.id, page.detailRef);
        const delivered = (call: any, content: string) => e.wires.some((wire: any, index: number) =>
          index > call.wireIndex && wire.roleId === 'main' &&
          JSON.parse(wire.body).messages.some((message: any) => message.role === 'tool' &&
            message.tool_call_id === call.call.id && text(message.content).includes(content)));
        if (page.delivery.kind === 'direct') {
          assert(delivered(request, page.text));
        } else {
          assert.equal(page.delivery.kind, 'archive');
          assert.equal(page.delivery.historicalOnly, true);
          assert.equal(page.delivery.refreshesSourceApplicability, false);
          const lookup = calls.find((wire: any) => wire.call.id === page.delivery.lookupCallId);
          assert(lookup && lookup.roleId === 'main' && lookup.call.name === 'read_tool_result');
          assert(lookup.wireIndex > request.wireIndex);
          assert.equal(lookup.call.args.ref, undefined);
          const query = lookup.call.args.query;
          assert.equal(typeof query, 'string'); assert(query.length <= 200);
          assert(native.payload.text.toLowerCase().includes(query.toLowerCase()));
          const result = text(originalTool(lookup).original.result.content);
          const listed = JSON.parse(result);
          assert(listed.length > 0 && listed.length <= 5);
          assert.equal(new Set(listed.map((item: any) => item.ref)).size, listed.length);
          assert.equal(listed.filter((item: any) => item.ref === native.detail.id &&
            item.name === 'read_playtest_log').length, 1);
          assert(delivered(lookup, result), 'Archive ref is actually delivered before it is used');
          const nativeText = text(native.original.result.content);
          let recovered = '', archiveOffset = 0;
          for (const chunk of page.delivery.chunks) {
            const read = calls.find((wire: any) => wire.call.id === chunk.toolCallId);
            assert(read && read.roleId === 'main' && read.call.name === 'read_tool_result');
            assert(read.wireIndex > lookup.wireIndex);
            assert.deepEqual(read.call.args,
              { ref: native.detail.id, view: 'result', offset: archiveOffset, limit: 4000 });
            const archived = originalTool(read);
            assert.equal(archived.detail.id, chunk.detailRef);
            const inspection = archived.original.result.details.inspection;
            assert.equal(inspection.origin, 'tool-archive');
            assert.equal(inspection.path, 'archive/' + native.detail.id + '/result');
            assert.equal(inspection.archiveRef, native.detail.id);
            assert.equal(inspection.fileSha256, sha(nativeText));
            assert.equal(inspection.offset, archiveOffset);
            assert.equal(inspection.totalChars, nativeText.length);
            assert.equal(inspection.end, Math.min(nativeText.length, archiveOffset + 4000));
            assert.equal(chunk.text, nativeText.slice(inspection.offset, inspection.end));
            for (const key of Object.keys(inspection)) assert.deepEqual(chunk[key], inspection[key]);
            const raw = text(archived.original.result.content);
            const start = raw.indexOf('\n{'), end = raw.indexOf('\n}\n', start);
            assert(start >= 0 && end > start);
            assert.deepEqual(JSON.parse(raw.slice(start + 1, end + 2)), {
              ref: native.detail.id, view: 'result', sourceTool: 'read_playtest_log',
              offset: inspection.offset,
              nextOffset: inspection.end === nativeText.length ? null : inspection.end,
              totalChars: nativeText.length, textSha256: sha(nativeText), archiveSha256: native.detail.sha256,
            });
            assert(raw.endsWith('\n' + chunk.text));
            assert(delivered(read, raw), 'Complete original archive header and bytes reach a later Main request');
            recovered += chunk.text; archiveOffset = inspection.end;
          }
          assert.equal(recovered, nativeText); assert.equal(archiveOffset, nativeText.length);
          assert.deepEqual(JSON.parse(recovered), JSON.parse(text(original.result.content)));
        }
      }
      assert.equal(offset, selectedPages[0].totalChars); assert.deepEqual(JSON.parse(full), check);
      assert.deepEqual(check.declaration, e.declaration); assert.deepEqual(check.dependencies, context.slices[0].dependencies);
      assert.equal(check.initialObservation.state.hp, 6);
      assert.equal(check.initialConditionsObserved, true); assert.equal(check.inputs[0].matchingCommandCount, 1);
      const input = check.inputs[0].firstOriginalOccurrence;
      assert.deepEqual(input.receipt, inputArchive.receipts[0]);
      assert.equal(input.before.state.hp, 6); assert.equal(input.after.state.hp, 4);
      assert.equal(check.wholeGameVerified, false); assert.equal(check.eventIdentity, 'unknown');
      assert.equal(check.semanticSynchronization, 'unverified');
      if (check.check.kind !== 'audio') {
        const state = check.check.kind === 'behavior' ? check.evidence : check.evidence.state;
        assert.equal(state.archive.state.hp, 4);
        assert.equal(sha(await readFile(join(directory, state.pages[0].original.ref))), state.pages[0].snapshot);
      }
      if (check.check.kind === 'render')
        await physical(join(directory, check.evidence.pixels.captureId + '.jpg'), check.evidence.pixels);
      if (check.check.kind === 'audio') {
        assert(check.evidence.candidates.length);
        for (const candidate of check.evidence.candidates) {
          const metadata = candidate.metadata, wav = await physical(join(directory, metadata.id + '.wav'), metadata);
          await physical(join(directory, metadata.id + '.webm'), metadata.webm);
          const { manifestSha256, ...body } = metadata; assert.equal(hash(body), manifestSha256);
          assert.deepEqual(metadata, JSON.parse(await readFile(join(directory, metadata.id + '.json'), 'utf8')));
          let at = 12, pcm: Buffer | undefined;
          assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
          while (at + 8 <= wav.length) {
            const size = wav.readUInt32LE(at + 4);
            if (wav.toString('ascii', at, at + 4) === 'data') pcm = wav.subarray(at + 8, at + 8 + size);
            at += 8 + size + size % 2;
          }
          assert(pcm);
          let peak = 0, square = 0;
          for (let i = 0; i < pcm.length; i += 2) {
            const sample = pcm.readInt16LE(i) / 32768;
            peak = Math.max(peak, Math.abs(sample)); square += sample * sample;
          }
          assert(Math.abs(peak - candidate.pcm.peak) < 1e-10);
          assert(Math.abs(Math.sqrt(square / (pcm.length / 2)) - candidate.pcm.rms) < 1e-10);
        }
      }
    }
    for (const page of e.pages) {
      const detail = get('tool-detail', page.detail.id), payload = get('tool-payload', detail.id);
      assert.equal(sha(payload.text), detail.sha256);
      assert(e.wires.some((wire: any) => JSON.parse(wire.body).messages.some((message: any) =>
        message.role === 'tool' && message.tool_call_id === detail.toolCallId && text(message.content).includes(page.page.text))));
    }
    for (const task of e.tasks.filter((task: any) => ['gameplay', 'framework'].includes(task.role.id))) {
      const context = get('subagent-task-context-v1', task.contextPackage.ref);
      const { id, sha256, ...body } = context;
      assert.equal(hash(body), sha256); assert.equal(id, sha256);
      assert.equal(task.contextPackage.sha256, sha256);
      assert.equal(context.binding.taskId, task.id);
      assert.equal(context.binding.ownerId, e.owner);
      const required = ['functional-slices', 'functional-slice:attack',
        ...(task.role.id === 'framework' ? ['dependency-preparation', 'consumed-dependencies'] : [])];
      const first = e.wires.find((wire: any) => wire.taskId === task.id);
      assert(first);
      const system = JSON.parse(first.body).messages.filter((message: any) => message.role === 'system')
        .map((message: any) => text(message.content)).join('\n');
      const navigation = JSON.parse(system.split('<role_task_context data_only="true">')[1]
        .split('</role_task_context>')[0]);
      assert.equal(navigation.packageRef, context.id);
      const write = calls.find((wire: any) => wire.taskId === task.id && wire.call.name === 'write_file');
      assert(write);
      for (const field of required) {
        const archived = context.fields.find((item: any) => item.id === field);
        const metadata = navigation.displayedFields.find((item: any) => item.field === field);
        assert(archived && metadata);
        assert.equal(sha(archived.text), archived.sha256);
        assert.equal(metadata.sha256, archived.sha256); assert.equal(metadata.totalChars, archived.text.length);
        let full = '', offset = 0;
        const pages = e.pages.filter((page: any) => page.taskId === task.id && page.page.field === field);
        assert(pages.length);
        for (const selected of pages) {
          const page = selected.page;
          const call = calls.find((wire: any) => wire.call.id === selected.detail.toolCallId);
          assert(call && call.taskId === task.id && call.wireIndex < write.wireIndex);
          assert.deepEqual(call.call.args, { packageRef: context.id, field, offset });
          const original = originalTool(call);
          assert.deepEqual(JSON.parse(text(original.original.result.content)), page);
          const inspection = original.original.result.details.inspection;
          assert.equal(inspection.origin, 'subagent-task-context');
          assert.equal(inspection.packageRef, context.id); assert.equal(inspection.field, field);
          assert.equal(inspection.ownerId, e.owner); assert.equal(inspection.taskId, task.id);
          assert.equal(inspection.fileSha256, archived.sha256);
          assert.equal(inspection.offset, offset); assert.equal(inspection.end, offset + page.text.length);
          assert.equal(inspection.totalChars, archived.text.length);
          assert.equal(page.packageRef, context.id); assert.equal(page.sha256, archived.sha256);
          assert.equal(page.totalChars, archived.text.length); assert.equal(page.offset, offset);
          full += page.text; offset += page.text.length;
          assert.equal(page.nextOffset, offset); assert.equal(page.complete, offset === page.totalChars);
          assert(e.wires.some((wire: any, index: number) => index > call.wireIndex && index <= write.wireIndex &&
            wire.taskId === task.id && JSON.parse(wire.body).messages.some((message: any) =>
              message.role === 'tool' && message.tool_call_id === call.call.id &&
              text(message.content).includes(page.text))), 'Original complete field reaches Child before source writing');
        }
        assert.equal(full, archived.text); assert.equal(sha(full), archived.sha256);
      }
    }
    const events = owned.filter(row => row.kind === 'trace-event').map(row => row.value);
    const tracePayload = (event: any) => {
      const original = get('trace-payload', event.payloadRef);
      assert.equal(sha(original.text), original.sha256); assert.equal(event.payloadSha256, original.sha256);
      return JSON.parse(original.text);
    };
    for (const head of owned.filter(row => row.kind === 'trace-head').map(row => row.value)) {
      const chain = events.filter(event => event.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [index, event] of chain.entries()) {
        const { hash: eventHash, ...body } = event;
        assert.equal(hash(body), eventHash); assert.equal(event.sequence, index + 1);
        assert.equal(event.previousHash, previous);
        if (event.payloadRef) tracePayload(event);
        previous = eventHash;
      }
      assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
    }
    for (const wire of calls) {
      const original = originalTool(wire);
      const starts = events.filter(event => event.kind === 'tool.started' && event.name === wire.call.name &&
        event.traceId === (wire.taskId ?? wire.call.mainRunId) &&
        event.payloadRef && tracePayload(event).toolCallId === wire.call.id);
      assert.equal(starts.length, 1);
      const finishes = events.filter(event => event.kind === 'tool.finished' && event.name === wire.call.name &&
        event.traceId === starts[0].traceId && event.spanId === starts[0].spanId &&
        event.sequence > starts[0].sequence && event.payloadRef && tracePayload(event).toolCallId === wire.call.id);
      assert.equal(finishes.length, 1);
      assert.equal(tracePayload(finishes[0]).toolDetailRef, original.detail.id);
      assert.equal(tracePayload(finishes[0]).isError, original.detail.isError);
    }
    const transport = (value: any) => JSON.stringify([value.messages, value.tools, value.tool_choice,
      value.max_tokens, value.max_completion_tokens, value.parallel_tool_calls]);
    const native = events.filter(event => event.kind === 'model.request').map(tracePayload);
    const fetches = events.filter(event => event.kind === 'model.http_request').map(tracePayload);
    const refusedGateways = e.gateway.filter((gateway: any) => gateway.responseStatus !== 200);
    assert.equal(e.gateway.length, e.wires.length + refusedGateways.length);
    const unused = new Set<any>(e.wires);
    for (const [gatewayIndex, gateway] of e.gateway.entries()) {
      assert.equal(sha(gateway.body), gateway.sha256); assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
      const identity = transport(JSON.parse(gateway.body));
      if (gateway.responseStatus !== 200) {
        assert.equal(gateway.responseStatus, 429);
        assert(gateway.refusal && gateway.refusal.bytes <= 4096);
        assert.equal(sha(gateway.refusal.body), gateway.refusal.sha256);
        assert.equal(Buffer.byteLength(gateway.refusal.body), gateway.refusal.bytes);
        const refusal = JSON.parse(gateway.refusal.body);
        assert(['MODEL_RATE_WAIT', 'MODEL_CAPACITY_WAIT'].includes(refusal.code));
        assert.equal(refusal.submission, 'not_started');
        assert(Number.isSafeInteger(refusal.retryAfterMs) && refusal.retryAfterMs >= 0 && refusal.retryAfterMs <= 60000);
        const successful = e.wires.find((wire: any) => transport(JSON.parse(wire.body)) === identity);
        assert(successful, 'Every retained refusal has an actual later successful original request');
        assert(e.gateway.some((later: any, index: number) => index > gatewayIndex &&
          later.responseStatus === 200 && transport(JSON.parse(later.body)) === identity),
        'The same original request succeeds after its gateway refusal');
        if (!['contract-review', 'goal-review', 'summary',
          'required-rule-extraction', 'required-rule-review'].includes(successful.roleId)) {
          assert(events.some(event => event.kind === 'model.http_request' &&
            tracePayload(event).requestBody?.sha256 === gateway.sha256 &&
            events.some(response => response.kind === 'model.http_response' &&
              response.traceId === event.traceId && response.spanId === event.spanId &&
              response.sequence > event.sequence &&
              tracePayload(response).status === 429 &&
              tracePayload(response).body.sha256 === gateway.refusal.sha256)));
        }
        continue;
      }
      const wire = [...unused].find(wire => transport(JSON.parse(wire.body)) === identity);
      assert(wire); assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
      if (!['contract-review', 'goal-review', 'summary',
        'required-rule-extraction', 'required-rule-review'].includes(wire.roleId)) {
        assert(native.some(request => transport(request) === identity));
        assert(fetches.some(request => request.requestBody?.sha256 === gateway.sha256 && request.requestBody.bytes === gateway.bytes));
        const http = events.find(event => event.kind === 'model.http_request' &&
          tracePayload(event).requestBody?.sha256 === gateway.sha256 &&
          tracePayload(event).requestBody.bytes === gateway.bytes);
        assert(http); assert.match(tracePayload(http).endpoint.origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
        assert(events.some(event => event.kind === 'model.request' &&
          event.traceId === http.traceId && event.spanId === http.spanId && transport(tracePayload(event)) === identity));
        assert(events.some(event => event.kind === 'model.response' && event.traceId === http.traceId &&
          event.spanId === http.spanId && event.sequence > http.sequence && tracePayload(event).status === 200));
        const declared = wire.calls ?? (wire.call ? [wire.call] : []);
        for (const call of declared) assert(events.some(event => event.kind === 'model.attempt.finished' &&
          event.traceId === http.traceId && event.spanId === http.spanId && event.sequence > http.sequence &&
          tracePayload(event).content.some((part: any) => part.type === 'toolCall' &&
            part.id === call.id && part.name === call.name && hash(part.arguments) === hash(call.args))));
      } else if (['required-rule-extraction', 'required-rule-review'].includes(wire.roleId)) {
        // Independent non-stream host calls keep their own full immutable
        // request/response chains, like contract QA and Goal supervision.
        const prefix = wire.roleId === 'required-rule-extraction'
          ? 'required-rule-inventory' : 'required-rule-review';
        const response = owned.find(row => row.kind === prefix + '-response-v1' &&
          row.value.responseText === wire.reply);
        assert(response);
        const request = get(prefix + '-request-v1', response.id);
        assert.equal(response.value.requestSha256, request.sha256);
        assert.equal(response.value.responseSha256, sha(wire.reply));
        assert.equal(transport(request.request), identity);
      } else if (wire.roleId === 'contract-review') {
        assert(owned.some(row => row.kind === 'game-contract-review-response' && row.value.responseText === wire.reply));
      } else if (wire.roleId === 'goal-review') {
        const content = JSON.parse(wire.reply).choices[0].message.content;
        const response = owned.find(row => row.kind === 'goal-review-response' && row.value.text === content &&
          JSON.parse(wire.body).messages.some((message: any) => message.role === 'user' &&
            text(message.content).includes(get('goal-review-input', row.id).text)));
        assert(response); assert.equal(response.value.sha256, sha(content));
        const input = get('goal-review-input', response.id);
        assert.equal(sha(input.text), input.sha256); assert.equal(Buffer.byteLength(input.text), input.bytes);
        assert.equal(input.goalId, goal.id);
      } else {
        const content = wire.reply.split('\n').filter((line: string) => line.startsWith('data: {'))
          .map((line: string) => JSON.parse(line.slice(6)).choices[0].delta.content ?? '').join('');
        const original = owned.find(row => row.kind === 'conversation-summary-response' &&
          row.value.text === content);
        assert(original); assert.equal(original.value.textHash, hash(content));
        const { sha256, ...body } = original.value; assert.equal(hash(body), sha256);
      }
      unused.delete(wire);
    }
    assert.equal(unused.size, 0);
    for (const kind of ['generation', 'perception-job']) {
      assert.equal(api.prepare('SELECT COUNT(*) AS count FROM records WHERE kind=? AND owner=?').get(kind, e.owner)!.count, 0);
    }
    results.push({ runtime: e.runtime, scenario, root, sourceSha256: source.sha256,
      originalMainSdkRequests: e.wires.filter((wire: any) => wire.roleId === 'main').length,
      originalChildSdkRequests: e.wires.filter((wire: any) => ['gameplay', 'framework', 'assets'].includes(wire.roleId)).length,
      mainSdkRounds: mainRuns.length, mainSdkToolCalls: mainCalls.length, integratedDeliveries: 2, immutableExecutionRecords: 2,
      physicalInputs: 1, originalCheckPages: e.slicePages.length, checks: e.checks.length,
      ...(drift ? { oldEvidenceApplicability: 'refused', semanticInterfaceCompatibility: 'unverified',
        nativeEditAndRefusalDelivered: true, authenticatedSourceVersionsDelivered: true,
        originalImmutableRecordsRetained: e.drift.originalRecords.length } : {}),
      exactReadGroups: readGroupCosts.length, largestExactReadGroupBytes: Math.max(...readGroupCosts),
      exactChildReadGroups: childReadGroupCosts.length, largestExactChildReadGroupBytes: Math.max(...childReadGroupCosts),
      archivedOversizedNativeGroups: archivedReadGroupCosts.length,
      largestArchivedNativeGroupBytes: archivedReadGroupCosts.length ? Math.max(...archivedReadGroupCosts) : 0,
      archivedPagesDelivered: e.slicePages.filter((page: any) => page.delivery.kind === 'archive').length,
      archiveReadsRefreshSourceApplicability: false,
      originalGatewayRefusals: refusedGateways.length, successfulGatewayRequests: e.wires.length,
      realModelDecisions: 'unverified', fullGameAcceptance: false, semanticSynchronization: 'unverified' });
  } finally { db.close(); api.close(); }
}
console.log(JSON.stringify({ protocol: 'independent-functional-slice-main-sdk-audit-v1', results }, null, 2));
