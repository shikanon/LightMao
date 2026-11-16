import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import {
  assertReferenceProductionToolEvolutionV34, referenceProductionToolEvolutionV34Profile,
  referenceProductionToolEvolutionV34Runtime,
} from './reference-production-tool-evolution-v34.mts';

const { values } = parseArgs({ options: {
  root: { type: 'string' }, output: { type: 'string' },
} });
assert(values.root && values.output);
const root = resolve(values.root);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const artifacts: { path: string; sha256: string }[] = [];
async function load(path: string, expected?: string) {
  const bytes = await readFile(path), digest = sha(bytes);
  if (expected) assert.equal(digest, expected);
  artifacts.push({ path: resolve(path), sha256: digest }); return JSON.parse(bytes.toString());
}
const report = await load(join(root, 'production/reference-audit.json'));
const startup = await load(join(root, 'production/godot-audit.json'));
for (const r of [report, startup]) {
  assert.equal(r.verified, true); assert.equal(r.toolEvolutionProfile, referenceProductionToolEvolutionV34Profile);
}
const runtime = await authenticateReferenceRuntime(
  report.cases.find((c: any) => !c.control).runtime.root, referenceProductionToolEvolutionV34Runtime);
function tools(e: any, surface: 'main' | 'assets') {
  const name = surface === 'main' ? 'update_plan' : 'write_game_asset_handoff';
  const w = e.wires.find((w: any) => JSON.parse(w.body).tools?.some((t: any) => t.function.name === name));
  assert(w); assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
  return JSON.parse(w.body).tools;
}
const beforeCase = report.cases.find((c: any) => c.control && c.mode === 'overview');
const afterCase = report.cases.find((c: any) => !c.control && c.mode === 'overview');
const before = await load(beforeCase.evidence, beforeCase.evidenceSha256);
const after = await load(afterCase.evidence, afterCase.evidenceSha256);
const previousReport = await load('/private/tmp/lightmao-runtime33-native/production/reference-audit.json');
const previousCase = previousReport.cases.find((c: any) => !c.control && c.mode === 'overview');
const previous = await load(previousCase.evidence, previousCase.evidenceSha256);
await authenticateReferenceRuntime(previous.evaluatedRuntime.root, previous.evaluatedRuntime.sha256);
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
const assertions: { surface: string; probe: string; passed: true }[] = [];
for (const surface of ['main', 'assets'] as const) {
  const b = tools(before, surface), a = tools(after, surface);
  assert.deepEqual(a, tools(previous, surface));
  await assertReferenceProductionToolEvolutionV34(b, a, surface);
  assertions.push({ surface, probe: 'exact-original', passed: true });
  for (const [probe, mutate] of mutations) {
    const changed = structuredClone(a); mutate(changed);
    await assert.rejects(assertReferenceProductionToolEvolutionV34(b, changed, surface));
    assertions.push({ surface, probe, passed: true });
  }
}
const compiler = await load('docs/godot-independent-script-check-frozen34-audit-20261114.json');
const compilerCase = compiler.cases.find((c: any) => !c.control);
const currentCompiler = await load(compilerCase.evidence, compilerCase.evidenceSha256);
const oldCompilerReport = await load('docs/godot-independent-script-check-frozen33-audit-20261114.json');
const oldCompilerCase = oldCompilerReport.cases.find((c: any) => !c.control);
const oldCompiler = await load(oldCompilerCase.evidence, oldCompilerCase.evidenceSha256);
function dynamic(e: any) {
  const w = e.rawRequests.find((w: any) => JSON.parse(w.body).tools?.some((t: any) => t.function.name === 'run_godot'));
  assert(w); assert.equal(sha(w.body), w.sha256); return JSON.parse(w.body).tools;
}
const current = dynamic(currentCompiler), old = dynamic(oldCompiler);
function checkDynamic(a: any[]) {
  assert.equal(sha(JSON.stringify(a)), 'a9931ddce85c455fd13355004e7d46dee23650cfb253b1858fd9e6323305c9c6');
  const inherited = structuredClone(a);
  const next = inherited.find((v: any) => v.function.name === 'run_godot').function;
  const prior = old.find((v: any) => v.function.name === 'run_godot').function;
  next.description = prior.description; next.parameters.properties.signalProbe = structuredClone(prior.parameters.properties.signalProbe);
  assert.deepEqual(inherited, old);
}
checkDynamic(current); assertions.push({ surface: 'dynamic-godot', probe: 'exact-original', passed: true });
for (const [probe, mutate] of mutations) {
  const changed = structuredClone(current); mutate(changed); assert.throws(() => checkDynamic(changed));
  assertions.push({ surface: 'dynamic-godot', probe, passed: true });
}
assert.equal(assertions.length, 42);
const rejected: any[] = [], dir = join(root, 'profile-rejections');
await mkdir(dir, { mode: 0o700 });
async function refusal(name: string, script: string, args: string[]) {
  const output = join(dir, name + '.unexpected.json');
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/' + script, ...args, '--output', output],
    { cwd: resolve('.'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, TMPDIR: '/tmp' } });
  const log = join(dir, name + '.log'), text = r.stdout + r.stderr;
  await writeFile(log, text, { flag: 'wx', mode: 0o600 });
  assert.notEqual(r.status, 0); assert.match(r.stderr, /AssertionError/u);
  await assert.rejects(access(output), { code: 'ENOENT' });
  rejected.push({ name, script, args, status: r.status, log, logSha256: sha(text), passingReportCreated: false });
}
const controls = report.cases.filter((c: any) => c.control).flatMap((c: any) => ['--control', c.evidence]);
const productionArgs = [...controls, ...report.cases.filter((c: any) => !c.control).flatMap((c: any) => ['--evidence', c.evidence])];
const startupBase = ['--control', startup.cases.find((c: any) => c.control).evidence,
  '--three', '/private/tmp/lightmao-engine-evaluation-tools/three-recording-11',
  '--godot', '/private/tmp/lightmao-engine-evaluation-tools/godot-recording-11',
  '--terminalAudit', 'docs/engine-pair11-terminal-audit-20261114.json'];
