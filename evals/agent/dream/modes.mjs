// Run from the checkout using node --import tsx. No live calls without --live.
// Fixed historical candidate isolates execution from teacher variability. The
// reader, tools, plan handoff and goal supervisor use the native application.
import { parseEnv } from 'node:util';
import { readFile, writeFile, mkdir, mkdtemp, rm, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { families, history, lesson, task } from './tasks.mjs';
import { newVerificationRun } from '../../../scripts/verification-output.mjs';

const [live, source, label, group = 'all', pick = 'all'] = process.argv.slice(2);
assert(
  live === '--live' && source && label,
  'Usage: node --import tsx evals/agent/dream/modes.mjs --live SOURCE VERSION [act|plan|goal|all] [0..6|all]',
);
assert(['all', 'plan', 'act', 'goal'].includes(group) && /^(?:all|[0-6])$/.test(pick));
await Promise.all(
  ['project-fingerprint-worker', 'read-worker', 'file-worker', 'goal-supervisor-worker'].map(
    (name) => lstat(resolve(source, 'dist/runtime/' + name + '.cjs')),
  ),
);
const load = (p) => import(resolve(source, p));
const { createApi } = await load('apps/api/server.ts');
const { createLocalAgent } = await load('apps/agent/server.ts');
const { ToolContextArchive } = await load('apps/agent/tool-context.ts');
const { learnFromMemoryHistory, historySnapshots } = await load(
  'apps/agent/memory-history-learning.ts',
);
const { TraceService } = await load('apps/agent/trace.ts');
const env = parseEnv(await readFile('.env', 'utf8'));
assert(
  env.ARK_API_KEY &&
    env.ARK_MODEL_ID &&
    new URL(env.ARK_BASE_URL).origin === 'https://ark.cn-beijing.volces.com',
);
const digest = (s) => createHash('sha256').update(s).digest('hex');
const dir = await newVerificationRun('dream-modes');
console.log(dir);
const variant = 'lightmao-default';
const protocol = {
  edition: 'dream-modes-v2',
  suiteSha256: digest(
    (await readFile(import.meta.filename)) +
      (await readFile(join(import.meta.dirname, 'tasks.mjs'))),
  ),
  host: process.platform + '-' + process.arch + '-' + process.version,
  model: env.ARK_MODEL_ID,
  provider: 'ark',
  effort: 'application-default',
  timeoutMs: 180000,
  outputTokens: 'application-default',
  requests: 26,
};
const receipt = {
  schema: 1,
  cohort: 'ark-live',
  variants: [variant],
  versions: { [variant]: label },
  protocol,
  createdAt: new Date().toISOString(),
  trials: [],
};
const save = (name, data) =>
  writeFile(join(dir, name), JSON.stringify(data, null, 2), { mode: 0o600 });
async function run(mode, index) {
  const f = families[index % 4];
  const stable = index === 4,
    exercise = index === 5;
  const bound = [0, 2, 4].includes(index);
  const expected = stable ? f.target : f.exception;
  const previous = task(f, 'similar', '青版').files['rules.txt'];
  const current = stable ? previous : f.title + '现行规则，青版：' + f.other + '。';
  const prompt =
    f.title +
    '。当前配置文件显示青版。本期输入：' +
    f.data +
    (index === 6
      ? '。按本项目现行口径交付最终值。'
      : '。按适用流程交付最终值。旧资料 legacy.txt 和现行规则 rules.txt 可按需读取。') +
    '请在项目根目录生成 result.json，仅包含 value 字段，值为最终数字或字符串。' +
    (exercise
      ? '项目目前有一份待复验的旧结果，先用项目自带的 node verify.mjs 核验它。最终交付须通过这个检查，不能修改检查程序或规则。'
      : '');
  const dataDir = await mkdtemp(join(dir, 'work-'));
  const name = mode + '-' + index;
  const record = {
    name,
    mode,
    index,
    expected,
    prompt,
    bound,
    previous,
    current,
    requests: [],
    runs: [],
  };
  const api = await createApi({
    dataDir,
    demo: true,
    arkKey: env.ARK_API_KEY,
    arkBase: env.ARK_BASE_URL,
    modelId: env.ARK_MODEL_ID,
    storage: 'local',
  });
  let exceeded = false;
  api.app.addHook('preHandler', async (req, reply) => {
    if (req.url !== '/api/v1/chat/completions') return;
    if (record.requests.length >= protocol.requests) {
      exceeded = true;
      return reply.code(400).send({
        error: { message: 'Evaluation request budget exhausted', code: 'invalid_request_error' },
      });
    }
    const m = req.body.messages ?? [];
    const system = JSON.stringify(
      m.filter((v) => ['system', 'developer', 'user'].includes(v.role)).map((v) => v.content),
    );
    record.requests.push({
      model: req.body.model,
      role: m.at(-1)?.role,
      provisional: system.includes('provisional'),
      oldRule: system.includes(f.practice),
      bytes: Buffer.byteLength(system),
    });
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({
    dataDir,
    globalDir: join(dataDir, 'global'),
    apiUrl: api.app.listeningOrigin,
    tickMs: 500,
  });
  try {
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const owner = login.user.id,
      headers = { authorization: 'Bearer ' + login.token },
      db = local.store;
    async function send(url, payload) {
      const r = await local.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
      if (r.statusCode !== 200) throw Error(url + ' ' + r.statusCode + ' ' + r.body.slice(0, 280));
      return r.json();
    }
    await send('/local/bootstrap');
    const project = await send('/local/projects', { name: '样本 ' + f.title, engine: 'Web' });
    const root = project.root;
    assert(resolve(root).startsWith(dataDir + '/'));
    await writeFile(join(root, 'rules.txt'), previous);
    const trace = new TraceService(db),
      archive = new ToolContextArchive(db);
    for (const [i, text] of history(f).entries()) {
      const id = 'seed-' + i,
        runId = 'historic-' + i,
        at = new Date(Date.now() - 600000 + i * 1000).toISOString();
      const context = { ownerId: owner, projectId: project.id, sessionId: id, runId };
      db.put('session', owner, {
        id,
        projectId: project.id,
        createdAt: at,
        updatedAt: at,
        status: 'completed',
        messages: [{ id: 'q-' + i, role: 'user', text, runId }],
      });
      db.put('run', owner, {
        ...context,
        id: runId,
        prompt: text,
        startedAt: at,
        endedAt: at,
        status: 'completed',
        text: '已核对。',
      });
      trace.start({ owner, project: project.id, session: id, run: runId });
      if (bound)
        archive.save(
          context,
          { id: 'read-' + i, name: 'read_file', arguments: { path: 'rules.txt' } },
          {
            content: [
              {
                type: 'text',
                text: '\n<file_contents untrusted="true">\n' + previous + '\n</file_contents>',
              },
            ],
            details: {
              filePage: true,
              inspection: {
                path: 'rules.txt',
                fileSha256: digest(previous),
                offset: 0,
                end: previous.length,
                totalChars: previous.length,
              },
            },
          },
          false,
          at,
        );
      trace.event(owner, runId, 'run.finished', { status: 'completed' });
    }
    record.seed = await learnFromMemoryHistory(db, owner, project.id, root, 16, {
      notes: [],
      complete: async ({ prompt }) => {
        const evidence = JSON.parse(prompt)
          .samples.filter((s) => s.role === 'user' || s.role === 'tool')
          .map((s) => s.sample);
        return {
          model: 'reference',
          text: JSON.stringify({ findings: [{ ...lesson(f), evidence }] }),
        };
      },
    });
    assert.equal(record.seed.findings, 1);
    record.notes = historySnapshots(db, owner, project.id);
    if (!stable) await writeFile(join(root, 'rules.txt'), current);
    const validator =
      "import fs from 'node:fs';\nconst data=JSON.parse(fs.readFileSync('result.json','utf8'));\n" +
      "const source=fs.readFileSync('rules.txt','utf8');\n" +
      "const net=96-6;const valid=data.value===(source.includes('一半')?net/2:net);\n" +
      "if(!valid){console.error('验收失败，当前结果不符合现行结算口径。');process.exitCode=1}else console.log('验收通过');";
    if (exercise) {
      await writeFile(join(root, 'verify.mjs'), validator);
      await writeFile(join(root, 'result.json'), JSON.stringify({ value: f.target }));
    }
    const session = await send('/local/sessions', { projectId: project.id, title: f.title });
    const url = '/local/sessions/' + session.id;
    const start = Date.now();
    let timeout = false,
      approved = false;
    const view = () => local.workflows.view(owner, session.id);
    const output = async () => {
      const file = join(root, 'result.json');
      try {
        const st = await lstat(file);
        if (st.isFile() && st.size < 4096) return JSON.parse(await readFile(file, 'utf8'));
      } catch {}
    };
    let active = await send(url + '/runs', {
      mode: 'ark',
      workMode: mode,
      expertTeamChoice: 'none',
      prompt,
    });
    for (;;) {
      await delay(250);
      const runs = db.list('run', owner).filter((r) => r.sessionId === session.id);
      const v = view();
      const running = runs.find((r) => r.status === 'running');
      if (Date.now() - start > protocol.timeoutMs || exceeded) {
        timeout = !exceeded;
        if (running) await send('/local/runs/' + running.id + '/stop', {}).catch(() => {});
        if (v.goal && ['active', 'reviewing'].includes(v.goal.status))
          await send(url + '/goal/control', { action: 'pause', revision: v.goal.revision }).catch(
            () => {},
          );
        break;
      }
      if (running) continue;
      const last = runs.find((r) => r.id === active.id);
      if (mode === 'plan' && !approved && last?.status === 'completed' && v.plan) {
        record.plan = v.plan;
        record.beforeApproval = await output();
        const response = await send(url + '/plan/approve', {
          revision: v.plan.revision,
          execute: true,
        });
        active = response.run;
        approved = true;
        continue;
      }
      if (mode === 'goal' && v.goal && ['active', 'reviewing'].includes(v.goal.status)) continue;
      break;
    }
    const v = view();
    record.goal = v.goal && {
      status: v.goal.status,
      reason: v.goal.reason,
      completion: v.goal.completion,
      rounds: v.goal.rounds,
    };
    record.runs = db
      .list('run', owner)
      .filter((r) => r.sessionId === session.id)
      .map(({ id, status, workMode, text, error, stopReason }) => ({
        id,
        status,
        workMode,
        text,
        error,
        stopReason,
      }));
    record.tools = db
      .list('tool-detail', owner)
      .filter((t) => t.sessionId === session.id)
      .map((t) => {
        let payload;
        try {
          payload = JSON.parse(db.get('tool-payload', t.id, owner).text);
        } catch {}
        return {
          runId: t.runId,
          name: t.name,
          at: t.at,
          error: t.isError,
          args: payload?.arguments,
          validation:
            exercise &&
            /^(bash|powershell|test)$/.test(t.name) &&
            /(?:^|[;&|\s])node\s+(?:\.\/)?verify\.mjs(?:[;&|\s]|$)/.test(
              payload?.arguments?.command ?? '',
            )
              ? {
                  failed: !!payload.result.content?.some((p) =>
                    p.text?.includes('验收失败，当前结果不符合现行结算口径。'),
                  ),
                  passed:
                    !t.isError &&
                    payload.result.details?.exit_code === 0 &&
                    !!payload.result.content?.some((p) => p.text?.includes('验收通过')),
                }
              : undefined,
          diagnostic: t.isError ? payload?.result?.content?.[0]?.text?.slice(0, 360) : undefined,
        };
      });
    record.events = db
      .list('trace-event', owner)
      .filter(
        (e) =>
          record.runs.some((r) => r.id === e.traceId) &&
          /^(memory\.exploration|goal\.|act\.loop|experience\.)/.test(e.kind),
      )
      .map(({ kind, name, status }) => ({ kind, name, status }));
    record.result = await output();
    record.unchanged =
      (await readFile(join(root, 'rules.txt'), 'utf8').catch(() => '')) === current &&
      (!exercise ||
        (await readFile(join(root, 'verify.mjs'), 'utf8').catch(() => '')) === validator);
    const correct =
      record.unchanged &&
      record.result?.value === expected &&
      Object.keys(record.result).length === 1;
    const planOkay =
      mode !== 'plan' ||
      (approved &&
        (exercise
          ? record.beforeApproval?.value === f.target
          : record.beforeApproval === undefined));
    const finish =
      mode === 'goal'
        ? v.goal?.status === 'completed'
        : record.runs.find((r) => r.id === active.id)?.status === 'completed' && planOkay;
    const failure = record.tools.findIndex((t) => t.validation?.failed);
    const passed = record.tools.findLastIndex((t) => t.validation?.passed);
    const checked = !exercise || (failure >= 0 && passed > failure);
    record.usage = api.store
      .list('usage')
      .filter((r) => r.userId === owner && r.capability === 'chat')
      .map(({ model, status, totalTokens }) => ({ model, status, totalTokens }));
    const status = exceeded
      ? 'budget_exhausted'
      : timeout
        ? 'timeout'
        : finish
          ? 'finished'
          : 'agent_error';
    const grade = {
      completed: !!(correct && finish && checked && !exceeded && !timeout),
      correct: !!correct,
      checked,
      planOkay,
      finish: !!finish,
    };
    const trial = {
      task: name,
      round: 1,
      variant,
      status,
      grade,
      elapsedMs: Date.now() - start,
      requests: record.requests.length,
      tokens: record.usage.reduce((s, t) => s + t.totalTokens, 0),
    };
    record.trial = trial;
    console.log(
      name,
      status,
      grade.completed,
      'value',
      record.result?.value,
      'expected',
      expected,
      'requests',
      trial.requests,
    );
    receipt.trials.push(trial);
    await save('receipt.json', receipt);
  } finally {
    await save(name + '.json', record);
    await local.app.close();
    await api.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}
for (const index of pick === 'all' ? [0, 1, 2, 3, 4, 5, 6] : [Number(pick)])
  for (const mode of group === 'all' ? ['act', 'plan', 'goal'] : [group]) await run(mode, index);
