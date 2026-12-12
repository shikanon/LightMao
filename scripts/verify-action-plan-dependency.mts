// Successor capture recipe. Historical fixtures/captures remain unchanged.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { transform } from 'esbuild';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const [runtime, scenario] = process.argv.slice(2);
assert(['source', 'dist'].includes(runtime));
assert(['ordinary-failed', 'ordinary-unchanged', 'reviewed-failed', 'reviewed-unchanged',
  'unrelated', 'ambiguous', 'transitive-failed', 'plan-race'].includes(scenario));
const recipe = fileURLToPath(import.meta.url), workspace = resolve(dirname(recipe), '..');
const originalPath = join(workspace, 'tests/plan-assessment-main-native.test.ts');
const original = await readFile(originalPath, 'utf8');
const root = await realpath(await newVerificationRun('action-plan-dependency'));
const modulePath = join(root, 'action.test.mjs'), reviewed = scenario.startsWith('reviewed');
const unrelated = scenario === 'unrelated', unchanged = scenario.endsWith('unchanged') || unrelated;
const replacements: { before: string; after: string }[] = [
  { before: "status: 'in_progress', target: { path: 'index.html' }, dependsOn: ['observe'],",
    after: `status: 'pending', target: { path: 'index.html' }, dependsOn: ['observe'],` },
  { before: 'const dependency: any = { scenario:',
    after: `const actionScenario = ${JSON.stringify(scenario)}, projection: any[] = [], reviewSeed: any[] = [];
    const dependency: any = { scenario:` },
  ...(unrelated ? [{ before: "if (dependencyScenario === '1')",
    after: "if (dependencyScenario === '1' || actionScenario === 'unrelated')" }] : []),
  { before: `assert.equal(body.tool_choice, 'required');
                assert.deepEqual(body.tools.map((t: any) => t.function.name).toSorted(), ['edit_file', 'record_progress']);`,
    after: `projection.push({ turn, toolChoice: body.tool_choice, tools: body.tools.map((t: any) => t.function.name) });
                assert.equal(body.tool_choice, ${reviewed ? "'required'" : 'undefined'});
                ${reviewed ? "assert.deepEqual(body.tools.map((t: any) => t.function.name).toSorted(), ['edit_file', 'record_progress']);" : ''}` },
  { before: `call = ['update_plan', { steps: [step('whole-game', scoreId, 60), editStep()] }]; break;`,
    after: `call = ['update_plan', { steps: [step('whole-game', scoreId, 60),
                  ${scenario === 'transitive-failed' ? `{ ...step('whole-game', scoreId, 60), id: 'middle', dependsOn: ['observe'] },` : ''}
                  { ...editStep(), ${scenario === 'transitive-failed' ? "dependsOn: ['middle']" : ''} }
                  ${scenario === 'ambiguous' ? ", { ...editStep(), id: 'second-edit' }" : ''}
                  ${unrelated ? ", { ...editStep(), id: 'independent', target: { path: 'README.md' }, dependsOn: [], expectedEvidence: [{ kind: 'file', ref: 'README.md' }] }" : ''}
                ] }]; break;` },
  { before: `call = ['edit_file', { oldText: 'Unbilled phase evidence fixture', newText: 'Dependency released incorrectly' }];`,
    after: unrelated
      ? `call = ['edit_file', { path: 'README.md', expectedSha256: sha(await readFile(join(project.root, 'README.md'))),
                  oldText: '# Unbilled assessment calibration', newText: '# Independent target actually edited' }];`
      : `call = ['edit_file', { ...(body.tool_choice === 'required' ? {} : { path: 'index.html', expectedSha256: sha(html) }),
                  oldText: 'Unbilled phase evidence fixture', newText: 'Dependency released incorrectly' }];
                ${scenario === 'plan-race' ? `const originalPerception = local.references.perception.bind(local.references);
                let raced = false;
                local.references.perception = async (...args: any[]) => {
                  const result = await (originalPerception as any)(...args);
                  if (!raced && args[2] === scoreId) {
                    raced = true; const plan = local.store.get<any>('agent-plan', session.id, owner)!;
                    local.store.put('agent-plan', owner, { ...plan, revision: plan.revision + 1 });
                    dependency.racePlan = structuredClone(local.store.get('agent-plan', session.id, owner));
                  }
                  return result;
                };` : ''}` },
  ...(scenario === 'ambiguous' ? [
    { before: '/执行前.*校准失败|前置.*校准失败/', after: '/执行前.*校准失败/' },
  ] : []),
  ...(unrelated ? [
    { before: `assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'),
                    html.replace('Unbilled phase evidence fixture', 'Dependency released incorrectly'));`,
      after: `assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), html);
                  assert((await readFile(join(project.root, 'README.md'), 'utf8')).includes('Independent target actually edited'));` },
  ] : []),
  ...(scenario === 'plan-race' ? [
    { before: 'assert.deepEqual(transition.afterPlan, gatePlan!);',
      after: 'assert.deepEqual(transition.afterPlan, dependency.racePlan!);' },
    { before: "assert.deepEqual(local.workflows.view(owner, session.id).plan, gatePlan!);\n                break;",
      after: "assert.deepEqual(local.workflows.view(owner, session.id).plan, dependency.racePlan!);\n                break;" },
  ] : []),
  { before: `assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), dependencyScenario === 'unchanged'
        ? html.replace('Unbilled phase evidence fixture', 'Dependency released incorrectly') : html);`,
    after: `assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), ${unchanged && !unrelated
      ? "html.replace('Unbilled phase evidence fixture', 'Dependency released incorrectly')" : 'html'});` },
  { before: "'native-plan-dependency-freshness-v1'", after: "'native-action-plan-dependency-v1'" },
  { before: 'runtime, root, owner, sessionId: session?.id,',
    after: 'runtime, root, owner, actionScenario, projection, reviewSeed, sessionId: session?.id,' },
  { before: "'goal-execution-focus', 'run'", after: "'goal-execution-focus', 'goal-review-intent', 'goal-review-result', 'run'" },
  { before: "const monitored = ['apps/agent/server.ts',",
    after: `const monitored = [${JSON.stringify(recipe)}, ${JSON.stringify(modulePath)}, 'apps/agent/plan-action-binding.ts', 'apps/agent/server.ts',` },
];
// Seed authored immutable review data at the native entry boundary; call the
// real WorkflowService reader unchanged. This is not a real model review.
if (reviewed) replacements.push({
  before: `session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,`,
  after: `const readReview = local.workflows.executionFocusReview.bind(local.workflows);
      local.workflows.executionFocusReview = (...args: Parameters<typeof readReview>) => {
        const plan = session && local.store.get<any>('agent-plan', session.id, owner);
        if (plan?.steps.some((s: any) => s.id === 'edit') && !reviewSeed.length) {
          const g = local.workflows.goal(owner, session.id)!, id = 'fixture-authored-review';
          const hashed = (v: any) => ({ ...v, sha256: sha(JSON.stringify(v)) });
          const intent = hashed({ id, goalId: g.id, sessionId: session.id, projectId: project.id,
            contractHash: g.contractHash, contractVersion: g.contractVersion, sourceRunId: run.id,
            sourceVersion: g.runtime!.sourceVersion, environmentVersion: g.runtime!.environmentVersion,
            planRevision: plan.revision, reason: 'unbilled-reviewed-candidate-fixture' });
          const proposal = hashed({ id, goalId: g.id, intentHash: intent.sha256, applied: true,
            outcome: 'completed', result: { action: 'change_strategy', summary: 'Fixture-authored independent review' },
            usage: { totalTokens: 0 }, at: '2026-11-15T00:00:00Z' });
          local.store.put('goal-review-intent', owner, intent);
          local.store.put('goal-review-result', owner, proposal);
          const seeded = { ...g, runtime: { ...g.runtime, staleInvestigationCheckpoints: 8,
            strategyAttempt: { reviewId: id, status: 'pending', sourceVersion: g.runtime!.sourceVersion } },
            supervision: { enabled: false, lastReviewedRunId: run.id, lastReview: { id, outcome: 'completed' } } };
          local.store.put('agent-goal', owner, seeded);
          reviewSeed.push({ intent, proposal, goal: seeded, nativeReaderDelegated: true, modelReviewAuthored: true });
        }
        return readReview(...args);
      };
      session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,`,
});
let derived = original;
for (const r of replacements) {
  // The two after-plan assertions are intentionally equal; replace both only
  // for the explicit plan race, and record that multiplicity in the recipe.
  const count = derived.split(r.before).length - 1;
  assert.equal(count, r.before === 'assert.deepEqual(transition.afterPlan, gatePlan!);' ? 2 : 1, r.before);
  derived = derived.replaceAll(r.before, r.after);
}
const fixtureDir = dirname(originalPath);
derived = derived.replace(/from '(\.\.?\/[^']+)'/g, (_, path: string) => `from '${resolve(fixtureDir, path)}'`);
derived = derived.replace(/new URL\('(\.\.?\/[^']+)'/g,
  (_, path: string) => `new URL('${pathToFileURL(resolve(fixtureDir, path)).href}'`);
