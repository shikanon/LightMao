import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { referenceProductionToolEvolutionV32Runtime } from './reference-production-tool-evolution-v32.mts';

// A current-state requirement audit. It authenticates retained independent
// original-byte audits and their exact source records; no fixture replay,
// engine execution, provider, Store, case repair or completion grant.
const { values } = parseArgs({ options: { root: { type: 'string' }, output: { type: 'string' } } });
assert(values.root && values.output);
const root = resolve(values.root);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const artifacts = new Map<string, { path: string; sha256: string; bytes: number }>();
async function bytes(path: string, expected?: string) {
  path = resolve(path);
  const b = await readFile(path), h = sha(b);
  if (expected) assert.equal(h, expected, 'Original artifact changed: ' + path);
  artifacts.set(path, { path, sha256: h, bytes: b.length });
  return b;
}
async function load(path: string) { return JSON.parse((await bytes(path)).toString()); }
const runtime = await authenticateReferenceRuntime(
  '/private/tmp/lightmao-engine-evaluation-tools/evaluated-runtime-32',
  referenceProductionToolEvolutionV32Runtime);
function identity(e: any) {
  const r = e.evaluatedRuntime ?? e.runtime;
  assert(r); assert.equal(r.root, runtime.root); assert.equal(r.sha256, runtime.sha256);
  assert.equal(r.fileCount, runtime.fileCount);
  if (e.exitAuthentication) {
    assert.equal(e.exitAuthentication.root, runtime.root);
    assert.equal(e.exitAuthentication.sha256, runtime.sha256);
  }
}
const admission = await load('docs/frozen32-native-admission-20261114.json');
const originalInput = await load(join(root, 'admission-input.json'));
const correctedInput = await load(join(root, 'admission-input-corrected.json'));
assert.deepEqual({ ...originalInput, preflights: correctedInput.preflights }, correctedInput);
assert.deepEqual(correctedInput.preflights, ['three', 'godot'].map(n =>
  join(root, 'preflight', n, 'receipt.json')));
assert.equal(admission.protocol, 'lightmao-runtime-native-admission-audit-v7');
identity(admission); assert.equal(admission.fullGoalComplete, false);
assert.equal(admission.grantsAcceptance, false); assert.equal(admission.paidCalls, 0);
assert.equal(admission.evaluatedCaseWrites, 0);
assert.equal(admission.evidenceFiles.length, 99);
for (const f of admission.evidenceFiles) {
  const original = await bytes(f.path, f.sha256);
  assert.equal(original.length, f.bytes);
}
const groups: any[] = [];
for (const [name, expected] of [
  ['core-a', 8], ['core-b', 29], ['production', 4], ['images', 2], ['inboxes', 2],
  ['stopped', 19], ['interruption', 4], ['diagnostics', 5], ['packaged-child', 1],
] as const) {
  const manifest = await load(join(root, name, 'manifest.json'));
  assert.equal(manifest.protocol, 'lightmao-frozen-native-run-group-v1');
  identity(manifest); assert.equal(manifest.allPassed, true);
  assert.equal(manifest.paidCalls, 0); assert.equal(manifest.evaluatedCaseWrites, 0);
  let count = 0;
  for (const run of manifest.runs) {
    assert.equal(run.status, 0); assert.equal(run.validated, true);
    assert.equal(run.runtimeSha256, runtime.sha256);
    const log = (await bytes(run.log)).toString();
    for (const [label, n] of [['pass', run.expectedTests], ['fail', 0], ['skipped', 0], ['cancelled', 0]])
      assert.match(log, new RegExp('ℹ ' + label + ' ' + n + '(?:\\r?\\n|$)', 'u'));
    count += run.expectedTests;
    for (const path of run.evidence) identity(await load(path));
  }
  assert.equal(count, expected);
  groups.push({ name, cases: count, allPassed: true, skipped: 0 });
}
assert.equal(groups.reduce((n, g) => n + g.cases, 0), 74);
const audio: any[] = [];
for (const [name, expected] of [['exact', 4], ['fidelity', 1], ['inbox-original-source', 1]] as const) {
  const log = (await bytes(join(root, 'audio', name + '.log'))).toString();
  for (const [label, n] of [['pass', expected], ['fail', 0], ['skipped', 0], ['cancelled', 0]])
    assert.match(log, new RegExp('ℹ ' + label + ' ' + n + '(?:\\r?\\n|$)', 'u'));
  for (const line of log.split('\n').filter(l => l.startsWith('{"receipt":'))) {
    const item = JSON.parse(line), receipt = await load(item.receipt);
    identity(receipt); assert.equal(receipt.paidCalls, 0);
  }
  audio.push({ name, cases: expected, skipped: 0 });
}
const exact = await load('docs/reference-audio-exact-frozen32-main-audit-20261114.json');
const fidelity = await load('docs/reference-audio-fidelity-frozen32-main-audit-20261114.json');
const consumers = await load('docs/reference-audio-consumers-frozen32-20261114.json');
for (const report of [exact, fidelity, consumers]) {
  assert.equal(report.verified, true); assert.equal(report.paidCalls, 0);
  assert.equal(report.originalDatabasesUnchanged, true);
  assert.equal(report.fullGameFidelityAcceptance, false);
  for (const d of report.databases) await bytes(d.path, d.sha256);
}
identity(exact); identity(fidelity);
assert.equal(exact.proofs.length, 4);
assert.deepEqual(exact.proofs.map((p: any) => p.kind),
  ['joint-same-time', 'joint-delayed', 'nonzero', 'user-mp4']);
