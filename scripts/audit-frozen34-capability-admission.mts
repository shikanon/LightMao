import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { referenceProductionToolEvolutionV34Runtime } from './reference-production-tool-evolution-v34.mts';

// Readonly final original-byte audit, no replay, model, Store or game writer.
const { values } = parseArgs({ options: {
  root: { type: 'string' }, 'core-b-root': { type: 'string' }, 'handoff-root': { type: 'string' },
  output: { type: 'string' },
} });
assert(values.root && values['core-b-root'] && values['handoff-root'] && values.output);
const root = resolve(values.root), coreBRoot = resolve(values['core-b-root']), handoffRoot = resolve(values['handoff-root']);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const artifacts = new Map<string, { path: string; sha256: string; bytes: number }>();
async function bytes(path: string, expected?: string) {
  path = resolve(path); const value = await readFile(path), digest = sha(value);
  if (expected) assert.equal(digest, expected, 'Original changed: ' + path);
  artifacts.set(path, { path, sha256: digest, bytes: value.length }); return value;
}
async function load(path: string, expected?: string) { return JSON.parse((await bytes(path, expected)).toString()); }
const runtime = await authenticateReferenceRuntime(
  '/private/tmp/lightmao-engine-evaluation-tools/evaluated-runtime-34', referenceProductionToolEvolutionV34Runtime);
function identity(e: any) {
  const r = e.evaluatedRuntime ?? e.runtime; assert(r);
  for (const key of ['root', 'sha256', 'fileCount']) assert.equal(r[key], (runtime as any)[key]);
  if (e.exitAuthentication) {
    assert.equal(e.exitAuthentication.root, runtime.root); assert.equal(e.exitAuthentication.sha256, runtime.sha256);
  }
}
async function databases(e: any) {
  for (const d of e.databases ?? (e.database ? [e.database] : [])) await bytes(d.path, d.sha256);
}
const admission = await load('docs/frozen34-native-admission-20261114.json');
const input = await load(join(root, 'admission-input.json'));
assert.equal(input.capabilityEvolutionProfile, 'godot-produced-signal-v34');
identity(admission); assert.equal(admission.evidenceFiles.length, 99);
for (const f of admission.evidenceFiles) assert.equal((await bytes(f.path, f.sha256)).length, f.bytes);
for (const key of ['fullGoalComplete', 'grantsAcceptance']) assert.equal(admission[key], false);
assert.equal(admission.paidCalls, 0); assert.equal(admission.evaluatedCaseWrites, 0);
const groups: any[] = [];
for (const [name, expected] of [
  ['core-a', 8], ['core-b', 29], ['production', 4], ['images', 2], ['inboxes', 2],
  ['stopped', 19], ['interruption', 4], ['diagnostics', 5], ['packaged-child', 1],
] as const) {
  const manifest = await load(join(name === 'core-b' ? coreBRoot : root, name, 'manifest.json'));
  identity(manifest); assert.equal(manifest.allPassed, true);
  assert.equal(manifest.paidCalls, 0); assert.equal(manifest.evaluatedCaseWrites, 0);
  let count = 0;
  for (const r of manifest.runs) {
    assert.equal(r.status, 0); assert.equal(r.validated, true); assert.equal(r.runtimeSha256, runtime.sha256);
    const log = (await bytes(r.log)).toString();
    for (const [label, n] of [['pass', r.expectedTests], ['fail', 0], ['skipped', 0], ['cancelled', 0]])
      assert.match(log, new RegExp('ℹ ' + label + ' ' + n + '(?:\\r?\\n|$)', 'u'));
    count += r.expectedTests;
    for (const p of r.evidence) identity(await load(p));
  }
  assert.equal(count, expected); groups.push({ name, root: name === 'core-b' ? coreBRoot : root,
    cases: count, skipped: 0 });
}
assert.equal(groups.reduce((n, g) => n + g.cases, 0), 74);
const audioManifest = await load(join(root, 'audio/manifest.json'));
assert.equal(audioManifest.passed, true); assert.equal(audioManifest.runtimeSha256, runtime.sha256);
for (const [name, expected] of [['exact', 4], ['fidelity', 1], ['inbox-original-source', 1]] as const) {
  const run = audioManifest.runs.find((r: any) => r.name === name);
  assert.equal(run.status, 0); assert.equal(run.expectedTests, expected);
  const log = (await bytes(run.log, run.logSha256)).toString();
  for (const [label, n] of [['pass', expected], ['fail', 0], ['skipped', 0], ['cancelled', 0]])
    assert.match(log, new RegExp('ℹ ' + label + ' ' + n + '(?:\\r?\\n|$)', 'u'));
}
const exact = await load('docs/reference-audio-exact-main-frozen34-audit-20261114.json');
const fidelity = await load('docs/reference-audio-fidelity-main-frozen34-audit-20261114.json');
const consumers = await load('docs/reference-audio-consumers-frozen34-audit-20261114.json');
for (const r of [exact, fidelity, consumers]) {
  assert.equal(r.verified, true); assert.equal(r.paidCalls, 0);
  assert.equal(r.originalDatabasesUnchanged, true); assert.equal(r.fullGameFidelityAcceptance, false);
  await databases(r);
}
identity(exact); identity(fidelity); assert.equal(consumers.databases.length, 12);
for (const p of consumers.proofs) identity(p);
assert.deepEqual(exact.proofs.map((p: any) => p.kind), ['joint-same-time', 'joint-delayed', 'nonzero', 'user-mp4']);
assert.equal(fidelity.twoClipRequests, 2);
const inbox = await load(join(root, 'audio/window-v3-inbox.json')); identity(inbox);
assert.equal(inbox.verified, true); assert.equal(inbox.nativeJob.status, 'completed');
assert.equal(inbox.mainInboxes.length, 12); assert.equal(inbox.reportInboxes.length, 3);
assert.equal(inbox.audioWires.length, 1);
assert.equal(inbox.nativeJob.inputManifest[0].clock.sourceSha256,
  sha(await bytes('/tmp/lm-reference-audio-fidelity-main-sET3CD/input/overlap.nut')));
