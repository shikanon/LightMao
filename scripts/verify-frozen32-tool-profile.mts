import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import {
  assertReferenceProductionToolEvolutionV32,
  referenceProductionToolEvolutionV32Profile,
  referenceProductionToolEvolutionV32Runtime,
} from './reference-production-tool-evolution-v32.mts';

// Readonly profile verification. Real fixtures and their original-byte audits
// are prerequisites; no request replay, provider call or evaluated-game write.
const { values } = parseArgs({ options: {
  root: { type: 'string' }, output: { type: 'string' }, input: { type: 'string' },
} });
assert(values.root && values.output);
const root = resolve(values.root);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const files: { path: string; sha256: string }[] = [];
async function load(path: string) {
  const bytes = await readFile(path);
  files.push({ path: resolve(path), sha256: sha(bytes) });
  return JSON.parse(bytes.toString());
}
const report = await load(join(root, 'production/reference-audit.json'));
assert.equal(report.verified, true);
assert.equal(report.toolEvolutionProfile, referenceProductionToolEvolutionV32Profile);
const runtime = await authenticateReferenceRuntime(report.cases.find((c: any) => !c.control).runtime.root,
  referenceProductionToolEvolutionV32Runtime);
function tools(e: any, surface: 'main' | 'assets') {
  const name = surface === 'main' ? 'update_plan' : 'write_game_asset_handoff';
  const w = e.wires.find((w: any) =>
    JSON.parse(w.body).tools?.some((t: any) => t.function.name === name));
  assert(w); assert.equal(sha(w.body), w.sha256);
  assert.equal(Buffer.byteLength(w.body), w.bytes);
  return JSON.parse(w.body).tools;
}
const control = report.cases.find((c: any) => c.control && c.mode === 'overview');
const current = report.cases.find((c: any) => !c.control && c.mode === 'overview');
const before = await load(control.evidence), after = await load(current.evidence);
assert.equal(files.at(-2)!.sha256, control.evidenceSha256);
assert.equal(files.at(-1)!.sha256, current.evidenceSha256);
const prior = await load('/tmp/lm-reference-production-native-zFrSmk/evidence.private.json');
assert.equal(files.at(-1)!.sha256, '4d0b65043be9f409413a5f04591d7422edc08dc11c2b2a33195e2eb65e11dc2c');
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
  const b = tools(before, surface), a = tools(after, surface);
  assert.deepEqual(a, tools(prior, surface));
  await assertReferenceProductionToolEvolutionV32(b, a, surface);
  assertions.push({ surface, probe: 'exact-original', passed: true });
  for (const [probe, mutate] of mutations) {
    const changed = structuredClone(a); mutate(changed);
    await assert.rejects(assertReferenceProductionToolEvolutionV32(b, changed, surface));
    assertions.push({ surface, probe, passed: true });
  }
}
assert.equal(assertions.length, 28);
const rejected: any[] = [];
const dir = join(root, 'profile-rejections');
await mkdir(dir, { mode: 0o700 });
async function refusal(name: string, script: string, args: string[]) {
  const output = join(dir, name + '.unexpected.json');
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/' + script,
    ...args, '--output', output], { cwd: resolve('.'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, TMPDIR: '/tmp' } });
  const log = join(dir, name + '.log');
  await writeFile(log, result.stdout + result.stderr, { flag: 'wx', mode: 0o600 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /AssertionError/u);
  await assert.rejects(access(output), { code: 'ENOENT' });
  rejected.push({ name, script, args, status: result.status, log,
    logSha256: sha(await readFile(log)), passingReportCreated: false });
}
const currentProduction = ['--control', control.evidence, '--control',
  report.cases.find((c: any) => c.control && c.mode === 'three-library').evidence,
  ...report.cases.filter((c: any) => !c.control).flatMap((c: any) => ['--evidence', c.evidence])];
