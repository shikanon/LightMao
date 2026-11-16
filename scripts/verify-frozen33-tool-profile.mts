import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import {
  assertReferenceProductionToolEvolutionV33,
  referenceProductionToolEvolutionV33Profile,
  referenceProductionToolEvolutionV33Runtime,
} from './reference-production-tool-evolution-v33.mts';

// Exact current declarations plus negative router checks, after independent
// original-byte audits. No model, fixture replay or evaluated source writes.
const { values } = parseArgs({ options: {
  root: { type: 'string' }, output: { type: 'string' }, input: { type: 'string' },
} });
assert(values.root && values.output);
const root = resolve(values.root);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const artifacts: { path: string; sha256: string }[] = [];
async function load(path: string, expected?: string) {
  const bytes = await readFile(path), digest = sha(bytes);
  if (expected) assert.equal(digest, expected);
  artifacts.push({ path: resolve(path), sha256: digest });
  return JSON.parse(bytes.toString());
}
const report = await load(join(root, 'production/reference-audit.json'));
assert.equal(report.verified, true);
assert.equal(report.toolEvolutionProfile, referenceProductionToolEvolutionV33Profile);
const runtime = await authenticateReferenceRuntime(
  report.cases.find((c: any) => !c.control).runtime.root, referenceProductionToolEvolutionV33Runtime);
function tools(e: any, surface: 'main' | 'assets') {
  const name = surface === 'main' ? 'update_plan' : 'write_game_asset_handoff';
  const w = e.wires.find((w: any) => JSON.parse(w.body).tools?.some((t: any) => t.function.name === name));
  assert(w); assert.equal(sha(w.body), w.sha256);
  assert.equal(Buffer.byteLength(w.body), w.bytes);
  return JSON.parse(w.body).tools;
}
const control = report.cases.find((c: any) => c.control && c.mode === 'overview');
const current = report.cases.find((c: any) => !c.control && c.mode === 'overview');
const before = await load(control.evidence, control.evidenceSha256);
const after = await load(current.evidence, current.evidenceSha256);
const previousReport = await load('/private/tmp/lightmao-runtime32-native/production/reference-audit.json');
const previousCase = previousReport.cases.find((c: any) => !c.control && c.mode === 'overview');
const previous = await load(previousCase.evidence, previousCase.evidenceSha256);
await authenticateReferenceRuntime(previous.evaluatedRuntime.root, previous.evaluatedRuntime.sha256);
assert.equal(previous.evaluatedRuntime.sha256,
  'ad56eb88851ae7ca6e7922be8a8c57ff8c919d78e4d7af070e62fbdcbc9ad00a');
const assertions: { surface: string; probe: string; passed: true }[] = [];
const mutations: [string, (v: any[]) => void][] = [
  ['description', v => { v[0].function.description += ' changed'; }],
  ['parameter-field', v => { v[0].function.parameters.extra = true; }],
  ['parameter-type', v => { v[0].function.parameters.type = 'array'; }],
  ['tool-name', v => { v[0].function.name += '_changed'; }],
  ['order', v => { [v[0], v[1]] = [v[1], v[0]]; }],
  ['added', v => { v.push(structuredClone(v[0])); }],
  ['removed', v => { v.pop(); }],
  ['duplicate', v => { v[1] = structuredClone(v[0]); }],
  ['tool-type', v => { v[0].type = 'changed'; }],
  ['function-field', v => { v[0].function.extra = true; }],
  ['required-fields', v => { v[0].function.parameters.required = ['unauthorized']; }],
  ['outer-field', v => { v[0].extra = true; }],
  ['empty', v => { v.splice(0); }],
];
for (const surface of ['main', 'assets'] as const) {
  const b = tools(before, surface), a = tools(after, surface), p = tools(previous, surface);
  if (surface === 'main') assert.deepEqual(a, p);
  else {
    assert.equal(a[5].function.name, 'inspect_godot_integration');
    assert.deepEqual([...a.slice(0, 5), ...a.slice(6)], p);
  }
  await assertReferenceProductionToolEvolutionV33(b, a, surface);
  assertions.push({ surface, probe: 'exact-original', passed: true });
  for (const [probe, mutate] of mutations) {
    const changed = structuredClone(a); mutate(changed);
    await assert.rejects(assertReferenceProductionToolEvolutionV33(b, changed, surface));
    assertions.push({ surface, probe, passed: true });
  }
}
// Authenticate the new readonly declaration itself, including position,
// bounded path, unknown fields and grant-free semantics in its description.
for (const [probe, mutate] of [
  ['inspector-description', (v: any[]) => { v[5].function.description += ' grants acceptance'; }],
  ['inspector-unbounded-path', (v: any[]) => { delete v[5].function.parameters.properties.path.maxLength; }],
  ['inspector-extra-fields', (v: any[]) => { v[5].function.parameters.additionalProperties = true; }],
  ['inspector-order', (v: any[]) => { [v[5], v[6]] = [v[6], v[5]]; }],
] as const) {
  const changed = structuredClone(tools(after, 'assets')); mutate(changed);
  await assert.rejects(assertReferenceProductionToolEvolutionV33(tools(before, 'assets'), changed, 'assets'));
  assertions.push({ surface: 'assets', probe, passed: true });
}
assert.equal(assertions.length, 32);
const rejected: any[] = [], dir = join(root, 'profile-rejections');
await mkdir(dir, { mode: 0o700 });
async function refusal(name: string, script: string, args: string[]) {
  const output = join(dir, name + '.unexpected.json');
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/' + script, ...args, '--output', output],
    { cwd: resolve('.'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, TMPDIR: '/tmp' } });
  const log = join(dir, name + '.log');
  await writeFile(log, result.stdout + result.stderr, { flag: 'wx', mode: 0o600 });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /AssertionError/u);
  await assert.rejects(access(output), { code: 'ENOENT' });
  rejected.push({ name, script, args, status: result.status, log,
    logSha256: sha(await readFile(log)), passingReportCreated: false });
}
const controlArgs = report.cases.filter((c: any) => c.control).flatMap((c: any) => ['--control', c.evidence]);
const productionArgs = [...controlArgs,
  ...report.cases.filter((c: any) => !c.control).flatMap((c: any) => ['--evidence', c.evidence])];