const signal = await load('docs/godot-produced-signal-frozen34-audit-20261114.json'); identity(signal);
assert.equal(signal.passed, true); assert.equal(signal.fullGoalComplete, false); assert.equal(signal.grantsAcceptance, false);
for (const f of signal.artifacts) assert.equal((await bytes(f.path, f.sha256)).length, f.bytes);
assert.equal(signal.probeScopes.frozenServiceJobs, 3);
assert.equal(signal.probeScopes.directHelperJobs, 11); assert.equal(signal.probeScopes.directHelperRuntimeIdentityRecorded, false);
assert.deepEqual([signal.serviceChain.traceEvents, signal.serviceChain.archives, signal.serviceChain.requests,
  signal.serviceChain.originalHttpBodies], [225, 16, 18, 36]);
for (const key of ['childReadOnly', 'retiredHistoricalProbe', 'completionDiagnosticRejected', 'actualSkillPageConsumed'])
  assert.equal(signal.serviceChain[key], true);
const compiler = await load('docs/godot-independent-script-check-frozen34-audit-20261114.json');
assert.equal(compiler.verified, true); assert.equal(compiler.fullGoalComplete, false);
const mainCompiler = compiler.cases.find((c: any) => !c.control); identity(mainCompiler);
const mainOriginal = await load(mainCompiler.evidence, mainCompiler.evidenceSha256); identity(mainOriginal);
assert.equal(mainOriginal.stage, 11); await databases(mainOriginal);
const handoff = await load('docs/godot-compiler-handoff-frozen34-audit-20261114.json');
assert.equal(handoff.fullGoalComplete, false); assert.equal(handoff.grantsAcceptance, false);
const currentHandoff = handoff.cases.find((c: any) => !c.control && c.actualNativeInput); identity(currentHandoff);
const childOriginal = await load(currentHandoff.evidence, currentHandoff.evidenceSha256); identity(childOriginal);
assert.equal(childOriginal.passed, true); await databases(childOriginal);
assert.deepEqual([childOriginal.nativeInput.after.state.count, childOriginal.nativeInput.after.state.driver_inputs], [1, 1]);
assert.equal(currentHandoff.nativeInputInitiator, 'host-test-driver-after-Main-run');
const boundaries = handoff.cases.find((c: any) => c.fixtureRejectionAssertions);
assert.equal(boundaries.fixtureRejectionAssertions, 16); assert.equal(boundaries.evaluatedRuntime.mode, 'working-tree');
await databases(await load(boundaries.evidence, boundaries.evidenceSha256));
const handoffManifest = await load(join(handoffRoot, 'handoff/manifest.json'));
assert.equal(handoffManifest.passed, true); assert.equal(handoffManifest.runs[0].expectedTests, 2);
await bytes(handoffManifest.runs[0].log, handoffManifest.runs[0].logSha256);
const profile = await load('docs/frozen34-tool-profile-verification-20261114.json'); identity(profile);
assert.equal(profile.declarationAssertions, 42); assert.equal(profile.routerRefusals.length, 15);
for (const f of profile.artifacts) await bytes(f.path, f.sha256);
for (const r of profile.routerRefusals) {
  assert.notEqual(r.status, 0); assert.equal(r.passingReportCreated, false); await bytes(r.log, r.logSha256);
}
// Failed first executions remain failures, separate from fresh successful groups.
const failedCore = await load(join(root, 'core-b/manifest.json'));
assert.equal(failedCore.allPassed, false); assert.equal(failedCore.runs[0].status, 1);
const failedCoreLog = (await bytes(failedCore.runs[0].log)).toString();
assert.match(failedCoreLog, /ℹ pass 27\n/u); assert.match(failedCoreLog, /ℹ fail 2\n/u);
const failedHandoff = await load(join(root, 'handoff/manifest.json'));
assert.equal(failedHandoff.passed, false); assert.equal(failedHandoff.runs[0].status, 1);
await bytes(failedHandoff.runs[0].log, failedHandoff.runs[0].logSha256);
for (const p of ['/private/tmp/lm-godot-compiler-handoff-Krjlt4/evidence.json',
  '/private/tmp/lm-native-motion-assembly-185k3f/evidence.private.json',
  '/private/tmp/lm-source-integration-native-whnr53/native-evidence.private.json']) {
  const e = await load(p); identity(e); assert.deepEqual(e.errors, []); await databases(e);
}
const checks = await load(join(root, 'release-checks-final/manifest.json')); identity(checks);
assert.equal(checks.allPassed, true); assert.equal(checks.checks.length, 4);
assert.equal(checks.buildFilesMatchFrozen, runtime.fileCount);
for (const c of checks.checks) { assert.equal(c.status, 0); await bytes(c.log, c.logSha256); }
await bytes(checks.completeBuildLog.path, checks.completeBuildLog.sha256);
const manifest = await load(join(runtime.root, 'runtime-manifest.json'), checks.runtimeManifestSha256);
for (const f of manifest.files) await bytes(f.path, f.sha256);
assert.deepEqual(checks.prior.map((p: any) => p.version), [32, 33]);
const priorAdmissionPins: Record<number, string> = {
  32: '4b1cbe71e3681f31a2821eafc0045699c82dd9b3eda0ed1827d024d9a4f2a19b',
  33: 'c6a43c0de4c91ce62738886c568efc0a483d8f3b8056d46d29a11b00ed44155a',
};
for (const p of checks.prior) {
  assert.equal(p.admissionSha256, priorAdmissionPins[p.version]);
  await authenticateReferenceRuntime(p.runtime.root, p.runtime.sha256);
  await bytes('docs/frozen' + p.version + '-native-admission-20261114.json', p.admissionSha256);
}
assert.equal(sha(await bytes('examples/游戏录屏.mp4')), '5f6dc41f09315012bdfa5db7ebf7b60297c342e3c871215a23d92ff3b9ca5b29');
const budgetLogPath = '/Users/bytedance/Library/Application Support/Trae CN/ModularData/ai-agent/command-execution/0a161cdfbd2c5c26cfdbcba7691ddb24/output.log';
const budgetLog = await bytes(budgetLogPath);
assert.match(budgetLog.toString(), /ℹ pass 14\n/u); assert.match(budgetLog.toString(), /ℹ fail 1\n/u);
const budgetMatch = /AssertionError \[ERR_ASSERTION\]: (\{[^\n]*\})/u.exec(budgetLog.toString()); assert(budgetMatch);
const budgetFailure = JSON.parse(budgetMatch[1]);
assert.equal(budgetFailure.status, 'failed');
assert.equal(budgetFailure.historyContext.modelContextWindowTokens, 64000);
assert.equal(budgetFailure.historyContext.outputReserveTokens, 8192);
assert(budgetFailure.error.includes('超出上下文预算'));
await writeFile(resolve(values.output), JSON.stringify({
  protocol: 'lightmao-frozen34-capability-admission-audit-v1', runtime, capabilityAdmissionComplete: true,
  groups, nativeCases: 74, authenticatedNativeEvidenceFiles: 99, audioCases: 6,
  originalAudioConsumerDatabasesUnchanged: 12, signalSupplement: { ...signal.probeScopes, chain: signal.serviceChain },
  compilerSupplements: { main: mainCompiler, childMain: currentHandoff, directBoundaryAssertions: 16 },
  toolProfile: { declarationAssertions: 42, routerRefusals: 15 }, failedExecutionsPreserved: 3,
  failedExecutionsCountedAsPassed: false, buildFilesMatchFrozen: runtime.fileCount,
  artifacts: [...artifacts.values()], paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false,
  separateContextFailure: { log: budgetLogPath, logSha256: sha(budgetLog),
    contextWindowTokens: 64000, outputReserveTokens: 8192, countedAsPassed: false,
    currentFailureDatabaseAvailability: 'not-attested' },
  exitAuthentication: await authenticateReferenceRuntime(runtime.root, runtime.sha256),
  unmetUserRequirements: ['真实模型通过简单录屏指令自主完成原游戏', '整局实际可玩性达标',
    '同阶段像素达标', '连续动作达标', '全部原音轨达标', '声音事件语义与游戏动作同步达标'],
  limitations: ['Loopback replies are explicit unbilled fixtures.',
    'Producer method calls, host inputs and compilation cannot prove game fidelity.',
    'Direct EngineService fixture did not record a runtime identity.',
    'The original 64K context-budget failure remains separate.'],
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), nativeCases: 74, audioCases: 6,
  artifacts: artifacts.size, capabilityAdmissionComplete: true, fullGoalComplete: false }));
