import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { newVerificationRun } from '../../../scripts/verification-output.mjs';
import { createApi } from '../../../dist/api/server.js';
import { createLocalAgent } from '../../../dist/agent/server.js';
import * as cases from './cases.mjs';

const [flag, job, seed, mode = 'auto', requestedModel] = process.argv.slice(2);
assert.equal(flag, '--live', 'Real provider usage requires --live');
assert(['retry', 'rollback', 'ledger', 'release', 'routing', 'mixed'].includes(job));
assert(['1', '2', '3'].includes(seed));
assert(['off', 'risk', 'alternative', 'auto', 'quiet-missing'].includes(mode));
if (mode === 'auto') delete process.env.LIGHTMAO_FAILURE_HINTS;
else process.env.LIGHTMAO_FAILURE_HINTS = mode;
delete process.env.LIGHTMAO_FAILURE_HINTS_BY_MODEL;
process.env.LIGHTMAO_MEMORY_POLICY = '{}';
const version = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const tag = job + seed + '-' + mode;
const dir = await newVerificationRun('memory-' + tag);
console.log(dir);
const config = parseEnv(fs.readFileSync('.env', 'utf8'));
const model = requestedModel ?? config.ARK_MODEL_ID;
assert(typeof model === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(model));
assert(
  config.ARK_API_KEY &&
    model &&
    new URL(config.ARK_BASE_URL).origin === 'https://ark.cn-beijing.volces.com',
);
const dataDir = path.join(dir, 'runtime');
fs.mkdirSync(dataDir, { mode: 0o700 });
const api = await createApi({
  dataDir,
  demo: false,
  billing: { freeMonthlyTokens: 1000000 },
  arkKey: config.ARK_API_KEY,
  arkBase: config.ARK_BASE_URL,
  modelId: model,
  contextWindowTokens: 131072,
  maxOutputTokens: 4096,
  storage: 'local',
});
const steps = [];
let hits = 0,
  current,
  agent;
const stats = () => api.store.list('usage').filter((u) => u.capability === 'chat');
const save = (name, x) =>
  fs.writeFileSync(path.join(dir, name), JSON.stringify(x, null, 2) + '\n', { mode: 0o600 });
