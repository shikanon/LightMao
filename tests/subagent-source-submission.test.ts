import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import { createSubagentSourceSubmissionTool, readSubagentSourceSubmission,
  subagentSourceSubmissionKind } from '../apps/agent/subagent-source-submission.ts';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
async function fixture(t: TestContext, paths = ['gameplay/game.js']) {
  const dir = await mkdtemp('/tmp/lm-source-submit-');
  const root = join(dir, 'project');
  await mkdir(root);
  await mkdir(join(root, 'docs'));
  const contract = JSON.stringify({ entry: 'index.html', modules: {
    gameplay: { owner: 'gameplay', paths, exports: ['createGame(seed)'] },
  } });
  await writeFile(join(root, 'docs/game-contract.json'), contract);
  const store = new Store(join(dir, 'test.sqlite'));
  const executor = new IsolatedExecutor(dir);
  t.after(async () => { await executor.close(); store.close(); });
  assert((await executor.ready()).available);
  const snapshot = () => executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {});
  const baseline = await snapshot();
  const acceptance = sourceImplementationDeliveryContract(paths, 'index.html');
  const task: SubAgentTask = {
    id: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(), parentRunId: randomUUID(),
    role: { id: 'gameplay', name: 'Gameplay', kind: 'implementer', writePaths: paths,
      capabilities: ['project'], deliveryContract: acceptance },
    objective: 'Implement the full assigned module', acceptance, writePaths: paths,
    goalBinding: { goalId: randomUUID(), contractHash: hash('original full goal') },
    sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: hash(contract),
      sourceSha256: baseline.sha256 }, baseSha256: baseline.sha256, status: 'running',
    runtimeAttempt: { id: randomUUID(), number: 1, parentRunId: randomUUID(), startedAt: new Date().toISOString() },
    window: 1, dependsOn: [], maxTurns: 4, turns: 2, changes: [], leases: [], summary: '',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const tools = ['read_file', 'write_file', 'inspect_module_links'];
  let live = true, reads = 0;
  const options = { owner: 'owner', task, root, tools, store, executor, baseline,
    assertLive: async () => { reads++; if (!live) throw Error('current grant revoked'); } };
  const tool = createSubagentSourceSubmissionTool(options);
  const write = async (path: string, content: string) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  };
  const submit = (remaining: string[] = []) => tool.execute('submit-' + randomUUID(),
    { summary: 'Actual assigned source; not game acceptance', remaining }, new AbortController().signal);
  return { root, task, store, executor, snapshot, baseline, options, tool, write, submit,
    revoke: () => live = false, reads: () => reads };
}
const value = (r: any) => JSON.parse(r.content[0].text);
test('actual scoped source submission binds current native snapshots and exact frozen obligations without mutating source or granting acceptance', async t => {
  const f = await fixture(t);
  const source = 'export function createGame(seed){ return {seed}; }\n';
  await f.write('gameplay/game.js', source);
  const before = await f.snapshot();
  const result = await f.submit();
  assert.equal(value(result).submitted, true);
  const receipt = (result.details as any).sourceSubmission;
  assert.equal(receipt.status, 'for_review');
  const record = readSubagentSourceSubmission(f.store, 'owner', f.task, receipt);
  assert.deepEqual(record.files, before.files.filter(v => v.path.startsWith('gameplay/')));
  assert.equal(record.contractSha256, f.task.sourceBinding!.contractSha256);
  assert.equal(record.acceptanceSha256, hash(f.task.acceptance));
  assert.equal(record.sourceSha256, before.sha256);
  assert.equal(record.checks[0].report.executed, false);
  assert.equal(record.grantsAcceptance, false);
  assert.equal(f.task.status, 'running');
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(await readFile(join(f.root, 'gameplay/game.js'), 'utf8'), source);
  assert.equal(f.reads(), 2);
  const retry = await f.submit();
  assert.deepEqual((retry.details as any).sourceSubmission, receipt);
  assert.equal(f.store.list(subagentSourceSubmissionKind, 'owner').length, 1);
});
test('missing assigned paths reject complete submission; explicit partial handoff retains exact paths and child obligations', async t => {
  const f = await fixture(t, ['gameplay/game.js', 'gameplay/rules.js']);
  await f.write('gameplay/game.js', 'export const createGame = () => ({});\n');
  const denied = await f.submit();
  assert.equal(value(denied).submitted, false);
  assert.equal((denied.details as any).failed, true);
  assert.equal(f.store.list(subagentSourceSubmissionKind, 'owner').length, 0);
  const result = await f.submit(['Rules implementation still requires parent review']);
  const receipt = (result.details as any).sourceSubmission;
  assert.equal(receipt.status, 'needs_parent');
  assert.deepEqual(receipt.remaining, [
    'Rules implementation still requires parent review', '尚缺分派文件：gameplay/rules.js',
  ]);
  assert.equal(value(result).grantsAcceptance, false);
  assert.equal(readSubagentSourceSubmission(f.store, 'owner', f.task, receipt).acceptanceSha256,
    hash(f.task.acceptance));
});
for (const [name, source] of [
  ['parse error', 'export function broken( {\n'],
  ['missing named runtime export', 'import {missing} from "./provider.js"; export const createGame = missing;\n'],
] as const) test(name + ' cannot submit complete source and partial submission preserves the actual diagnostic', async t => {
  const f = await fixture(t, ['gameplay/']);
  await f.write('gameplay/provider.js', 'export const present = 1;\n');
  await f.write('gameplay/game.js', source);
  assert.equal(value(await f.submit()).submitted, false);
  const result = await f.submit(['Parent must resolve the observed static fault']);
  const receipt = (result.details as any).sourceSubmission;
  assert.equal(receipt.status, 'needs_parent');
  const record = readSubagentSourceSubmission(f.store, 'owner', f.task, receipt);
  assert(record.checks.some(c => c.report.status !== 'no_confirmed_fault'));
  assert(record.remaining.some(s => s.includes('gameplay/game.js')));
});
test('outside-role delta and changed private contract are rejected without recording a receipt', async t => {
  const f = await fixture(t);
  await f.write('gameplay/game.js', 'export const createGame = () => ({});\n');
  await f.write('index.html', '<html>unauthorized entry</html>');
  assert.equal(value(await f.submit(['Parent integration pending'])).submitted, false);
  assert.equal(f.store.list(subagentSourceSubmissionKind, 'owner').length, 0);
  const g = await fixture(t);
  await g.write('gameplay/game.js', 'export const createGame = () => ({});\n');
  await g.write('docs/game-contract.json', '{"modules":{"replacement":{}}}');
  assert.equal(value(await g.submit()).submitted, false);
  assert.equal(g.store.list(subagentSourceSubmissionKind, 'owner').length, 0);
});
test('revocation and native source races reject submission and preserve the task as running', async t => {
  const f = await fixture(t);
  await f.write('gameplay/game.js', 'export const createGame = () => ({});\n');
  f.revoke();
  assert.equal(value(await f.submit()).submitted, false);
  const g = await fixture(t);
  await g.write('gameplay/game.js', 'export const createGame = () => ({});\n');
  let snapshots = 0;
  const realFile = g.executor.file.bind(g.executor);
  const tool = createSubagentSourceSubmissionTool({ ...g.options, executor: {
    file: async (...args: Parameters<typeof realFile>) => {
      if (args[2] === 'fingerprint_project' && ++snapshots === 2)
        await g.write('gameplay/game.js', 'export const createGame = () => ({changed:true});\n');
      return realFile(...args);
    },
  } as Pick<IsolatedExecutor, 'file'> });
  const result = await tool.execute('race', { summary: 'Race fixture', remaining: [] }, new AbortController().signal);
  assert.equal(value(result).submitted, false);
  assert.equal(g.store.list(subagentSourceSubmissionKind, 'owner').length, 0);
  assert.equal(g.task.status, 'running');
});
test('unknown grants and foreign task, attempt, goal, contract and receipt scopes have no source submission authority', async t => {
  const f = await fixture(t);
  assert.throws(() => createSubagentSourceSubmissionTool({ ...f.options, tools: ['read_file'] }));
  assert.throws(() => createSubagentSourceSubmissionTool({ ...f.options, tools: ['write_file'] }));
  assert.throws(() => createSubagentSourceSubmissionTool({ ...f.options, tools: ['write_file', 'read_file'] }));
  assert.throws(() => createSubagentSourceSubmissionTool({ ...f.options, tools: ['write_file', 'inspect_module_links'] }));
  assert.throws(() => createSubagentSourceSubmissionTool({ ...f.options,
    task: { ...f.task, role: { ...f.task.role, capabilities: ['project', 'image'] } } }));
  assert.throws(() => createSubagentSourceSubmissionTool({ ...f.options,
    task: { ...f.task, acceptance: 'new guessed delivery' } }));
  await f.write('gameplay/game.js', 'export const createGame = () => ({});\n');
  const receipt = (await f.submit()).details as any;
  for (const task of [
    { ...f.task, id: randomUUID() },
    { ...f.task, sessionId: randomUUID() },
    { ...f.task, projectId: randomUUID() },
    { ...f.task, runtimeAttempt: { ...f.task.runtimeAttempt!, id: randomUUID() } },
    { ...f.task, goalBinding: { ...f.task.goalBinding!, goalId: randomUUID() } },
    { ...f.task, sourceBinding: { ...f.task.sourceBinding!, contractSha256: hash('foreign contract') } },
  ]) assert.throws(() => readSubagentSourceSubmission(f.store, 'owner', task, receipt.sourceSubmission));
  assert.throws(() => readSubagentSourceSubmission(f.store, 'foreign', f.task, receipt.sourceSubmission));
  assert.throws(() => readSubagentSourceSubmission(f.store, 'owner', f.task, {
    ...receipt.sourceSubmission, remaining: ['forged completion debt'],
  }));
});
