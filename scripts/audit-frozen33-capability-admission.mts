import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { referenceProductionToolEvolutionV33Runtime } from './reference-production-tool-evolution-v33.mts';

// Current frozen service evidence only. Reauthenticate retained originals and
// independent audits. No replay, engine, Store, model or evaluated-game writer.
const { values } = parseArgs({ options: { root: { type: 'string' }, output: { type: 'string' } } });
assert(values.root && values.output);
const root = resolve(values.root);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const artifacts = new Map<string, { path: string; sha256: string; bytes: number }>();
async function bytes(path: string, expected?: string) {
  path = resolve(path);
  const value = await readFile(path), digest = sha(value);
  if (expected) assert.equal(digest, expected, 'Original changed: ' + path);
  artifacts.set(path, { path, sha256: digest, bytes: value.length });
  return value;
}
async function load(path: string, expected?: string) { return JSON.parse((await bytes(path, expected)).toString()); }
const runtime = await authenticateReferenceRuntime(
  '/private/tmp/lightmao-engine-evaluation-tools/evaluated-runtime-33', referenceProductionToolEvolutionV33Runtime);
function identity(e: any) {
  const r = e.evaluatedRuntime ?? e.runtime;
  assert(r); assert.equal(r.root, runtime.root); assert.equal(r.sha256, runtime.sha256);
  assert.equal(r.fileCount, runtime.fileCount);
  if (e.exitAuthentication) {
    assert.equal(e.exitAuthentication.root, runtime.root); assert.equal(e.exitAuthentication.sha256, runtime.sha256);
  }
}
const admission = await load('docs/frozen33-native-admission-20261114.json');
const input = await load(join(root, 'admission-input.json'));
assert.deepEqual(input.preflights, ['three', 'godot'].map(n => join(root, 'preflight', n, 'receipt.json')));
assert.equal(input.capabilityEvolutionProfile, 'godot-signal-semantics-v33');
assert.equal(admission.protocol, 'lightmao-runtime-native-admission-audit-v7');
identity(admission); assert.equal(admission.fullGoalComplete, false);
assert.equal(admission.grantsAcceptance, false); assert.equal(admission.paidCalls, 0);
assert.equal(admission.evaluatedCaseWrites, 0); assert.equal(admission.evidenceFiles.length, 99);
for (const f of admission.evidenceFiles) assert.equal((await bytes(f.path, f.sha256)).length, f.bytes);
const groups: any[] = [];
for (const [name, expected] of [
  ['core-a', 8], ['core-b', 29], ['production', 4], ['images', 2], ['inboxes', 2],
  ['stopped', 19], ['interruption', 4], ['diagnostics', 5], ['packaged-child', 1],
] as const) {
  const manifest = await load(join(root, name, 'manifest.json'));
  assert.equal(manifest.protocol, 'lightmao-frozen-native-run-group-v1'); identity(manifest);
  assert.equal(manifest.allPassed, true); assert.equal(manifest.paidCalls, 0);
  assert.equal(manifest.evaluatedCaseWrites, 0);
  let count = 0;
  for (const run of manifest.runs) {
    assert.equal(run.status, 0); assert.equal(run.validated, true); assert.equal(run.runtimeSha256, runtime.sha256);
    const log = (await bytes(run.log)).toString();
    for (const [label, n] of [['pass', run.expectedTests], ['fail', 0], ['skipped', 0], ['cancelled', 0]])
      assert.match(log, new RegExp('ℹ ' + label + ' ' + n + '(?:\\r?\\n|$)', 'u'));
    count += run.expectedTests;
    for (const path of run.evidence) identity(await load(path));
  }
  assert.equal(count, expected); groups.push({ name, cases: count, allPassed: true, skipped: 0 });
}
assert.equal(groups.reduce((n, g) => n + g.cases, 0), 74);
const audio: any[] = [], audioManifest = await load(join(root, 'audio/manifest.json'));
assert.equal(audioManifest.passed, true); assert.equal(audioManifest.runtimeSha256, runtime.sha256);
for (const [name, expected] of [['exact', 4], ['fidelity', 1], ['inbox-original-source', 1]] as const) {
  const run = audioManifest.runs.find((r: any) => r.name === name);
  assert.equal(run.status, 0); assert.equal(run.expectedTests, expected);
  const log = (await bytes(run.log)).toString();
  for (const [label, n] of [['pass', expected], ['fail', 0], ['skipped', 0], ['cancelled', 0]])
    assert.match(log, new RegExp('ℹ ' + label + ' ' + n + '(?:\\r?\\n|$)', 'u'));
  for (const line of log.split('\n').filter(l => l.startsWith('{"receipt":'))) {
    const receipt = await load(JSON.parse(line).receipt); identity(receipt); assert.equal(receipt.paidCalls, 0);
  }
  audio.push({ name, cases: expected, skipped: 0 });
}
const exact = await load('docs/reference-audio-exact-frozen33-main-audit-20261114.json');
const fidelity = await load('docs/reference-audio-fidelity-frozen33-main-audit-20261114.json');
const consumers = await load('docs/reference-audio-consumers-frozen33-20261114.json');
for (const report of [exact, fidelity, consumers]) {
  assert.equal(report.verified, true); assert.equal(report.paidCalls, 0);
  assert.equal(report.originalDatabasesUnchanged, true); assert.equal(report.fullGameFidelityAcceptance, false);
  for (const d of report.databases) await bytes(d.path, d.sha256);
}
identity(exact); identity(fidelity);
assert.deepEqual(exact.proofs.map((p: any) => p.kind), ['joint-same-time', 'joint-delayed', 'nonzero', 'user-mp4']);
assert.equal(fidelity.twoClipRequests, 2); assert.equal(consumers.databases.length, 12);
for (const p of consumers.proofs) identity(p);
const inbox = await load(join(root, 'audio/window-v3-inbox.json'));
identity(inbox); assert.equal(inbox.verified, true); assert.equal(inbox.nativeJob.status, 'completed');
assert.equal(inbox.mainInboxes.length, 12); assert.equal(inbox.reportInboxes.length, 3); assert.equal(inbox.audioWires.length, 1);
assert.equal(inbox.nativeJob.inputManifest[0].clock.sourceSha256,
  sha(await bytes('/tmp/lm-reference-audio-fidelity-main-sET3CD/input/overlap.nut')));
