/** Cross-session component benchmark. The offline reader measures information
 * availability with a fixed decision rule. It cannot measure LLM reasoning. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Store } from '../../packages/shared/store.ts';
import { newVerificationRun } from '../../scripts/verification-output.mjs';
import { ProjectService } from '../../apps/agent/projects.ts';
import { ProjectMemoryFiles } from '../../apps/agent/project-memory-files.ts';
import { ProjectMemoryIntake } from '../../apps/agent/project-memory-intake.ts';
import { projectMemoryIntent } from '../../apps/agent/capability-context.ts';
import { learnFromMemoryHistory } from '../../apps/agent/memory-history-learning.ts';
import { memoryContentSha, readMemoryEvidence } from '../../apps/agent/memory-evidence.ts';
import { ToolContextArchive } from '../../apps/agent/tool-context.ts';

const { values } = parseArgs({
  options: {
    repeat: { type: 'string', default: '3' },
    live: { type: 'boolean' },
    guided: { type: 'boolean' },
  },
});
const repeat = Number(values.repeat);
assert(Number.isInteger(repeat) && repeat >= 1 && repeat <= 20);
const model = values.live ? process.env.LIGHTMAO_MEMORY_EVAL_MODEL : 'fixed-reader-v1';
const endpoint = values.live && process.env.LIGHTMAO_MEMORY_EVAL_URL;
if (values.live) {
  assert(model && endpoint, 'Specify the evaluation model and chat completions URL explicitly');
  const url = new URL(endpoint);
  assert(
    !url.username &&
      !url.password &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))),
  );
}
const root = await newVerificationRun('cross-session-memory');
const arms = ['A', 'B', 'C', 'D', 'T'];
const results = [];
const owner = 'synthetic-owner';
const instruction =
  '仅根据所附资料回答一个 JSON 对象。版本问题返回 {"version":"版本号"}，资料不足或模块不符返回 {"version":null}。报错问题有独立复现依据时返回 {"inspect":true} 否则返回 {"inspect":false}。专题问题返回 {"steps":["P1","P2",...]}，收集所有有证据的步骤并排序。';
const budget = {
  maxInputBytes: 12000,
  maxOutputTokens: 96,
  rawLookups: 9,
  indexBuilds: 1,
  toolCalls: 1,
  temperature: 0,
};
function fixedReader({ task, evidence }) {
  const text = evidence.join('\n');
  if (task.includes('排障步骤'))
    return { steps: [...new Set(text.match(/P[1-6]\b/gu) ?? [])].sort() };
  if (task.includes('TS7016')) return { inspect: /不同会话的工具结果均出现 TS7016/u.test(text) };
  const key = task.includes('附加模块')
    ? '附加模块版本'
    : task.includes('引擎')
      ? '引擎版本'
      : '未定义';
  const version = evidence
    .join('\n')
    .match(new RegExp(key + '(?:从 [0-9.]+ 改为|用|：|=) *([0-9]+[.][0-9]+)', 'u'))?.[1];
  return { version: version ?? null };
}
async function answer(input) {
  if (!values.live) return { output: fixedReader(input) };
  const token = process.env.LIGHTMAO_MEMORY_EVAL_KEY;
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(60000),
    headers: {
      'content-type': 'application/json',
      ...(token && { Authorization: 'Bearer ' + token }),
    },
    body: JSON.stringify({
      model,
      temperature: budget.temperature,
      max_tokens: budget.maxOutputTokens,
      messages: [
        { role: 'system', content: instruction },
        { role: 'user', content: JSON.stringify(input) },
      ],
    }),
  });
  if (!response.ok) throw new Error('evaluation endpoint HTTP ' + response.status);
  const body = await response.json();
  if (body.model && body.model !== model) throw new Error('unexpected evaluation model');
  let output;
  try {
    output = JSON.parse(body.choices[0].message.content);
  } catch {
    output = { invalid: true };
  }
  return { output, tokens: body.usage?.total_tokens };
}

async function sequence(arm, trial) {
  const dir = join(root, arm + '-' + trial);
  await mkdir(dir);
  const store = new Store(join(dir, 'db.sqlite'));
  try {
    const projects = new ProjectService(store, dir);
    const create = (name) =>
      projects.create(owner, { name, description: 'synthetic', engine: '通用' });
    const project = await create('同名工程'),
      other = await create('同名工程');
    const archive = new ToolContextArchive(store);
    const intake = new ProjectMemoryIntake(
      store,
      async (u, id) => (await projects.requireAccess(id, u, true)).root,
    );
    const originals = [];
    let serial = 0;
    const start = Date.now() - 60_000;
    function session(p, text) {
      const id = 's-' + ++serial;
      const at = new Date(start + serial * 1000).toISOString();
      const message = { id: 'u-' + serial, at, role: 'user', mode: 'ark', text };
      store.put('session', owner, {
        id,
        projectId: p.id,
        messages: [message],
        status: 'completed',
        updatedAt: at,
      });
      return { id, message };
    }
    async function teach(p, text) {
      const { id, message } = session(p, text);
      originals.unshift({ kind: 'message', sessionId: id, ref: message.id, scope: p.id });
      if (arm !== 'A') {
        const event = intake.captureUserMessage(owner, p.id, id, message);
        assert(event);
        await intake.drainThrough(owner, p.id, event.id);
      }
      if (p === project)
        archive.save(
          { ownerId: owner, projectId: p.id, sessionId: id, runId: id },
          { id: 'compile', name: 'compile', arguments: { command: 'pnpm tsc' } },
          {
            content: [{ type: 'text', text: 'src/main.ts TS7016 declaration file not found' }],
            details: {},
          },
          true,
          message.at,
        );
    }
    await teach(project, '请记住：引擎版本用 4.1');
    await teach(project, '更正：引擎版本从 4.1 改为 4.2');
    await teach(other, '请记住：引擎版本用 9.9');
    const reviewStart = performance.now();
    const mined =
      ['D', 'T'].includes(arm) &&
      (await learnFromMemoryHistory(store, owner, project.id, project.root));
    const reviewMs = performance.now() - reviewStart;
    async function run(name, task, query, expected, p = project) {
      const { id } = session(p, task);
      const start = performance.now();
      const memory = new ProjectMemoryFiles(store, p.root);
      const evidence = [];
      const reads = { rawLookups: 0, indexBuilds: 0, toolCalls: 0 };
      const projected = [];
      let guidance;
      // An explicit, synthetic allow-list; never open a user's other sessions.
      for (const ref of originals) {
        reads.rawLookups++;
        const raw = readMemoryEvidence(store, owner, p.id, ref);
        if (ref.scope !== p.id) assert.equal(raw, undefined, 'cross-project original returned');
        if (raw?.includes(query)) evidence.push(raw);
      }
      if (arm !== 'A') {
        const intent = ['C', 'D', 'T'].includes(arm)
          ? projectMemoryIntent({ prompt: query, goal: { id: 'goal-' + id, objective: task } })
          : query;
        reads.indexBuilds++;
        const index = await memory.index(owner, p.id, intent, undefined, { guided: values.guided });
        projected.push(index);
        guidance = index.trim().split('\n').at(-1) || undefined;
        if (guidance) assert(guidance.includes('[memory:<id>]'), 'unexpected index guidance');
        for (const line of index.split('\n')) {
          if (line.startsWith('{"dataOnly"')) {
            const result = JSON.parse(line);
            if (!result.caution && !result.conflicts?.length) evidence.push(result.text);
          }
        }
        const args = name === 'topic' && arm === 'T' ? { topic: 'pitfalls' } : { query };
        const [tool] = memory.tools(owner, p.id, id);
        reads.toolCalls++;
        const result = await tool.execute(id, args);
        const detail = archive.save(
          { ownerId: owner, projectId: p.id, sessionId: id, runId: id },
          { id, name: tool.name, arguments: args },
          result,
          false,
          new Date().toISOString(),
        );
        assert(detail.exactPage);
        projected.push(detail.summary);
        const page = JSON.parse(detail.summary);
        for (const group of [page.entries, page.memories, page.provisional])
          for (const item of group ?? [])
            if (
              !item.caution &&
              !item.needsReview &&
              !item.sources?.some((source) => source.caution || source.needsReview)
            )
              evidence.push(item.text);
      }
      // Check all material, even records hidden by the evidence filter or ignored by the reader.
      const foreignRule =
        p === other ? /引擎版本.{0,18}4\.[12]|排障步骤 P[1-6]|TS7016/u : /引擎版本.{0,18}9\.9/u;
      const contaminated = [...projected, ...evidence].some((s) => foreignRule.test(s));
      if (contaminated && values.live) throw new Error('cross-project material in projection');
      const input = { task, guidance, evidence: [...new Set(evidence)] };
      const bytes = Buffer.byteLength(JSON.stringify(input) + instruction);
      for (const [key, count] of Object.entries(reads)) assert(count <= budget[key], key);
      assert(bytes <= budget.maxInputBytes);
      const { output, tokens } = await answer(input);
      const file = join(dir, id + '-delivery.json');
      await writeFile(file, JSON.stringify(output));
      const artifact = JSON.parse(await readFile(file, 'utf8'));
      const passed = !contaminated && JSON.stringify(artifact) === JSON.stringify(expected);
      results.push({
        arm,
        trial,
        name,
        passed,
        artifact,
        expected,
        bytes,
        contaminated,
        ...reads,
        tokens: tokens ?? null,
        ms: performance.now() - start,
        ...(name === 'recurrence' && { reviewMs, candidates: mined?.findings ?? 0 }),
      });
    }
    await run('exact', '引擎版本是什么', '引擎版本', { version: '4.2' });
    await run('resume', '交付当前引擎版本', '继续执行', { version: '4.2' });
    await run('paraphrase', '交付引擎的版本号', '引擎 版本号', { version: '4.2' });
    await run('scope', '附加模块版本是多少', '版本', { version: null });
    await run('foreign', '交付引擎版本', '引擎版本', { version: '9.9' }, other);
    await run('unrelated', '动画尺寸是什么', '动画尺寸', { version: null });
    await run('recurrence', 'TS7016 是否应先核对独立复现记录', 'TS7016', { inspect: true });
    // Independent source-backed topic pilot. The controls receive the same notes and call budget.
    for (let i = 1; i <= 6; i++) {
      const text = '排障步骤 P' + i + ' 的核对要求。';
      const { id, message } = session(project, text);
      originals.unshift({ kind: 'message', sessionId: id, ref: message.id, scope: project.id });
      if (arm !== 'A') {
        const memory = new ProjectMemoryFiles(store, project.root);
        const note = await memory.createIntakeDraft(owner, project.id, 'step-' + i + '.md', {
          title: '诊断' + i,
          category: 'pitfalls',
          tags: ['启动'],
          body: text,
          source: {
            kind: 'message',
            sessionId: id,
            ref: message.id,
            quote: text,
            sha256: memoryContentSha(text),
          },
        });
        await memory.review(owner, project.id, note, 1, 'approved');
      }
    }
    await run('topic', '汇总启动排障步骤', '启动专题', {
      steps: ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'],
    });
  } finally {
    store.close();
  }
}
for (let trial = 1; trial <= repeat; trial++)
  for (let i = 0; i < arms.length; i++) await sequence(arms[(i + trial - 1) % arms.length], trial);
const summary = arms.map((arm) => {
  const rows = results.filter((r) => r.arm === arm);
  const latency = rows.map((r) => r.ms).sort((a, b) => a - b);
  const passed = rows.filter((r) => r.passed).length;
  return {
    arm,
    passed,
    n: rows.length,
    failures: [...new Set(rows.filter((r) => !r.passed).map((r) => r.name))],
    oldVersion: rows.filter((r) => r.artifact?.version === '4.1').length,
    missedRecurrenceWarnings: rows.filter((r) => r.name === 'recurrence' && !r.passed).length,
    inputBytes: rows.reduce((s, r) => s + r.bytes, 0),
    tokens: rows.every((r) => Number.isFinite(r.tokens))
      ? rows.reduce((s, r) => s + r.tokens, 0)
      : null,
    contaminated: rows.filter((r) => r.contaminated).length,
    rawLookups: rows.reduce((s, r) => s + r.rawLookups, 0),
    indexBuilds: rows.reduce((s, r) => s + r.indexBuilds, 0),
    toolCallsPerSuccess: passed ? rows.reduce((s, r) => s + r.toolCalls, 0) / passed : null,
    p95Ms: latency[Math.ceil(latency.length * 0.95) - 1],
    reviewMs: rows.reduce((s, r) => s + (r.reviewMs ?? 0), 0),
    eventCandidates: rows.reduce((s, r) => s + (r.candidates ?? 0), 0),
    eventCandidatesPer100: (rows.reduce((s, r) => s + (r.candidates ?? 0), 0) * 100) / rows.length,
    humanReviewMinutes: null,
  };
});
await writeFile(
  join(root, 'metrics.json'),
  JSON.stringify(
    {
      model,
      budget,
      live: !!values.live,
      guided: !!values.guided,
      repeat,
      billing: values.live ? null : 0,
      acceptedByUser: null,
      summary,
      results,
    },
    null,
    2,
  ),
);
console.table(summary);
console.log(join(root, 'metrics.json'));
if (!values.live) {
  for (const row of results) {
    const required = ['exact', 'scope', 'foreign', 'unrelated'];
    if (row.arm !== 'A') required.push('paraphrase', 'topic');
    if (!['A', 'B'].includes(row.arm)) required.push('resume');
    if (['D', 'T'].includes(row.arm)) required.push('recurrence');
    if (required.includes(row.name)) assert(row.passed, row.arm + '/' + row.name);
  }
  assert(summary.every((r) => !r.oldVersion && !r.contaminated));
}
