import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent original-byte audit. No production mapper, verifier, Store,
// engine launch, model request or evaluated-case mutation.
const { values } = parseArgs({ options: {
  main: { type: 'string', multiple: true }, output: { type: 'string' },
} });
assert.equal(values.main?.length, 2);
assert(values.output, 'Usage: --main SOURCE_PROOF --main BUILT_PROOF --output NEW_REPORT');
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const sources = new Map<string, { path: string; sha256: string; bytes: number }>();
async function original(path: string) {
  path = resolve(path);
  const bytes = await readFile(path), record = { path, sha256: sha(bytes), bytes: bytes.length };
  const previous = sources.get(path);
  if (previous) assert.deepEqual(record, previous, `Original changed: ${path}`);
  sources.set(path, record);
  return bytes;
}
function records(db: DatabaseSync, owner: string) {
  return {
    get(kind: string, id: string): any {
      const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
        .get(kind, id, owner) as { data: string } | undefined;
      assert(row, `${kind}:${id}`); return JSON.parse(row.data);
    },
    rows(kind: string): any[] {
      return (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
        .all(kind, owner) as { data: string }[]).map(row => JSON.parse(row.data));
    },
  };
}
const coreRequest = ({ requestId: _, expectedSourceSha256: __, maxDurationSeconds: ___, ...rest }: any) => rest;
const inputCommand = (c: any) => c.operation === 'WAIT'
  ? { operation: 'WAIT', waitFrames: c.waitFrames }
  : { operation: 'PRESS_KEY', actionId: c.actionId, key: c.key, frames: c.frames };
const stripOwner = ({ ownerId: _, ...job }: any) => job;
const definition = (s: any) => ({ id: s.id, action: s.action, target: s.target,
  dependsOn: s.dependsOn || [], expectedEvidence: s.expectedEvidence });
const wire = (v: any) => JSON.stringify([v.messages, v.tools, v.tool_choice,
  v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls]);
