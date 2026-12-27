import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ProjectMemoryTrials, listProjectMemoryTrials, pauseProjectMemoryTrial, resumeProjectMemoryTrial } from '../apps/agent/project-memory-trials.ts';
import { createCollaborationTools } from '../apps/agent/collaboration-tools.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { Store } from '../packages/shared/store.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import {
  readVerifiedPrerequisite, readConsumedDependencies, verifiedPrerequisiteKind,
} from '../apps/agent/subagent-dependency-delivery.ts';

async function fixture(reportLesson = false, claim = 'rule = "original"', lessonPaths: Record<string, string> = {}) {
  const dir = await mkdtemp('/tmp/lm-verified-prerequisite-');
  const store = new Store(join(dir, 'local.sqlite'));
  const executor = new IsolatedExecutor(dir), projects = new ProjectService(store, dir),
    groundTruth = new GroundTruthService(store, dir);
  const service = new CollaborationService({ store, dataDir: dir, executor, projects, groundTruth,
    runChild: async ctx => {
      await ctx.assertLive();
      if (ctx.task.role.kind === 'implementer')
        await executor.file(ctx.project.root, true, 'write_file',
          { path: 'output.js', content: 'export const answer = 42;\n' }, ctx.signal);
      if (reportLesson) {
        const tool = createProjectTools(ctx.project.root, ['read_file'], executor).find(t => t.name === 'read_file')!;
        const path = lessonPaths[ctx.task.role.kind] ?? 'rules.js';
        const result = await tool.execute('check-rules', { path }, ctx.signal);
        const receipt = new ToolContextArchive(store).save({ownerId: 'owner', projectId: ctx.task.id,
          sessionId: ctx.task.id, runId: ctx.task.runtimeAttempt!.id},
          {id: 'check-rules', name: 'read_file', arguments: {path}}, result, false, new Date().toISOString());
        const { revision } = await ctx.readMemory(0, ctx.signal) as {revision: number};
        await ctx.updateMemory(revision, {facts: [], unknowns: [], attempts: [], next: [], assetHandoffs: [], externalTasks: [],
          learnedLesson: {title: '构建顺序', claim, appliesWhen: '需要核对当前构建规则',
            verifyWith: '读取 ' + path + '，核对导出值', withdrawWhen: '脚本改为另一个规则', evidenceRef: receipt.id,
            expectedText: 'rule = "original"', contraryText: 'rule = "replaced"'}}, ctx.signal);
      } else if (ctx.task.role.kind !== 'implementer') await executor.file(ctx.project.root, false, 'read_file', { path: 'rules.js' }, ctx.signal);
      return { turns: 1, summary: 'Explicit fixture result; no gameplay or quality acceptance.' };
    },
  });
  assert((await executor.ready()).available);
  const project = await projects.create('owner', { name: 'Ordinary prerequisite', engine: 'Web', description: '' });
  await writeFile(join(project.root, 'rules.js'), 'export const rule = "original";\n');
  service.setPlan('owner', 'session', project.id, {
    objective: 'Authenticated ordinary zero-file prerequisite',
    milestones: ['Main verifies the reviewed version before consumption'],
    roles: [
      { id: 'reviewer', name: 'Reviewer', kind: 'reviewer', writePaths: [] },
      { id: 'tester', name: 'Tester', kind: 'tester', writePaths: [] },
      { id: 'builder', name: 'Builder', kind: 'implementer', writePaths: ['output.js'] },
    ],
  });
  return { store, service, project, executor, groundTruth,
    delegate: async (roleId: string, dependsOn: string[] = []) => {
      const task = await service.delegate('owner', 'unbilled-fixture', 'session', project.id, 'main', 'demo',
        { roleId, objective: 'Read actual rules or produce output from the reviewed version',
          acceptance: 'Version evidence only', writePaths: roleId === 'builder' ? ['output.js'] : [], dependsOn });
      await service.wait('owner', project.id, task.id, 25);
      assert.equal(service.get('owner', project.id, task.id).status, 'reported');
      return service.get('owner', project.id, task.id);
    },
    close: async () => {
      await service.close(); await groundTruth.close(); await executor.close(); store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

for (const roleId of ['reviewer', 'tester']) {
  test(`ordinary ${roleId} prerequisite permits real consumer edits and CAS integration without a source merge claim`,
    { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
      const f = await fixture();
      try {
        const upstream = await f.delegate(roleId);
        await f.service.verify('owner', f.project.id, 'main', upstream.id);
        const verified = f.service.get('owner', f.project.id, upstream.id);
        const original = readVerifiedPrerequisite(f.store, 'owner', verified);
        assert.equal(verified.integratedDelivery, undefined);
        assert.deepEqual(original.files, []); assert.equal(original.filesApplied, false);
        assert.equal(original.grantsAcceptance, false);
        const consumer = await f.delegate('builder', [upstream.id]);
        const consumed = readConsumedDependencies(f.store, 'owner', consumer);
        assert.deepEqual(consumed.deliveries, [original]);
        await f.service.verify('owner', f.project.id, 'main', consumer.id);
        await f.service.merge('owner', f.project.id, 'main', consumer.id, new AbortController().signal);
        assert.equal(await readFile(join(f.project.root, 'output.js'), 'utf8'), 'export const answer = 42;\n');
        const merged = f.service.get('owner', f.project.id, consumer.id);
        assert.equal(merged.status, 'merged'); assert(merged.integratedDelivery);
        assert.deepEqual(readConsumedDependencies(f.store, 'owner', merged), consumed);
        assert.deepEqual(readVerifiedPrerequisite(f.store, 'owner', verified), original);
      } finally { await f.close(); }
    });
}

test('an unseen Main file before zero-file verification refuses without publishing a prerequisite or promoting the task',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
    const f = await fixture();
    try {
      const task = await f.delegate('reviewer');
      await writeFile(join(f.project.root, 'unseen.js'), 'export const unseen = true;\n');
      await assert.rejects(f.service.verify('owner', f.project.id, 'main', task.id), /完整审阅基线/);
      assert.equal(f.service.get('owner', f.project.id, task.id).status, 'reported');
      assert.equal(f.store.list(verifiedPrerequisiteKind, 'owner').length, 0);
      assert.equal(f.service.get('owner', f.project.id, task.id).verifiedPrerequisite, undefined);
    } finally { await f.close(); }
  });

test('changing a verified report cannot reuse its receipt and immutable review records reject rewrites',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
    const f = await fixture();
    try {
      const task = await f.delegate('reviewer');
      await f.service.verify('owner', f.project.id, 'main', task.id);
      const verified = f.service.get('owner', f.project.id, task.id);
      const original = readVerifiedPrerequisite(f.store, 'owner', verified);
      assert.throws(() => f.store.put(verifiedPrerequisiteKind, 'owner', { ...original, resultSha256: '0'.repeat(64) }),
        /immutable dependency delivery/);
      f.store.put('subagent-task', 'owner', { ...verified, summary: 'A different unverified report' });
      await assert.rejects(f.service.delegate('owner', 'unbilled-fixture', 'session', f.project.id, 'main', 'demo',
        { roleId: 'builder', objective: 'Must refuse changed upstream result', acceptance: 'Refusal',
          writePaths: ['output.js'], dependsOn: [task.id] }), /结果或Main核验版本/);
      assert.equal(f.service.tasks('owner', 'session').length, 1);
      assert.deepEqual(f.store.get(verifiedPrerequisiteKind, original.id, 'owner'), original);
    } finally { await f.close(); }
  });

test('verified file observations distinguish similar titles by actual path without bypassing same-file review',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
    const paths = { reviewer: 'src/player.ts', tester: 'src/enemy.ts' };
    const f = await fixture(true, undefined, paths);
    try {
      const owner = 'owner', project = f.project.id;
      const files = new ProjectMemoryFiles(f.store, f.project.root);
      const trials = new ProjectMemoryTrials(f.store, files);
      await mkdir(join(f.project.root, 'src'), { recursive: true });
      for (const path of Object.values(paths))
        await writeFile(join(f.project.root, path), 'export const rule = "original";\n');
      const verify = async (role: keyof typeof paths) => {
        const path = paths[role], session = 'check-' + role;
        const task = await f.delegate(role);
        await f.service.verify(owner, project, 'main', task.id);
        const trial = trials.select(owner, project, 'session', task.id, task.memory!.checkpointId);
        const tool = createProjectTools(f.project.root, ['read_file'], f.executor).find(t => t.name === 'read_file')!;
        const receipt = new ToolContextArchive(f.store).save({ ownerId: owner, projectId: project,
          sessionId: session, runId: session + '-run' }, { id: 'proof', name: 'read_file', arguments: { path } },
          await tool.execute('proof', { path }), false, new Date().toISOString());
        return trials.verify(owner, project, session, session + '-run', trial.id, receipt.id);
      };
      const first = await verify('reviewer');
      assert.equal(first.publication, 'effective');
      const second = await verify('tester');
      assert.equal(second.publication, 'effective');
      const visible = await files.list(owner, project, '', 0, 20, 'effective');
      assert.deepEqual(new Set(visible.map(n => n.id)), new Set([first.candidateId, second.candidateId]));
      const again = await files.createIntakeDraft(owner, project, 'other-observation.md', {
        title: '文件观察 · src/player.ts', category: 'workflows', body: '同名候选仍需要人工核对。',
        source: (await files.entry(owner, project, first.candidateId!)).source!,
      });
      await assert.rejects(files.review(owner, project, again, 1, 'approved'), { code: 'MEMORY_REPLACEMENT_CHOICE' });
    } finally { await f.close(); }
  });