const emitted = (await transform(derived, { loader: 'ts', format: 'esm', target: 'es2024' })).code;
await writeFile(modulePath, emitted, { flag: 'wx', mode: 0o600 });
await writeFile(join(root, 'recipe.private.json'), JSON.stringify({
  protocol: 'action-plan-dependency-recipe-v1', runtime, scenario, originalPath, originalSha256: sha(original),
  recipe, recipeSha256: sha(await readFile(recipe)), replacements, derivedSha256: sha(derived),
  modulePath, emittedSha256: sha(emitted), fixtureAuthored: true, realProviderCalls: 0,
  evaluatedCaseWrites: 0, fullGoalComplete: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
let stdout = '', stderr = '';
const child = spawn(process.execPath, ['--import', 'tsx', '--test', modulePath], {
  cwd: workspace, env: { ...process.env, TMPDIR: '/tmp',
    LIGHTMAO_BUILT_PLAN_ASSESSMENT_TEST: runtime === 'dist' ? '1' : '0',
    LIGHTMAO_PLAN_DEPENDENCY_FRESHNESS_TEST: unchanged ? 'unchanged' : '1',
    LIGHTMAO_PLAN_ORIGINAL_FRESHNESS_TEST: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; });
const exitCode = await new Promise<number | null>((done, reject) => {
  child.once('error', reject); child.once('exit', done);
});
await writeFile(join(root, 'stdout.log'), stdout, { flag: 'wx', mode: 0o600 });
await writeFile(join(root, 'stderr.log'), stderr, { flag: 'wx', mode: 0o600 });
const capture = stdout.split('\n').map(line => line.match(/(\{"evidence":.*\})$/)?.[1]).find(Boolean);
assert(capture, `No native evidence; retained logs: ${root} ${stderr.slice(-1000)} ${stdout.slice(-1500)}`);
const result = JSON.parse(capture);
const report = { protocol: 'action-plan-dependency-run-v1', runtime, scenario, root, exitCode,
  evidence: result.evidence, evidenceSha256: sha(await readFile(result.evidence)),
  recipe: join(root, 'recipe.private.json'), recipeSha256: sha(await readFile(join(root, 'recipe.private.json'))),
  passed: result.passed, fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false };
await writeFile(join(root, 'result.private.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify(report));
assert.equal(exitCode, 0, `Native failure preserved at ${root}: ${stdout.slice(-2300)}`);
