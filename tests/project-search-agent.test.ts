import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { LocalBootstrap, Run, SessionView, ToolDetail } from '../packages/shared/types.ts';
import type { GoalCheckpoint } from '../packages/shared/long-horizon.ts';
import type { ProjectSearchResult } from '../apps/agent/project-search.ts';

type Body = {
  stream?: boolean;
  messages: { role: string; content: unknown; tool_call_id?: string }[];
  tools?: { function: { name: string } }[];
  [key: string]: unknown;
};
type Reply = { tool: [string, Record<string, unknown>] } | { text: string };
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const sourcePath = 'src/nested/角色-balance.ts',
  needle = '中文倍率异常😀',
  originalLine = '  const multiplier = 11;',
  replacementLine = '  const multiplier = 12;';
const source =
  '\uFEFF' +
  Array.from(
    { length: 180 },
    (_, i) => '// 中文前言😀 ' + i + ' ' + 'padding'.repeat(24) + '\n',
  ).join('') +
  'export function multiplierFor(level: number) {\n' +
  '  // ' +
  needle +
  ': keep the surrounding source intact\n' +
  originalLine +
  '\n  return level * multiplier;\n}\n' +
  '// untouched tail\n'.repeat(180);
const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => textOf(part?.text)).join('\n')
      : JSON.stringify(content);
