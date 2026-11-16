import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent read-only audit. No production service/parser, model or engine.
const { values } = parseArgs({ options: {
  direct: { type: 'string' }, main: { type: 'string' }, control: { type: 'string' }, output: { type: 'string' },
} });
assert(values.direct && values.main && values.control && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const artifacts: { path: string; sha256: string; bytes: number }[] = [];
async function original(path: string) {
  path = resolve(path);
  const raw = await readFile(path);
  artifacts.push({ path, sha256: sha(raw), bytes: raw.length });
  return raw;
}
async function fixture(path: string, protocol: string) {
  const e = JSON.parse((await original(path)).toString());
  assert.equal(e.protocol, protocol);
  assert.equal(e.paidCalls, 0); assert.equal(e.grantsAcceptance, false); assert.equal(e.fullGoalComplete, false);
  return e;
}
function records(db: DatabaseSync, owner: string) {
  return {
    get(kind: string, id: string, optional = false): any {
      const row = db.prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
        .get(kind, owner, id) as { data: string } | undefined;
      if (!optional) assert(row, `${kind}:${id}`);
      return row ? JSON.parse(row.data) : undefined;
    },
    rows(kind: string): any[] {
      return (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
        .all(kind, owner) as { data: string }[]).map(r => JSON.parse(r.data));
    },
  };
}
const publicJob = (j: any) => {
  const { inputHash, workerPid, enginePid, connectionRevision, ...view } = j;
  return view;
};
function engineInput(args: any) {
  return {
    action: args.action, ...(args.script ? { script: args.script } : {}),
    frames: args.frames ?? 180, timeoutSeconds: args.timeoutSeconds ?? 30, requestId: args.requestId,
    ...(args.expectedSourceSha256 ? { expectedSourceSha256: args.expectedSourceSha256 } : {}),
    visible: args.visible ?? false, ...(args.movieCapture ? { movieCapture: args.movieCapture } : {}),
  };
}
async function nativeJob(e: any, r: ReturnType<typeof records>, j: any) {
  assert.equal(j.projectId, e.project.id); assert.equal(j.runId, e.runId ?? e.final.id);
  assert(j.endedAt); assert.equal(j.stage, 'finished');
  const input = r.get('engine-input', j.id);
  assert.equal(digest(input.files), input.sha256);
  assert.equal(input.totalBytes, input.files.reduce((n: number, f: any) => n + f.bytes, 0));
  assert.equal(j.snapshot.sha256, input.sha256); assert.equal(j.snapshot.fileCount, input.files.length);
  assert.equal(j.snapshot.totalBytes, input.totalBytes);
  const request = r.get('engine-request', sha(`${j.projectId}\0${j.runId || ''}\0${j.requestId}`));
  assert.equal(request.jobId, j.id); assert.equal(request.inputHash, j.inputHash);
  assert.equal(digest(engineInput(j)), j.inputHash);
  for (const f of input.files) {
    assert.equal(sha(await original(join(e.project.root, f.path))), f.sha256);
    assert.equal(Buffer.byteLength(await readFile(join(e.project.root, f.path))), f.bytes);
  }
  const log = r.get('engine-log', j.id).text;
  const commands = r.rows('godot-playtest-input').filter(c => c.jobId === j.id);
  const observations = r.rows('godot-playtest-observation').filter(c => c.jobId === j.id);
  if (j.status === 'failed') {
    assert.equal(j.code, 'ENGINE_SOURCE_MISMATCH');
    assert.notEqual(j.expectedSourceSha256, input.sha256);
    assert.equal(j.verification, 'not_run');
    assert.deepEqual(j.phases, []); assert.deepEqual(j.artifacts, []);
    assert.equal(log, ''); assert.equal(r.get('engine-driver', j.id, true), undefined);
    assert.deepEqual(commands, []); assert.deepEqual(observations, []);
  } else {
    assert.equal(j.status, 'completed');
    if (j.expectedSourceSha256) assert.equal(j.expectedSourceSha256, input.sha256);
    assert.deepEqual(j.phases.map((p: any) => [p.name, p.code, p.errorCount]),
      [['import', 0, 0], [j.action, 0, 0]]);
    assert(!/^(?:SCRIPT ERROR:|ERROR:)/mu.test(log.replace(
      /^ERROR: Condition "ret != noErr" is true\. Returning: ""\n\s*at: get_system_ca_certificates \(platform\/macos\/os_macos\.mm:\d+\)\n?/gmu, '')));
    if (j.action === 'playtest') {
      assert.equal(commands.length, 2);
      assert.equal(commands[0].actionId, 'start'); assert.equal(commands[0].state, 'completed');
      assert.equal(commands[1].quit, true);
      assert.equal(observations.length, 2);
      assert.equal(observations[0].state.presses, 0); assert.equal(observations[0].state.driver_inputs, 0);
      assert.equal(observations[1].state.presses, 1); assert.equal(observations[1].state.driver_inputs, 1);
      const artifact = j.artifacts.find((a: any) => a.path === 'playtest-observations.json');
      assert(artifact);
      const raw = await original(join(e.root, e.agentDirectory ?? '',
        'engine-jobs', sha(e.ownerId), j.id, 'artifacts', artifact.sha256));
      assert.equal(sha(raw), artifact.sha256); assert.equal(raw.length, artifact.bytes);
      const report = JSON.parse(raw.toString());
      assert.equal(report.length, 2);
      assert.equal(report[0].state.presses, 0);
      assert.equal(report[1].state.presses, 1);
    }
  }
  return { id: j.id, action: j.action, status: j.status, code: j.code,
    expectedSourceSha256: j.expectedSourceSha256, actualSourceSha256: input.sha256,
    phases: j.phases.length, commands: commands.length, observations: observations.length };
}
async function direct(path: string) {
  const e = await fixture(path, 'godot-source-pin-direct-fixture-v1');
  assert.equal(e.verified, true); assert.equal(e.runtime.mode, 'working-tree');
  for (const f of e.runtime.sources) assert.equal(sha(await original(f.path)), f.sha256);
  const db = new DatabaseSync(join(e.root, 'local.sqlite'), { readOnly: true });
  db.exec('BEGIN'); const r = records(db, e.ownerId);
  try {
    assert.deepEqual(r.rows('engine-job'), e.jobs); assert.equal(e.jobs.length, 6);
    assert.deepEqual(r.rows('playtest'), e.playtests);
    assert.deepEqual(r.rows('godot-playtest-input'), e.inputs);
    assert.equal(e.requests.length, 1);
    assert.equal(sha(e.requests[0].body), e.requests[0].sha256);
    assert.equal(JSON.parse(e.requests[0].body).state.game_state.presses, 0);
    const snapshots = [e.original, e.changed, e.raced];
    for (const s of snapshots) assert.equal(digest(s.files), s.sha256);
    assert.notEqual(e.original.sha256, e.changed.sha256); assert.notEqual(e.changed.sha256, e.raced.sha256);
    for (const f of e.sources) {
      assert.equal(sha(f.text), f.sha256);
      assert.equal((await original(join(e.project.root, f.path))).toString(), f.text);
    }
    const summaries = [];
    for (const j of e.jobs) summaries.push(await nativeJob(e, r, j));
    assert.equal(e.cases.length, 7);
    assert.equal(e.cases[0].job.id, e.cases[1].job.id);
    for (const c of e.cases) {
      if (c.job) {
        assert.deepEqual(publicJob(r.get('engine-job', c.job.id)), c.job);
        assert.equal(digest(engineInput(c.args)), r.get('engine-job', c.job.id).inputHash);
      } else {
        const { ownerId, ...publicPlaytest } = r.get('playtest', c.playtest.id);
        assert.equal(ownerId, e.ownerId);
        assert.deepEqual(publicPlaytest, c.playtest);
        const play = c.playtest, engine = r.get('engine-job', play.engineJobId);
        assert.equal(play.expectedSourceSha256, c.args.expectedSourceSha256);
        assert.equal(engine.expectedSourceSha256, play.expectedSourceSha256);
        assert.equal(play.sourceSha256, engine.snapshot.sha256);
        assert.equal(play.inputActions, play.status === 'passed' ? 1 : 0);
        assert.equal(play.steps, play.status === 'passed' ? 1 : 0);
      }
    }
    return { evidence: resolve(path), jobs: summaries, plays: e.playtests.length, decisions: 1 };
  } finally { db.exec('ROLLBACK'); db.close(); }
}
const wire = (v: any) => JSON.stringify([v.messages, v.tools, v.tool_choice,
  v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls]);
async function main(path: string) {
  const e = await fixture(path, 'godot-source-pin-main-fixture-v1');
  assert.equal(e.passed, true); assert.deepEqual(e.errors, []); assert.equal(e.runtime.mode, 'working-tree');
  e.agentDirectory = 'agent';
  for (const f of e.runtime.sources) assert.equal(sha(await original(f.path)), f.sha256);
  const db = new DatabaseSync(join(e.root, 'agent/local.sqlite'), { readOnly: true });
  const cloud = new DatabaseSync(join(e.root, 'api/server.sqlite'), { readOnly: true });
  db.exec('BEGIN'); cloud.exec('BEGIN');
  const r = records(db, e.ownerId), c = records(cloud, e.ownerId);
  try {
    assert.deepEqual(r.get('run', e.final.id), e.final); assert.equal(e.final.status, 'completed');
    assert.deepEqual(r.rows('engine-job'), e.jobs); assert.equal(e.jobs.length, 3);
    assert.deepEqual(r.rows('playtest'), e.playtests); assert.equal(e.playtests.length, 2);
    assert.deepEqual(r.rows('tool-detail'), e.tools); assert.equal(e.tools.length, 6);
    assert.deepEqual(r.rows('agent-goal'), []); assert.deepEqual(r.rows('subagent-task'), []);
    assert.deepEqual(c.rows('generation'), []); assert.deepEqual(c.rows('perception-job'), []);
    for (const [path, text] of Object.entries(e.files))
      assert.equal((await original(join(e.project.root, path))).toString(), text);
    const events = r.rows('trace-event'), heads = r.rows('trace-head');
    const payload = (event: any) => {
      const p = r.get('trace-payload', event.payloadRef);
      assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
      return JSON.parse(p.text);
    };
    let count = 0;
    const archives: { detail: any; value: any }[] = [];
    for (const head of heads) {
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(digest(body), hash); previous = hash; count++;
        if (event.payloadRef) payload(event);
        if (event.kind === 'tool.finished') {
          const detail = r.get('tool-detail', event.toolDetailRef), p = r.get('tool-payload', detail.id);
          assert.equal(detail.sha256, sha(p.text));
          assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
          const value = JSON.parse(p.text);
          assert.equal(value.isError, detail.name === 'run_godot_playtest' &&
            value.arguments.expectedSourceSha256 === e.oldSha256);
          const attempt = events.find(v => v.kind === 'model.attempt.finished' && v.payloadRef &&
            payload(v).content?.some((t: any) => t.type === 'toolCall' && t.id === detail.toolCallId));
          assert(attempt);
          const call = payload(attempt).content.find((t: any) => t.type === 'toolCall' && t.id === detail.toolCallId);
          assert.equal(call.name, detail.name); assert.deepEqual(call.arguments, value.arguments);
          archives.push({ detail, value });
        }
      }
      assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
    }
    assert.equal(count, events.length); assert.equal(archives.length, 6);
    const requestEvents = events.filter(v => v.kind === 'model.request');
    assert.equal(requestEvents.length, 7); assert.equal(e.gatewayRequests.length, 7); assert.equal(e.requests.length, 7);
    const gateways = new Set<any>(e.gatewayRequests), upstreams = new Set<any>(e.requests);
    const actualWires = [];
    for (const event of requestEvents) {
      const boundary = events.filter(v => v.kind === 'model.http_request' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(boundary.length, 1);
      const sent = payload(boundary[0]), declared = payload(event);
      const gateway = [...gateways].find(g => g.sha256 === sent.requestBody.sha256);
      assert(gateway); gateways.delete(gateway);
      assert.equal(sha(gateway.body), gateway.sha256); assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
      assert.equal(sent.requestBody.bytes, gateway.bytes);
      const received = JSON.parse(gateway.body);
      const upstream = [...upstreams].find(u => wire(JSON.parse(u.body)) === wire(received));
      assert(upstream); upstreams.delete(upstream);
      assert.equal(sha(upstream.body), upstream.sha256); assert.equal(wire(received), wire(declared));
      const reply = upstream.reply;
      assert(reply); assert.equal(sha(reply.body), reply.sha256); assert.equal(Buffer.byteLength(reply.body), reply.bytes);
      const chunks = reply.body.split('\n').filter((line: string) => line.startsWith('data: {'))
        .map((line: string) => JSON.parse(line.slice(6)));
      const delta = chunks[0].choices[0].delta, stop = chunks.at(-1).choices[0].finish_reason;
      const attempt = events.find(v => v.kind === 'model.attempt.finished' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert(attempt);
      const parsed = payload(attempt);
      if (delta.tool_calls) {
        assert.equal(stop, 'tool_calls');
        assert.deepEqual(parsed.content, delta.tool_calls.map((t: any) => ({
          type: 'toolCall', id: t.id, name: t.function.name, arguments: JSON.parse(t.function.arguments),
        })));
      } else {
        assert.equal(stop, 'stop');
        assert(parsed.content.some((v: any) => v.type === 'text' && v.text === delta.content));
      }
      actualWires.push(received);
    }
    assert.equal(gateways.size, 0); assert.equal(upstreams.size, 0);
    const toolText = (body: any) => body.messages.filter((m: any) => m.role === 'tool')
      .map((m: any) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
    assert(toolText(actualWires[1]).includes(e.sourceSha256));
    assert.match(toolText(actualWires[3]), /实际快照不符/);
    assert(toolText(actualWires[4]).includes(e.failedPlaytestId));
    assert.match(toolText(actualWires[6]), /"presses"\s*:\s*1/u);
    for (const name of ['run_godot', 'run_godot_playtest'])
      assert(actualWires.some(w => w.tools.find((t: any) => t.function.name === name)
        ?.function.parameters.properties.expectedSourceSha256?.pattern === '^[a-f0-9]{64}$'));
    const summaries = [];
    for (const j of e.jobs) summaries.push(await nativeJob(e, r, j));
    for (const play of e.playtests) {
      const engine = r.get('engine-job', play.engineJobId);
      assert.equal(play.sourceSha256, engine.snapshot.sha256);
      assert.equal(play.expectedSourceSha256, engine.expectedSourceSha256);
      assert.equal(play.inputActions, engine.status === 'completed' ? 1 : 0);
      assert.equal(play.steps, engine.status === 'completed' ? 1 : 0);
    }
    for (const a of archives.filter(a => ['run_godot', 'run_godot_playtest'].includes(a.detail.name))) {
      const call = a.value.arguments;
      const engine = a.detail.name === 'run_godot'
        ? e.jobs.find((j: any) => j.requestId === `${a.detail.runId}:${a.detail.toolCallId}`)
        : e.jobs.find((j: any) => j.id === e.playtests.find((p: any) =>
          p.requestId === `${a.detail.runId}:${a.detail.toolCallId}`).engineJobId);
      assert(engine); assert.equal(engine.expectedSourceSha256, call.expectedSourceSha256);
    }
    assert.equal(e.decisions.length, 1);
    const decision = e.decisions[0];
    assert.equal(sha(decision.body), decision.sha256);
    assert.equal(sha(decision.reply.body), decision.reply.sha256);
    assert.equal(Buffer.byteLength(decision.reply.body), decision.reply.bytes);
    const decisionEvents = events.filter(v => v.kind === 'model.decision.request');
    assert.equal(decisionEvents.length, 1);
    assert.deepEqual(JSON.parse(decision.body).state, payload(decisionEvents[0]).request.state);
    const responseEvent = events.find(v => v.kind === 'model.decision.response' && v.spanId === decisionEvents[0].spanId);
    assert(responseEvent);
    assert.deepEqual(JSON.parse(decision.reply.body).answers, payload(responseEvent).response.answers);
    return { evidence: resolve(path), traceEvents: count, toolArchives: archives.length,
      mainRequests: 7, gatewayRequests: 7, nativeDecisionRequests: 1, jobs: summaries,
      plays: e.playtests.map((p: any) => ({ id: p.id, status: p.status, sourceSha256: p.sourceSha256,
        expectedSourceSha256: p.expectedSourceSha256, inputActions: p.inputActions })) };
  } finally {
    db.exec('ROLLBACK'); cloud.exec('ROLLBACK'); db.close(); cloud.close();
  }
}
async function control(path: string) {
  const e = await fixture(path, 'godot-source-pin-direct-fixture-v1');
  assert.equal(e.verified, undefined);
  const db = new DatabaseSync(join(e.root, 'local.sqlite'), { readOnly: true });
  try {
    const r = records(db, e.ownerId);
    assert.deepEqual(r.rows('engine-job'), []); assert.deepEqual(r.rows('playtest'), []);
    assert.deepEqual(r.rows('godot-playtest-input'), []); assert.deepEqual(e.cases, []);
    return { evidence: resolve(path), nativeJobs: 0, plays: 0,
      interpretation: 'Retained control has no engine or input dispatch; the original unrecognized-keys tool-run failure is separate evidence.' };
  } finally { db.close(); }
}
const result = {
  protocol: 'godot-source-pinned-execution-audit-v1', verified: true, at: new Date().toISOString(),
  readOnlyDatabases: true, paidCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  control: await control(values.control), direct: await direct(values.direct), main: await main(values.main),
  auditorSha256: sha(await original(import.meta.filename)), artifacts,
};
for (const f of artifacts) assert.equal(sha(await readFile(f.path)), f.sha256, `Changed during audit: ${f.path}`);
await writeFile(resolve(values.output), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ output: resolve(values.output), verified: true, directJobs: result.direct.jobs.length,
  mainEvents: result.main.traceEvents, mainArchives: result.main.toolArchives, paidCalls: 0 }));
