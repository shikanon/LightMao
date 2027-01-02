import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalAgent } from '../apps/agent/server.ts';
import { createApi } from '../apps/api/server.ts';
import type { Project, Run, Session, SkillSummary } from '../packages/shared/types.ts';
import { type Call, sse } from './helpers/tool-reply.ts';

type Wire = {
  model: string;
  tools: { function: { name: string; parameters: { properties: Record<string, unknown> } } }[];
  messages: { role: string; content: string }[];
};
type Dialogue = Generator<Call, void, Wire>;
const names = (wire: Wire) => wire.tools.map(t => t.function.name).sort();
function startupSkills(wire: Wire) {
  const index = wire.messages.find(m => m.role === 'system')?.content.match(
    /<available_skills metadata_only="true"[^>]+>\n([^\n]+)\n<\/available_skills>/u,
  );
  assert(index, 'expected a lightweight skills index');
  return JSON.parse(index[1]);
}
function receipt(wire: Wire) {
  const text = wire.messages.findLast(m => m.role === 'tool')?.content;
  assert(text, 'missing tool response');
  const ref = text.match(/详情引用 ([a-f0-9]{64})/u)?.[1];
  const json = text.split('\n').find(line => line.startsWith('{'));
  assert(ref && json, text.slice(0, 600));
  return { ref, data: JSON.parse(json) };
}

