import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import {
  referenceProductionToolEvolutionV34Profile,
  referenceProductionToolEvolutionV34Runtime,
} from './reference-production-tool-evolution-v34.mts';

// Audit completed originals; never replay a fixture or paid case.
const { values } = parseArgs({ options: {
  root: { type: 'string' }, stage: { type: 'string' }, 'handoff-log': { type: 'string' },
  'core-b-root': { type: 'string' },
} });
assert(values.root && ['production', 'audio', 'handoff', 'admission'].includes(values.stage));
const root = resolve(values.root), dir = join(root, values.stage + '-audits');
await mkdir(dir, { mode: 0o700 });
const runtime = await authenticateReferenceRuntime(
  '/private/tmp/lightmao-engine-evaluation-tools/evaluated-runtime-34',
  referenceProductionToolEvolutionV34Runtime);
const load = async p => JSON.parse(await readFile(p, 'utf8'));
const sha = b => createHash('sha256').update(b).digest('hex'), checks = [];
const flags = ['--runtime-root', runtime.root, '--runtime-sha256', runtime.sha256];
const profile = ['--tool-evolution-profile', referenceProductionToolEvolutionV34Profile];
const output = stem => 'docs/' + stem + '-frozen34-audit-20261114.json';
const evidenceArgs = paths => paths.flatMap(p => ['--evidence', p]);
async function receipts(path, key) {
  return (await readFile(path, 'utf8')).split('\n').map(l => l.replace(/^# /u, ''))
    .filter(l => l.startsWith('{"' + key + '":')).map(l => JSON.parse(l)[key]);
}
async function run(name, script, args) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/' + script, ...args], {
    cwd: resolve('.'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, TMPDIR: '/tmp' },
  });
  const text = r.stdout + r.stderr, log = join(dir, name + '.log');
  await writeFile(log, text, { flag: 'wx', mode: 0o600 });
  checks.push({ name, script, args, status: r.status, signal: r.signal, log, logSha256: sha(text) });
  process.stdout.write(text); assert.equal(r.status, 0, name + ' failed; original retained');
}
let passed = false;
try {
  if (values.stage === 'production') {
    const production = await load(join(root, 'production/manifest.json'));
    const images = await load(join(root, 'images/manifest.json'));
    for (const m of [production, images]) {
      assert.equal(m.allPassed, true); assert.equal(m.runtime.sha256, runtime.sha256);
    }
    const prior = '/private/tmp/lightmao-runtime33-native';
    const oldProduction = await load(join(prior, 'production/reference-audit.json'));
    const oldStartup = await load(join(prior, 'production/godot-audit.json'));
    const oldImages = await load(join(prior, 'images/audit.json'));
    const fresh = await Promise.all(production.runs[0].evidence.map(async path =>
      ({ path, e: await load(path) })));
    const selected = modes => fresh.filter(v => modes.includes(v.e.evidenceMode)).map(v => v.path);
    assert.equal(selected(['overview', 'three-library']).length, 2);
    assert.equal(selected(['godot-startup', 'godot-startup-native-run']).length, 2);
    await run('images', 'audit-model-image-tools-audiovisual-native.mts', [
      ...oldImages.summaries.filter(c => c.control).flatMap(c => ['--control', c.evidence]),
      ...evidenceArgs(images.runs[0].evidence), '--output', join(root, 'images/audit.json')]);
    await run('production', 'audit-reference-production-native.mts', [
      ...oldProduction.cases.filter(c => c.control).flatMap(c => ['--control', c.evidence]),
      ...evidenceArgs(selected(['overview', 'three-library'])), ...profile,
      '--output', join(root, 'production/reference-audit.json')]);
    await run('startup', 'audit-godot-startup-native.mts', [
      '--control', oldStartup.cases.find(c => c.control).evidence,
      ...evidenceArgs(selected(['godot-startup', 'godot-startup-native-run'])), ...profile,
      '--three', '/private/tmp/lightmao-engine-evaluation-tools/three-recording-11',
      '--godot', '/private/tmp/lightmao-engine-evaluation-tools/godot-recording-11',
      '--terminalAudit', 'docs/engine-pair11-terminal-audit-20261114.json',
      '--output', join(root, 'production/godot-audit.json')]);
  }
  if (values.stage === 'audio') {
    const manifest = await load(join(root, 'audio/manifest.json'));
    assert.equal(manifest.passed, true); assert.equal(manifest.runtimeSha256, runtime.sha256);
    const mains = (await receipts(join(root, 'audio/exact.log'), 'receipt')).map(dirname);
    const fidelity = (await receipts(join(root, 'audio/fidelity.log'), 'receipt')).map(dirname);
    assert.equal(mains.length, 4); assert.equal(fidelity.length, 1);
    const mainArgs = mains.flatMap(p => ['--main', p]);
    await run('exact', 'audit-reference-audio-main.mts', [...mainArgs,
      '--output', output('reference-audio-exact-main')]);
    await run('fidelity', 'audit-reference-audio-fidelity-main.mts', ['--main', fidelity[0],
      '--output', output('reference-audio-fidelity-main')]);
    await run('consumers', 'check-reference-audio-consumers.mts', [...mainArgs,
      '--fidelity', fidelity[0], '--inbox', join(root, 'audio/window-v3-inbox.json'),
      '--output', output('reference-audio-consumers')]);
  }
  if (values.stage === 'handoff') {
    assert(values['handoff-log']);
    const old = await load('docs/godot-compiler-handoff-frozen33-audit-20261114.json');
    const fresh = await receipts(resolve(values['handoff-log']), 'evidence');
    const boundary = await receipts(resolve(values['handoff-log']), 'boundaries');
    assert.equal(fresh.length, 1); assert.equal(boundary.length, 1);
    assert.equal((await load(fresh[0])).passed, true);
    await run('handoff', 'audit-godot-compiler-handoff-native.mts', [
      '--control', old.cases.find(c => c.control).evidence, '--evidence', fresh[0],
      '--boundaries', boundary[0], ...flags, '--output', output('godot-compiler-handoff')]);
  }
  if (values.stage === 'admission') {
    for (const group of ['core-a', 'core-b', 'production', 'images', 'inboxes', 'stopped',
      'interruption', 'diagnostics', 'packaged-child', 'preflight']) {
      const groupRoot = group === 'core-b' && values['core-b-root'] ? resolve(values['core-b-root']) : root;
      const m = await load(join(groupRoot, group, 'manifest.json'));
      assert.equal(m.allPassed, true, group); assert.equal(m.runtime.sha256, runtime.sha256);
    }
    const interruptions = await load(join(root, 'interruption/manifest.json'));
    await run('interruption', 'audit-source-submission-interruption-native.mts', [
      ...evidenceArgs(interruptions.runs.flatMap(r => r.evidence)),
      '--output', join(root, 'interruption/audit.json')]);
    await run('assembly', 'assemble-frozen-native-admission.mjs', ['--root', root,
      '--preflights', join(root, 'preflight'),
      ...(values['core-b-root'] ? ['--core-b-root', resolve(values['core-b-root'])] : []),
      '--output', 'docs/frozen34-native-admission-20261114.json']);
    await run('profile', 'verify-frozen34-tool-profile.mts', ['--root', root,
      '--output', 'docs/frozen34-tool-profile-verification-20261114.json']);
  }
  passed = true;
} finally {
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    runtimeSha256: runtime.sha256, stage: values.stage, checks, passed,
    paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false,
    exitAuthentication: await authenticateReferenceRuntime(runtime.root, runtime.sha256),
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}
