// Free native protocol reproduction. The existing fixture and production
// sources remain unchanged; only a pinned private derivative is executed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { transform } from 'esbuild';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const runtime = process.argv[2];
assert(['source', 'dist'].includes(runtime), 'Usage: reproduce-pending-plan-dependency.mts source|dist');
const recipe = fileURLToPath(import.meta.url), workspace = resolve(dirname(recipe), '..');
const originalPath = join(workspace, 'tests/plan-assessment-main-native.test.ts');
const original = await readFile(originalPath, 'utf8');
const root = await realpath(await mkdtemp('/tmp/lm-pending-dependency-runner-'));
const modulePath = join(root, 'pending.test.mjs');
const replacements: { before: string; after: string }[] = [
  { before: "status: 'in_progress', target: { path: 'index.html' }, dependsOn: ['observe'],",
    after: "status: 'pending', target: { path: 'index.html' }, dependsOn: ['observe']," },
  { before: 'const dependency: any = { scenario:', after: 'const pendingProjection: any[] = [];\n    const dependency: any = { scenario:' },
  { before: `assert.equal(body.tool_choice, 'required');
                assert.deepEqual(body.tools.map((t: any) => t.function.name).toSorted(), ['edit_file', 'record_progress']);`,
    after: `pendingProjection.push({ turn, toolChoice: body.tool_choice,
                  tools: body.tools.map((t: any) => t.function.name) });` },
  { before: `call = ['edit_file', { oldText: 'Unbilled phase evidence fixture', newText: 'Dependency released incorrectly' }];`,
    after: `call = ['edit_file', {
                  ...(body.tool_choice === 'required' ? {} : { path: 'index.html', expectedSha256: sha(html) }),
                  oldText: 'Unbilled phase evidence fixture', newText: 'Dependency released incorrectly' }];` },
  { before: "'native-plan-dependency-freshness-v1'", after: "'native-plan-pending-dependency-v1'" },
  { before: 'runtime, root, owner, sessionId: session?.id,', after: 'runtime, root, owner, pendingProjection, sessionId: session?.id,' },
  { before: "const monitored = ['apps/agent/server.ts',",
    after: `const monitored = [${JSON.stringify(recipe)}, ${JSON.stringify(modulePath)}, 'apps/agent/server.ts',` },
];
let derived = original;
for (const replacement of replacements) {
  assert.equal(derived.split(replacement.before).length, 2, `Replacement must occur exactly once: ${replacement.before}`);
  derived = derived.replace(replacement.before, replacement.after);
}
const fixtureDir = dirname(originalPath);
derived = derived.replace(/from '(\.\.?\/[^']+)'/g,
  (_, path: string) => `from '${resolve(fixtureDir, path)}'`);
derived = derived.replace(/new URL\('(\.\.?\/[^']+)'/g,
  (_, path: string) => `new URL('${pathToFileURL(resolve(fixtureDir, path)).href}'`);
const emitted = (await transform(derived, { loader: 'ts', format: 'esm', target: 'es2024' })).code;
await writeFile(modulePath, emitted, { flag: 'wx', mode: 0o600 });
await writeFile(join(root, 'recipe.private.json'), JSON.stringify({
  protocol: 'pending-dependency-native-recipe-v1', runtime, originalPath, originalSha256: sha(original),
  recipe, recipeSha256: sha(await readFile(recipe)), replacements, derivedSha256: sha(derived),
  modulePath, emittedSha256: sha(emitted),
  fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
let stdout = '', stderr = '';
const child = spawn(process.execPath, ['--import', 'tsx', '--test', modulePath], {
  cwd: workspace, env: { ...process.env, TMPDIR: '/tmp',
    LIGHTMAO_BUILT_PLAN_ASSESSMENT_TEST: runtime === 'dist' ? '1' : '0',
    LIGHTMAO_PLAN_DEPENDENCY_FRESHNESS_TEST: '1', LIGHTMAO_PLAN_ORIGINAL_FRESHNESS_TEST: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', bytes => { stdout += bytes; });
child.stderr.on('data', bytes => { stderr += bytes; });
const exitCode = await new Promise<number | null>((done, reject) => {
  child.once('error', reject); child.once('exit', done);
});
await writeFile(join(root, 'stdout.log'), stdout, { flag: 'wx', mode: 0o600 });
await writeFile(join(root, 'stderr.log'), stderr, { flag: 'wx', mode: 0o600 });
const captured = stdout.split('\n').map(line => line.match(/(\{"evidence":.*\})$/)?.[1]).find(Boolean);
assert(captured, `Native fixture produced no evidence; logs retained at ${root}: ${stderr.slice(-1000)} ${stdout.slice(-2000)}`);
const result = JSON.parse(captured), proof = JSON.parse(await readFile(result.evidence, 'utf8'));
assert.equal(proof.protocol, 'native-plan-pending-dependency-v1');
assert.equal(proof.gatePlan.steps[1].status, 'pending');
assert.equal(proof.dependency.transitions[0].original.status, 'failed');
assert.deepEqual(proof.sourceAtStart, proof.sourceAtEnd);
for (const pin of proof.sourceAtEnd) assert.equal(sha(await readFile(resolve(workspace, pin.path))), pin.sha256);
const edit = proof.records['tool-detail'].find((r: any) => r.toolCallId === 'phase-13'); assert(edit);
const payload = proof.records['tool-payload'].find((r: any) => r.id === edit.id); assert(payload);
assert.equal(sha(payload.text), edit.sha256);
const response = JSON.parse(payload.text);
const actual = await readFile(join(proof.project.root, 'index.html'), 'utf8');
const changed = actual === proof.dependency.originalHtml.replace(
  'Unbilled phase evidence fixture', 'Dependency released incorrectly');
const originalReads = proof.effects.slice(proof.dependency.transitions[0].effectStart)
  .filter((r: any) => r.method === 'GET' && r.url === '/api/perception/' + proof.dependency.original.id).length;
const report = {
  protocol: 'pending-dependency-native-reproduction-v1', runtime, root, exitCode,
  evidence: result.evidence, evidenceSha256: sha(await readFile(result.evidence)),
  recipe: join(root, 'recipe.private.json'), recipeSha256: sha(await readFile(join(root, 'recipe.private.json'))),
  projection: proof.pendingProjection[0], toolError: response.isError,
  actualFileChanged: changed, originalReadsAfterProjection: originalReads,
  observedRegression: !response.isError && changed && originalReads === 0,
  fixtureAssertionPassed: proof.passed,
  fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false,
};
await writeFile(join(root, 'result.private.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify(report));