for (const outcome of ['automatic', 'manual-check', 'withdrawn-proof', 'opposite-claim']) test(
  `verified zero-file discovery is selected during acceptance and independently checked by ${outcome}`,
  { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
    const f = await fixture(true, outcome === 'opposite-claim' ? '当前必须使用 replaced，禁止使用 original' : undefined);
    try {
      const task = await f.delegate('reviewer'), owner = 'owner', project = f.project.id;
      const files = new ProjectMemoryFiles(f.store, f.project.root), trials = new ProjectMemoryTrials(f.store, files);
      const intake = new ProjectMemoryIntake(f.store, async () => f.project.root);
      assert.equal(task.memory?.learnedLesson?.title, '构建顺序');
      assert.equal(task.memory?.learnedLesson?.dataOnly, true);
      const trialTool = (sessionId: string) => intake.tool(owner, project, sessionId, new Set(),
        request => trials.manage(owner, project, sessionId, sessionId + '-run', request));
      const proposal = trialTool('session');
      assert.equal(proposal.name, 'propose_project_memory');
      const inspected = await proposal.execute('inspect', { trial: {action: 'inspect', taskId: task.id} });
      const inspect = JSON.parse((inspected.content[0] as {text: string}).text);
      await assert.rejects(proposal.execute('mixed', {trial: {action: 'inspect', taskId: task.id}, claim: 'unexpected'}));
      assert.equal(inspect.learnedLesson?.title, '构建顺序');
      assert.throws(() => trials.select(owner, project, 'session', task.id, inspect.checkpointId));
      assert.throws(() => trials.inspect('other', project, 'session', task.id));
      assert.equal((await files.list(owner, project)).length, 0);
      const mainTools = createCollaborationTools({ service: f.service, ground: f.groundTruth, owner, project,
        session: 'session', run: 'main', token: 'unbilled-fixture', mode: 'demo',
        selectLesson: (id, checkpoint) => trials.select(owner, project, 'session', id, checkpoint) });
      const verification = mainTools.find(tool => tool.name === 'verify_subagent_result')!;
      const response = await verification.execute('accept-and-select', {taskId: task.id, selectLesson: true});
      const selected = JSON.parse((response.content[0] as {text: string}).text);
      assert.equal(selected.lessonSelection.status, 'trial');
      assert.throws(() => trials.select(owner, project, 'session', task.id, 'stale'));
      const trial = trials.select(owner, project, 'session', task.id, inspect.checkpointId);
      assert.equal(trial.id, selected.lessonSelection.id);
      const recall = async (q: string, session = 'session-b') => {
        const output = await files.tools(owner, project, session,
          (ids, access) => intake.recordRecall(owner, project, session + '-run', ids, access))[0].execute('recall', {query: q});
        return JSON.parse((output.content[0] as {text: string}).text);
      };
      const preview = (await recall('构建顺序')).trials[0];
      assert.equal(preview.id, trial.id);
      assert.equal(preview.claim, trial.lesson.claim);
      assert.equal(preview.requiresReview, outcome === 'opposite-claim' ? true : undefined);
      assert.deepEqual((await recall('构建顺序')).memories, []);
      assert.equal((await recall('unrelated')).trials, undefined);
      assert.equal(listProjectMemoryTrials(f.store, 'foreign-owner', project).items.length, 0);
      assert.equal(listProjectMemoryTrials(f.store, owner, project).items.length, 1);
      pauseProjectMemoryTrial(f.store, owner, project, trial.id);
      assert.equal((await recall('构建顺序')).trials, undefined);
      resumeProjectMemoryTrial(f.store, owner, project, trial.id);
      assert.equal((await recall('构建顺序')).trials[0].id, trial.id);
      assert.doesNotMatch(await files.index(owner, project), /构建顺序/);
      const check = async (path: string, id: string, session: string) => {
        const tool = createProjectTools(f.project.root, ['read_file'], f.executor).find(t => t.name === 'read_file')!;
        return new ToolContextArchive(f.store).save({ownerId: owner, projectId: project, sessionId: session, runId: session + '-run'},
          {id, name: 'read_file', arguments: {path}}, await tool.execute(id, {path}), false, new Date().toISOString());
      };
      await writeFile(join(f.project.root, 'unrelated.js'), 'export const rule = "original";');
      const wrong = await check('unrelated.js', 'wrong', 'session-b');
      await assert.rejects(trials.verify(owner, project, 'session-b', 'session-b-run', trial.id, wrong.id));
      const supported = await check('rules.js', 'support', 'session-b');
      await assert.rejects(trials.verify(owner, project, 'session', 'session-b-run', trial.id, supported.id));
      if (outcome === 'withdrawn-proof') {
        assert.equal(trials.observeRecalled(owner, project, 'session-b', 'session-b-run', supported.id), 1);
        f.store.remove('tool-payload', supported.id, owner);
        await trials.publishPending(owner, project);
        const record = listProjectMemoryTrials(f.store, owner, project).items[0];
        assert.equal(record.publication, 'needs_review');
        assert.equal((await recall('构建顺序')).memories.length, 0);
        assert.ok(record.candidateId);
        const draft = await files.entry(owner, project, record.candidateId);
        await assert.rejects(files.review(owner, project, draft.id, draft.revision, 'approved'));
        return;
      }
      if (outcome === 'automatic') {
        assert.equal(trials.observeRecalled(owner, project, 'session-b', 'unrelated-run', supported.id), 0);
        assert.equal(trials.observeRecalled(owner, project, 'session-b', 'session-b-run', supported.id), 1);
        await trials.publishPending(owner, project);
      } else {
        await trialTool('session-b').execute('verify', {
          trial: {action: 'verify', trialId: trial.id, receiptRef: supported.id},
        });
      }
      const result = listProjectMemoryTrials(f.store, owner, project).items[0];
      assert.equal(result.status, 'validated');
      if (outcome === 'opposite-claim') {
        assert.equal(result.publication, 'needs_review');
        assert.equal((await files.entry(owner, project, result.candidateId!)).status, 'candidate');
        assert.deepEqual((await recall('构建顺序')).memories, []);
        assert.doesNotMatch(await files.index(owner, project, '构建顺序'), /必须使用 replaced/);
        return;
      }
      assert.equal(result.publication, 'effective');
      assert.ok(result.candidateId);
      assert.equal(result.candidateId, (await trials.verify(owner, project, 'session-b', 'session-b-run', trial.id, supported.id)).candidateId);
      const note = await files.entry(owner, project, result.candidateId);
      assert.equal(note.status, 'approved'); assert.equal(note.approvalOrigin, 'verified-trial');
      const projectCopy = join(f.project.root, '.lightmao', 'MEMORY.md');
      assert.match(await readFile(projectCopy, 'utf8'), /rule = "original"/);
      assert.equal(note.memoryKind, 'fact');
      assert.equal(note.use, 'reference');
      assert.equal(note.source?.kind, 'tool');
      assert.equal(note.source?.quote, 'rule = "original"');
      assert.doesNotMatch(note.text, /需要核对当前构建规则|核对导出值/);
      assert.equal((await recall('rules.js')).memories[0].id, result.candidateId);
      assert.equal((await recall('rules.js')).trials, undefined);
      const startup = await files.index(owner, project, 'rules.js',
        ids => intake.recordRecall(owner, project, 'session-c-run', ids, 'shown'));
      assert.match(startup, /rules\.js/);
      // A checkout may keep the project directory and the quoted line but
      // change the surrounding file. Do not wait for the next idle scan.
      const dependency = join(f.project.root, 'rules.js');
      const bytes = await readFile(dependency);
      const grant = f.store.get<typeof f.project>('project', project, owner)!;
      if (outcome === 'manual-check') {
        f.store.put('project', owner, { ...grant, access: 'read', revision: (grant.revision ?? 0) + 1 });
        assert.match(await files.index(owner, project, 'rules.js'), /rules\.js/);
      }
      await writeFile(dependency, 'export const rule = "original";\n// changed elsewhere\n');
      const changes = () => f.store.db.prepare('SELECT total_changes() AS count').get()?.count;
      const before = changes();
      const nextSession = new ProjectMemoryFiles(f.store, f.project.root);
      assert.doesNotMatch(await files.index(owner, project, 'rules.js'), /rules\.js/);
      assert.deepEqual(await nextSession.recall(owner, project, undefined, note.id), []);
      assert.deepEqual((await recall('rules.js')).memories, []);
      assert.equal((await nextSession.entry(owner, project, note.id)).effective, null);
      assert.equal((await nextSession.browseTopics(owner, project, 'workflows')).notes, 0);
      if (outcome === 'manual-check') {
        assert.equal(changes(), before);
        f.store.put('project', owner, { ...grant, revision: (grant.revision ?? 0) + 2 });
      } else {
        await nextSession.refreshProjectCopy(owner, project);
        await assert.rejects(readFile(projectCopy), { code: 'ENOENT' });
        const folder = join(f.project.root, 'memory', 'decisions');
        await mkdir(folder, { recursive: true });
        for (let i = 0; i < 3; i++)
          await writeFile(join(folder, 'guide-' + i + '.md'), '# Guide ' + i + '\n\nFallback guideline ' + i);
        const valid = new Set<string>();
        for (const draft of await files.list(owner, project, 'Fallback')) {
          await files.review(owner, project, draft.id, draft.revision, 'approved');
          valid.add(draft.id);
        }
        assert.equal(valid.size, 3);
        let shown: string[] = [];
        await files.index(owner, project, 'rules.js Fallback', ids => { shown = ids; });
        assert.deepEqual(new Set(shown), valid);
      }
      await writeFile(dependency, bytes);
      assert.match(await files.index(owner, project, 'rules.js'), /rules\.js/);
      await writeFile(join(f.project.root, 'rules.js'), 'export const rule = "replaced";');
      const counter = await check('rules.js', 'counter', 'session-c');
      assert.equal(trials.observeRecalled(owner, project, 'session-c', 'session-c-run', counter.id), 1);
      assert.equal(listProjectMemoryTrials(f.store, owner, project).items[0].status, 'suspended');
      const afterCounter = await recall('rules.js');
      assert.deepEqual(afterCounter.memories, []);
      assert.equal(afterCounter.trials, undefined); assert.equal(afterCounter.provisional, undefined);
      assert.doesNotMatch(await files.index(owner, project, 'rules.js'), /rules\.js/);
      assert.throws(() => resumeProjectMemoryTrial(f.store, owner, project, trial.id));
      assert.equal(listProjectMemoryTrials(f.store, owner, project).items[0].counterexample?.ref, counter.id);
    } finally { await f.close(); }
  });