const signal = await load('docs/godot-signal-semantics-frozen33-audit-20261114.json');
identity(signal); assert.equal(signal.passed, true); assert.equal(signal.grantsAcceptance, false);
assert.equal(signal.fullGoalComplete, false); assert.equal(signal.paidCalls, 0); assert.equal(signal.evaluatedCaseWrites, 0);
for (const f of signal.artifacts) assert.equal((await bytes(f.path, f.sha256)).length, f.bytes);
const signalChain = signal.nativeResults.find((r: any) => r.agent);
assert.equal(signalChain.traceEvents, 202); assert.equal(signalChain.archives, 14);
assert.equal(signalChain.gatewayRequests, 16); assert.equal(signalChain.upstreamRequests, 16);
assert.equal(signalChain.childReadOnly, true); assert.equal(signalChain.completionDiagnosticRejected, true);
// Ten direct helper boundaries are intentionally working-tree evidence. Only
// the three Agent jobs belong to the frozen service chain, all process_only.
assert.equal(signal.nativeResults.filter((r: any) => r.id).length, 13);
const signalOriginal = await load('/private/tmp/lm-godot-signal-agent-lnEOTu/evidence.json');
identity(signalOriginal); assert.equal(signalOriginal.childRequests, 6); assert.equal(signalOriginal.mainRequests, 10);
for (const d of signalOriginal.databases) await bytes(d.path, d.sha256);
const compiler = await load('docs/godot-independent-script-check-frozen33-audit-20261114.json');
assert.equal(compiler.verified, true); assert.equal(compiler.fullGoalComplete, false);
const mainCompiler = compiler.cases.find((c: any) => !c.control);
identity(mainCompiler);
const mainOriginal = await load(mainCompiler.evidence, mainCompiler.evidenceSha256);
identity(mainOriginal); assert.equal(mainOriginal.stage, 11);
for (const d of mainOriginal.databases) await bytes(d.path, d.sha256);
const handoff = await load('docs/godot-compiler-handoff-frozen33-audit-20261114.json');
assert.equal(handoff.fullGoalComplete, false); assert.equal(handoff.grantsAcceptance, false);
const currentHandoff = handoff.cases.find((c: any) => !c.control && c.actualNativeInput);
identity(currentHandoff);
const childOriginal = await load(currentHandoff.evidence, currentHandoff.evidenceSha256);
identity(childOriginal); assert.equal(childOriginal.passed, true);
for (const d of childOriginal.databases) await bytes(d.path, d.sha256);
assert.equal(childOriginal.nativeInput.after.state.count, 1);
assert.equal(childOriginal.nativeInput.after.state.driver_inputs, 1);
assert.equal(currentHandoff.nativeInputInitiator, 'host-test-driver-after-Main-run');
const boundary = handoff.cases.find((c: any) => c.fixtureRejectionAssertions);
assert.equal(boundary.evaluatedRuntime.mode, 'working-tree'); assert.equal(boundary.fixtureRejectionAssertions, 16);
const boundaryOriginal = await load(boundary.evidence, boundary.evidenceSha256);
await bytes(boundaryOriginal.database.path, boundary.databaseSha256);
const profile = await load('docs/frozen33-tool-profile-verification-20261114.json');
identity(profile); assert.equal(profile.declarationAssertions, 32); assert.equal(profile.routerRefusals.length, 12);
for (const f of profile.artifacts) await bytes(f.path, f.sha256);
for (const r of profile.routerRefusals) {
  assert.notEqual(r.status, 0); assert.equal(r.passingReportCreated, false); await bytes(r.log, r.logSha256);
}
const checks = await load(join(root, 'release-checks-final-rerun/manifest.json'));
identity(checks); assert.equal(checks.allPassed, true); assert.equal(checks.buildFilesMatchFrozen, runtime.fileCount);
assert.equal(checks.checks.length, 4);
assert.equal((await bytes(checks.completeBuildLog.path, checks.completeBuildLog.sha256)).length,
  checks.completeBuildLog.bytes);
