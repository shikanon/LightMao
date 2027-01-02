import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { WorkflowService, workflowTools } from '../apps/agent/workflows.ts';
import { createCapabilitySearch } from '../apps/agent/capability-discovery.ts';
import { MethodObservations } from '../apps/agent/capability-experience.ts';
import { ExperienceExploration } from '../apps/agent/experience-exploration.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';
import { MemoryDelivery } from '../apps/agent/project-memory-delivery.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import { discoveryPolicy } from '../apps/agent/guided-tools.ts';
import { grantMemoryProject, memoryTempDir } from './project-memory-fixture.ts';

const owner = 'owner',
  project = 'project',
  session = 'session',
  query = '封面透明背景';
const scope = { ownerId: owner, projectId: project, sessionId: session, runId: 'run' };
const handoff = '核对导出源文件，按验收标准区分颜色通道。';
const read = (response: { content: { type: string; text?: string }[] }) =>
  response.content[0].text!;
const json = (response: Parameters<typeof read>[0]) => JSON.parse(read(response));

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(memoryTempDir(), 'lm-explore-'));
  const root = join(dir, 'workspace');
  await mkdir(root);
  const store = new Store(join(dir, 'private.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  await grantMemoryProject(store, owner, project, root);
  store.put('session', owner, { id: session, projectId: project });
  const archive = new ToolContextArchive(store);
  const intake = new ProjectMemoryIntake(store, async () => root);
  const observations = new MethodObservations();
  const visible = new Set([scope.runId]);
  const method = () => ({
    team: null,
    catalog: () => ({ skills: [], plugins: [] }),
    observations,
    resolve: (ref: string) => archive.resolveReceipt(scope, visible, ref).id,
  });
  let revision = 1;
  const personal = {
    id: 'a'.repeat(64),
    revision: 3,
    path: join(dir, 'experience.json'),
    sha256: memoryContentSha(handoff),
  };
  const signals: unknown[] = [],
    warnings: unknown[] = [];
  const context = {
    ...scope,
    objective: () => ['goal', revision],
    method,
    external: (name: string) => name === 'browser_action',
    experience: (id: string, version: number) =>
      memory.experienceForRun(owner, project, id, version),
    personal: () => [personal],
    trace: (e: unknown) => signals.push(e),
    warn: (error: unknown) => warnings.push(error),
  };
  const exploration: ExperienceExploration = new ExperienceExploration(store, context);
  const memory: ProjectMemoryFiles = new ProjectMemoryFiles(store, root, {
    ...method(),
    paused: exploration.paused,
  });
  const search = createCapabilitySearch({
    skills: [],
    plugins: [],
    tools: () =>
      ['render_a', 'render_b'].map((name) => ({ name, label: name, description: query })),
    methodHints: (q) => memory.methodHints(owner, project, q),
  });
  const find = async () => json(await search.execute('search', { query, scope: 'tools' })).matches;
  let sequence = 0;
  function save(name: string, text: string, details = {}, failed = false, args = {}) {
    const id = 'call' + ++sequence;
    const result = { content: [{ type: 'text' as const, text }], details };
    const d = archive.save(
      scope,
      { name, id, arguments: args },
      result,
      failed,
      new Date(Date.now() + sequence).toISOString(),
    );
    exploration.observe(d, args, result.content, result.details);
    return d;
  }
  const fail = (details = {}, args = {}) =>
    save('render_b', '检查失败', { code: 'RENDER_CRASH', failed: true, ...details }, true, args);
  const check = (verdict: string) =>
    save('review_visual_output', '独立检查到的画面结果 ' + verdict, {
      verdict,
      reviewId: 'review',
    });
  const use = save('render_b', 'rendered');
  const proof = check('pass');
  const proposal = intake.tool(owner, project, session, visible, undefined, method());
  const { noteId: id } = json(
    await proposal.execute('proposal', {
      title: query,
      category: 'workflows',
      claim: '已核对导出结果，交付前需在深色底图复查边缘。',
      source: { kind: 'tool', ref: proof.id, quote: '独立检查到的画面结果' },
      method: { outcome: 'prefer', useRef: use.id },
    }),
  );
  const [note] = await memory.methodHints(owner, project, query);
  assert.equal(note.noteId, id);
  const reference = { id, revision: note.revision! };
  const index = async () => memory.index(owner, project, query);
  return {
    store,
    exploration,
    context,
    memory,
    find,
    search,
    save,
    fail,
    check,
    reference,
    index,
    personal,
    signals,
    warnings,
    amend: () => revision++,
  };
}

test('a real startup hit stops influencing this Goal only after two matching verified failures', async (t) => {
  const {
    exploration: e,
    memory,
    reference: ref,
    index,
    fail,
    find,
    save,
    signals,
    store,
    context,
    amend,
  } = await fixture(t);
  const original = await index();
  assert.match(original, /render_b/);
  assert.equal((await find())[0].id, 'render_b');
  const delivery = new MemoryDelivery((ids, _, phase, text) => {
    if (phase === 'delivered') e.projected(ids, text);
  });
  delivery.prepare([ref.id], 'shown', original);
  delivery.observe({ messages: [{ role: 'user', content: original }] });
  fail();
  fail();
  assert.equal(e.hint(), '');
  delivery.observe({ messages: [{ role: 'system', content: original }] });
  fail();
  fail({ code: 'ETIMEDOUT' });
  fail();
  fail({ outcome: 'unknown' });
  fail();
  fail({ code: 'EACCES' });
  fail({ dispatched: true });
  fail({}, { page: 1 });
  fail({}, { page: 2 });
  save('render_b', 'OK');
  const first = fail();
  assert.equal(e.paused(ref.id, ref.revision), false);
  const second = fail();
  assert.equal(e.paused(ref.id, ref.revision), true);
  assert.equal(e.paused(ref.id, ref.revision + 1), false);
  const hint = e.hint();
  assert.match(hint, /新假设.*原标准复验.*禁止重复提交/);
  for (const d of [first, second]) assert.ok(hint.includes(d.id.slice(0, 12)));
  assert.equal(e.hint(), '');
  assert.equal(signals.length, 1);
  assert.equal((await find())[0].id, 'render_a');
  assert.ok((await find()).some((m: { id: string }) => m.id === 'render_b'));
  assert.doesNotMatch(await index(), /render_b/);
  assert.doesNotMatch(e.startup(original), /render_b/);
  const [tool] = memory.tools(owner, project, session);
  assert.doesNotMatch(read(await tool.execute('query', { query })), /render_b/);
  assert.match(read(await tool.execute('raw', { id: ref.id })), /render_b/);
  const continued = new ExperienceExploration(store, { ...context, runId: 'round-2' });
  assert.equal(continued.paused(ref.id, ref.revision), true);
  assert.match(continued.hint(), /当前目标/);
  assert.equal(
    new ExperienceExploration(store, { ...context, sessionId: 'other' }).paused(
      ref.id,
      ref.revision,
    ),
    false,
  );
  amend();
  assert.equal(e.paused(ref.id, ref.revision), false);
  assert.equal((await find())[0].id, 'render_b');
});

test('capability discovery requires a wire match and adoption tied to an independent check', async (t) => {
  const {
    exploration: e,
    reference: ref,
    search,
    save,
    check,
    signals,
    warnings,
  } = await fixture(t);
  const text = read(await search.execute('search', { query, scope: 'tools' }));
  const d = save('search_capabilities', text);
  e.onPayload({ messages: [{ role: 'tool', tool_call_id: 'other', content: text }] });
  const stale = save('render_b', 'rendered');
  e.onPayload({
    messages: [{ type: 'function_call_output', call_id: d.toolCallId, output: text }],
  });
  const verify = (useRef: string, checkRef: string) =>
    e.report({ ...ref, useRef, checkRef }).paused;
  assert.equal(verify(stale.id, check('revise').id), false);
  const attempt = save('render_b', 'rendered');
  assert.equal(verify(attempt.id, check('pass').id), false);
  assert.match(String(warnings[0]), /独立质量检查/);
  const other = save('render_a', 'rendered');
  const evidence = check('revise');
  assert.equal(verify(other.id, evidence.id), false);
  assert.equal(verify(evidence.id, attempt.id), false);
  assert.equal(verify('r_' + attempt.id.slice(0, 12), evidence.id), true);
  assert.equal(signals.length, 1);
  assert.match(e.hint(), /reported/);
});

test('personal handoff requires a delivered file and host proof, leaves record_progress non-progressing', async (t) => {
  const { exploration: e, personal, save, check, store, signals } = await fixture(t);
  const { id, revision, path } = personal;
  const file = (sha256: string, nextOffset: number | null = null) => {
    const text =
      JSON.stringify({ path, offset: 0, nextOffset, sha256 }) +
      '\n<file_contents untrusted="true">\n' +
      handoff +
      '\n</file_contents>';
    const d = save('read_file', text, { externalFile: true, filePage: true }, false, { path });
    return () =>
      e.onPayload({ messages: [{ role: 'tool', tool_call_id: d.toolCallId, content: text }] });
  };
  const attempt = () => save('render_a', 'done').id;
  const report = (useRef: string) => ({ id, revision, useRef, checkRef: check('revise').id });
  file('f'.repeat(64))();
  file(personal.sha256, 100)();
  const deliver = file(personal.sha256);
  assert.equal(e.report(report(attempt())).paused, false);
  deliver();
  assert.equal(e.report(report(save('browser_action', 'dispatched').id)).paused, false);
  assert.equal(
    e.report(report(save('render_a', 'pending', { status: 'queued' }).id)).paused,
    false,
  );
  const service = new WorkflowService(store);
  const tool = workflowTools(
    service,
    owner,
    session,
    project,
    false,
    [],
    async () => assert.fail('no verifier'),
    { experienceReport: e.report },
  ).find((t) => t.name === 'record_progress')!;
  const result = json(
    await tool.execute('progress', {
      summary: '复核发现颜色有偏差，保留原图，换导出路径比对。',
      experience: report(attempt()),
    }),
  );
  assert.equal(result.experience.paused, true);
  assert.equal(result.countsAsProgress, false);
  assert.equal(result.changesSource, false);
  assert.equal(service.goal(owner, session), undefined);
  assert.equal(signals.length, 1);
  assert.doesNotMatch(JSON.stringify(signals), /核对导出源文件|experience\.json/);
});

test('ordinary child and Act requests retain exit conditions without scheduling a new turn', () => {
  for (const role of ['main', 'child'] as const)
    assert.match(discoveryPolicy(role), /退出条件.*换假设.*勿换渠道重发/);
  assert.match(discoveryPolicy('main', true), /失效换假设.*勿重发/);
});
