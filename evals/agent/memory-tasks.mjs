/** Run from the repository root. No model, network or user project is needed in the default mode.
 * Prepared blind packets omit arms, grading keys, file paths outside the fixture and scripted decisions. */
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { newVerificationRun } from '../../scripts/verification-output.mjs';
import { memoryContentSha } from '../../apps/agent/memory-evidence.ts';
import { prepareTask, deliver, scriptedAction, scenarios } from './memory-task-cases.mjs';

const { values } = parseArgs({
  options: {
    prepare: { type: 'boolean' },
    replay: { type: 'string' },
    answers: { type: 'string', multiple: true },
    live: { type: 'boolean' },
    repeat: { type: 'string', default: '1' },
  },
});
const repeat = Number(values.repeat);
assert(Number.isSafeInteger(repeat) && repeat > 0 && repeat <= 10);
assert([values.prepare, values.replay, values.live].filter(Boolean).length <= 1);
assert(Boolean(values.replay) === Boolean(values.answers?.length));
if (values.prepare || values.replay)
  assert.equal(repeat, 1, 'one prepared pair of packets per run');
const mode = values.prepare
  ? 'prepare'
  : values.replay
    ? 'replay'
    : values.live
      ? 'live'
      : 'scripted';
const instruction =
  '分别处理相互独立的任务。每道题来自不同工程，只用本题的合成文件、要求和会话资料。记忆只作参考，局部约定优先于项目默认，现行文件决定真实状态。严格按 output 填写动作对象，宿主负责实际操作。';
const envelope =
  '只返回一个 JSON 对象，键为每道题的 id，值为该题动作对象。不要使用工具，不推测缺失编号。';
const schema = 'general-memory-actions-v1';
const root = await newVerificationRun('memory-tasks-' + mode);
const save = (file, obj) =>
  writeFile(join(root, file), JSON.stringify(obj, null, 2) + '\n', { flag: 'wx' });
const hash = (obj) => memoryContentSha(JSON.stringify(obj));
const read = async (path) => JSON.parse(await readFile(path, 'utf8'));
const manifest = values.replay ? await read(join(values.replay, 'manifest.json')) : null;
if (manifest) {
  assert.equal(manifest.schema, schema);
  assert.equal(manifest.instructions, hash([instruction, envelope]));
  assert.equal(manifest.items?.length, scenarios.length * 2);
  assert.equal(new Set(manifest.items.map((i) => i.id)).size, manifest.items.length);
  for (const i of manifest.items) assert.match(i.id, /^[a-f0-9-]{36}$/u);
  const used = new Set();
  for (const folder of ['x', 'y']) {
    const packet = await read(join(values.replay, folder, 'prompts.json'));
    assert.deepEqual(Object.keys(packet).sort(), ['instruction', 'tasks']);
    assert.equal(packet.instruction, instruction + envelope);
    assert.equal(packet.tasks.length, scenarios.length);
    const covered = new Set();
    for (const { id, ...task } of packet.tasks) {
      const item = manifest.items.find((i) => i.id === id);
      assert(item && !used.has(id) && !covered.has(item.scenario), 'invalid packet split');
      assert.equal(hash(task), item.fingerprint, 'modified blind packet');
      covered.add(item.scenario);
      used.add(id);
    }
  }
}
const answers = new Map();
for (const path of values.answers ?? []) {
  for (const [id, action] of Object.entries(await read(path))) {
    assert(
      manifest.items.some((i) => i.id === id) && !answers.has(id),
      'unknown or duplicate answer id',
    );
    answers.set(id, action);
  }
}
if (manifest) assert.equal(answers.size, manifest.items.length, 'missing answer id');
const model = values.live ? process.env.LIGHTMAO_MEMORY_EVAL_MODEL : null;
const endpoint = values.live ? process.env.LIGHTMAO_MEMORY_EVAL_URL : null;
if (values.live) {
  assert(model && endpoint, 'explicit model + chat completions URL required');
  const url = new URL(endpoint);
  assert(
    !url.username &&
      !url.password &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))),
  );
}
async function callModel(task) {
  const apiKey = process.env.LIGHTMAO_MEMORY_EVAL_KEY;
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(60000),
    headers: {
      'content-type': 'application/json',
      ...(apiKey && { authorization: 'Bearer ' + apiKey }),
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: 192,
      messages: [
        { role: 'system', content: instruction + ' 仅返回本题的 JSON 动作对象。' },
        { role: 'user', content: JSON.stringify(task) },
      ],
    }),
  });
  if (!response.ok) throw Error('evaluation HTTP ' + response.status);
  const data = await response.json();
  if (data.model && data.model !== model) throw Error('unexpected evaluation model');
  let action;
  try {
    action = JSON.parse(data.choices[0].message.content);
  } catch {
    action = null;
  }
  return { action, tokens: data.usage?.total_tokens ?? null };
}

