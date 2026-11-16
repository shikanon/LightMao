import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent original-byte audit: no Store, selector, engine, worker or model.
const { values } = parseArgs({ options: {
  main: { type: 'string', multiple: true }, control: { type: 'string' }, output: { type: 'string' },
} });
assert.equal(values.main?.length, 3); assert(values.control && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const artifacts: { path: string; sha256: string; bytes: number }[] = [];
async function original(path: string) {
  path = resolve(path); const raw = await readFile(path);
  artifacts.push({ path, sha256: sha(raw), bytes: raw.length }); return raw;
}
function records(db: DatabaseSync, owner: string) {
  return {
    get(kind: string, id: string, optional = false): any {
      const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
        .get(kind, id, owner) as { data: string } | undefined;
      if (!optional) assert(row, `${kind}:${id}`);
      return row ? JSON.parse(row.data) : undefined;
    },
    rows(kind: string): any[] {
      return (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
        .all(kind, owner) as { data: string }[]).map(v => JSON.parse(v.data));
    },
  };
}
const wire = (v: any) => JSON.stringify([v.messages, v.tools, v.tool_choice,
  v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls]);
const toolText = (v: any) => v.messages.filter((m: any) => m.role === 'tool')
  .map((m: any) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
const systemText = (v: any) => v.messages.filter((m: any) => m.role === 'system').map((m: any) => m.content).join('\n');

async function audit(path: string, control = false) {
  const e = JSON.parse((await original(path)).toString());
  assert.equal(e.protocol, 'godot-first-playtest-main-fixture-v1');
  assert.equal(e.paidCalls, 0); assert.equal(e.grantsAcceptance, false); assert.equal(e.fullGoalComplete, false);
  if (control) assert.equal(e.passed, false);
  else {
    assert.equal(e.passed, true); assert.deepEqual(e.errors, []);
    assert.equal(e.runtime.mode, 'working-tree');
    for (const f of e.runtime.sources) assert.equal(sha(await original(f.path)), f.sha256);
  }
  const database = join(e.root, 'agent/local.sqlite'), cloudDatabase = join(e.root, 'api/server.sqlite');
  await original(database); await original(cloudDatabase);
  const db = new DatabaseSync(database, { readOnly: true });
  const cloud = new DatabaseSync(cloudDatabase, { readOnly: true });
  db.exec('BEGIN'); cloud.exec('BEGIN');
  const r = records(db, e.ownerId), c = records(cloud, e.ownerId);
  try {
    const run = r.get('run', e.final.id), goal = r.get('agent-goal', e.goalId);
    assert.equal(run.goalId, e.goalId); assert.equal(run.workMode, 'goal');
    assert.equal(run.sessionId, e.sessionId); assert.equal(run.projectId, e.project.id);
    assert.equal(goal.evidencePolicy, 'playtest'); assert.equal(goal.supervision.enabled, true);
    assert.equal(goal.contractHash, e.contractHash); assert.notEqual(goal.status, 'completed');
    if (!control) {
      assert.deepEqual(run, e.final); assert.equal(run.status, 'completed');
      assert.deepEqual(goal, e.goal); assert.deepEqual(r.rows('engine-job'), e.jobs);
      assert.deepEqual(r.rows('playtest'), e.playtests); assert.deepEqual(r.rows('tool-detail'), e.tools);
    }
    assert.deepEqual(r.rows('subagent-task'), []);
    const reviews = r.rows('goal-review-intent');
    if (control || e.outcome === 'source-drift') assert.deepEqual(reviews, []);
    else {
      assert.equal(reviews.length, 1); assert.deepEqual(reviews[0], e.reviewIntent);
      const { sha256, ...body } = reviews[0];
      assert.equal(digest(body), sha256); assert.equal(reviews[0].goalId, e.goalId);
      assert.equal(reviews[0].contractHash, e.contractHash);
      assert.equal(reviews[0].sourceRunId, run.id);
      const resumed = r.get('run', e.resumed.id);
      assert.deepEqual(resumed, e.resumed); assert.equal(resumed.status, 'completed');
      assert.equal(resumed.goalId, e.goalId); assert.equal(resumed.workMode, 'goal');
    }
    assert.deepEqual(c.rows('generation'), []); assert.deepEqual(c.rows('perception-job'), []);
    for (const [file, text] of Object.entries(e.files))
      assert.equal((await original(join(e.project.root, file))).toString(), text);

    const events = r.rows('trace-event'), heads = r.rows('trace-head');
    const payload = (event: any) => {
      const p = r.get('trace-payload', event.payloadRef);
      assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
      return JSON.parse(p.text);
    };
    let verifiedEvents = 0;
    for (const head of heads) {
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(digest(body), hash); previous = hash; verifiedEvents++;
        if (event.payloadRef) payload(event);
      }
      assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
    }
    assert.equal(verifiedEvents, events.length);
    const checkpoints = r.rows('goal-checkpoint');
    for (const cp of checkpoints) {
      const { sha256, ...body } = cp;
      assert.equal(digest(body), sha256); assert.equal(cp.goalId, e.goalId);
      assert.equal(cp.contractHash, e.contractHash); assert.equal(cp.projectId, e.project.id);
      assert.equal(cp.sessionId, e.sessionId);
      assert([e.final.id, e.resumed?.id].includes(cp.runId));
      const traces = events.filter(v => v.kind === 'goal.checkpoint' && payload(v).checkpointId === cp.id);
      assert.equal(traces.length, 1);
      assert.deepEqual(payload(traces[0]).input, cp.input);
    }
    const cp = r.get('goal-checkpoint', e.runCheckpoint.id);
    assert.deepEqual(cp, e.runCheckpoint);
    assert.equal(cp.input.operation.name, 'run_godot'); assert.equal(cp.input.operation.succeeded, true);
    assert.equal(cp.input.execution.kind, 'engine-job'); assert.equal(cp.input.execution.outcome, 'passed');
    assert.equal(cp.runtime.noProgressCheckpoints, 0);
    assert.equal(cp.input.sourceVersion, e.sourceSha256);
    const engine = r.get('engine-job', cp.input.execution.ref);
    assert.equal(engine.action, 'run'); assert.equal(engine.status, 'completed');
    assert.equal(engine.verification, 'process_only'); assert.equal(engine.snapshot.sha256, e.sourceSha256);
    assert(Date.parse(engine.endedAt) <= Date.parse(cp.at));
    assert(cp.input.verifiedEvidence.some((v: any) => v.kind === 'engine-job' &&
      v.ref === engine.id && v.sha256 === e.sourceSha256 &&
      v.environmentVersion === cp.runtime.environmentVersion));

    const archives = r.rows('tool-detail').map(detail => {
      const p = r.get('tool-payload', detail.id);
      assert.equal(detail.sha256, sha(p.text));
      assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
      const finished = events.filter(v => v.kind === 'tool.finished' && v.toolDetailRef === detail.id);
      assert.equal(finished.length, 1);
      return { detail, value: JSON.parse(p.text) };
    });
    const runArchive = archives.find(a => a.detail.name === 'run_godot');
    assert(runArchive);
    assert.equal(engine.requestId, `${runArchive.detail.runId}:${runArchive.detail.toolCallId}`);
    assert.equal(digest(runArchive.value.arguments), cp.input.operation.argsSha256);
    assert.equal(digest(runArchive.value.result), cp.input.operation.resultSha256);
    assert.equal(runArchive.value.arguments.expectedSourceSha256, engine.snapshot.sha256);
    const inspected = archives.find(a => a.detail.name === 'inspect_godot_integration');
    assert(inspected);
    assert.equal(JSON.parse(inspected.value.result.content[0].text).sourceSnapshotSha256, e.sourceSha256);
    const mainRequests = events.filter(v => v.kind === 'model.request');
    const actualWires: any[] = [], gateways = new Set<any>(e.gatewayRequests), upstreams = new Set<any>(e.requests);
    for (const event of mainRequests) {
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
      assert.equal(sha(upstream.body), upstream.sha256);
      assert.equal(Buffer.byteLength(upstream.body), upstream.bytes);
      assert.equal(wire(declared), wire(received));
      // The control's last request was rejected by the fixture for lack of
      // focus; its HTTP500 and absence of a successful reply remain failures.
      if (upstream.reply) {
        assert.equal(sha(upstream.reply.body), upstream.reply.sha256);
        assert.equal(Buffer.byteLength(upstream.reply.body), upstream.reply.bytes);
        const chunks = upstream.reply.body.split('\n').filter((line: string) => line.startsWith('data: {'))
          .map((line: string) => JSON.parse(line.slice(6)));
        const delta = chunks[0].choices[0].delta;
        const attempt = events.find(v => v.kind === 'model.attempt.finished' &&
          v.traceId === event.traceId && v.spanId === event.spanId);
        assert(attempt);
        const parsed = payload(attempt);
        if (delta.tool_calls) {
          assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls');
          const calls = delta.tool_calls.map((t: any) => ({
            type: 'toolCall', id: t.id, name: t.function.name, arguments: JSON.parse(t.function.arguments),
          }));
          assert.deepEqual(parsed.content, calls);
          for (const call of calls) {
            const archived = archives.find(a => a.detail.toolCallId === call.id);
            assert(archived); assert.equal(archived.detail.name, call.name);
            assert.deepEqual(archived.value.arguments, call.arguments);
          }
        } else assert(parsed.content.some((v: any) => v.type === 'text' && v.text === delta.content));
      } else assert(control);
      actualWires.push(received);
    }
    assert.equal(gateways.size, 0); assert.equal(upstreams.size, 0);
    assert.equal(actualWires.length, e.requests.length);

    const jobs = r.rows('engine-job'), plays = r.rows('playtest');
    for (const job of jobs) {
      assert.equal(job.runId, run.id); assert.equal(job.projectId, e.project.id);
      assert.equal(job.status, 'completed'); assert.equal(job.stage, 'finished');
      const input = r.get('engine-input', job.id);
      assert.equal(digest(input.files), input.sha256);
      assert.equal(input.totalBytes, input.files.reduce((n: number, f: any) => n + f.bytes, 0));
      assert.equal(job.snapshot.sha256, input.sha256);
      assert.equal(input.sha256, e.sourceSha256);
      assert.equal(job.expectedSourceSha256, e.sourceSha256);
      assert.equal(job.snapshot.fileCount, input.files.length);
      const request = r.get('engine-request', sha(`${job.projectId}\0${job.runId}\0${job.requestId}`));
      assert.equal(request.jobId, job.id); assert.equal(request.inputHash, job.inputHash);
      assert.equal(digest({
        action: job.action, frames: job.frames, timeoutSeconds: job.timeoutSeconds, requestId: job.requestId,
        expectedSourceSha256: job.expectedSourceSha256, visible: job.visible,
      }), job.inputHash);
      for (const f of input.files) {
        const raw = await original(join(e.project.root, f.path));
        assert.equal(sha(raw), f.sha256); assert.equal(raw.length, f.bytes);
      }
      assert.deepEqual(job.phases.map((p: any) => [p.name, p.code, p.errorCount]),
        [['import', 0, 0], [job.action, 0, 0]]);
      const log = r.get('engine-log', job.id).text;
      assert(!/^(?:SCRIPT ERROR:|ERROR:)/mu.test(log.replace(
        /^ERROR: Condition "ret != noErr" is true\. Returning: ""\n\s*at: get_system_ca_certificates \(platform\/macos\/os_macos\.mm:\d+\)\n?/gmu, '')));
    }
    const selections = events.filter(v => v.kind === 'goal.execution_focus.selected');
    if (control) {
      assert.equal(jobs.length, 1); assert.deepEqual(plays, []); assert.deepEqual(selections, []);
      assert.deepEqual(r.rows('goal-execution-focus'), []);
      assert(e.errors.some((v: string) => v.includes('missing supervised first-native-playtest focus')));
      assert.equal(e.requests.at(-1).reply, undefined);
      assert(e.requests.length === 3); assert(actualWires.at(-1).tools.length > 1);
      return { evidence: resolve(path), control: true, traceEvents: events.length,
        toolArchives: archives.length, mainRequests: mainRequests.length,
        successfulRun: engine.id, selectedFocus: 0, plays: 0 };
    }
    assert.equal(selections.length, 1);
    const focus = payload(selections[0]), first = focus.firstGodotPlaytest;
    assert(first); assert.equal(first.goalId, e.goalId); assert.equal(first.contractHash, e.contractHash);
    assert.equal(first.runId, run.id); assert.equal(first.engineJobId, engine.id);
    assert.equal(first.checkpointId, cp.id); assert.equal(first.expectedSourceSha256, e.sourceSha256);
    assert.equal(focus.grantsAcceptance, false); assert.equal(focus.executesTool, false);
    const key = digest([digest(['LIGHTMAO_GOAL_EXECUTION_FOCUS_V1', e.goalId, e.contractHash,
      e.sourceSha256, cp.runtime.environmentVersion]), 'first-godot-playtest-v1']);
    assert.equal(focus.key, key);
    const claim = r.get('goal-execution-focus', key);
    assert.deepEqual(claim.firstGodotPlaytest, first); assert.equal(claim.dispatched, true);
    assert.equal(claim.runId, run.id); assert.equal(claim.planRevision, focus.planRevision);
    const planArchive = archives.find(a => a.detail.name === 'update_plan');
    assert(planArchive); assert.equal(planArchive.detail.isError, false);
    assert.equal(planArchive.value.arguments.steps[0].text, '运行一次 Godot 原生试玩');
    assert.equal(planArchive.value.arguments.steps[0].status, 'in_progress');
    const plan = JSON.parse(planArchive.value.result.content[0].text);
    assert.equal(plan.revision, focus.planRevision); assert.equal(plan.goalId, e.goalId);
    assert.equal(plan.contractHash, e.contractHash);
    const focused = actualWires.filter(w => systemText(w).includes('"firstGodotPlaytest":'));
    assert.equal(focused.length, 1);
    const w = focused[0], properties = w.tools[0].function.parameters.properties;
    assert.deepEqual(w.tools.map((t: any) => t.function.name), ['run_godot_playtest']);
    assert.deepEqual(w.tool_choice, { type: 'function', function: { name: 'run_godot_playtest' } });
    assert.deepEqual(properties.expectedSourceSha256.enum, [e.sourceSha256]);
    assert.deepEqual(w.tools[0].function.parameters.required, ['expectedSourceSha256', 'goal', 'assertions']);
    assert(!Object.hasOwn(properties, 'actionRules')); assert(!Object.hasOwn(properties, 'entry'));
    assert(systemText(w).includes(JSON.stringify(first)));
    const archive = archives.find(a => a.detail.name === 'run_godot_playtest');
    assert(archive); assert.equal(archive.value.arguments.expectedSourceSha256, e.sourceSha256);
    assert.equal(archive.value.arguments.assertions[0].value, e.outcome === 'failed-assertion' ? 2 : 1);
    const decisionEvents = events.filter(v => v.kind === 'model.decision.request');
    if (e.outcome === 'source-drift') {
      assert.equal(jobs.length, 1); assert.equal(plays.length, 0);
      assert.equal(decisionEvents.length, 0); assert.equal(e.decisions.length, 0);
      assert.equal(archive.detail.isError, true); assert.match(archive.detail.summary, /已变化|SOURCE_CHANGED/);
      assert.equal(goal.runtime.action, 'rebase');
      assert(events.some(v => v.kind === 'environment.checkpoint' && payload(v).drift === true));
      assert.equal((await original(join(e.project.root, 'external.txt'))).toString(),
        'external source changed after declaration');
    } else {
      assert.equal(jobs.length, 2); assert.equal(plays.length, 1);
      const play = plays[0], native = r.get('engine-job', play.engineJobId);
      assert.equal(native.action, 'playtest'); assert.equal(play.sourceSha256, native.snapshot.sha256);
      assert.equal(native.requestId, 'playtest:' + play.id);
      assert.equal(play.requestId, `${archive.detail.runId}:${archive.detail.toolCallId}`);
      assert.equal(play.expectedSourceSha256, native.expectedSourceSha256);
      assert.equal(play.inputActions, 1); assert.equal(play.steps, 1);
      assert.equal(play.status, e.outcome === 'passed' ? 'passed' : 'failed');
      assert.equal(play.assertions[0].observed, 1);
      assert.equal(play.assertions[0].passed, e.outcome === 'passed');
      assert.equal(archive.detail.isError, e.outcome === 'failed-assertion');
      assert.equal(plays[0].rendering, 'headless'); assert.equal(plays[0].audio, 'muted');
      const receipt = JSON.parse(archive.value.result.content[0].text);
      for (const field of ['id', 'status', 'sourceSha256', 'expectedSourceSha256',
        'inputActions', 'assertions', 'lastObservedState', 'stopEvidence'])
        assert.deepEqual(receipt[field], play[field]);
      const commands = r.rows('godot-playtest-input').filter(v => v.jobId === native.id);
      const observations = r.rows('godot-playtest-observation').filter(v => v.jobId === native.id);
      assert.equal(commands.length, 2); assert.equal(commands[0].actionId, 'start');
      assert.equal(commands[0].state, 'completed'); assert.equal(commands[1].quit, true);
      assert.equal(observations.length, 2);
      assert.equal(observations[0].actions[0].key, 'SPACE');
      assert.equal(observations[0].state.presses, 0); assert.equal(observations[0].state.driver_inputs, 0);
      assert.equal(observations[1].state.presses, 1); assert.equal(observations[1].state.driver_inputs, 1);
      const nativeArtifact = native.artifacts.find((a: any) => a.path === 'playtest-observations.json');
      assert(nativeArtifact);
      const raw = await original(join(e.root, 'agent/engine-jobs', sha(e.ownerId), native.id,
        'artifacts', nativeArtifact.sha256));
      assert.equal(sha(raw), nativeArtifact.sha256); assert.equal(raw.length, nativeArtifact.bytes);
      const originalObservations = JSON.parse(raw.toString());
      assert.equal(originalObservations.length, 2);
      for (const [i, o] of observations.entries()) assert.deepEqual(originalObservations[i].state, o.state);
      const match = play.stopEvidence.match;
      const matchedRaw = await original(join(e.root, 'agent/playtests', e.ownerId, play.id, match.evidenceRef));
      assert.equal(sha(matchedRaw), match.evidenceSha256); assert.equal(matchedRaw.length, match.evidenceBytes);
      const matched = JSON.parse(matchedRaw.toString());
      assert.equal(matched.playtestId, play.id); assert.equal(matched.runId, run.id);
      assert.equal(matched.sourceSha256, e.sourceSha256); assert.equal(matched.state.presses, 1);
      assert.equal(matched.provenance, 'game-declared-untrusted');
      const timeline = JSON.parse((await original(join(e.root, 'agent/playtests', e.ownerId, play.id, 'trace.json'))).toString());
      const beforeInput = timeline.find((v: any) => v.observation);
      const afterInput = timeline.find((v: any) => v.after);
      assert(beforeInput && afterInput);
      assert.deepEqual(beforeInput.observation.gameState, observations[0].state);
      assert.deepEqual(afterInput.after.gameState, observations[1].state);
      assert.equal(beforeInput.decision.operation, 'PRESS_KEY');
      assert.equal(beforeInput.decision.action.key, 'SPACE');
      assert.equal(beforeInput.requestId, play.requestIds[0]);
      assert.equal(decisionEvents.length, 1); assert.equal(e.decisions.length, 1);
      const decision = e.decisions[0]; assert.equal(sha(decision.body), decision.sha256);
      assert.equal(Buffer.byteLength(decision.body), decision.bytes);
      assert.equal(sha(decision.reply.body), decision.reply.sha256);
      assert.equal(Buffer.byteLength(decision.reply.body), decision.reply.bytes);
      assert.deepEqual(JSON.parse(decision.body).state, payload(decisionEvents[0]).request.state);
      const response = events.find(v => v.kind === 'model.decision.response' && v.spanId === decisionEvents[0].spanId);
      assert(response); assert.deepEqual(JSON.parse(decision.reply.body).answers, payload(response).response.answers);
      assert.equal(payload(response).response.answers.operation.choice, 'PRESS_KEY');
      const normal = actualWires.find(v => v !== w && !systemText(v).includes('"firstGodotPlaytest":') &&
        /"presses"\s*:\s*1/u.test(toolText(v)) && v.tools?.some((t: any) => t.function.name === 'read_playtest_log'));
      assert(normal, 'Normal tools and actual observation must return');
      assert.equal(e.afterReviewRequests, 2);
      const reread = archives.filter(a => a.detail.name === 'read_playtest_log');
      assert.equal(reread.length, 1); assert.equal(reread[0].detail.runId, e.resumed.id);
      assert.equal(reread[0].detail.isError, false); assert.equal(reread[0].value.arguments.jobId, play.id);
    }
    return { evidence: resolve(path), outcome: e.outcome, traceEvents: events.length,
      checkpoints: checkpoints.length, toolArchives: archives.length, mainRequests: mainRequests.length,
      gatewayRequests: e.gatewayRequests.length, nativeDecisionRequests: e.decisions.length,
      selectedFocus: key, sourceSha256: e.sourceSha256, plays: plays.map(p => ({
        id: p.id, status: p.status, inputActions: p.inputActions, rendering: p.rendering, audio: p.audio,
      })) };
  } finally {
    db.exec('ROLLBACK'); cloud.exec('ROLLBACK'); db.close(); cloud.close();
  }
}
const cases = [];
for (const path of values.main!) cases.push(await audit(path));
assert.deepEqual(cases.map(v => v.outcome).sort(), ['failed-assertion', 'passed', 'source-drift']);
const control = await audit(values.control!, true);
for (const artifact of artifacts) {
  const after = await readFile(artifact.path);
  assert.equal(sha(after), artifact.sha256, `Source changed: ${artifact.path}`);
  assert.equal(after.length, artifact.bytes);
}
const report = {
  protocol: 'godot-first-playtest-native-audit-v1', verifiedAt: new Date().toISOString(),
  cases, control, artifacts, sourcesUnchanged: true, paidCalls: 0,
  grantsAcceptance: false, fullGoalComplete: false,
  limits: 'Unbilled loopback model protocol and actual headless native key input; no reference-game, pixels, continuous action or audio fidelity claim.',
};
await writeFile(resolve(values.output!), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ output: resolve(values.output!), traceEvents: cases.reduce((n, c) => n + c.traceEvents, 0),
  controls: 1, sources: artifacts.length, cases: cases.map(c => ({ outcome: c.outcome, plays: c.plays })) }));
