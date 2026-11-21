import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v ?? null)).digest('hex');
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const roots = process.argv.slice(2);
assert(roots.length, 'Supply retained new free native fixture directories');
const results: unknown[] = [];
for (const selected of roots) {
  const root = await realpath(selected);
  assert(/^\/(?:private\/)?tmp\/lm-phase-evidence-[\w-]+$/u.test(root));
  let capture: any;
  try { capture = JSON.parse(await readFile(join(root, 'execution-boundary-capture.json'), 'utf8')); }
  catch (error: any) {
    if (error.code !== 'ENOENT') throw error;
    capture = JSON.parse(await readFile(join(root, 'godot-execution-boundary-capture.json'), 'utf8'));
    capture.scenario = 'stable';
  }
  assert.equal(capture.fixtureAuthored, true); assert.equal(capture.paidCalls, 0);
  const db = new DatabaseSync(join(root, 'isolated.sqlite'), { readOnly: true });
  try {
    const get = (kind: string, id: string) => {
      const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
        .get(kind, id, capture.owner) as { data: string } | undefined;
      assert(row, kind + '/' + id); return JSON.parse(row.data);
    };
    const job = get('playtest', capture.job.id);
    assert.deepEqual(job, { ...capture.job, ownerId: capture.owner });
    let chars = 0, full = '';
    for (const page of capture.pages) {
      assert.equal(page.offset, chars);
      assert.equal(page.historicalOnly, true); assert.equal(page.grantsAcceptance, false);
      assert(page.text.length <= 3000);
      full += page.text; chars += page.text.length;
      assert.equal(page.snapshot, hash(capture.original));
      assert.equal(page.nextOffset, page.complete ? null : chars);
    }
    assert.equal(chars, capture.pages[0].totalChars);
    assert.deepEqual(JSON.parse(full), capture.original);
    const scope = { ownerId: capture.owner, projectId: capture.projectId, sessionId: capture.sessionId,
      runId: capture.runId, playtestId: job.id };
    for (const phase of ['start', 'finish']) {
      const original = capture.original[phase], pointer = job.executionBoundary[phase];
      assert.equal(original.protocol, 'playtest-execution-' + phase + '-v1');
      assert.equal(original.id, pointer.ref); assert.equal(original.sha256, pointer.sha256);
      assert.deepEqual(get(original.protocol, original.id), original);
      const { id, sha256, ...body } = original;
      assert.equal(hash(body), sha256);
      assert.equal(id, hash([original.protocol, capture.owner, sha256]));
      assert.deepEqual(original.scope, scope);
      assert.equal(original.grantsAcceptance, false); assert.equal(original.grantsPermissions, false);
    }
    const { start, finish } = capture.original;
    assert.deepEqual(finish.start, job.executionBoundary.start);
    assert.equal(finish.status, job.executionBoundary.status);
    assert.equal(finish.outcome, job.status);
    const manifest = (source: any) => {
      assert.equal(source.excludedCount, 0); assert.deepEqual(source.excluded, []);
      assert.equal(hash(source.files), source.sha256);
      assert.equal(source.totalBytes, source.files.reduce((sum: number, file: any) => sum + file.bytes, 0));
      let previous = '';
      for (const file of source.files) {
        assert(file.path > previous); previous = file.path;
        assert(!file.path.startsWith('/') && !file.path.split('/').some((p: string) =>
          !p || p === '..' || p.startsWith('.') || /password|secret|credential/iu.test(p)));
        assert(/^[a-f0-9]{64}$/u.test(file.sha256));
      }
    };
    for (const source of [start.capture.source, finish.capture.source, finish.runtimeSnapshot]) manifest(source);
    let originalSourceRoot: string;
    if (job.engineJobId) {
      const { id: _, ...snapshot } = get('engine-input', job.engineJobId);
      assert.deepEqual(snapshot, finish.runtimeSnapshot);
      originalSourceRoot = get('project', job.projectId).root;
    } else {
      const preview = get('game-preview', job.previewId);
      assert.deepEqual(preview.snapshot, finish.runtimeSnapshot);
      originalSourceRoot = join(preview.folder, 'project');
    }
    for (const file of finish.runtimeSnapshot.files) {
      const path = join(originalSourceRoot, file.path), info = await lstat(path);
      assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1);
      const bytes = await readFile(path);
      assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
    }
    const directory = join(root, 'playtests', capture.owner, job.id);
    let physicalCount: number;
    if (job.engineJobId) {
      const engine = get('engine-job', job.engineJobId);
      assert.equal(engine.status, 'completed'); assert.equal(engine.snapshot.sha256, job.sourceSha256);
      const metadata = engine.artifacts.find((a: any) => a.path === 'playtest-observations.json');
      assert(metadata);
      const bytes = await readFile(join(root, 'engine-jobs', sha(capture.owner), engine.id, 'artifacts', metadata.sha256));
      assert.equal(sha(bytes), metadata.sha256); assert.equal(bytes.length, metadata.bytes);
      const observations = JSON.parse(bytes.toString());
      assert.equal(observations.length, 3);
      for (const [index, observed] of observations.entries()) {
        assert.equal(observed.state.driver_inputs, index);
        const command = get('godot-playtest-input', engine.id + ':' + engine.id + ':' + observed.id);
        assert.equal(command.jobId, engine.id); assert.equal(command.observationId, engine.id + ':' + observed.id);
        if (index < 2) {
          assert.equal(command.state, 'completed'); assert.equal(command.actionId, 'advance');
          assert(observed.actions.some((action: any) => action.id === 'advance' && action.key === 'SPACE'));
          assert.equal(observations[index + 1].engineFrame - observed.engineFrame, 2);
        } else assert.equal(command.quit, true);
      }
      physicalCount = 2;
      for (const frame of job.captures) {
        const bytes = await readFile(join(directory, frame.id + '.jpg'));
        assert.equal(sha(bytes), frame.sha256);
      }
    } else {
      const inputs = await readFile(join(directory, 'browser-inputs.json'));
      assert.equal(sha(inputs), job.browserInputLog.sha256);
      const archive = JSON.parse(inputs.toString());
      assert.equal(archive.playtestId, job.id); assert.equal(archive.sourceSha256, job.sourceSha256);
      const physical = archive.receipts.filter((receipt: any) =>
        receipt.command?.operation === 'PRESS_KEY' && receipt.provenance === 'host-browser-rpc');
      const interrupted = ['signal-interruption', 'user-stop'].includes(capture.scenario);
      assert.equal(physical.length, interrupted ? 1 : 2);
      assert(physical.every((receipt: any) => receipt.command.key === 'Space' &&
        receipt.rpcCommandId > 0 && receipt.afterObservationId !== receipt.observationId &&
        BigInt(receipt.endedMonotonicNs) >= BigInt(receipt.startedMonotonicNs)));
      physicalCount = physical.length;
      if (interrupted) {
        assert.deepEqual(capture.interruption, { kind: capture.scenario, afterInputActions: 1, jobId: job.id });
        assert.equal(job.status, 'interrupted');
        assert.equal(job.inputActions, 1);
        assert(!job.browserInputRecipe && !job.stopEvidence?.satisfied);
        assert.equal(finish.status, 'unknown');
        assert.equal(finish.reason, 'execution-not-passed');
        const goals = db.prepare("SELECT data FROM records WHERE kind='agent-goal' AND owner=?")
          .all(capture.owner) as { data: string }[];
        assert.equal(goals.length, 1);
        assert.equal(JSON.parse(goals[0].data).status, 'active');
      }
    }
    const traceBytes = await readFile(join(directory, 'trace.json'));
    const trace = JSON.parse(traceBytes.toString());
    assert.equal(sha(traceBytes), finish.artifacts.traceSha256);
    assert(trace.some((item: any) => item.result?.sourceSha256 === job.sourceSha256 &&
      item.result.status === job.status));
    const inputs = await readFile(join(directory, job.engineJobId ? 'native-recipe.json' : 'browser-inputs.json'));
    assert.equal(sha(inputs), finish.artifacts.inputSha256);
    const request = get(job.engineJobId ? 'godot-playtest-request' : 'browser-playtest-request', job.id);
    assert.equal(hash(request.request), request.sha256);
    assert.equal(request.sha256, job.engineJobId ? job.nativeRequestSha256 : job.browserRequestSha256);
    assert.equal(request.sha256, finish.artifacts.requestSha256);
    for (const normative of capture.normativeBefore) {
      assert.deepEqual(get('goal-contract', normative.id), normative);
      const { sha256, ...body } = normative;
      assert.equal(hash(body), sha256);
    }
    if (capture.scenario === 'stable') {
      assert.equal(finish.status, 'stable'); assert.equal(job.status, 'passed');
      assert.deepEqual(start.capture.source, finish.capture.source);
      assert.deepEqual(start.capture.source, finish.runtimeSnapshot);
      assert.deepEqual(start.capture.context, finish.capture.context);
      assert.deepEqual(start.capture.context.lineage.contracts, capture.normativeBefore);
      assert.equal(hash(start.capture.context.environment), start.capture.context.environmentSha256);
      assert.deepEqual(start.capture.activityBefore, finish.capture.activityAfter);
      assert.equal(start.capture.activityBefore.inFlight, 0);
    } else assert.equal(finish.status, 'unknown');
    if (capture.scenario === 'restored-write') {
      assert.deepEqual(start.capture.source, finish.capture.source);
      assert.notDeepEqual(start.capture.activityBefore, finish.capture.activityAfter);
    }
    if (capture.scenario === 'environment-change') {
      assert.deepEqual(start.capture.source, finish.capture.source);
      assert.notDeepEqual(start.capture.context.environment, finish.capture.context.environment);
    }
    for (const identity of capture.implementationBefore) {
      assert(/^(?:apps|packages|dist|tests)\//u.test(identity.path));
      const bytes = await readFile(resolve(identity.path));
      assert.equal(sha(bytes), identity.sha256, identity.path);
      assert.equal(bytes.length, identity.bytes, identity.path);
    }
    if (capture.runtime === 'dist') {
      const original = await readFile(resolve('dist/agent/server.js'));
      const adapter = await readFile(join(root, 'installation/dist/agent/original-state.mjs'));
      assert.deepEqual(adapter, Buffer.concat([original, Buffer.from(
        '\nexport {ProjectService,IsolatedExecutor,EngineService,PlaytestService,createPlaytestTools,WorkflowService,gamePlaytestExecutionContext,playtestTraceContext};\n')]));
    }
    results.push({ root, runtime: capture.runtime, scenario: capture.scenario,
      status: finish.status, engine: job.engineJobId ? 'godot' : 'browser',
      physicalInputs: physicalCount, originalPages: capture.pages.length,
      originalRecords: 2, sourceFiles: finish.runtimeSnapshot.files.length,
      implementationIdentities: capture.implementationBefore.length, grantsAcceptance: false });
  } finally { db.close(); }
}
console.log(JSON.stringify({ protocol: 'independent-native-execution-boundary-audit-v1', results,
  wholeGameVerified: false }, null, 2));