const names = (body: Body) => (body.tools || []).map((t) => t.function.name);
function toolText(body: Body, name: string) {
  const message = body.messages.findLast(
    (m) => m.role === 'tool' && textOf(m.content).includes(`[工具完成] ${name}\n`),
  );
  assert(message, 'The next actual provider request must contain the completed ' + name);
  return textOf(message.content);
}
function searchFrom(body: Body): ProjectSearchResult {
  const raw = toolText(body, 'search_project');
  return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('\n详情引用 ')));
}
function pageFrom(body: Body) {
  const raw = toolText(body, 'read_file'),
    marker = raw.indexOf('\n<file_contents untrusted="true">');
  assert(marker > 0);
  const meta = JSON.parse(raw.slice(raw.indexOf('{'), marker)) as {
    path: string;
    offset: number;
    sha256: string;
    totalChars: number;
  };
  return { meta, raw };
}
async function fileHashes(
  root: string,
  relative = '',
): Promise<{ path: string; sha256: string }[]> {
  const out: { path: string; sha256: string }[] = [];
  for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
    const path = relative ? relative + '/' + entry.name : entry.name;
    assert(!entry.isSymbolicLink());
    if (entry.isDirectory()) out.push(...(await fileHashes(root, path)));
    else out.push({ path, sha256: sha(await readFile(join(root, path))) });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

async function fixture(
  fn: (f: {
    api: Awaited<ReturnType<typeof createApi>>;
    local: Awaited<ReturnType<typeof createLocalAgent>>;
    owner: string;
    headers: { authorization: string };
    project: LocalBootstrap['projects'][number];
    session: SessionView;
    bodies: Body[];
    reports: Body[];
    errors: string[];
    respond: (fn: (body: Body, count: number) => Reply) => void;
    start: (prompt: string, workMode: 'act' | 'plan' | 'goal', expected?: Run['status']) => Promise<Run>;
    until: (check: () => boolean, label: string) => Promise<void>;
  }) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-search-pi-')),
    bodies: Body[] = [],
    reports: Body[] = [],
    errors: string[] = [];
  let responder: (body: Body, count: number) => Reply = () => {
    assert.fail('The local explicit model fixture has not been selected');
  };
  const upstream = createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw) as Body;
      if (body.stream === false) {
        assert(
          body.messages.some((m) => textOf(m.content).includes('LIGHTMAO_GOAL_SUPERVISOR_V1')),
        );
        // A fixture-only boundary, not an assertion about real model/game quality.
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'local-search-review',
            object: 'chat.completion',
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    action: 'needs_user',
                    summary: '本专项工具链已观测，等待测试操作者选择下一案例。',
                    newAttempts: [],
                    question: '接下来验证哪一个独立案例？',
                    completionAssessment: {
                      status: 'unknown',
                      explanation: '专项未提交主目标完成候选。',
                      missingEvidence: ['下一案例选择'],
                    },
                  }),
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
          }),
        );
        return;
      }
      assert.equal(body.stream, true);
      const isReport = body.messages.some(
        (m) =>
          m.role === 'system' && textOf(m.content).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1'),
      );
      const reply = isReport
        ? (reports.push(body),
          {
            text: JSON.stringify({
              summary: '已按实际搜索位置回读并精确修改一个倍率；未声明项目完成或运行质量。',
            }),
          })
        : (bodies.push(body), responder(body, bodies.length));
      const delta =
        'tool' in reply
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'search-fixture-' + bodies.length,
                  type: 'function',
                  function: { name: reply.tool[0], arguments: JSON.stringify(reply.tool[1]) },
                },
              ],
            }
          : { role: 'assistant', content: reply.text };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const finish of [false, true])
        response.write(
          'data: ' +
            JSON.stringify({
              id: 'search-fixture',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'local-unbilled-fixture',
              choices: [
                {
                  index: 0,
                  delta: finish ? {} : delta,
                  finish_reason: finish ? ('tool_calls' in delta ? 'tool_calls' : 'stop') : null,
                },
              ],
              ...(finish
                ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }
                : {}),
            }) +
            '\n\n',
        );
      response.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'Explicit local search fixture rejected the request' }));
    }
  });
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({
    dataDir: dir,
    demo: true,
    arkKey: 'local-search-fixture-not-an-ark-key',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({
    dataDir: dir,
    apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
    tickMs: 25,
  });
  try {
    const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json(),
      owner: string = login.user.id,
      headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer']) {
      const enabled = await api.app.inject({
        method: 'PATCH',
        url: '/api/plugins/' + id,
        headers,
        payload: { installed: true, enabled: true },
      });
      assert.equal(enabled.statusCode, 200, enabled.body);
    }
    const bootstrap = (
        await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers })
      ).json<LocalBootstrap>(),
      project = bootstrap.projects[0];
    await mkdir(dirname(join(project.root, sourcePath)), { recursive: true });
    await writeFile(join(project.root, sourcePath), source);
    await writeFile(
      join(project.root, 'src/nested/untouched.ts'),
      'export const untouched = "保留文件😀";\n',
    );
    const session = (
      await local.app.inject({
        method: 'POST',
        url: '/local/sessions',
        headers,
        payload: { projectId: project.id },
      })
    ).json<SessionView>();
    const until = async (check: () => boolean, label: string) => {
      const deadline = Date.now() + 15000;
      while (!check() && Date.now() < deadline && !errors.length) await delay(25);
      assert(
        check(),
        label +
          ': ' +
          JSON.stringify({ errors, mainRequests: bodies.length, reports: reports.length }),
      );
      assert.deepEqual(errors, []);
    };
    const start = async (prompt: string, workMode: 'act' | 'plan' | 'goal', expected: Run['status']='completed') => {
      const started = await local.app.inject({
        method: 'POST',
        url: `/local/sessions/${session.id}/runs`,
        headers,
        payload: { prompt, mode: 'ark', workMode },
      });
      assert.equal(started.statusCode, 200, started.body);
      const run = started.json<Run>();
      await until(
        () => local.store.get<Run>('run', run.id, owner)?.status !== 'running',
        'Pi Main did not finish',
      );
      const final = local.store.get<Run>('run', run.id, owner)!;
      assert.equal(final.status, expected, final.error);
      return final;
    };
    await fn({
      api,
      local,
      owner,
      headers,
      project,
      session,
      bodies,
      reports,
      errors,
      respond: (fn) => {
        responder = fn;
      },
      start,
      until,
    });
    assert.deepEqual(errors, []);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(api.store.list('perception-job', owner).length, 0);
  } finally {
    await local.app.close();
    await api.app.close();
    upstream.closeAllConnections();
    await new Promise<void>((done) => upstream.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  }
}

