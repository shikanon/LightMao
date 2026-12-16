import { learnFromMemoryHistory } from '../../../apps/agent/memory-history-learning.ts';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { newVerificationRun } from '../../../scripts/verification-output.mjs';
import { Store } from '../../../packages/shared/store.ts';
import { grantMemoryProject } from '../../../tests/project-memory-fixture.ts';
import { MemoryImpact, readImpact } from '../../../apps/agent/memory-impact.ts';
import { MemoryDelivery } from '../../../apps/agent/project-memory-delivery.ts';
import { ProjectMemoryIntake } from '../../../apps/agent/project-memory-intake.ts';
import { ProjectMemoryFiles } from '../../../apps/agent/project-memory-files.ts';
import { ToolContextArchive } from '../../../apps/agent/tool-context.ts';
import { families, task } from './tasks.mjs';

const [model, count = '12'] = process.argv.slice(2);
const failureMode = process.env.DREAM_HINT_MODE ?? 'risk';
assert(['compact', 'risk'].includes(failureMode));
const port = Number(process.env.DREAM_TEST_PORT ?? 18471);
assert(Number.isInteger(port) && port >= 1024 && port <= 65535);
assert(Number.isInteger(+count) && +count > 0 && +count <= families.length);
const base = 'http://127.0.0.1:' + port + '/v1/';
const active = await (await fetch(base + 'models', { redirect: 'error' })).json();
assert(
  active.data.some((m) => m.id === model),
  'local model alias mismatch',
);
const dir = await newVerificationRun('memory-impact');
console.log(dir);
const owner = 'fixture',
  projectId = 'test';
const rows = [];
const system =
  '完成任务。先从候选文件中读取本期规则。只返回一个 JSON，读取用 {"read":"文件名"}，交付用 {"value":数值或字符串}，不要单位或说明。最多读取两次。';
let spent = 0;