// The static verifier requires the macOS isolated executor. Also exercise
// the independent user feedback path on every desktop and the Linux runner.
for (const feedback of (process.platform === 'darwin' ? [false, true] : [true])) test(
  feedback ? 'Main learns a skill from a subsequent user message and recalls it only in this project' :
    'Main learns a checked skill from actual receipts and discloses its project preference on later discovery',
  { timeout: 45_000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-method-native-'));
    let script: Dialogue;
    let failure: unknown;
    const requests: Wire[] = [];
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body: Wire = JSON.parse(Buffer.concat(chunks).toString());
        requests.push(body);
        const next = script.next(body);
        if (!next.done) assert(names(body).includes(next.value[0]), next.value[0] + ' not on wire');
        sse(res, body, next.done ? undefined : next.value);
      } catch (error) {
        failure ??= error;
        res.writeHead(400).end('fixture error');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const address = upstream.address();
    assert(address && typeof address !== 'string');
    const api = await createApi({
      dataDir: join(dir, 'api'), demo: true, arkKey: 'local-method-fixture',
      arkBase: 'http://127.0.0.1:' + address.port + '/api/v3',
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({ dataDir: join(dir, 'agent'), apiUrl: api.app.listeningOrigin });
    t.after(async () => {
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    });
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const headers = { authorization: 'Bearer ' + login.token };
    async function post<T>(url: string, payload: object) {
      const response = await local.app.inject({ method: 'POST', url, headers, payload });
      assert.equal(response.statusCode, 200, response.body);
      return response.json<T>();
    }
    async function turn(project: Project, prompt: string, dialogue: Dialogue, existing?: Session) {
      const session = existing ?? await post<Session>('/local/sessions', { projectId: project.id });
      const start = requests.length;
      script = dialogue;
      const run = await post<Run>('/local/sessions/' + session.id + '/runs', { prompt, mode: 'ark', workMode: 'act' });
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        await delay(20);
        if (failure) throw failure;
        const result = local.store.get<Run>('run', run.id, login.user.id);
        if (result?.status === 'running') continue;
        assert.equal(result?.status, 'completed', result?.error);
        assert(requests.length > start);
        return requests.slice(start);
      }
      assert.fail('native run timed out');
    }

    const scenario = 'CommonJS 模块导出';
    const code = 'module.exports = { count: 42 };';
    const skillText = [
      '---', 'name: module-writer', 'description: 用于' + scenario + '和语法检查。', '---',
      '将计数写入 counter.cjs，示例 ' + code + '，再核对静态语法。',
    ].join('\n');
    const staged = await post<{ grantId: string }>('/local/skills/prepare', {
      rootName: 'module-writer', files: [{ path: 'SKILL.md', base64: Buffer.from(skillText).toString('base64') }],
    });
    const { skill } = await post<{ skill: SkillSummary }>('/local/skills/import', {
      grantId: staged.grantId, enabled: true,
    });
    const project = await post<Project>('/local/projects', { name: 'Method', engine: 'Web' });
    const find: Call = ['search_capabilities', { scope: 'skills', query: scenario }];
    const session = await post<Session>('/local/sessions', { projectId: project.id });
    const quote = '已核对计数模块，导出正确且一次完成，后续同类任务优先参考这个示例。';
    let pageRef = '';
    const claim = feedback ? '用户核对了计数模块的导出，示例可复用，格式改变时重新检查。' : '按计数导出示例一次写入即通过静态检查，模块格式变更后需要重新验证。';
    let noteId = '';
    function* learn(): Dialogue {
      const search = receipt(yield find);
      const hit = search.data.matches.find((m: { id: string }) => m.id === skill.id);
      assert(hit && !hit.experience, JSON.stringify(search.data));
      const page = receipt(yield ['read_skill_resource', { skillId: hit.id, path: 'SKILL.md' }]);
      assert.equal(page.data.version, skill.sha256);
      assert(page.data.data.text.includes(code));
      pageRef = page.ref;
      if (feedback) {
        // Session documents are available even on hosts without project file isolation.
        const created = receipt(yield ['session_files', { action: 'create', path: 'counter.md', text: code }]);
        const { id, version } = created.data.item;
        const checked = receipt(yield ['session_files', { action: 'read', id, version }]);
        assert.equal(checked.data.text, code);
        return;
      }
      yield ['write_file', { path: 'counter.cjs', content: code }];
      yield ['load_capabilities', { tools: ['verify_project', 'propose_project_memory'] }];
      const afterCheck = yield ['verify_project', { check: 'static' }];
      const verified = receipt(afterCheck);
      assert.equal(verified.data.status, 'passed');
      const proposal = afterCheck.tools.find(t => t.function.name === 'propose_project_memory');
      assert(proposal?.function.parameters.properties.method);
      assert.doesNotMatch(JSON.stringify(afterCheck.messages), /检查发现交付差距/u);
      const saved = receipt(yield ['propose_project_memory', {
        title: scenario, category: 'workflows', claim,
        method: { useRef: page.ref, outcome: 'prefer' },
        source: { kind: 'tool', ref: verified.ref, quote: '"status":"passed"' },
      }]);
      assert.equal(saved.data.requiresHumanApproval, false, JSON.stringify(saved.data));
      noteId = saved.data.noteId;
    }
    function* respond(): Dialogue {
      yield ['load_capabilities', { tools: ['propose_project_memory'] }];
      const messages = local.store.get<Session>('session', session.id, login.user.id)!.messages;
      const message = messages.find(m => m.role === 'user' && m.text === quote);
      assert(message);
      const saved = receipt(yield ['propose_project_memory', {
        title: scenario, category: 'workflows', claim,
        method: { useRef: pageRef, outcome: 'prefer' },
        source: { kind: 'message', ref: message.id, quote },
      }]);
      assert.equal(saved.data.requiresHumanApproval, false, JSON.stringify(saved.data));
      noteId = saved.data.noteId;
    }
    const first = await turn(project, feedback ? '在会话资料中写一个计数为 42 的 CommonJS 模块示例。' :
      '创建一个计数为 42 的 CommonJS 模块并检查语法。', learn(), session);
    if (feedback) await turn(project, quote, respond(), session);
    else assert.equal(await readFile(join(project.root, 'counter.cjs'), 'utf8'), code);
    assert(noteId);
    // Projection settles asynchronously after the run is terminal.
    const copy = join(project.root, '.lightmao', 'MEMORY.md');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(await readFile(copy, 'utf8').catch(() => '')).includes(claim)) await delay(25);
    assert((await readFile(copy, 'utf8')).includes(claim));
    function* recall(expected: boolean): Dialogue {
      const result = receipt(yield find);
      assert.equal(result.data.metadataOnly, true);
      const hit = result.data.matches.find((m: { id: string }) => m.id === skill.id);
      assert(hit);
      const note = local.store.get<{ revision: number }>('project-memory-file-v2', noteId, login.user.id);
      assert(note && note.revision > 0);
      assert.deepEqual(hit.experience, expected ? { noteId, revision: note.revision, outcome: 'prefer' } : undefined);
      assert(!JSON.stringify(result.data).includes(claim));
    }
    const prompt = '查一下当前项目有哪些可复用的做法。';
    const second = await turn(project, prompt, recall(true));
    assert.equal(second.length, 2);
    assert.deepEqual(names(second[0]), names(first[0]));
    assert.deepEqual(startupSkills(second[0]), startupSkills(first[0]));
    const initial = JSON.stringify(second[0]);
    for (const hidden of [noteId, code, claim]) assert(!initial.includes(hidden), hidden);
    const elsewhere = await post<Project>('/local/projects', { name: 'Other method', engine: 'Web' });
    await turn(elsewhere, prompt, recall(false));
    if (!feedback) {
      // Real local checks and actual tool receipts. A failed application
      // removes this run's preference but does not disable the selected skill,
      // excuse the failing check, or erase another session's experience.
      function* explore(): Dialogue {
        const path = 'alternate.cjs';
        const hit = receipt(yield find).data.matches.find((m: { id: string }) => m.id === skill.id);
        assert.equal(hit?.experience?.noteId, noteId);
        const page = receipt(yield ['read_skill_resource', { skillId: skill.id, path: 'SKILL.md' }]);
        yield ['write_file', { path, content: 'module.exports = { count: };' }];
        yield ['load_capabilities', { tools: ['verify_project', 'record_progress'] }];
        const broken = receipt(yield ['verify_project', { check: 'static' }]);
        assert.equal(broken.data.status, 'failed');
        const update = yield ['record_progress', {
          summary: '套用示例后静态检查未通过。改用独立变量声明，按原检查复验。',
          experience: { id: noteId, revision: hit.experience.revision, useRef: page.ref, checkRef: broken.ref },
        }];
        const progress = receipt(update).data;
        assert.equal(progress.experience?.paused, true, JSON.stringify(progress));
        assert.equal(progress.countsAsProgress, false);
        assert.match(JSON.stringify(update.messages), /当前目标已暂停以下版本的经验推荐/);
        const owner = login.user.id;
        const check = local.store.get<{runId: string}>('tool-detail', broken.ref, owner)!;
        const signal = local.traces.events(owner, check.runId).events.find(e => e.kind === 'memory.exploration');
        assert(signal?.payloadRef && signal.toolDetailRef === broken.ref);
        const proof = local.traces.payloadValue(owner, check.runId, signal.payloadRef) as Record<string, unknown>;
        assert.equal(proof.id, noteId);
        assert.equal(proof.revision, hit.experience.revision);
        assert.equal(proof.useRef, page.ref);
        assert.equal(proof.checkRef, broken.ref);
        assert.equal(proof.signal, 'reported');
        yield* recall(false);
        yield ['edit_file', { path, oldText: 'module.exports = { count: };', newText: 'const count = 42; module.exports = { count };' }];
        const fixed = receipt(yield ['verify_project', { check: 'static' }]);
        assert.equal(fixed.data.status, 'passed');
      }
      await turn(project, '另建一个计数模块并核对静态语法。', explore());
      await turn(project, prompt, recall(true));
    }
  });