assert.equal(fidelity.twoClipRequests, 2);
assert.equal(consumers.databases.length, 12);
for (const p of consumers.proofs) identity(p);
const inbox = await load(join(root, 'audio/window-v3-inbox.json'));
identity(inbox); assert.equal(inbox.verified, true);
assert.equal(inbox.nativeJob.status, 'completed');
assert.equal(inbox.mainInboxes.length, 12); assert.equal(inbox.reportInboxes.length, 3);
assert.equal(inbox.audioWires.length, 1);
const originalAudio = await bytes('/tmp/lm-reference-audio-fidelity-main-sET3CD/input/overlap.nut');
assert.equal(inbox.nativeJob.inputManifest[0].clock.sourceSha256, sha(originalAudio));
const compiler = await load('docs/godot-independent-script-check-frozen32-audit-20261114.json');
assert.equal(compiler.verified, true); assert.equal(compiler.fullGoalComplete, false);
const mainCompiler = compiler.cases.find((c: any) => !c.control);
identity(mainCompiler);
const mainOriginal = await load(mainCompiler.evidence);
assert.equal(artifacts.get(resolve(mainCompiler.evidence))!.sha256, mainCompiler.evidenceSha256);
identity(mainOriginal);
for (const d of mainOriginal.databases) await bytes(d.path, d.sha256);
assert.equal(mainOriginal.stage, 11);
const handoff = await load('docs/godot-compiler-handoff-frozen32-audit-20261114.json');
assert.equal(handoff.fullGoalComplete, false); assert.equal(handoff.grantsAcceptance, false);
const currentHandoff = handoff.cases.find((c: any) => !c.control && c.actualNativeInput);
identity(currentHandoff);
const childOriginal = await load(currentHandoff.evidence);
assert.equal(artifacts.get(resolve(currentHandoff.evidence))!.sha256, currentHandoff.evidenceSha256);
identity(childOriginal);
for (const d of childOriginal.databases) await bytes(d.path, d.sha256);
assert.equal(childOriginal.passed, true);
assert.equal(childOriginal.nativeInput.after.state.count, 1);
assert.equal(childOriginal.nativeInput.after.state.driver_inputs, 1);
assert.equal(currentHandoff.nativeInputInitiator, 'host-test-driver-after-Main-run');
const boundary = handoff.cases.find((c: any) => c.fixtureRejectionAssertions);
assert.equal(boundary.evaluatedRuntime.mode, 'working-tree');
assert.equal(boundary.fixtureRejectionAssertions, 16);
const boundaryOriginal = await load(boundary.evidence);
assert.equal(artifacts.get(resolve(boundary.evidence))!.sha256, boundary.evidenceSha256);
await bytes(boundaryOriginal.database.path, boundary.databaseSha256);
assert.equal(boundaryOriginal.database.sha256, boundary.databaseSha256);
const profile = await load('docs/frozen32-tool-profile-verification-20261114.json');
identity(profile); assert.equal(profile.declarationAssertions, 28);
assert.equal(profile.routerRefusals.length, 12);
for (const f of profile.artifacts) await bytes(f.path, f.sha256);
for (const r of profile.routerRefusals) {
  assert.notEqual(r.status, 0); assert.equal(r.passingReportCreated, false);
  await bytes(r.log, r.logSha256);
}
const checks = await load(join(root, 'release-checks-final/manifest.json'));
identity(checks); assert.equal(checks.allPassed, true);
assert.equal(checks.buildFilesMatchFrozen, runtime.fileCount);
assert.equal(checks.checks.length, 4);
for (const c of checks.checks) { assert.equal(c.status, 0); await bytes(c.log, c.logSha256); }
const manifest = JSON.parse((await bytes(join(runtime.root, 'runtime-manifest.json'),
  checks.runtimeManifestSha256)).toString());