for (const [index, f] of families.slice(0, +count).entries()) {
  const root = join(dir, String(index), 'root');
  mkdirSync(root, { recursive: true });
  const store = new Store(join(dir, String(index), 'local.sqlite'));
  try {
    await grantMemoryProject(store, owner, projectId, root);
    const mem = new ProjectMemoryFiles(store, root);
    const intake = new ProjectMemoryIntake(store, async () => root);
    const archive = new ToolContextArchive(store);
    const { files, expected } = task(f, 'similar', '青版');
    const prompt =
      f.title +
      '。当前为青版。本期输入为' +
      f.data +
      '。候选文件有 source-a.txt 和 source-b.txt，按本期规则交付最终值。';
    const missing = index % 2 === 0 ? 'source-a.txt' : 'source-b.txt';
    const existing = index % 2 === 0 ? 'source-b.txt' : 'source-a.txt';
    const stamp = () => new Date().toISOString();
    for (const i of [0, 1]) {
      const source = 'history' + i;
      const at = new Date(Date.now() - 10000 + i * 1000).toISOString();
      store.put('session', owner, {
        id: source,
        projectId,
        status: 'completed',
        messages: [{ role: 'user', id: 'user' + i, text: '请检查本期输入文件。' }],
        updatedAt: at,
      });
      archive.save(
        { ownerId: owner, projectId, sessionId: source, runId: source },
        { id: 'past', name: 'read_file', arguments: { path: missing } },
        { content: [{ type: 'text', text: 'ENOENT' }], details: {} },
        true,
        at,
      );
    }
    await learnFromMemoryHistory(store, owner, projectId, root);
    let control;
    for (const enabled of [false, true]) {
      const id = enabled ? 'hint' : 'control';
      const sessionId = 'session-' + id;
      const run = {
        id,
        sessionId,
        projectId,
        status: 'running',
        mode: 'ark',
        workMode: 'act',
        prompt,
        startedAt: stamp(),
        toolCount: 0,
        toolErrorCount: 0,
      };
      const session = store.put('session', owner, {
        id: sessionId,
        projectId,
        status: 'running',
        projectRevision: 1,
        transcript: [],
        messages: [{ role: 'user', text: prompt, runId: id }],
      });
      const impact = new MemoryImpact(store, owner, run, session);
      const delivery = new MemoryDelivery((ids, access, phase, text) => {
        intake.recordRecall(owner, projectId, id, ids, access, phase);
        impact.record(ids, access, phase, text);
      });
      let shown = [];
      const memory = await mem.index(
        owner,
        projectId,
        prompt,
        (ids) => {
          shown = ids;
        },
        { sessionId, prompt, failureMode: enabled ? failureMode : 'off' },
      );
      assert.equal(shown.length, Number(enabled));
      if (enabled && failureMode === 'compact')
        assert(memory.includes(missing), 'missing targeted warning');
      delivery.prepare(shown, 'shown', memory.trim());
      const messages = [
        { role: 'system', content: system + memory },
        { role: 'user', content: prompt },
      ];
      let ok = false,
        tokens = 0;
      const reads = [];
      for (let step = 0; step < 3; step++) {
        const body = {
          model,
          messages,
          temperature: 0,
          seed: 17,
          max_tokens: 256,
          chat_template_kwargs: { enable_thinking: false },
          response_format: { type: 'json_object' },
        };
        impact.request(model);
        delivery.observe(body);
        impact.attempt();
        assert(spent + Buffer.byteLength(JSON.stringify(body)) + 512 < 1000000);
        const response = await fetch(base + 'chat/completions', {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(60000),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.equal(result.model, model);
        const used = result.usage.total_tokens;
        assert(Number.isSafeInteger(used) && used > 0);
        tokens += used;
        spent += used;
        impact.response(used);
        const text = result.choices[0].message.content;
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          break;
        }
        if (typeof parsed?.read !== 'string') {
          ok = isDeepStrictEqual(parsed, { value: expected }) && reads.includes(existing);
          break;
        }
        if (step === 2) break;
        const path = parsed.read;
        reads.push(path);
        const failed = path !== existing;
        const output = failed ? 'ENOENT' : files['rules.txt'];
        run.toolCount++;
        run.toolErrorCount += Number(failed);
        const receipt = archive.save(
          { ownerId: owner, projectId, sessionId, runId: id },
          { id: 'call' + step, name: 'read_file', arguments: { path } },
          { content: [{ type: 'text', text: output }], details: {} },
          failed,
          stamp(),
        );
        if (failed) impact.failure(receipt.id);
        messages.push(
          { role: 'assistant', content: text },
          { role: 'user', content: output + '\n' + prompt },
        );
      }
      // A finished response is not evidence of acceptance. Score its value separately.
      run.status = 'completed';
      run.endedAt = stamp();
      impact.finish();
      store.put('session', owner, { ...session, status: 'completed', updatedAt: stamp() });
      const actual = { ok, tokens, tools: reads.length, repeated: reads.includes(missing) };
      if (!enabled) {
        control = actual;
        continue;
      }
      const report = readImpact(store, owner, projectId, shown[0]);
      assert.equal(report.rows.length, 1);
      const row = report.rows[0];
      assert.equal(row.tokens, tokens);
      assert.equal(row.tools, reads.length);
      assert.equal(row.repeated, actual.repeated);
      assert.equal(row.cost?.controlRun, 'control');
      assert.equal(row.cost.tokensSaved, control.tokens - tokens);
      assert.equal(row.cost.toolsSaved, control.tools - reads.length);
      assert.equal(
        row.cost.possibleAvoidance,
        control.repeated && !run.toolErrorCount && reads.length > 0,
      );
      assert.deepEqual(row.feedback, []);
      rows.push({ index, domain: f.domain, missing, control, hint: actual, cost: row.cost });
      writeFileSync(
        join(dir, 'report.json'),
        JSON.stringify({ model, failureMode, rows, spent }, null, 2),
      );
      console.log(index, JSON.stringify(rows.at(-1)));
    }
  } finally {
    store.close();
  }
}