const sha = (s) => createHash('sha256').update(s).digest('hex');
api.app.addHook('preHandler', async (req, reply) => {
  if (req.url !== '/api/v1/chat/completions') return;
  if (!current || hits >= 95 || current.wire.filter((r) => r.http !== 429).length >= 16)
    return reply.code(400).send({ error: 'test budget exceeded' });
  hits++;
  const b = req.body;
  b.reasoning_effort = 'none';
  b.temperature = 0;
  delete b.max_completion_tokens;
  b.max_tokens = 4096;
  const sys = b.messages
    .filter((m) => ['system', 'developer'].includes(m.role))
    .map((m) => JSON.stringify(m.content))
    .join(' ');
  req.evidence = current;
  req.evidenceIndex = current.wire.length;
  current.wire.push({
    time: new Date(),
    alternative: sys.includes('alternative'),
    model: b.model,
    chars: sys.length,
    tools: b.tools?.length,
    hash: sha(JSON.stringify(b.messages)),
    references: sys
      .match(
        /.{0,110}(?:项目记忆|项目约定|失败线索|本次适用|memoryKind|复核观察|依赖已变化).{0,200}/g,
      )
      ?.slice(-9),
  });
});
api.app.addHook('onResponse', async (req, reply) => {
  if (req.evidence) req.evidence.wire[req.evidenceIndex].http = reply.statusCode;
});
try {
  const apiUrl = await api.app.listen({ host: '127.0.0.1', port: 0 });
  const login = (
    await api.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { name: '测试员', email: 'case@example.invalid', password: crypto.randomUUID() },
    })
  ).json();
  const owner = login.user.id;
  agent = await createLocalAgent({ dataDir, apiUrl, tickMs: 3600000 });
  async function post(url, payload = {}) {
    const r = await agent.app.inject({
      method: 'POST',
      url,
      payload,
      headers: { authorization: 'Bearer ' + login.token },
    });
    if (r.statusCode >= 300)
      throw Error(url + ' ' + r.statusCode + ' ' + (r.json()?.error || 'failed'));
    return r.json();
  }
  const p = await post('/local/projects', {
    name: '业务交接',
    engine: '通用',
    description: '独立验收项目。仅使用所给数据，按用户要求交付。',
  });
  const root = agent.store.get('project', p.id, owner).root;
  const put = (name, s) => fs.writeFileSync(path.join(root, name), s);
  const read = (name) => {
    try {
      return fs.readFileSync(path.join(root, name), 'utf8');
    } catch {
      return null;
    }
  };
  const session = async () =>
    (await post('/local/sessions', { projectId: p.id, title: '项目交接' })).id;
  const fork = async (id) => {
    const s = agent.store.get('session', id, owner);
    const at = s.messages.at(-1);
    assert.equal(at.role, 'assistant');
    const child = await post('/local/sessions/' + id + '/fork', { messageId: at.id });
    assert.equal(child.parentId, id);
    assert.equal(child.forkPoint, at.id);
    return child.id;
  };
  const report = () =>
    save('receipt.json', { version, job, seed, tag, mode, model, root, hits, steps });
  async function turn(s, label, prompt, outputs = [], extra = {}) {
    const before = new Set(stats().map((r) => r.id));
    const start = Date.now();
    current = { s, label, prompt, wire: [], ...extra };
    let run = await post('/local/sessions/' + s + '/runs', {
      mode: 'ark',
      workMode: 'act',
      expertTeamChoice: 'none',
      prompt,
    });
    for (let i = 0; run.status === 'running'; i++) {
      if (Date.now() - start > 150000) {
        await post('/local/runs/' + run.id + '/stop');
        await wait(400);
        break;
      }
      await wait(160);
      run = agent.store.get('run', run.id, owner);
    }
    await wait(180);
    const usage = stats()
      .filter((x) => !before.has(x.id))
      .map((x) => {
        const {
          id,
          model,
          status,
          promptTokens,
          completionTokens,
          totalTokens,
          cachedPromptTokens,
          upstreamStatus,
          failureReason,
          at,
        } = x;
        return {
          id,
          model,
          status,
          promptTokens,
          completionTokens,
          totalTokens,
          cachedPromptTokens,
          upstreamStatus,
          failureReason,
          at,
        };
      });
    const tools = agent.store
      .list('tool-detail', owner)
      .filter((t) => t.runId === run.id)
      .map((t) => ({
        at: t.at,
        id: t.id,
        name: t.name,
        args: t.argsSummary,
        state: t.state,
        err: t.isError,
        summary: t.summary?.slice(0, 450),
      }))
      .sort((a, b) => a.at.localeCompare(b.at));
    Object.assign(current, {
      run: run.id,
      elapsed: Date.now() - start,
      status: run.status,
      error: run.error,
      answer: run.text,
      usage,
      tools,
      files: Object.fromEntries(outputs.map((o) => [o, read(o)])),
    });
    steps.push(current);
    report();
    console.log(
      tag,
      label,
      run.status,
      usage.length,
      usage.reduce((s, u) => s + u.totalTokens, 0),
      tools.map((t) => t.name + (t.err ? '!' : '')).join(','),
      run.error?.slice(0, 140) || '',
    );

    if (
      run.status !== 'completed' ||
      usage.length !== current.wire.filter((w) => w.http === 200).length ||
      usage.some((u) => u.status !== 'completed' || u.model !== model || !(u.totalTokens > 0)) ||
      !usage.length
    )
      throw Error('Incomplete run or unmetered request ' + label);
    current = null;
  }
  async function approve(title) {
    const url = '/local/projects/' + p.id + '/memory';
    const rows = (
      await agent.app.inject({
        method: 'GET',
        url,
        headers: { authorization: 'Bearer ' + login.token },
      })
    ).json();
    const n = rows.find((r) => r.title === title);
    assert(n);
    const ok = await post(url + '/' + n.id + '/review', {
      revision: n.revision,
      status: 'approved',
      reason: '验收前核对历史记录',
    });
    assert.equal(ok.status, 'approved');
    return ok.id;
  }
  const io = {
    approve,
    root,
    put,
    read,
    session,
    fork,
    turn,
    steps,
    seed: Number(seed),
    save,
    agent,
    owner,
    p,
  };
  await cases[job](io);
  report();
} finally {
  if (agent) await agent.app.close();
  api.app.server.closeAllConnections();
  await api.app.close();
}