for (const f of manifest.files) await bytes(f.path, f.sha256);
await authenticateReferenceRuntime(checks.priorRuntime.root, checks.priorRuntime.sha256);
await bytes('docs/frozen31-native-admission-20261114.json', checks.priorAdmissionSha256);
for (const name of ['main', 'handoff', 'handoff-rerun'])
  await bytes(join(root, 'compiler', name + '.log'));
await bytes(join(root, 'auditor-typecheck.log'));
await bytes(join(root, 'assembly.log'));
await bytes(join(root, 'assembly-corrected.log'));
await bytes('/private/tmp/lm-godot-compiler-handoff-dwoqxj/evidence.json');
await writeFile(resolve(values.output), JSON.stringify({
  protocol: 'lightmao-frozen32-capability-admission-audit-v1', runtime,
  capabilityAdmissionComplete: true, groups, nativeCases: 74, authenticatedNativeEvidenceFiles: 99,
  audio, audioCases: 6, originalAudioConsumerDatabasesUnchanged: 12,
  compilerSupplements: { main: mainCompiler, childMain: currentHandoff,
    boundaries: { assertions: 16, mode: 'working-tree', separateFromFrozenServiceEvidence: true } },
  toolProfile: { declarationAssertions: 28, routerRefusals: 12 },
  buildFilesMatchFrozen: runtime.fileCount, artifacts: [...artifacts.values()],
  originalCapsPromptsAndRecordingPreserved: true, paidCalls: 0, evaluatedCaseWrites: 0,
  exitAuthentication: await authenticateReferenceRuntime(runtime.root, runtime.sha256),
  fullGoalComplete: false,
  unmetUserRequirements: ['真实模型通过简单录屏指令自主完成原游戏',
    '整局实际可玩性达标', '同阶段像素达标', '连续动作达标',
    '全部原音轨达标', '声音事件语义与游戏动作同步达标'],
  limitations: ['Native loopback replies are explicit protocol fixtures.',
    'Authored host input diagnostics and compiler checks cannot accept recording fidelity.',
    'The original 64K custom-model context-budget failure remains recorded separately.'],
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), nativeCases: 74, audioCases: 6,
  artifacts: artifacts.size, capabilityAdmissionComplete: true, fullGoalComplete: false }));
