import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { referenceProductionToolEvolutionV34Runtime } from './reference-production-tool-evolution-v34.mts';

const { values } = parseArgs({ options: {
  root: { type: 'string' }, output: { type: 'string' }, 'build-command-id': { type: 'string' },
  'build-log': { type: 'string' },
} });
assert(values.root && values.output && values['build-command-id'] && values['build-log']);
const root = resolve(values.root), output = resolve(values.output);
await mkdir(output, { mode: 0o700 });
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const runtime = await authenticateReferenceRuntime(root, referenceProductionToolEvolutionV34Runtime);
const manifestBytes = await readFile(join(root, 'runtime-manifest.json'));
const manifest = JSON.parse(manifestBytes.toString());
const buildLogPath = resolve(values['build-log']), buildLog = await readFile(buildLogPath);
assert(buildLog.toString().includes('API and local Agent built.'));
assert.equal([...buildLog.toString().matchAll(
  /^Secret check passed \(\d+ files inspected; private values hidden\)\.$/gmu)].length, 2);
for (const f of manifest.files) {
  const current = await readFile(f.path);
  assert.equal(current.length, f.bytes); assert.equal(sha(current), f.sha256,
    'Current build differs from frozen34: ' + f.path);
}
const checks: any[] = [];
async function run(name: string, command: string, args: string[]) {
  const r = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, TMPDIR: '/tmp' } });
  const log = join(output, name + '.log'), text = r.stdout + r.stderr;
  await writeFile(log, text, { flag: 'wx', mode: 0o600 });
  checks.push({ name, command, args, status: r.status, signal: r.signal, log, logSha256: sha(text) });
  process.stdout.write(text); assert.equal(r.status, 0, name + ' failed');
}
await run('application-types', process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit']);
const audits = (await readdir('scripts')).filter(f => f.endsWith('.mts') &&
  /^(?:audit-|check-reference-audio-consumers|reference-production-tool-evolution|verify-frozen(?:34|33|32)-)/u.test(f))
  .map(f => 'scripts/' + f).sort();
await run('independent-auditor-types', process.execPath, ['node_modules/typescript/bin/tsc',
  '--noEmit', '--strict', '--target', 'ES2023', '--module', 'ESNext', '--moduleResolution', 'Bundler',
  '--esModuleInterop', '--skipLibCheck', '--allowImportingTsExtensions', '--types', 'node',
  '--lib', 'ES2023,DOM,DOM.Iterable', ...audits]);
await run('source-artifact-public-privacy', process.execPath,
  ['scripts/check-secrets.mjs', '--artifacts', '--public-docs']);
await run('whitespace', 'git', ['diff', '--check']);
const prior: any[] = [];
for (const [version, digest] of [
  [32, 'ad56eb88851ae7ca6e7922be8a8c57ff8c919d78e4d7af070e62fbdcbc9ad00a'],
  [33, 'b7426b85b4cf84babed58b2d2d5a6a0dedef40fd362e8ea61acf37a006b3f3ed'],
] as const) {
  prior.push({ version, runtime: await authenticateReferenceRuntime(
    '/private/tmp/lightmao-engine-evaluation-tools/evaluated-runtime-' + version, digest),
    admissionSha256: sha(await readFile('docs/frozen' + version + '-native-admission-20261114.json')) });
}
await writeFile(join(output, 'manifest.json'), JSON.stringify({
  protocol: 'lightmao-frozen34-release-checks-v1', runtime, runtimeManifestSha256: sha(manifestBytes),
  buildFilesMatchFrozen: manifest.files.length, completeBuildCommandId: values['build-command-id'],
  completeBuildLog: { path: buildLogPath, bytes: buildLog.length, sha256: sha(buildLog) },
  checks, prior, exitAuthentication: await authenticateReferenceRuntime(root, runtime.sha256),
  allPassed: true, paidCalls: 0, fullGoalComplete: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ manifest: join(output, 'manifest.json'), allPassed: true,
  buildFilesMatchFrozen: manifest.files.length, fullGoalComplete: false }));
