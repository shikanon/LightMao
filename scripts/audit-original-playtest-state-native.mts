// Original physical archive and SQLite audit. No product service, schema,
// formatter or test helper supplies assertions; no media/model request occurs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  source: { type: 'string' }, built: { type: 'string' }, output: { type: 'string' },
} });
assert(values.source && values.built && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, { path: string; bytes: number; sha256: string }>();
async function read(path: string) {
  path = resolve(path);
  const before = await lstat(path);
  assert(before.isFile() && !before.isSymbolicLink() && before.nlink === 1, path);
  const bytes = await readFile(path), after = await lstat(path);
  for (const key of ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'] as const)
    assert.equal(before[key], after[key], path + ':' + key);
  const previous = originals.get(path);
  if (previous) assert.equal(sha(bytes), previous.sha256);
  else originals.set(path, { path, bytes: bytes.length, sha256: sha(bytes) });
  return bytes;
}
const json = async (path: string) => JSON.parse((await read(path)).toString('utf8'));
const cases: unknown[] = [];
for (const [runtime, root] of [['source', values.source!], ['dist', values.built!]] as const) {
  assert(basename(resolve(root)).startsWith('lm-phase-evidence-') &&
    /^\/(?:private\/)?tmp\/lm-phase-evidence-[A-Za-z0-9]+$/u.test(root),
  'Only retained free fixture roots');
  const evidence = await json(join(root, 'original-state-capture.json'));
  assert.equal(evidence.protocol, 'original-state-native-capture-v1');
  assert.equal(evidence.runtime, runtime);
  const dbPath = join(root, 'isolated.sqlite');
  await read(dbPath);
  assert.equal((await readFile(dbPath + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let rows: any[];
  try {
    rows = db.prepare('SELECT kind,id,data FROM records WHERE owner=? ORDER BY rowid')
      .all(evidence.owner).map((row: any) => ({ ...row, value: JSON.parse(row.data) }));
  } finally { db.close(); }
  const get = (kind: string, id: string) => {
    const found = rows.filter(row => row.kind === kind && row.id === id);
    assert.equal(found.length, 1, kind + ':' + id);
    assert.equal(found[0].value.id, id);
    return found[0].value;
  };
  const job = get('playtest', evidence.job.id);
  assert.equal(JSON.stringify(job), evidence.originalJob);
  const { ownerId: _owner, ...publicJob } = job;
  assert.deepEqual(publicJob, evidence.job);
  assert.equal(job.projectId, evidence.projectId); assert.equal(job.sessionId, evidence.sessionId);
  assert.equal(job.runId, evidence.runId); assert.equal(job.status, 'passed');
  assert(job.endedAt && job.stopEvidence.satisfied);
  assert.equal(job.inputActions, 2); assert.deepEqual(job.requestIds, []);
  const request = get('browser-playtest-request', job.id);
  assert.deepEqual(request, evidence.savedRequest);
  assert.equal(digest(request.request), request.sha256);
  assert.equal(request.sha256, job.browserRequestSha256);
  for (const key of ['projectId', 'sessionId', 'runId'] as const)
    assert.equal(request[key], job[key]);
  assert.deepEqual(evidence.refusedRequest, { ...request, sha256: 'f'.repeat(64) });
  const directory = join(root, 'playtests', evidence.owner, job.id);
  const inputBytes = await read(join(directory, 'browser-inputs.json'));
  assert.equal(inputBytes.length, job.browserInputLog.bytes);
  assert.equal(sha(inputBytes), job.browserInputLog.sha256);
  const input = JSON.parse(inputBytes.toString('utf8'));
  assert.equal(input.version, 'browser-input-archive-v1');
  assert.equal(input.playtestId, job.id);
  for (const key of ['projectId', 'sessionId', 'runId', 'sourceSha256'] as const)
    assert.equal(input[key], job[key]);
  const traceBytes = await read(join(directory, 'trace.json'));
  const trace = JSON.parse(traceBytes.toString('utf8'));
  const observations = new Map<string, any>();
  for (const row of trace) for (const key of [
    'observation', 'after', 'stopMatch', 'stopHoldObservation', 'finalObservation',
    'openingControlsResampled', 'observedState',
  ]) if (row[key]?.id) {
    const observation = row[key], prior = observations.get(observation.id);
    if (prior) assert.deepEqual(observation.gameState, prior.gameState);
    observations.set(observation.id, observation);
  }
  const executed = trace.filter((row: any) => row.executed);
  assert.equal(input.receipts.length, 2); assert.equal(executed.length, 2);
  for (const [index, receipt] of input.receipts.entries()) {
    assert.equal(receipt.protocol, 'browser-input-receipt-v1');
    assert.equal(receipt.provenance, 'host-browser-rpc');
    assert.equal(receipt.commandIndex, index + 1);
    assert.equal(receipt.command.operation, 'PRESS_KEY'); assert.equal(receipt.command.key, 'Space');
    assert.equal(receipt.command.holdMs, 20);
    assert(BigInt(receipt.endedMonotonicNs) >= BigInt(receipt.startedMonotonicNs));
    const before = observations.get(receipt.observationId);
    const after = observations.get(receipt.afterObservationId);
    assert(before && after && before.id !== after.id);
    assert.equal(before.gameState.inputs, index); assert.equal(after.gameState.inputs, index + 1);
    assert(before.actions.some((action: any) => action.id === receipt.command.actionId &&
      action.operation === receipt.command.operation));
    assert.deepEqual(executed[index].receipt, receipt);
    assert.equal(executed[index].after.id, after.id);
    if (index) {
      const previous = input.receipts[index - 1];
      assert(receipt.rpcCommandId > previous.rpcCommandId);
      assert.equal(receipt.sourceWebContentsId, previous.sourceWebContentsId);
      assert(BigInt(receipt.startedMonotonicNs) >= BigInt(previous.endedMonotonicNs));
    }
  }
  const selections = new Set<string>();
  for (const page of evidence.originalPages) {
    assert.equal(page.protocol, 'playtest-original-state-page-v1');
    assert.equal(page.status, 'observed');
    assert.equal(page.grantsAcceptance, false); assert.equal(page.grantsPermissions, false);
    assert.equal(page.wholeGameVerified, false); assert.equal(page.provenance, 'game-declared-untrusted');
    assert.equal(page.playtestId, job.id);
    for (const key of ['projectId', 'sessionId', 'runId', 'sourceSha256'] as const)
      assert.equal(page[key], job[key]);
    assert.equal(page.parent.requestSha256, request.sha256);
    assert.equal(page.parent.inputSha256, sha(inputBytes));
    assert.equal(page.parent.traceSha256, sha(traceBytes));
    assert(/^(?:stop-match|stop-after|assertion-0|capture-target-0-hit)\.json$/u
      .test(page.original.ref), 'Only the four original host-selected archives');
    const bytes = await read(join(directory, page.original.ref));
    assert(bytes.length <= 32768);
    assert.equal(bytes.length, page.original.bytes); assert.equal(sha(bytes), page.original.sha256);
    assert.equal(page.snapshot, sha(bytes));
    const text = bytes.toString('utf8'), observed = JSON.parse(text);
    assert.equal(page.text, text.slice(page.offset, page.offset + 3000));
    assert.equal(page.totalChars, text.length);
    assert.equal(page.nextOffset, page.offset + page.text.length < text.length
      ? page.offset + page.text.length : null);
    assert.equal(observed.playtestId, job.id);
    for (const key of ['projectId', 'sessionId', 'runId', 'sourceSha256'] as const)
      assert.equal(observed[key], job[key]);
    assert.equal(observed.provenance, 'game-declared-untrusted');
    assert.equal(observed.observationId, page.parent.observationId);
    assert.deepEqual(observed.state, observations.get(observed.observationId)?.gameState);
    const kind = page.selection.kind;
    assert(['stop', 'prerequisite', 'assertion', 'capture-target'].includes(kind));
    assert.equal(observed.state.inputs, ['prerequisite', 'assertion'].includes(kind) ? 1 : 2);
    selections.add(kind);
  }
  assert.equal(selections.size, 4);
  for (const capture of job.captures) {
    const bytes = await read(join(directory, capture.id + '.jpg'));
    assert.equal(bytes.length, capture.bytes); assert.equal(sha(bytes), capture.sha256);
    assert.equal(capture.sourceSha256, job.sourceSha256);
    assert(observations.has(capture.observationId));
    assert.equal(bytes.readUInt16BE(0), 0xffd8);
  }
  const screenshot = await read(join(directory, 'screenshot.png'));
  assert.equal(sha(screenshot), job.screenshotSha256);
  const diagnostics = job.runtimeDiagnostics, viewport = diagnostics.viewportReceipt;
  assert.equal(viewport.version, 'playtest-viewport-v1');
  assert.equal(viewport.sizing, 'content-viewport');
  assert.deepEqual(viewport.requestedViewport, request.request.viewport);
  assert.equal(viewport.innerWidth, request.request.viewport.width);
  assert.equal(viewport.innerHeight, request.request.viewport.height);
  assert.equal(viewport.contentBounds.width, viewport.innerWidth);
  assert.equal(viewport.contentBounds.height, viewport.innerHeight);
  assert(Number.isFinite(viewport.devicePixelRatio) &&
    viewport.devicePixelRatio > 0 && viewport.devicePixelRatio <= 16);
  assert.equal(viewport.viewportMatchesRequest, true);
  assert.equal(viewport.capture.viewportStable, true); assert.equal(viewport.capture.matchesViewport, true);
  assert.equal(viewport.capture.expectedWidth, Math.round(viewport.innerWidth * viewport.devicePixelRatio));
  assert.equal(viewport.capture.expectedHeight, Math.round(viewport.innerHeight * viewport.devicePixelRatio));
  assert.equal(screenshot.readUInt32BE(16), viewport.capture.expectedWidth);
  assert.equal(screenshot.readUInt32BE(20), viewport.capture.expectedHeight);
  assert.equal(viewport.capture.width, screenshot.readUInt32BE(16));
  assert.equal(viewport.capture.height, screenshot.readUInt32BE(20));
  assert.equal(diagnostics.captureSha256, sha(screenshot));
  assert.equal(diagnostics.sourceSha256, job.sourceSha256);
  assert.equal(diagnostics.observationId, job.lastObservation.id);
  assert.deepEqual(trace.findLast((row: any) => row.result)?.runtimeDiagnostics, diagnostics);
  for (const identity of evidence.implementationBefore) {
    assert(typeof identity.path === 'string' &&
      identity.path.split('/').every(part => part && !part.startsWith('.')) &&
      /^(?:apps\/(?:agent|api|desktop)|packages\/shared|dist\/(?:agent|api|runtime)|tests)\/[A-Za-z0-9/_.-]+\.(?:ts|js|cjs|mjs|html)$/u
        .test(identity.path), 'Only declared implementation code and browser assets');
    const bytes = await read(resolve(identity.path));
    assert.equal(bytes.length, identity.bytes); assert.equal(sha(bytes), identity.sha256);
    if (runtime === 'dist' && (
      identity.path.startsWith('apps/desktop/') ||
      ['dist/runtime/file-worker.cjs', 'dist/runtime/project-fingerprint-worker.cjs',
        'dist/agent/isolation-broker.js',
        'dist/agent/engine-worker.js'].includes(identity.path))) {
      assert(bytes.equals(await read(join(root, 'installation', identity.path))),
        'Actual installed runtime copy differs from the original bundle asset');
    }
  }
  if (runtime === 'dist') {
    const original = await read(resolve('dist/agent/server.js'));
    const installed = await read(join(root, 'installation/dist/agent/original-state.mjs'));
    assert(installed.equals(Buffer.concat([original, Buffer.from(
      '\nexport {ProjectService,IsolatedExecutor,EngineService,PlaytestService,createPlaytestTools};\n')])),
    'Actual bundle export adapter contains substituted implementation code');
  }
  for (const kind of ['generation', 'perception-job', 'agent-goal', 'subagent-task'])
    assert.equal(rows.filter(row => row.kind === kind).length, 0);
  cases.push({ runtime, confirmedPhysicalInputs: input.receipts.length,
    originalSelections: selections.size, exactPages: evidence.originalPages.length,
    physicalFrames: job.captures.length + 1, implementationIdentities: evidence.implementationBefore.length,
    sourceSha256: job.sourceSha256, wholeGameVerified: false });
}
for (const original of originals.values())
  assert.equal(sha(await readFile(original.path)), original.sha256);
const report = { protocol: 'original-playtest-state-native-independent-audit-v1',
  passed: true, cases, originals: [...originals.values()], originalBytesUnchanged: true,
  independentBuiltinOnly: true, paidCalls: 0, ordinaryMainSdkSliceOrganizationVerified: false,
  originalExecutionEnvironmentVerified: false, grantsAcceptance: false, wholeGameVerified: false };
await writeFile(resolve(values.output!), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ output: resolve(values.output!), passed: true, cases }));