for (const [probe, profile] of [
  ['default', undefined], ['wrong-version', 'historical-merge-plan-v31'], ['unknown', 'unknown-release'],
] as const) await refusal('production-' + probe, 'audit-reference-production-native.mts',
  [...currentProduction, ...(profile ? ['--tool-evolution-profile', profile] : [])]);
await refusal('production-old-runtime', 'audit-reference-production-native.mts', [
  '--control', control.evidence, '--control', report.cases.find((c: any) => c.control && c.mode === 'three-library').evidence,
  '--evidence', '/tmp/lm-reference-production-native-zFrSmk/evidence.private.json',
  '--evidence', '/tmp/lm-reference-production-native-OFjRb9/evidence.private.json',
  '--tool-evolution-profile', referenceProductionToolEvolutionV32Profile,
]);
const startup = await load(join(root, 'production/godot-audit.json'));
assert.equal(startup.verified, true);
assert.equal(startup.toolEvolutionProfile, referenceProductionToolEvolutionV32Profile);
const startupBase = ['--control', startup.cases.find((c: any) => c.control).evidence,
  '--three', '/private/tmp/lightmao-engine-evaluation-tools/three-recording-11',
  '--godot', '/private/tmp/lightmao-engine-evaluation-tools/godot-recording-11',
  '--terminalAudit', 'docs/engine-pair11-terminal-audit-20261114.json'];
const currentStartup = [...startupBase,
  ...startup.cases.filter((c: any) => !c.control).flatMap((c: any) => ['--evidence', c.evidence])];
for (const [probe, profile] of [
  ['default', undefined], ['wrong-version', 'historical-merge-plan-v31'], ['unknown', 'unknown-release'],
] as const) await refusal('startup-' + probe, 'audit-godot-startup-native.mts',
  [...currentStartup, ...(profile ? ['--tool-evolution-profile', profile] : [])]);
await refusal('startup-old-runtime', 'audit-godot-startup-native.mts', [...startupBase,
  '--evidence', '/tmp/lm-reference-production-native-sEf6aa/evidence.private.json',
  '--evidence', '/tmp/lm-reference-production-native-YxNBRj/evidence.private.json',
  '--tool-evolution-profile', referenceProductionToolEvolutionV32Profile,
]);
const input = await load(values.input ? resolve(values.input) : join(root, 'admission-input.json'));
for (const [probe, profile] of [
  ['default', undefined], ['wrong-version', 'historical-merge-plan-v31'], ['unknown', 'unknown-release'],
] as const) {
  const amended = { ...input, capabilityEvolutionProfile: profile }, path = join(dir, 'admission-' + probe + '.json');
  await writeFile(path, JSON.stringify(amended) + '\n', { flag: 'wx', mode: 0o600 });
  await refusal('admission-' + probe, 'audit-frozen-native-admission.mts', ['--input', path]);
}
const oldInputPath = join(dir, 'admission-old-runtime.json');
await writeFile(oldInputPath, JSON.stringify({ ...input,
  runtimeRoot: '/private/tmp/lightmao-engine-evaluation-tools/evaluated-runtime-31',
  runtimeSha256: 'dc702b478bc2bb23e24a760fe1bfa5d12071492ba576adf593f36ed965e3736d',
}) + '\n', { flag: 'wx', mode: 0o600 });
await refusal('admission-old-runtime', 'audit-frozen-native-admission.mts', ['--input', oldInputPath]);
assert.equal(rejected.length, 12);
await writeFile(resolve(values.output), JSON.stringify({
  protocol: 'lightmao-frozen32-tool-profile-verification-v1', runtime,
  assertions, declarationAssertions: assertions.length, routerRefusals: rejected,
  artifacts: files, exitAuthentication: await authenticateReferenceRuntime(runtime.root, runtime.sha256),
  paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), declarationAssertions: assertions.length,
  routerRefusals: rejected.length, paidCalls: 0, fullGoalComplete: false }));