for (const c of checks.checks) { assert.equal(c.status, 0); await bytes(c.log, c.logSha256); }
const manifest = await load(join(runtime.root, 'runtime-manifest.json'), checks.runtimeManifestSha256);
for (const f of manifest.files) await bytes(f.path, f.sha256);
await authenticateReferenceRuntime(checks.priorRuntime.root, checks.priorRuntime.sha256);
await bytes('docs/frozen32-native-admission-20261114.json', checks.priorAdmissionSha256);
for (const name of ['main', 'handoff']) await bytes(join(root, 'compiler', name + '.log'));
await bytes(join(root, 'release-checks-final-command.log'));
await writeFile(resolve(values.output), JSON.stringify({
  protocol: 'lightmao-frozen33-capability-admission-audit-v1', runtime, capabilityAdmissionComplete: true,
  groups, nativeCases: 74, authenticatedNativeEvidenceFiles: 99, audio, audioCases: 6,
  originalAudioConsumerDatabasesUnchanged: 12,
  signalSupplement: { frozenAgentJobs: 3, directBoundaryJobs: 10, directMode: 'working-tree',
    chain: signalChain, grantsAcceptance: false },
  compilerSupplements: { main: mainCompiler, childMain: currentHandoff,
    boundaries: { assertions: 16, mode: 'working-tree', separateFromFrozenServiceEvidence: true } },
  toolProfile: { declarationAssertions: 32, routerRefusals: 12 },
  buildFilesMatchFrozen: runtime.fileCount, artifacts: [...artifacts.values()],
  originalCapsPromptsAndRecordingPreserved: true, paidCalls: 0, evaluatedCaseWrites: 0,
  exitAuthentication: await authenticateReferenceRuntime(runtime.root, runtime.sha256), fullGoalComplete: false,
  unmetUserRequirements: ['真实模型通过简单录屏指令自主完成原游戏', '整局实际可玩性达标',
    '同阶段像素达标', '连续动作达标', '全部原音轨达标', '声音事件语义与游戏动作同步达标'],
  limitations: ['Native loopback replies are explicit protocol fixtures.',
    'Host-injected signals, authored inputs and compiler checks cannot accept recording fidelity.',
    'The original 64K custom-model context-budget failure remains separate.'],
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), nativeCases: 74, audioCases: 6,
  artifacts: artifacts.size, capabilityAdmissionComplete: true, fullGoalComplete: false }));