test('Main can endorse a worker discovery with the same tool call that integrates code',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
    const f = await fixture(true);
    try {
      const task = await f.delegate('builder'), owner = 'owner', project = f.project.id;
      const files = new ProjectMemoryFiles(f.store, f.project.root), trials = new ProjectMemoryTrials(f.store, files);
      const mainTools = createCollaborationTools({ service: f.service, ground: f.groundTruth, owner, project,
        session: 'session', run: 'main', token: 'unbilled-fixture', mode: 'demo',
        selectLesson: (id, checkpoint) => trials.select(owner, project, 'session', id, checkpoint) });
      const call = async (name: string) => {
        const output = await mainTools.find(tool => tool.name === name)!.execute(name, {taskId: task.id, selectLesson: true});
        return JSON.parse((output.content[0] as {text: string}).text);
      };
      const verified = await call('verify_subagent_result');
      assert.equal(verified.status, 'verified');
      assert.equal(verified.lessonSelection.status, 'unavailable');
      assert.equal(listProjectMemoryTrials(f.store, owner, project).items.length, 0);
      const merged = await call('apply_subagent_changes');
      assert.equal(merged.status, 'merged');
      assert.equal(merged.lessonSelection.status, 'trial', merged.lessonSelection.reason);
      assert.equal(listProjectMemoryTrials(f.store, owner, project).items[0].id, merged.lessonSelection.id);
    } finally { await f.close(); }
  });
