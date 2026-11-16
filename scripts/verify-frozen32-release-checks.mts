import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { referenceProductionToolEvolutionV32Runtime } from './reference-production-tool-evolution-v32.mts';

const { values } = parseArgs({ options: { root: { type: 'string' }, output: { type: 'string' } } });
assert(values.root && values.output);
const root = resolve(values.root), output = resolve(values.output);
await mkdir(output, { mode: 0o700 });
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const runtime = await authenticateReferenceRuntime(root, referenceProductionToolEvolutionV32Runtime);
const manifestBytes = await readFile(join(root, 'runtime-manifest.json'));
const manifest = JSON.parse(manifestBytes.toString());
for (const f of manifest.files) {
  const current = await readFile(f.path);
  assert.equal(current.length, f.bytes);
  assert.equal(sha(current), f.sha256, 'Current build differs from frozen32: ' + f.path);
}
const checks: any[] = [];
function run(name: string, command: string, args: string[]) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, TMPDIR: '/tmp' } });
  const bytes = result.stdout + result.stderr;
  return writeFile(join(output, name + '.log'), bytes, { flag: 'wx', mode: 0o600 }).then(() => {
    checks.push({ name, command, args, status: result.status, signal: result.signal,
      log: join(output, name + '.log'), logSha256: sha(bytes) });
    process.stdout.write(bytes);
    assert.equal(result.status, 0, name + ' failed');
  });
}
await run('application-types', process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit']);
const audits = (await readdir('scripts')).filter(f => f.endsWith('.mts') &&
  /^(?:audit-|check-reference-audio-consumers|reference-production-tool-evolution|verify-frozen32-)/u.test(f))
  .map(f => 'scripts/' + f).sort();
await run('independent-auditor-types', process.execPath, ['node_modules/typescript/bin/tsc',
  '--noEmit', '--strict', '--target', 'ES2023', '--module', 'ESNext', '--moduleResolution', 'Bundler',
  '--esModuleInterop', '--skipLibCheck', '--allowImportingTsExtensions', '--types', 'node',
  '--lib', 'ES2023,DOM,DOM.Iterable', ...audits]);
await run('source-artifact-public-privacy', process.execPath,
  ['scripts/check-secrets.mjs', '--artifacts', '--public-docs']);
await run('whitespace', 'git', ['diff', '--check']);
const prior = await authenticateReferenceRuntime(
  '/private/tmp/lightmao-engine-evaluation-tools/evaluated-runtime-31',
  'dc702b478bc2bb23e24a760fe1bfa5d12071492ba576adf593f36ed965e3736d');
const priorReport = await readFile('docs/frozen31-native-admission-20261114.json');
assert.equal(sha(priorReport), 'd6a500b9551a8395c035bdcf264be30862df87cb334748bb2f9c8695aae39b66');
await writeFile(join(output, 'manifest.json'), JSON.stringify({
  protocol: 'lightmao-frozen32-release-checks-v1', runtime, runtimeManifestSha256: sha(manifestBytes),
  buildFilesMatchFrozen: manifest.files.length, completeBuildCommandId: 'mksbirrgui',
  checks, priorRuntime: prior, priorAdmissionSha256: sha(priorReport),
  exitAuthentication: await authenticateReferenceRuntime(root, runtime.sha256),
  allPassed: true, paidCalls: 0, fullGoalComplete: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ manifest: join(output, 'manifest.json'), allPassed: true,
  buildFilesMatchFrozen: manifest.files.length, fullGoalComplete: false }));