const input = await load(join(root, 'admission-input.json'));
for (const [probe, profile] of [['default', undefined], ['wrong-version', 'godot-signal-semantics-v33'], ['unknown', 'unknown-release']] as const) {
  const flags = profile ? ['--tool-evolution-profile', profile] : [];
  await refusal('production-' + probe, 'audit-reference-production-native.mts', [...productionArgs, ...flags]);
  await refusal('startup-' + probe, 'audit-godot-startup-native.mts', [...startupBase,
    ...startup.cases.filter((c: any) => !c.control).flatMap((c: any) => ['--evidence', c.evidence]), ...flags]);
  const amended = join(dir, 'admission-' + probe + '.json');
  await writeFile(amended, JSON.stringify({ ...input, capabilityEvolutionProfile: profile }) + '\n', { flag: 'wx', mode: 0o600 });
  await refusal('admission-' + probe, 'audit-frozen-native-admission.mts', ['--input', amended]);
}
const flags = ['--tool-evolution-profile', referenceProductionToolEvolutionV34Profile];
await refusal('production-old-runtime', 'audit-reference-production-native.mts', [...controls,
  ...previousReport.cases.filter((c: any) => !c.control).flatMap((c: any) => ['--evidence', c.evidence]), ...flags]);
const previousStartup = await load('/private/tmp/lightmao-runtime33-native/production/godot-audit.json');
await refusal('startup-old-runtime', 'audit-godot-startup-native.mts', [...startupBase,
  ...previousStartup.cases.filter((c: any) => !c.control).flatMap((c: any) => ['--evidence', c.evidence]), ...flags]);
const oldInput = join(dir, 'admission-old-runtime.json');
await writeFile(oldInput, JSON.stringify({ ...input, runtimeRoot: previous.evaluatedRuntime.root,
  runtimeSha256: previous.evaluatedRuntime.sha256 }) + '\n', { flag: 'wx', mode: 0o600 });
await refusal('admission-old-runtime', 'audit-frozen-native-admission.mts', ['--input', oldInput]);
const producedBase = ['--original', '/private/tmp/lm-godot-produced-original-kqYn4J/evidence.json',
  '--native', '/private/tmp/lm-godot-produced-probe-T9zZjD/evidence.json',
  '--originalAudit', '/private/tmp/lightmao-produced-signal-original-recheck-20261114.json'];
await refusal('produced-default', 'audit-godot-produced-signal-probe-native.mts', [
  ...producedBase, '--agent', '/private/tmp/lm-godot-signal-agent-zyTsEW/evidence.json']);
await refusal('produced-old-runtime', 'audit-godot-produced-signal-probe-native.mts', [
  ...producedBase, '--agent', '/private/tmp/lm-godot-signal-agent-zyTsEW/evidence.json',
  '--runtime-root', previous.evaluatedRuntime.root, '--runtime-sha256', previous.evaluatedRuntime.sha256]);
await refusal('produced-old-service', 'audit-godot-produced-signal-probe-native.mts', [
  ...producedBase, '--agent', '/private/tmp/lm-godot-signal-agent-LOInks/evidence.json',
  '--runtime-root', runtime.root, '--runtime-sha256', runtime.sha256]);
assert.equal(rejected.length, 15);
await writeFile(resolve(values.output), JSON.stringify({
  protocol: 'lightmao-frozen34-tool-profile-verification-v1', runtime, assertions,
  declarationAssertions: assertions.length, routerRefusals: rejected, artifacts,
  exitAuthentication: await authenticateReferenceRuntime(runtime.root, runtime.sha256),
  paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), declarationAssertions: assertions.length,
  routerRefusals: rejected.length, paidCalls: 0, fullGoalComplete: false }));