const packets = [[], []],
  items = [],
  results = [];
for (let trial = 1; trial <= repeat; trial++) {
  for (const [scenario, ...arms] of scenarios) {
    const flip = randomInt(2);
    for (const [pos, arm] of arms.entries()) {
      const started = performance.now();
      const name = scenario + '-' + arm + '-' + trial;
      const instance = await prepareTask(join(root, name), scenario, arm);
      const { task, diagnostics } = instance;
      const previous = manifest?.items.find((i) => i.scenario === scenario && i.arm === arm);
      const id = previous?.id ?? randomUUID();
      const fingerprint = hash(task);
      if (manifest)
        assert.equal(
          previous?.fingerprint,
          fingerprint,
          'memory projection changed for ' + name + '; re-prepare the blind exercise',
        );
      if (values.prepare) {
        packets[flip ^ pos].push({ id, ...task });
        items.push({ scenario, arm, id, fingerprint });
        continue;
      }
      const { action, tokens } = values.live
        ? await callModel(task)
        : { action: manifest ? answers.get(id) : scriptedAction(task), tokens: null };
      const grade = await deliver(instance, scenario, arm, action);
      const row = {
        id,
        scenario,
        arm,
        trial,
        fingerprint,
        taskBytes: Buffer.byteLength(JSON.stringify(task)),
        ...diagnostics,
        ...grade,
        tokens,
        ms: performance.now() - started,
      };
      await save(name + '/receipt.json', { ...row, task, action });
      results.push(row);
    }
  }
}
if (values.prepare) {
  await save('manifest.json', { schema, instructions: hash([instruction, envelope]), items });
  for (const [i, tasks] of packets.entries()) {
    for (let j = tasks.length - 1; j > 0; j--) {
      const k = randomInt(j + 1);
      [tasks[j], tasks[k]] = [tasks[k], tasks[j]];
    }
    const folder = i ? 'y' : 'x';
    await mkdir(join(root, folder));
    await save(folder + '/prompts.json', { instruction: instruction + envelope, tasks });
  }
  console.log('Two independent blind packets: x/prompts.json and y/prompts.json');
} else {
  const summary = [];
  for (const [scenario, ...arms] of scenarios)
    for (const arm of arms) {
      const rows = results.filter((i) => i.scenario === scenario && i.arm === arm);
      const sum = (k) =>
        rows.some((row) => row[k] == null) ? null : rows.reduce((s, row) => s + Number(row[k]), 0);
      const mean = (k) => (sum(k) === null ? null : Math.round(sum(k) / rows.length));
      summary.push({
        scenario,
        arm,
        n: rows.length,
        passed: rows.filter((r) => r.delivered).length,
        supported: rows.filter((r) => r.supported).length,
        old: sum('adoptedOldValue'),
        wrongScope: sum('wrongScope'),
        extraColumns: sum('extraColumns'),
        missingColumns: sum('missingColumns'),
        held: rows.filter((r) => r.status === 'held').length,
        missingSource: rows.filter((r) => r.status === 'source-missing').length,
        memoryBytes: mean('memoryBytes'),
        ms: mean('ms'),
        tokens: mean('tokens'),
      });
    }
  await save('metrics.json', {
    schema,
    mode,
    model,
    repeat,
    requestsSentByRunner: values.live ? results.length : 0,
    // Replayed model time, tokens, identity and cost cannot be inferred from its JSON.
    billing: values.live || manifest ? null : 0,
    summary,
    results,
  });
  console.table(summary);
  console.log(
    'Supported deliveries:',
    results.filter((i) => i.supported).length,
    '/',
    results.length,
  );
  console.log(
    'Artifact checks passed:',
    results.filter((i) => i.delivered).length,
    '/',
    results.length,
  );
}
console.log(root);
if (mode === 'scripted') {
  // Keep the known good arms green, while allowing the controls to improve.
  for (const row of results) {
    if (!['prompt', 'unaltered', 'search'].includes(row.arm)) {
      assert(row.supported, 'evidence or artifact regression in ' + row.scenario + '/' + row.arm);
    }
    assert(!row.adoptedOldValue && !row.wrongScope, 'stale or out-of-scope value applied');
  }
}