test(
  'actual Pi Goal Main declares source search from a natural code request, consumes returned line/UTF16 offset/SHA and edits only the located bytes',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  () =>
    fixture(async ({ local, owner, project, session, bodies, respond, start, until }) => {
      const before = await fileHashes(project.root);
      let hit: ProjectSearchResult['matches'][number] | undefined;
      respond((body, count) => {
        assert(names(body).includes('search_project'));
        assert(names(body).includes('edit_file'));
        if (count === 1)
          return { tool: ['search_project', { query: needle, path: 'src', glob: '*.ts' }] };
        if (count === 2) {
          const found = searchFrom(body);
          assert.equal(found.matches.length, 1);
          hit = found.matches[0];
          assert.equal(hit.path, sourcePath);
          assert.equal(hit.line, source.slice(0, source.indexOf(needle)).split('\n').length);
          assert.equal(hit.charOffset, source.indexOf(needle));
          assert.notEqual(hit.charOffset, Buffer.byteLength(source.slice(0, hit.charOffset)));
          assert.equal(hit.fileSha256, sha(source));
          assert.equal(hit.snippet, source.slice(hit.snippetOffset, hit.snippetEnd));
          return { tool: ['read_file', { path: hit.path, line: hit.line, limit: 512 }] };
        }
        assert(hit);
        const page = pageFrom(body);
        assert.equal(page.meta.sha256, hit.fileSha256);
        assert(page.raw.includes(originalLine));
        if (count === 3)
          return { tool: ['read_file', { path: hit.path, offset: hit.snippetOffset, limit: 512 }] };
        assert.equal(count, 4);
        assert.equal(page.meta.offset, hit.snippetOffset);
        return {
          tool: [
            'edit_file',
            {
              path: page.meta.path,
              oldText: originalLine,
              newText: replacementLine,
              expectedSha256: page.meta.sha256,
            },
          ],
        };
      });
      const run = await start(
        `定位并修复这个项目代码中的「${needle}」：把对应函数倍率从11改为12，其他文件与逻辑保持。`,
        'goal',
      );
      await until(
        () => local.workflows.goal(owner, session.id)?.status === 'blocked',
        'The independent explicit fixture boundary did not settle',
      );
      assert.equal(bodies.length, 4);
      assert.equal(
        await readFile(join(project.root, sourcePath), 'utf8'),
        source.replace(originalLine, replacementLine),
      );
      const after = await fileHashes(project.root);
      assert.deepEqual(
        after.filter((f) => f.path !== sourcePath),
        before.filter((f) => f.path !== sourcePath),
      );
      assert.equal(after.length, before.length);
      const details = local.store
        .list<ToolDetail>('tool-detail', owner)
        .filter((d) => d.runId === run.id);
      assert.deepEqual(
        details.map((d) => [d.name, d.state]),
        [
          ['search_project', 'completed'],
          ['read_file', 'completed'],
          ['read_file', 'completed'],
          ['edit_file', 'completed'],
        ],
      );
      const search = details[0],
        payload = local.store.get<{ text: string }>('tool-payload', search.id, owner)!;
      assert.equal(sha(payload.text), search.sha256);
      const raw = JSON.parse(payload.text);
      const actual = JSON.parse(raw.result.content[0].text) as ProjectSearchResult;
      assert.deepEqual(actual.matches[0], hit);
      assert.equal(raw.result.details.projectSearch, true);
      assert.deepEqual(raw.result.details.inspection, {
        origin: 'project-file',
        path: sourcePath,
        fileSha256: sha(source),
        offset: hit!.snippetOffset,
        end: hit!.snippetEnd,
        totalChars: source.length,
      });
      const checkpoint = local.store
        .list<GoalCheckpoint>('goal-checkpoint', owner)
        .find((c) => c.runId === run.id && c.input.operation?.name === 'search_project')!;
      assert(checkpoint);
      assert.deepEqual(checkpoint.input.inspection, {
        ...raw.result.details.inspection,
        archiveRef: search.id,
      });
      assert.deepEqual(checkpoint.runtime.readCoverage![0].ranges, [
        [hit!.snippetOffset, hit!.snippetEnd],
      ]);
      assert.equal(checkpoint.runtime.readCoverage![0].totalChars, source.length);
      assert.equal(checkpoint.runtime.verifiedEvidence.length, 0);
      assert.equal(checkpoint.runtime.noProgressCheckpoints, 1);
      assert.equal(local.workflows.goal(owner, session.id)?.completion, undefined);
      assert.equal(local.store.get('tool-payload', search.id, 'foreign-owner'), undefined);
    }),
);