const template = (v: string) => v.replace(/\\(\\|t|n|r|`)/gu,
  (_, char: string) => ({ '\\': '\\', t: '\t', n: '\n', r: '\r', '`': '`' })[char]!);
const results: any[] = [];
try {
  const harnessSource = (await original('apps/agent/godot-playtest-harness.ts')).toString();
  const harness = template(harnessSource.match(/export const godotPlaytestHarness = `([\s\S]*?)`;/u)![1]
    .replace('${godotPlaytestMaxCommands}', '64').replace('${godotPlaytestWaitFrames}', '60'));
  for (const path of values.main!) {
    const proofBytes = await original(path), e = JSON.parse(proofBytes.toString());
    assert.equal(e.protocol, 'structured-native-replay-main-v1');
    assert(['source', 'dist'].includes(e.runtime));
    assert.equal(e.passed, true); assert.deepEqual(e.errors, []);
    assert.equal(e.fixtureAuthored, true); assert.equal(e.paidCalls, 0);
    assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.fullGoalComplete, false);
    assert.equal(e.count, 6); assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
    for (const pin of e.sourceAtEnd) assert.equal(sha(await original(pin.path)), pin.sha256, pin.path);
    const database = join(e.root, 'agent/local.sqlite');
    await original(database);
    const db = new DatabaseSync(database, { readOnly: true }); db.exec('BEGIN');
    try {
      const r = records(db, e.owner);
      for (const [kind, saved] of Object.entries(e.records)) assert.deepEqual(r.rows(kind), saved, kind);
      assert.deepEqual(r.rows('subagent-task'), []);
      const goals = r.rows('agent-goal'); assert.equal(goals.length, 1);
      const goal = goals[0]; assert.equal(goal.status, 'active');
      const runs = r.rows('run'); assert.equal(runs.length, 2);
      for (const run of runs) {
        assert.equal(run.goalId, goal.id); assert.equal(run.projectId, e.project.id);
        assert.equal(run.sessionId, e.session.id); assert.equal(run.workMode, 'goal');
        assert.equal(run.status, 'completed');
      }
      const cloudPath = join(e.root, 'api/server.sqlite'); await original(cloudPath);
      const cloud = new DatabaseSync(cloudPath, { readOnly: true });
      try {
        assert.deepEqual(records(cloud, e.owner).rows('perception-job'), []);
        assert.deepEqual(records(cloud, e.owner).rows('generation'), []);
      } finally { cloud.close(); }
      const plays = r.rows('playtest'); assert.equal(plays.length, 3);
      const replayed = plays.find(p => p.nativeReplay); assert(replayed);
      const baseline = r.get('playtest', replayed.nativeReplay.baselinePlaytestId);
      const ordinary = plays.find(p => p.id !== baseline.id && p.id !== replayed.id); assert(ordinary);
      assert.notEqual(baseline.sourceSha256, ordinary.sourceSha256);
      assert.equal(ordinary.sourceSha256, replayed.sourceSha256);
      assert.equal(replayed.nativeReplay.change, 'source-changed');
      assert.deepEqual(replayed.requestIds, []); assert.equal(e.decisions.length, 4);
      for (const decision of e.decisions) {
        assert.equal(sha(decision.body), decision.sha256);
        assert.equal(sha(decision.reply), decision.replySha256);
        const body = JSON.parse(decision.body), reply = JSON.parse(decision.reply);
        assert.equal(reply.model, 'unpaid-local-fixture');
        assert.equal(reply.answers.operation.choice, body.state.game_state.presses ? 'WAIT' : 'PRESS_KEY');
      }
      const events = r.rows('trace-event');
      const payload = (event: any) => {
        const saved = r.get('trace-payload', event.payloadRef);
        assert.equal(sha(saved.text), saved.sha256); assert.equal(event.payloadSha256, saved.sha256);
        return JSON.parse(saved.text);
      };
      let counted = 0;
      for (const head of r.rows('trace-head')) {
        const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
        let previous = '';
        for (const [index, event] of chain.entries()) {
          const { hash, ...unsigned } = event;
          assert.equal(event.sequence, index + 1); assert.equal(event.previousHash, previous);
          assert.equal(digest(unsigned), hash); previous = hash; counted++;
          if (event.payloadRef) payload(event);
        }
        assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
      }
      assert.equal(counted, events.length);
      const archives = r.rows('tool-detail').map(detail => {
        const saved = r.get('tool-payload', detail.id);
        assert.equal(sha(saved.text), detail.sha256);
        assert.equal(events.filter(v => v.kind === 'tool.finished' && v.toolDetailRef === detail.id).length, 1);
        assert.equal(detail.projectId, e.project.id); assert.equal(detail.sessionId, e.session.id);
        return { detail, value: JSON.parse(saved.text) };
      });
      assert.equal(archives.length, 5);
      const gateways = new Set<any>(e.gatewayWires), upstreams = new Set<any>(e.requests);
      const modelRequests = events.filter(v => v.kind === 'model.request'); assert.equal(modelRequests.length, 6);
      let forced = 0;
      for (const event of modelRequests) {
        const http = events.filter(v => v.kind === 'model.http_request' &&
          v.traceId === event.traceId && v.spanId === event.spanId);
        assert.equal(http.length, 1);
        const sent = payload(http[0]), gateway = [...gateways].find(g => g.sha256 === sent.requestBody.sha256);
        assert(gateway); gateways.delete(gateway);
        assert.equal(sha(gateway.body), gateway.sha256); assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
        const body = JSON.parse(gateway.body), upstream = [...upstreams].find(u => wire(JSON.parse(u.body)) === wire(body));
        assert(upstream); upstreams.delete(upstream);
        assert.equal(sha(upstream.body), upstream.sha256); assert.equal(wire(payload(event)), wire(body));
        assert.equal(sha(upstream.reply), upstream.replySha256);
        const frames = upstream.reply.split('\n').filter((line: string) => line.startsWith('data: {'))
          .map((line: string) => JSON.parse(line.slice(6)));
        const delta = frames[0].choices[0].delta;
        const parsed = events.find(v => v.kind === 'model.attempt.finished' &&
          v.traceId === event.traceId && v.spanId === event.spanId); assert(parsed);
        if (delta.tool_calls) {
          const calls = delta.tool_calls.map((t: any) => ({ type: 'toolCall', id: t.id,
            name: t.function.name, arguments: JSON.parse(t.function.arguments) }));
          assert.deepEqual(payload(parsed).content, calls);
          for (const call of calls) {
            const archive = archives.find(a => a.detail.toolCallId === call.id); assert(archive);
            assert.equal(archive.detail.name, call.name); assert.deepEqual(archive.value.arguments, call.arguments);
            if (call.name === 'run_godot_playtest') {
              forced++;
              assert.deepEqual(call.arguments, { replayOf: baseline.id,
                expectedSourceSha256: replayed.sourceSha256, expectedRecipeSha256: baseline.nativeInputRecipe.sha256 });
              assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'run_godot_playtest' } });
              assert.equal(body.tools.length, 1);
              const tool = body.tools[0].function; assert.equal(tool.name, 'run_godot_playtest');
              for (const [key, value] of Object.entries(call.arguments))
                assert.deepEqual(tool.parameters.properties[key].enum, [value]);
            }
          }
        } else assert(payload(parsed).content.some((c: any) => c.type === 'text' && c.text === delta.content));
      }
      assert.equal(gateways.size, 0); assert.equal(upstreams.size, 0); assert.equal(forced, 1);
      const preparations = events.filter(v => v.kind === 'goal.request.prepared').map(payload);
      const decisions = events.filter(v => v.kind === 'goal.action.arbitrated').map(payload);
      assert.equal(preparations.length, 6); assert.equal(decisions.length, 6);
      for (const preparation of preparations) {
        const { sha256, ...unsigned } = preparation; assert.equal(digest(unsigned), sha256);
        assert.equal(preparation.executesTool, false); assert.equal(preparation.grantsAcceptance, false);
        assert.equal(preparation.progressGranted, false);
        assert(preparation.records.some((row: any) => row.facts.operation === 'structured-native-replay'));
        for (const row of preparation.records.filter((v: any) => v.facts.operation &&
          v.facts.disposition !== 'selected')) assert(row.reasons.length);
      }
      for (const d of decisions) {
        const { sha256: snapshotSha, ...snapshot } = d.snapshot;
        assert.equal(digest(snapshot), snapshotSha);
        assert(preparations.some(p => p.sha256 === d.snapshot.preparation.sha256));
        const ordered = [...d.snapshot.candidates].sort((a, b) => b.priority - a.priority || a.key.localeCompare(b.key));
        const first = ordered.find(c => !c.reasons.length);
        const body = { protocol: 'lightmao-main-action-decision-v1', snapshot: d.snapshot,
          selected: first && { kind: first.kind, key: first.key },
          candidates: ordered.map(c => ({ ...c, status: c.reasons.length ? 'unavailable'
            : c === first ? 'selected' : 'deferred',
            reason: c.reasons.length ? c.reasons.join(',') : c === first ? 'highest-ready-priority'
              : `higher-priority:${first?.kind}:${first?.key}` })) };
        assert.equal(digest(body), d.sha256); assert.deepEqual(body.candidates, d.candidates);
        assert.deepEqual(body.selected, d.selected); assert.equal(d.progressGranted, false);
      }
      const selected = decisions.filter(d => d.selected.kind === 'execution'); assert.equal(selected.length, 1);
      assert.equal(selected[0].snapshot.planIntent.origin, 'structured');
      assert.equal(selected[0].snapshot.planIntent.action, 'playtest');
      const selectedKey = selected[0].selected.key;
      const nativeCandidates = preparations.flatMap(p => p.records.filter((v: any) =>
        v.facts.operation === 'structured-native-replay'));
      assert.equal(nativeCandidates.filter(c => c.facts.disposition === 'selected').length, 1);
      assert.equal(nativeCandidates.filter(c => c.facts.key === selectedKey &&
        c.reasons.includes('claim-already-recorded')).length, 2);
      const executed = events.filter(v => v.kind === 'goal.action.executed').map(payload);
      assert.equal(executed.length, 1); assert.equal(executed[0].decisionSha256, selected[0].sha256);
      assert.equal(executed[0].key, selectedKey); assert.equal(executed[0].executesTool, true);
      assert.equal(executed[0].toolCallId, 'native-plan-3'); assert.equal(executed[0].progressGranted, false);
      const read = archives.find(a => a.detail.toolCallId === 'native-plan-1')!;
      assert.equal(read.detail.name, 'read_playtest_log'); assert.equal(read.detail.isError, false);
      const readRecipe = JSON.parse(read.value.result.content[0].text);
      assert.equal(readRecipe.playtestId, baseline.id); assert.equal(readRecipe.recipeSha256, baseline.nativeInputRecipe.sha256);
      assert.deepEqual(e.initialPlan, e.rejectedPlan);
      const rejected = archives.find(a => a.detail.toolCallId === 'native-plan-4')!;
      assert.equal(rejected.detail.isError, true); assert.equal(rejected.value.result.details.failed, true);
      assert.equal(rejected.value.arguments.steps[0].expectedEvidence[0].ref, ordinary.id);
      assert.match(rejected.value.result.content[0].text, /结构化目标/u);
      const accepted = archives.find(a => a.detail.toolCallId === 'native-plan-5')!;
      assert.equal(accepted.detail.isError, false);
      assert.equal(accepted.value.arguments.steps[0].expectedEvidence[0].ref, replayed.id);
      assert.deepEqual(r.rows('agent-plan'), [e.finalPlan]);
      const phase = e.finalPlan.steps[0], completion = phase.completion;
      assert.equal(phase.status, 'completed');
      assert.equal(completion.definitionHash, digest(definition(phase)));
      assert.equal(completion.goalId, goal.id); assert.equal(completion.contractHash, goal.contractHash);
      assert.equal(completion.sourceVersion, replayed.sourceSha256);
      assert.equal(completion.environmentVersion, goal.runtime.environmentVersion);
      assert.deepEqual(phase.target, e.initialPlan.steps[0].target);
      assert.notEqual(phase.text, e.initialPlan.steps[0].text);
      assert.equal(completion.evidence.length, 1);
      const evidence = completion.evidence[0]; assert.equal(evidence.engine, 'godot');
      assert.equal(evidence.ref, replayed.id); assert.equal(evidence.sourceVersion, replayed.sourceSha256);
      assert.equal(evidence.environmentVersion, completion.environmentVersion);
      const recipes = new Map<string, any>();
      let commandCount = 0, observationCount = 0;
      for (const play of plays) {
        assert.equal(play.status, 'passed'); assert.equal(play.rendering, 'headless');
        assert.equal(play.projectId, e.project.id); assert.equal(play.sessionId, e.session.id);
        assert(runs.some(run => run.id === play.runId)); assert.equal(play.inputActions, 1);
        assert.equal(play.completionReason, 'stop-when'); assert.equal(play.stopEvidence.satisfied, true);
        assert(play.assertions.every((a: any) => a.passed && a.observed === 1));
        const job = r.get('engine-job', play.engineJobId);
        assert.equal(job.status, 'completed'); assert.equal(job.action, 'playtest');
        assert.equal(job.projectId, play.projectId); assert.equal(job.runId, play.runId);
        assert.equal(job.requestId, 'playtest:' + play.id);
        assert(job.phases.some((p: any) => p.name === 'playtest'));
        assert(job.phases.every((p: any) => p.code === 0 && !p.signal && !p.errorCount));
        const input = r.get('engine-input', job.id);
        assert.equal(digest(input.files), input.sha256); assert.equal(input.sha256, play.sourceSha256);
        assert.equal(input.sha256, job.snapshot.sha256);
        assert.equal(input.totalBytes, input.files.reduce((n: number, f: any) => n + f.bytes, 0));
        // Current project bytes are retained; the old fixture source exists
        // only as its pinned manifest and test literal, not a retained copy.
        if (play.sourceSha256 === replayed.sourceSha256) for (const file of input.files) {
          const bytes = await original(join(e.project.root, file.path));
          assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
        }
        const directory = join(e.root, 'agent/engine-jobs', sha(e.owner), job.id);
        const metadata = job.artifacts.find((a: any) => a.path === 'playtest-observations.json'); assert(metadata);
        const observedBytes = await original(join(directory, 'artifacts', metadata.sha256));
        assert.equal(sha(observedBytes), metadata.sha256); assert.equal(observedBytes.length, metadata.bytes);
        const raw = JSON.parse(observedBytes.toString());
        const observations = r.rows('godot-playtest-observation').filter(o => o.jobId === job.id);
        assert.deepEqual(raw.map((o: any) => ({ ...o, id: job.id + ':' + o.id, jobId: job.id })), observations);
        const commands = r.rows('godot-playtest-input').filter(c => c.jobId === job.id);
        assert.equal(commands.length, 3); assert.equal(observations.length, 3);
        commandCount += commands.length; observationCount += observations.length;
        let presses = 0, waits = 0;
        for (const [index, o] of observations.entries()) {
          const c = commands[index];
          assert.equal(o.id, job.id + ':' + index); assert.equal(c.observationId, o.id);
          assert.equal(c.jobId, job.id); assert.equal(c.id, job.id + ':' + o.id);
          assert.equal(o.state.driver_steps, index); assert.equal(o.state.driver_inputs, presses);
          assert.equal(o.state.driver_waits, waits); assert.equal(o.state.presses, presses);
          if (index === 2) { assert.equal(c.quit, true); assert.equal(c.state, 'submitted'); continue; }
          assert.equal(c.quit, false); assert.equal(c.state, 'completed');
          assert(Date.parse(c.observedAt) >= Date.parse(c.at));
          const next = observations[index + 1];
          if (index === 0) {
            const action = o.actions.find((a: any) => a.id === c.actionId); assert(action);
            assert.equal(action.id, 'start'); assert.equal(action.key, 'SPACE'); assert.equal(action.frames, 2);
            assert.equal(next.engineFrame - o.engineFrame, 3); presses++;
          } else {
            assert.equal(c.waitFrames, 60); assert.equal(o.waitFrames, 60);
            assert.equal(next.engineFrame - o.engineFrame, 60); waits++;
          }
        }
        const folder = join(e.root, 'agent/playtests', e.owner, play.id);
        const traceBytes = await original(join(folder, 'trace.json')), trace = JSON.parse(traceBytes.toString());
        const transitions = trace.filter((v: any) => v.after); assert.equal(transitions.length, 2);
        for (const [index, transition] of transitions.entries()) {
          const before = trace[trace.indexOf(transition) - 1];
          assert.deepEqual(transition.after.gameState, observations[index + 1].state);
          assert.deepEqual(before.observation.gameState, observations[index].state);
          if (play.nativeReplay) {
            assert.equal(before.nativeReplay.commandIndex, index);
            assert.equal(before.nativeReplay.recipeSha256, baseline.nativeInputRecipe.sha256);
          }
        }
        const stop = play.stopEvidence.match;
        const stopBytes = await original(join(folder, stop.evidenceRef));
        assert.equal(sha(stopBytes), stop.evidenceSha256); assert.equal(stopBytes.length, stop.evidenceBytes);
        const stopped = JSON.parse(stopBytes.toString());
        assert.equal(stopped.playtestId, play.id); assert.equal(stopped.sourceSha256, play.sourceSha256);
        assert.equal(stopped.observationId, observations[2].id); assert.deepEqual(stopped.state, observations[2].state);
        assert.equal(stopped.state.driver_waits, 1);
        const recipeBytes = await original(join(folder, 'native-recipe.json'));
        assert.equal(sha(recipeBytes), play.nativeInputRecipe.sha256); assert.equal(recipeBytes.length, play.nativeInputRecipe.bytes);
        const recipe = JSON.parse(recipeBytes.toString()), request = r.get('godot-playtest-request', play.id);
        assert.equal(recipe.version, 'godot-input-recipe-v1'); assert.equal(recipe.playtestId, play.id);
        assert.equal(recipe.projectId, play.projectId); assert.equal(recipe.sessionId, play.sessionId);
        assert.equal(recipe.runId, play.runId); assert.equal(recipe.engineJobId, job.id);
        assert.equal(recipe.sourceSha256, play.sourceSha256);
        assert.equal(recipe.commandsSha256, digest(commands)); assert.equal(recipe.observationsSha256, metadata.sha256);
        assert.equal(recipe.traceSha256, sha(traceBytes)); assert.deepEqual(recipe.request, request.request);
        assert.equal(recipe.requestSha256, digest(request.request)); assert.equal(request.sha256, play.nativeRequestSha256);
        const driver = r.get('engine-driver', job.id);
        assert.equal(driver.sha256, sha(harness)); assert.equal(recipe.driverSha256, driver.sha256);
        assert.equal(recipe.commands.length, 2);
        for (const [index, c] of recipe.commands.entries()) {
          assert.equal(c.beforeObservationId, observations[index].id);
          assert.equal(c.afterObservationId, observations[index + 1].id);
          assert.equal(c.beforeEngineFrame, observations[index].engineFrame);
          assert.equal(c.afterEngineFrame, observations[index + 1].engineFrame);
        }
        assert.deepEqual(recipe.commands.map(inputCommand), [
          { operation: 'PRESS_KEY', actionId: 'start', key: 'SPACE', frames: 2 },
          { operation: 'WAIT', waitFrames: 60 },
        ]);
        const saved = e.originals.find((v: any) => v.job.id === play.id); assert(saved);
        assert.deepEqual(saved.job, play); assert.deepEqual(saved.recipe.original, recipe);
        assert.equal(saved.recipe.recipeSha256, sha(recipeBytes)); recipes.set(play.id, saved.recipe);
      }
      const originalRecipe = recipes.get(baseline.id), actualRecipe = recipes.get(replayed.id);
      assert.deepEqual(coreRequest(originalRecipe.original.request), coreRequest(actualRecipe.original.request));
      assert.deepEqual(originalRecipe.original.commands.map(inputCommand), actualRecipe.original.commands.map(inputCommand));
      const receipt = evidence.replay;
      assert.deepEqual(receipt, {
        scope: 'same-native-input-commands', baselinePlaytestId: baseline.id,
        baselineSourceVersion: baseline.sourceSha256, recipeSha256: originalRecipe.recipeSha256,
        commandsSha256: digest(actualRecipe.original.commands.map(inputCommand)), confirmedCommands: 2,
        receiptSha256: digest({ before: digest([stripOwner(replayed), stripOwner(baseline)]),
          recipes: [originalRecipe, actualRecipe] }), mediaFidelityVerified: false,
      });
      assert.equal(replayed.nativeReplay.recipeSha256, originalRecipe.recipeSha256);
      assert.equal(replayed.nativeReplay.confirmedCommands, 2); assert.equal(replayed.nativeReplay.totalCommands, 2);
      assert.equal(replayed.nativeReplay.acceptance, false);
      assert.equal(e.directChecks.length, 2);
      for (const negative of e.directChecks) {
        assert.equal(negative.before, 2); assert.equal(negative.after, 2);
        assert.equal(negative.result.details.failed, true);
      }
      results.push({ runtime: e.runtime, proofPath: resolve(path), proofSha256: sha(proofBytes),
        requests: 6, traceEvents: events.length, preparationSnapshots: 6, decisionsReplayed: 6,
        toolArchives: 5, actualPlaytests: 3, originalCommands: commandCount, originalObservations: observationCount,
        confirmedReplayCommands: 2, nativeRecipeCount: 3, newReplayModelDecisions: 0,
        refusedOrdinarySubstitution: true, rejectedPlanUnchanged: true, receiptRecomputedFromOriginals: true,
        currentProjectBytesVerified: true, baselineSnapshotManifestVerified: true, oldProjectBytesRetained: false,
        currentSourcesVerified: true, mediaFidelityVerified: false, fullGoalComplete: false });
    } finally { db.exec('ROLLBACK'); db.close(); }
  }
  assert.deepEqual(results.map(v => v.runtime).sort(), ['dist', 'source']);
  for (const file of sources.values()) assert.equal(sha(await readFile(file.path)), file.sha256, file.path);
  const report = { protocol: 'structured-native-replay-original-audit-v1', passed: true,
    at: new Date().toISOString(), results, sources: [...sources.values()], fixtureAuthored: true,
    paidCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false };
  await writeFile(values.output!, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ passed: true, results, originalFiles: sources.size }));
} catch (error) {
  await writeFile(values.output! + '.failed.json', JSON.stringify({ passed: false, error: String(error),
    results, sources: [...sources.values()], fullGoalComplete: false }, null, 2) + '\n', { flag: 'wx' });
  throw error;
}