const startup = await load(join(root, 'production/godot-audit.json'));
assert.equal(startup.verified, true); assert.equal(startup.toolEvolutionProfile, referenceProductionToolEvolutionV33Profile);
const startupBase = ['--control', startup.cases.find((c: any) => c.control).evidence,
  '--three', '/private/tmp/lightmao-engine-evaluation-tools/three-recording-11',
  '--godot', '/private/tmp/lightmao-engine-evaluation-tools/godot-recording-11',
  '--terminalAudit', 'docs/engine-pair11-terminal-audit-20261114.json'];
const input = await load(values.input ? resolve(values.input) : join(root, 'admission-input.json'));
for (const [probe, profile] of [
  ['default', undefined], ['wrong-version', 'godot-compiler-handoff-v32'], ['unknown', 'unknown-release'],
] as const) {
  const flags = profile ? ['--tool-evolution-profile', profile] : [];
  await refusal('production-' + probe, 'audit-reference-production-native.mts', [...productionArgs, ...flags]);
  await refusal('startup-' + probe, 'audit-godot-startup-native.mts', [...startupBase,
    ...startup.cases.filter((c: any) => !c.control).flatMap((c: any) => ['--evidence', c.evidence]), ...flags]);
  const amended = join(dir, 'admission-' + probe + '.json');
  await writeFile(amended, JSON.stringify({ ...input, capabilityEvolutionProfile: profile }) + '\n',
    { flag: 'wx', mode: 0o600 });
  await refusal('admission-' + probe, 'audit-frozen-native-admission.mts', ['--input', amended]);
}
await refusal('production-old-runtime', 'audit-reference-production-native.mts', [...controlArgs,
  ...previousReport.cases.filter((c: any) => !c.control).flatMap((c: any) => ['--evidence', c.evidence]),
  '--tool-evolution-profile', referenceProductionToolEvolutionV33Profile]);
const previousStartup = await load('/private/tmp/lightmao-runtime32-native/production/godot-audit.json');
await refusal('startup-old-runtime', 'audit-godot-startup-native.mts', [...startupBase,
  ...previousStartup.cases.filter((c: any) => !c.control).flatMap((c: any) => ['--evidence', c.evidence]),
  '--tool-evolution-profile', referenceProductionToolEvolutionV33Profile]);
const oldInput = join(dir, 'admission-old-runtime.json');
await writeFile(oldInput, JSON.stringify({ ...input,
  runtimeRoot: previous.evaluatedRuntime.root, runtimeSha256: previous.evaluatedRuntime.sha256 }) + '\n',
  { flag: 'wx', mode: 0o600 });
await refusal('admission-old-runtime', 'audit-frozen-native-admission.mts', ['--input', oldInput]);
assert.equal(rejected.length, 12);
await writeFile(resolve(values.output), JSON.stringify({
  protocol: 'lightmao-frozen33-tool-profile-verification-v1', runtime, assertions,
  declarationAssertions: assertions.length, routerRefusals: rejected, artifacts,
  exitAuthentication: await authenticateReferenceRuntime(runtime.root, runtime.sha256),
  paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), declarationAssertions: assertions.length,
  routerRefusals: rejected.length, paidCalls: 0, fullGoalComplete: false }));