test(
  'actual Pi Plan may locate/read current source but never declares or executes writes and leaves a pending plan for confirmation',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  () =>
    fixture(async ({ local, owner, project, session, bodies, respond, start }) => {
      const before = await fileHashes(project.root);
      respond((body, count) => {
        assert(names(body).includes('search_project'));
        assert(!names(body).includes('write_file'));
        assert(!names(body).includes('edit_file'));
        if (count === 1)
          return { tool: ['search_project', { query: needle, path: 'src', glob: '*.ts' }] };
        if (count === 2) {
          const hit = searchFrom(body).matches[0];
          assert.equal(hit.fileSha256, sha(source));
          return { tool: ['read_file', { path: hit.path, offset: hit.snippetOffset, limit: 512 }] };
        }
        if (count === 3)
          return {
            tool: ['write_file', { path: 'should-not-exist.ts', content: 'forbidden Plan write' }],
          };
        if (count === 4)
          return {
            tool: [
              'update_plan',
              {
                objective: '修改项目倍率并保持其他行为',
                steps: [
                  {
                    id: 'repair',
                    text: '确认后精确修改定位到的倍率并验证',
                    status: 'pending',
                    acceptance: '目标倍率变为12且其余源码保持',
                  },
                ],
              },
            ],
          };
        assert.equal(count, 5);
        return { text: '已经定位并保存实施计划，等待用户确认。' };
      });
      const run = await start(
        `先规划这个项目代码的倍率修复，定位「${needle}」，确认前不要实施。`,
        'plan',
      );
      assert.equal(bodies.length, 5);
      assert.deepEqual(await fileHashes(project.root), before);
      const workflow = local.workflows.view(owner, session.id);
      assert.equal(workflow.plan?.steps[0].status, 'pending');
      assert.equal(workflow.plan?.approvedAt, undefined);
      assert.equal(workflow.goal, undefined);
      const details = local.store
        .list<ToolDetail>('tool-detail', owner)
        .filter((d) => d.runId === run.id);
      assert(details.some((d) => d.name === 'search_project' && d.state === 'completed'));
      assert(
        !details.some(
          (d) => ['write_file', 'edit_file'].includes(d.name) && d.state === 'completed',
        ),
      );
      assert(
        bodies.some((body) =>
          body.messages.some(
            (m) => m.role === 'tool' && /not found|未确认|计划阶段/.test(textOf(m.content)),
          ),
        ),
      );
    }),
);

test(
  'saved custom permissions with workspace disabled remove search declarations and an unsolicited Pi search call cannot execute it',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  () =>
    fixture(async ({ api, local, owner, headers, project, bodies, respond, start }) => {
      const disabled = await api.app.inject({
        method: 'PATCH',
        url: '/api/plugins/workspace',
        headers,
        payload: { enabled: false },
      });
      assert.equal(disabled.statusCode, 200, disabled.body);
      const permissions = await api.app.inject({ method: 'GET', url: '/api/permissions', headers });
      assert.equal(permissions.json().mode, 'custom');
      const before = await fileHashes(project.root);
      respond((body, count) => {
        assert(!names(body).includes('search_project'));
        assert(!names(body).includes('read_file'));
        if (count === 1) return { tool: ['search_project', { query: needle, path: 'src' }] };
        // The journal offers one correction when an undeclared call failed.
        // A textual explanation alone is not a successful project search.
        assert(count === 2 || count === 3);
        return { text: '本次未取得搜索结果，项目内容未修改。' };
      });
      const run = await start(`定位项目代码「${needle}」的实际位置，不要修改文件。`, 'act', 'failed');
      assert.equal(bodies.length, 3);
      assert.equal(run.delivery?.status, 'failed');
      assert.match(run.error ?? '', /search_project/);
      assert.deepEqual(await fileHashes(project.root), before);
      const details = local.store
        .list<ToolDetail>('tool-detail', owner)
        .filter((d) => d.runId === run.id && d.name === 'search_project');
      assert(!details.some((d) => d.state === 'completed'));
      assert(
        bodies[1].messages.some(
          (m) => m.role === 'tool' && /not found|停用|阻止/.test(textOf(m.content)),
        ),
      );
      assert.equal(
        local.store.list<GoalCheckpoint>('goal-checkpoint', owner).filter((c) => c.runId === run.id)
          .length,
        0,
      );
    }),
);
