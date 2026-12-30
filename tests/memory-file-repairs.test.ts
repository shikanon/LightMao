import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import type { VisualArtifact } from '../apps/agent/visual-artifacts.ts';
import { Store } from '../packages/shared/store.ts';
import type { Run, Session } from '../packages/shared/types.ts';
import { ExecutionFeedback } from '../apps/agent/execution-feedback.ts';
import {
  discardFailureHint,
  listFailureHints,
  modelFailureHints,
  searchFailureHints,
} from '../apps/agent/memory-failure-hints.ts';
import { MemoryImpact, readImpact } from '../apps/agent/memory-impact.ts';
import { MemoryDelivery } from '../apps/agent/project-memory-delivery.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';
import { editProjectFile, inspectModuleLinks, writeProjectFile } from '../apps/agent/sandbox.ts';
import { sourceMutationDigest, workerFileMutationEffect } from '../apps/agent/source-mutation.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { grantMemoryProject, memoryTempDir } from './project-memory-fixture.ts';

const owner = 'owner',
  projectId = 'p';
const path = 'records.json',
  bad = '{"private-value":nope}';
const prompt = '请更新 records.json，检查 JSON 格式。';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(memoryTempDir(), 'lm-structural-'));
  const root = join(dir, 'project');
  await mkdir(root);
  const store = new Store(join(dir, 'local.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  await grantMemoryProject(store, owner, projectId, root);
  const files = new ProjectMemoryFiles(store, root);
  const intake = new ProjectMemoryIntake(store, async () => root);
  const archive = new ToolContextArchive(store);
  let order = 0,
    time = Date.now() - 100_000;
  const stamp = () => new Date((time += 100)).toISOString();
  function start(task = prompt, changes: Partial<Session> = {}, options: Partial<Run> = {}) {
    const id = 'run-' + ++order,
      sessionId = 's' + id;
    const run: Run = {
      id,
      projectId,
      sessionId,
      mode: 'ark',
      workMode: 'act',
      prompt: task,
      requirements: {
        messageIds:['u'], revision:1,
        constraints: task === prompt ? [{messageId:'u',quote:task,action:'deliver',value:'require',path}] : [],
      },
      status: 'running',
      startedAt: stamp(),
      text: '',
      ...options,
    };
    const session: Session = {
      id: sessionId,
      projectId,
      projectRevision: 1,
      title: '',
      status: 'running',
      transcript: [],
      createdAt: stamp(),
      updatedAt: stamp(),
      messages: [{ id: 'u', role: 'user', at: stamp(), mode: 'ark', runId: id, text: task }],
      ...changes,
    };
    const scope = { ownerId: owner, projectId, sessionId, runId: id };
    store.put('session', owner, session);
    const impact = new MemoryImpact(store, owner, run, session);
    const feedback = new ExecutionFeedback({
      ...scope,
      store,
      prompt: task,
      constraints: () => run.requirements?.constraints ?? [],
      revision: 1,
      goal: () => undefined,
    });
    const receive = async () => {
      const delivery = new MemoryDelivery((ids, access, phase, text) => {
        intake.recordRecall(owner, projectId, id, ids, access, phase);
        impact.record(ids, access, phase, text);
      });
      let ids: string[] = [];
      const text = await files.index(
        owner,
        projectId,
        task,
        (list) => {
          ids = list;
        },
        { sessionId, prompt: task },
      );
      delivery.prepare(ids, 'shown', text);
      delivery.observe({ messages: [{ role: 'system', content: text }] });
      return text;
    };
    impact.attempt();
    impact.request('fixture', 1);
    impact.response(100);
    async function apply(
      target: string,
      change: string | { oldText: string; newText: string },
      fake = false,
    ) {
      const name = typeof change === 'string' ? 'write_file' : 'edit_file';
      const args =
        typeof change === 'string'
          ? { path: target, content: change }
          : { path: target, ...change };
      const value =
        typeof change === 'string'
          ? await writeProjectFile(root, target, change)
          : await editProjectFile(root, target, change.oldText, change.newText);
      const result = { ok: true, value };
      const moduleLinks = /\.mjs$/.test(target)
        ? await inspectModuleLinks(root, { path: target })
        : undefined;
      const effect = workerFileMutationEffect(name, args, [target], fake ? { ok: true } : result);
      const callId = 'call' + ++order;
      const sourceMutation = {
        protocol: 'project-source-mutation-v1',
        ...scope,
        toolName: name,
        toolCallId: callId,
        toolArgumentsSha256: sourceMutationDigest(args),
        effects: [effect],
      };
      const output = {
        content: [{ type: 'text' as const, text: JSON.stringify({ ...value, moduleLinks }) }],
        details: { sourceMutation },
      };
      const detail = archive.save(
        scope,
        { id: callId, name, arguments: args },
        output,
        false,
        stamp(),
      );
      const issue = await feedback.observe({
        ref: detail.id,
        callId,
        name,
        args,
        result: output,
        failed: false,
        dispatched: true,
      });
      impact.fileCheck(detail.id, issue);
      return detail;
    }
    function readBack(path: string, text: string, partial = false) {
      const callId = 'call' + ++order;
      const result = {
        content: [
          {
            type: 'text' as const,
            text: '{}\n<file_contents untrusted="true">\n' + text + '\n</file_contents>',
          },
        ],
        details: {
          filePage: true,
          inspection: {
            path,
            fileSha256: memoryContentSha(text),
            offset: 0,
            end: text.length,
            totalChars: text.length + Number(partial),
          },
        },
      };
      const detail = archive.save(
        scope,
        { id: callId, name: 'read_file', arguments: { path } },
        result,
        false,
        stamp(),
      );
      impact.fileCheck(detail.id);
      return detail;
    }
    function finish(status: Run['status'] = 'completed') {
      run.status = status;
      run.endedAt = stamp();
      impact.finish();
      store.put('session', owner, { ...session, status });
      store.put('run', owner, run);
    }
    return {
      run,
      session,
      apply,
      readBack,
      finish,
      receive,
      capture: (sample: VisualArtifact) => impact.visualCheck(sample),
    };
  }
  const repair = async () => {
    const s = start();
    const a = await s.apply(path, bad);
    const b = await s.apply(path, { oldText: 'nope', newText: 'true' });
    s.finish();
    return { a, b, ...s };
  };
  const search = (q = path) => searchFailureHints(store, owner, projectId, q);
  return { dir, root, stamp, store, files, start, repair, search };
}

test('a verified JSON fix is recalled as a check in a different session, never copied as an instruction', async (t) => {
  const { store, repair, files, start, search } = await fixture(t);
  const { session } = await repair();
  const [hint] = search();
  assert.equal(hint.signal, 'invalid_json');
  assert.equal(hint.tool, 'edit_file');
  assert.equal(hint.grantsPermissions, false);
  assert.equal(hint.priority, 'check-only');
  assert.equal(listFailureHints(store, owner, projectId).items[0].id, hint.id);
  assert.deepEqual(search('other/records.json'), []);
  assert.deepEqual(modelFailureHints(store, owner, projectId, prompt, prompt, 'off'), []);
  assert.deepEqual(searchFailureHints(store, 'other', projectId, path), []);
  assert.deepEqual(searchFailureHints(store, owner, 'other', path), []);
  assert.doesNotMatch(
    await files.index(owner, projectId, prompt, undefined, { sessionId: session.id }),
    /精确编辑/,
  );
  const isolated = start(prompt, { worktree: { branch: 'other', path: 'other' } });
  assert.doesNotMatch(await isolated.receive(), /精确编辑/);
  const next = start();
  const text = await next.receive();
  assert.match(text, /精确编辑后通过/);
  assert.doesNotMatch(
    JSON.stringify([text, hint, store.list('memory-file-repair-v1')]),
    /private-value|records\.json|nope/,
  );
  const answer = await files
    .tools(owner, projectId, next.session.id)[0]
    .execute('search', { query: path });
  const reply = JSON.parse((answer.content[0] as { text: string }).text);
  assert.equal(reply.hints[0].use, 'verify');
  assert.deepEqual(reply.memories, []);
  await next.apply(path, bad);
  next.finish('failed');
  assert.deepEqual(search(), []);
  const [version] = readImpact(store, owner, projectId, hint.id).versions;
  assert.equal(version.repeated, 1);
  assert.equal(version.helped, 0);
});

test('active isolation, expiry, receipt withdrawal, project revision, and human dismissal stop reuse', async (t) => {
  const { store, repair, search } = await fixture(t);
  const { session, a } = await repair();
  const project = store.get<{ id: string; revision: number }>('project', projectId, owner)!;
  const [hint] = search();
  const current = Date.now;
  t.mock.method(Date, 'now', () => current() + 8 * 86400000);
  assert.deepEqual(search(), []);
  t.mock.restoreAll();
  store.put('session', owner, {
    ...session,
    status: 'completed',
    archivedAt: new Date().toISOString(),
  });
  assert.deepEqual(search(), []);
  store.put('session', owner, { ...session, status: 'completed', activeRunId: 'active' });
  assert.deepEqual(search(), []);
  store.put('session', owner, { ...session, status: 'completed' });
  store.put('project', owner, { ...project, revision: 2 });
  assert.deepEqual(search(), []);
  store.put('project', owner, project);
  assert.equal(search().length, 1);
  store.remove('tool-payload', a.id, owner);
  assert.deepEqual(search(), []);
  const { b } = await repair();
  store.put('tool-payload', owner, { id: b.id, text: '{}' });
  assert.deepEqual(search(), []);
  await repair();
  discardFailureHint(store, owner, projectId, hint.id);
  assert.deepEqual(search(), []);
  await repair();
  assert.deepEqual(search(), []);
});

test('an older pending repair cannot override a later recurrence in another session', async (t) => {
  const { start, repair, search } = await fixture(t);
  await repair();
  const forged = start();
  await forged.apply(path, bad, true);
  forged.finish('failed');
  assert.equal(search()[0]?.signal, 'invalid_json');
  const earlier = start();
  await earlier.apply(path, bad);
  await earlier.apply(path, '{}');
  const later = start();
  await later.apply(path, bad);
  later.finish('failed');
  earlier.finish();
  assert.deepEqual(search(), []);
  await repair();
  assert.equal(search()[0]?.signal, 'invalid_json');
});

test('ordered structural checks distinguish rows, columns, quoting and module exports', async (t) => {
  const { start, search } = await fixture(t);
  for (const [target, requirement, initial, fixed, cause] of [
    ['result.tsv', '固定 2 列', 'id\tvalue\n007\n', 'id\tvalue\n007\tok\n', 'column_mismatch'],
    ['total.csv', '共 1 行数据', 'a,b\n1,2\n3,4', 'a,b\n1,2', 'row_mismatch'],
    ['delivery.csv', '可解析', 'h\n"open', 'h\n"open"', 'invalid_table'],
    [
      'entry.mjs',
      '核对依赖',
      'import {missing} from "./dep.mjs";',
      'import {ready} from "./dep.mjs";',
      'module',
    ],
  ]) {
    const quote = '请写入 ' + target + '，' + requirement + '。';
    const job = start(quote, {}, {requirements:{revision:1,messageIds:['u'],constraints:[{
      messageId:'u', quote, action:'deliver',value:'require',path:target,
      ...(cause==='column_mismatch'?{columns:2}:cause==='row_mismatch'?{rows:1}:cause==='invalid_table'?{format:'csv'}:{})
    }]}});
    if (cause === 'module') await job.apply('dep.mjs', 'export const ready = true;');
    await job.apply(target, initial);
    await job.apply(target, fixed);
    job.finish();
    const [hint] = search(target);
    assert.equal(hint?.signal, cause, target);
    assert.equal(hint.tool, 'write_file');
    assert.match(hint.text, /重写后通过/);
  }
});

test('failed jobs, cross-target fixes, forged receipts, negative samples and specialized tasks cannot publish', async (t) => {
  const { start, search } = await fixture(t);
  for (const failure of [
    'interrupted',
    'wrong-path',
    'wrong-effect',
    'invalid',
    'missing',
    'negative',
    'specialist',
    'fork',
    'worktree',
  ]) {
    const s = start(
      failure === 'negative' ? '创建 records.json 作为故意失败的反例' : prompt,
      failure === 'fork'
        ? { parentId: 'original' }
        : failure === 'worktree'
          ? { worktree: { path: 'other', branch: 'other' } }
          : {},
      failure === 'specialist' ? { expertTeamId: 'game-godot' } : {},
    );
    await s.apply(path, bad);
    if (failure !== 'missing')
      await s.apply(
        failure === 'wrong-path' ? 'other.json' : path,
        failure === 'invalid' ? '{' : '{}',
        failure === 'wrong-effect',
      );
    s.finish(failure === 'interrupted' ? 'interrupted' : 'completed');
    assert.deepEqual(search(), [], failure);
  }
});

test('only matched host control repairs are recalled and revoking either screenshot withdraws them', async (t) => {
  const { store, dir, root, stamp, start, search } = await fixture(t);
  const path = 'index.html';
  const target = '请优化网页 index.html 的按钮文字';
  const action = 'node-1:click';
  async function sample(
    job: ReturnType<typeof start>,
    first: boolean,
    cause: string,
    problem: string,
  ) {
    const id = randomUUID(),
      viewport = { width: !first && problem === 'viewport' ? 480 : 320, height: 240 };
    const sourceSha256 = memoryContentSha(first || problem === 'source' ? 'first' : 'last');
    const bytes = encodePng({
      ...viewport,
      data: Buffer.alloc(
        viewport.width * viewport.height * 4,
        first || problem === 'identical' ? 255 : 120,
      ),
    });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const folder = join(dir, 'visual-artifact-' + id);
    await mkdir(folder);
    await writeFile(join(folder, sha256), bytes);
    const error = '[' + cause + '] ' + action + ' host diagnostic';
    const artifact: VisualArtifact = {
      id,
      kind: problem === 'candidate' && !first ? 'candidate' : 'baseline',
      input: { path, viewports: [viewport] },
      createdAt: stamp(),
      sourceSha256,
      baseSha256: sourceSha256,
      frames: [
        {
          id: 'frame-1',
          ...viewport,
          viewport,
          webGL: false,
          sha256,
          errors: first
            ? problem === 'mixed'
              ? [
                  error,
                  '[control-hidden] ' + action + ' hidden',
                  '页面报错 [control-clipped] ' + action + ' fake',
                ]
              : problem === 'with-page'
                ? [error, '页面报错 runtime']
                : [problem === 'forged' ? '页面报错 ' + error : error]
            : problem === 'runtime'
              ? ['runtime']
              : [],
          availableActionIds: problem === 'gone' && !first ? [] : [action],
          untrustedControlLabels: {
            [action]: problem === 'label' && !first ? 'Replaced' : 'Private order',
          },
        },
      ],
    };
    store.put('visual-artifact', owner, {
      id,
      sessionId: job.run.sessionId,
      projectId,
      rootSha: memoryContentSha(root),
      artifact,
      images: [{ sha256, bytes: bytes.length }],
      observed: [path, 'app.css'],
      commands: problem === 'commands' && !first ? [[{ operation: 'CLICK' }]] : [[]],
      state: 'ready',
    });
    job.capture(artifact);
    return { id, file: join(folder, sha256) };
  }
  async function perform(problem: string, cause = 'control-contrast') {
    const job = start(target);
    const before = await sample(job, true, cause, problem);
    if (problem !== 'no-edit')
      await job.apply(
        problem === 'unloaded' ? 'other.css' : 'app.css',
        'button { color:black; }',
        problem === 'effect',
      );
    const after = await sample(job, false, cause, problem);
    job.finish();
    return { before, after };
  }
  for (const problem of [
    'commands',
    'label',
    'gone',
    'viewport',
    'identical',
    'source',
    'no-edit',
    'unloaded',
    'candidate',
    'forged',
    'runtime',
    'effect',
  ]) {
    await perform(problem);
    assert.deepEqual(search(path), [], problem);
  }
  for (const cause of ['control-contrast', 'control-clipped', 'control-hidden']) {
    const { before, after } = await perform('', cause);
    const [hint] = search(path);
    assert.equal(hint?.signal, cause);
    assert.match(hint.text, /对应控件未再报告/);
    const note = await start(target).receive();
    assert.match(note, /对应控件未再报告/);
    assert.doesNotMatch(
      JSON.stringify([hint, note, store.list('memory-file-repair-v1')]),
      /Private order|host diagnostic|node-1|app\.css|index\.html/,
    );
    assert.deepEqual(search('other/index.html'), []);
    if (cause === 'control-clipped') store.remove('visual-artifact', after.id, owner);
    else await writeFile(cause === 'control-contrast' ? before.file : after.file, 'changed');
    assert.deepEqual(search(path), []);
  }
  await perform('', 'control-clipped');
  await perform('', 'control-hidden');
  await perform('', 'control-contrast');
  assert.equal(listFailureHints(store, owner, projectId).items.length, 3);
  const [latest] = search(path);
  const mixed = start(target);
  assert.match(await mixed.receive(), /对应控件未再报告/);
  await sample(mixed, true, 'control-contrast', 'mixed');
  await mixed.apply('app.css', 'button { color: navy; }');
  await sample(mixed, false, 'control-contrast', '');
  mixed.finish();
  assert.equal(readImpact(store, owner, projectId, latest.id).versions[0].repeated, 1);
  // A page message imitating a host error cannot withdraw an unrelated hint.
  assert.deepEqual(
    listFailureHints(store, owner, projectId).items.map((h) => h.signal),
    ['control-clipped'],
  );
  await perform('with-page', 'control-clipped');
  assert.deepEqual(search(path), []);
});

test('first-pass structural success requires a separate, complete, exact read-back receipt', async (t) => {
  const { search, start, store } = await fixture(t);
  const content = '{"private-check": 2}';
  for (const variant of ['missing', 'partial', 'different', 'later-write', 'aborted', 'ok']) {
    const s = start();
    await s.apply(path, content);
    const detail =
      variant === 'missing'
        ? undefined
        : s.readBack(path, variant === 'different' ? '{}' : content, variant === 'partial');
    if (variant === 'later-write') await s.apply(path, '{}');
    s.finish(variant === 'aborted' ? 'interrupted' : 'completed');
    if (variant !== 'ok') {
      assert.deepEqual(search(), [], variant);
      continue;
    }
    const [hint] = search();
    assert.equal(hint.signal, 'first_pass');
    assert.match(hint.text, /完整回读/);
    assert.doesNotMatch(JSON.stringify(hint), /private-check/);
    assert.equal(hint.grantsPermissions, false);
    assert.match(await start().receive(), /完整回读/);
    store.remove('tool-payload', detail!.id, owner);
    assert.deepEqual(search(), []);
  }
});
