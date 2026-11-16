import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent original bytes only: no Store, recipe builder, engine, worker,
// provider, network requests or production verification functions.
const { values } = parseArgs({ options: {
  main: { type: 'string', multiple: true }, direct: { type: 'string' },
  control: { type: 'string' }, output: { type: 'string' },
} });
assert.equal(values.main?.length, 2); assert(values.direct && values.control && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const sources: { path: string; sha256: string; bytes: number }[] = [];
async function original(path: string) {
  path = resolve(path); const bytes = await readFile(path);
  sources.push({ path, sha256: sha(bytes), bytes: bytes.length }); return bytes;
}
const harnessSource = (await original('apps/agent/godot-playtest-harness.ts')).toString();
const template = (v: string) => v.replace(/\\(\\|t|n|r|`)/gu,
  (_, char: string) => ({ '\\': '\\', t: '\t', n: '\n', r: '\r', '`': '`' })[char]!);
const harness = template(harnessSource.match(/export const godotPlaytestHarness = `([\s\S]*?)`;/u)![1]
  .replace('${godotPlaytestMaxCommands}', '64').replace('${godotPlaytestWaitFrames}', '60'));
const setup = (viewport: { width: number; height: number }) => template(
  harnessSource.match(/return `([\s\S]*?)`;/u)![1]
    .replaceAll('${viewport.width}', String(viewport.width)).replaceAll('${viewport.height}', String(viewport.height)));
function records(db: DatabaseSync, owner: string) {
  return {
    get(kind: string, id: string): any {
      const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
        .get(kind, id, owner) as { data: string } | undefined;
      assert(row, `${kind}:${id}`); return JSON.parse(row.data);
    },
    rows(kind: string): any[] {
      return (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
        .all(kind, owner) as { data: string }[]).map(r => JSON.parse(r.data));
    },
  };
}
function condition(c: any, state: any) {
  let actual: any = state;
  for (const key of c.field.split('.')) actual = actual && Object.hasOwn(actual, key) ? actual[key] : undefined;
  return c.op === 'eq' ? actual === c.value : c.op === 'ne' ? actual !== undefined && actual !== c.value :
    c.op === 'truthy' ? !!actual : c.op === 'gte' ? typeof actual === 'number' && actual >= c.value :
      c.op === 'lte' ? typeof actual === 'number' && actual <= c.value : false;
}
async function audit(path: string, kind: 'main' | 'direct' | 'control') {
  const e = JSON.parse((await original(path)).toString()), main = kind === 'main';
  assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false);
  assert.equal(e.protocol, main ? 'godot-input-replay-main-fixture-v1' : 'godot-input-replay-service-fixture-v1');
  assert.equal(e.passed, kind !== 'control');
  if (kind !== 'control') {
    assert.equal(e.runtime.mode, 'working-tree');
    for (const file of e.runtime.sources) assert.equal(sha(await original(file.path)), file.sha256);
  }
  const database = join(e.root, main ? 'agent/local.sqlite' : 'test.sqlite');
  await original(database);
  const db = new DatabaseSync(database, { readOnly: true }); db.exec('BEGIN');
  const r = records(db, e.owner);
  let cloudUsage: any[] = [];
  try {
    const plays = r.rows('playtest'), jobs = r.rows('engine-job');
    if (main) {
      assert.deepEqual(plays, e.plays); assert.equal(plays.length, 2);
      assert.deepEqual(e.errors, []); assert.deepEqual(r.rows('subagent-task'), []);
      const goal = r.get('agent-goal', e.goalId);
      assert.deepEqual(goal, e.goal); assert.notEqual(goal.status, 'completed');
      assert.equal(goal.supervision.enabled, true); assert.equal(goal.evidencePolicy, 'playtest');
      for (const run of [e.final, e.resumed, e.replayed]) {
        assert.deepEqual(r.get('run', run.id), run); assert.equal(run.status, 'completed');
        assert.equal(run.goalId, e.goalId); assert.equal(run.workMode, 'goal');
        assert.equal(run.sessionId, e.sessionId); assert.equal(run.projectId, e.project.id);
      }
      assert.equal(e.resumed.toolCount, 4);
      const reviews = r.rows('goal-review-intent'); assert.equal(reviews.length, 2);
      assert.deepEqual(reviews, [e.reviewIntent, e.intermediateReview]);
      for (const intent of reviews) {
        const { sha256, ...body } = intent; assert.equal(digest(body), sha256);
        assert.equal(intent.goalId, e.goalId); assert.equal(intent.contractHash, e.contractHash);
        assert.equal(r.get('goal-review-result', intent.id).result.action, 'continue');
      }
      const cloudPath = join(e.root, 'api/server.sqlite'); await original(cloudPath);
      const cloud = new DatabaseSync(cloudPath, { readOnly: true });
      const c = records(cloud, e.owner);
      cloudUsage = records(cloud, 'system').rows('usage');
      assert.deepEqual(c.rows('generation'), []); assert.deepEqual(c.rows('perception-job'), []); cloud.close();
    } else if (kind === 'control') {
      assert.equal(plays.length, 1); assert.equal(e.baseline.status, 'passed');
      assert(e.recipe.error); assert.equal(e.same, undefined);
    } else {
      assert.equal(plays.length, 10); assert.equal(e.cases.length, 15);
      const actual = (name: string) => {
        const found = e.cases.find((c: any) => c.name === name); assert(found);
        if (found.result.id) {
          const stored = plays.find(p => p.id === found.result.id); assert(stored);
          for (const key of ['status', 'sourceSha256', 'inputActions', 'nativeReplay', 'assertions', 'error'])
            assert.deepEqual(stored[key], found.result[key]);
        }
        return found.result;
      };
      assert.equal(actual('source-comment').status, 'passed');
      assert.equal(actual('source-comment').nativeReplay.change, 'source-changed');
      assert.equal(actual('source-drift').inputActions, 0);
      assert.equal(actual('source-drift').status, 'failed');
      for (const [name, confirmed] of [['first-key', 0], ['first-frames', 0], ['last-key', 4]] as const) {
        const result = actual(name); assert.equal(result.status, 'failed');
        assert.match(result.error, /物理键或持续帧/u); assert.equal(result.nativeReplay.confirmedCommands, confirmed);
      }
      const wrong = actual('assertion-regression');
      assert.equal(wrong.status, 'failed'); assert.equal(wrong.assertions[2].observed, 4);
      assert.equal(wrong.assertions[2].passed, false);
      const early = actual('early-stop');
      assert.equal(early.status, 'failed'); assert.match(early.error, /提前命中/u);
      assert(early.nativeReplay.confirmedCommands < 5);
      const exhausted = actual('sequence-exhausted');
      assert.equal(exhausted.status, 'failed'); assert.match(exhausted.error, /耗尽/u);
      assert.equal(exhausted.nativeReplay.confirmedCommands, 5); assert.equal(exhausted.assertions[1].observed, 1);
      for (const name of ['foreign-session', 'foreign-run', 'foreign-owner', 'intent-assertions',
        'intent-visible', 'intent-maxSteps', 'intent-actionRules']) {
        assert(actual(name).error); assert.equal(actual(name).id, undefined);
      }
      for (const tamper of e.tampering) {
        assert.equal(sha(await original(tamper.path)), tamper.originalSha256);
        assert.equal(sha(await original(tamper.retained)), tamper.changedSha256);
        assert.notEqual(tamper.originalSha256, tamper.changedSha256); assert(tamper.result.error);
      }
    }
    const payload = (event: any) => {
      const p = r.get('trace-payload', event.payloadRef);
      assert.equal(sha(p.text), p.sha256); assert.equal(event.payloadSha256, p.sha256); return JSON.parse(p.text);
    };
    const events = r.rows('trace-event');
    let eventCount = 0;
    for (const head of r.rows('trace-head')) {
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [index, event] of chain.entries()) {
        const { hash, ...body } = event;
        assert.equal(index + 1, event.sequence); assert.equal(previous, event.previousHash);
        assert.equal(hash, digest(body)); previous = hash; eventCount++;
        if (event.payloadRef) payload(event);
      }
      assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
    }
    assert.equal(eventCount, events.length);
    const checkpoints = r.rows('goal-checkpoint');
    for (const cp of checkpoints) {
      const { sha256, ...body } = cp; assert.equal(digest(body), sha256);
      assert.equal(cp.goalId, e.goalId); assert.equal(cp.contractHash, e.contractHash);
      const observed = events.filter(v => v.kind === 'goal.checkpoint' && payload(v).checkpointId === cp.id);
      assert.equal(observed.length, 1); assert.deepEqual(payload(observed[0]).input, cp.input);
    }
    const archives = r.rows('tool-detail').map(detail => {
      const p = r.get('tool-payload', detail.id);
      assert.equal(sha(p.text), detail.sha256);
      const finished = events.filter(v => v.kind === 'tool.finished' && v.toolDetailRef === detail.id);
      assert.equal(finished.length, 1);
      return { detail, value: JSON.parse(p.text) };
    });
    if (main) {
      const wire = (v: any) => JSON.stringify([v.messages, v.tools, v.tool_choice,
        v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls]);
      const gateways = new Set<any>(e.gatewayRequests), upstreams = new Set<any>(e.requests);
      for (const event of events.filter(v => v.kind === 'model.request')) {
        const http = events.filter(v => v.kind === 'model.http_request' &&
          v.traceId === event.traceId && v.spanId === event.spanId);
        assert.equal(http.length, 1);
        const sent = payload(http[0]), gateway = [...gateways].find(g => g.sha256 === sent.requestBody.sha256);
        assert(gateway); gateways.delete(gateway);
        assert.equal(sha(gateway.body), gateway.sha256); assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
        const body = JSON.parse(gateway.body), upstream = [...upstreams].find(u => wire(JSON.parse(u.body)) === wire(body));
        assert(upstream); upstreams.delete(upstream); assert.equal(sha(upstream.body), upstream.sha256);
        assert.equal(wire(payload(event)), wire(body));
        assert.equal(sha(upstream.reply.body), upstream.reply.sha256);
        const frames = upstream.reply.body.split('\n').filter((line: string) => line.startsWith('data: {'))
          .map((line: string) => JSON.parse(line.slice(6)));
        const delta = frames[0].choices[0].delta;
        const parsed = events.find(v => v.kind === 'model.attempt.finished' &&
          v.traceId === event.traceId && v.spanId === event.spanId);
        assert(parsed);
        if (delta.tool_calls) {
          const calls = delta.tool_calls.map((t: any) => ({ type: 'toolCall', id: t.id,
            name: t.function.name, arguments: JSON.parse(t.function.arguments) }));
          assert.deepEqual(payload(parsed).content, calls);
          for (const call of calls) {
            const a = archives.find(a => a.detail.toolCallId === call.id);
            assert(a); assert.equal(a.detail.name, call.name); assert.deepEqual(a.value.arguments, call.arguments);
            if (call.arguments.replayOf) {
              assert.equal(body.tool_choice?.function?.name, undefined);
              assert(body.tools.length > 1);
              assert(body.tools.some((t: any) => t.function.name === 'run_godot_playtest' &&
                Object.hasOwn(t.function.parameters.properties, 'replayOf')));
              assert(!body.messages.filter((m: any) => m.role === 'system')
                .some((m: any) => m.content.includes('"firstGodotPlaytest":')));
            }
          }
        } else assert(payload(parsed).content.some((c: any) => c.type === 'text' && c.text === delta.content));
      }
      assert.equal(gateways.size, 0); assert.equal(upstreams.size, 0);
      const edit = archives.find(a => a.detail.name === 'edit_file'); assert(edit && !edit.detail.isError);
      const plan = archives.find(a => a.detail.name === 'update_plan'); assert(plan && !plan.detail.isError);
      assert.equal(plan.value.arguments.contractHash, e.contractHash);
      assert.equal(plan.value.arguments.steps[0].text, '运行一次 Godot 原生试玩');
      assert.equal(plan.value.arguments.steps[0].status, 'in_progress');
      assert.equal(edit.value.arguments.expectedSha256, sha(e.files['main.gd']));
      assert.equal(e.files['main.gd'].replace(edit.value.arguments.oldText, edit.value.arguments.newText), e.changedSource);
      const read = archives.find(a => a.detail.name === 'read_playtest_log'); assert(read && !read.detail.isError);
      const recipe = JSON.parse(read.value.result.content[0].text); assert.equal(recipe.engine, 'Godot');
      assert.equal(recipe.playtestId, plays.find(p => !p.nativeReplay).id);
    }
    let commandsCount = 0, observationCount = 0, recipesCount = 0;
    for (const play of plays) {
      const job = jobs.find(j => j.id === play.engineJobId); assert(job);
      assert.equal(job.projectId, e.project.id); assert.equal(job.runId, play.runId);
      assert.equal(job.requestId, 'playtest:' + play.id); assert.equal(job.action, 'playtest');
      const input = r.get('engine-input', job.id);
      assert.equal(digest(input.files), input.sha256); assert.equal(input.sha256, job.snapshot.sha256);
      assert.equal(input.sha256, play.sourceSha256);
      assert.equal(input.totalBytes, input.files.reduce((n: number, f: any) => n + f.bytes, 0));
      const caseRow = !main && e.cases?.find((v: any) => v.result.id === play.id);
      const text = main ? (play.nativeReplay ? e.changedSource : e.files['main.gd']) : (caseRow?.text || e.files['main.gd']);
      for (const file of input.files) {
        const bytes = file.path === 'main.gd' ? Buffer.from(text) : await original(join(e.project.root, file.path));
        assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
      }
      const commands = r.rows('godot-playtest-input').filter(c => c.jobId === job.id);
      const observations = r.rows('godot-playtest-observation').filter(o => o.jobId === job.id);
      commandsCount += commands.length; observationCount += observations.length;
      if (job.phases.length === 0) {
        assert.equal(play.inputActions, 0); assert.equal(commands.length, 0); assert.equal(observations.length, 0);
        assert.notEqual(job.expectedSourceSha256, job.snapshot.sha256); continue;
      }
      let presses = 0, waits = 0;
      for (const [index, o] of observations.entries()) {
        assert.equal(o.id, job.id + ':' + index);
        assert.equal(o.state.driver_steps, index); assert.equal(o.state.driver_inputs, presses);
        assert.equal(o.state.driver_waits, waits);
        const command = commands.find(c => c.observationId === o.id);
        if (!command || command.quit) continue;
        const next = observations[index + 1]; assert(next && command.state === 'completed');
        const delta = next.engineFrame - o.engineFrame;
        if (command.waitFrames) {
          assert.equal(o.waitFrames, 60); assert.equal(delta, 60); waits++;
        } else {
          const action = o.actions.find((a: any) => a.id === command.actionId); assert(action);
          assert.equal(delta, action.frames + 1); presses++;
        }
      }
      assert.equal(play.inputActions, presses);
      if (play.nativeReplay) {
        assert.equal(play.nativeReplay.confirmedCommands, commands.filter(c => c.state === 'completed').length);
        assert.deepEqual(play.requestIds, []);
        const baseline = plays.find(p => p.id === play.nativeReplay.baselinePlaytestId); assert(baseline);
        assert.equal(play.nativeReplay.recipeSha256, baseline.nativeInputRecipe.sha256);
        assert.equal(play.nativeReplay.baselineSourceSha256, baseline.sourceSha256);
      }
      const metadata = job.artifacts.find((a: any) => a.path === 'playtest-observations.json');
      if (metadata) {
        const bytes = await original(join(e.root, main ? 'agent' : '', 'engine-jobs', sha(e.owner), job.id, 'artifacts', metadata.sha256));
        assert.equal(bytes.length, metadata.bytes); assert.equal(sha(bytes), metadata.sha256);
        assert.deepEqual(JSON.parse(bytes.toString()).map((o: any) => ({ ...o, id: job.id + ':' + o.id, jobId: job.id })), observations);
      }
      const tracePath = join(e.root, main ? 'agent' : '', 'playtests', e.owner, play.id, 'trace.json');
      const traceBytes = await original(tracePath), trace = JSON.parse(traceBytes.toString());
      const transitions = trace.filter((v: any) => v.after);
      assert.equal(transitions.length, commands.filter(c => c.state === 'completed').length);
      for (const [index, item] of transitions.entries()) {
        assert.deepEqual(item.after.gameState, observations[index + 1].state);
        const before = trace[trace.indexOf(item) - 1]; assert(before.decision && before.observation);
        assert.deepEqual(before.observation.gameState, observations[index].state);
        const command = commands[index];
        if (before.nativeReplay) {
          assert.equal(before.nativeReplay.commandIndex, index);
          assert.equal(before.nativeReplay.recipeSha256, play.nativeReplay.recipeSha256);
          if (command.waitFrames) assert.equal(before.nativeReplay.command.waitFrames, 60);
          else {
            const action = observations[index].actions.find((a: any) => a.id === command.actionId);
            assert.equal(before.nativeReplay.command.actionId, action.id);
            assert.equal(before.nativeReplay.command.key, action.key); assert.equal(before.nativeReplay.command.frames, action.frames);
          }
        }
      }
      for (const [index, assertion] of play.assertions.entries()) {
        if (assertion.evidence) {
          const ref = assertion.evidence;
          const bytes = await original(join(e.root, main ? 'agent' : '', 'playtests', e.owner, play.id, ref.evidenceRef));
          assert.equal(sha(bytes), ref.evidenceSha256); assert.equal(bytes.length, ref.evidenceBytes);
          const o = JSON.parse(bytes.toString());
          assert.equal(o.playtestId, play.id); assert.equal(o.sourceSha256, play.sourceSha256);
          assert.equal(o.observationId, ref.observationId);
          assert.deepEqual(o.state, observations.find(x => x.id === ref.observationId).state);
          assert(condition(assertion, o.state)); assert.equal(assertion.timing, 'ever');
        } else if (assertion.timing !== 'ever' && play.lastObservedState)
          assert.equal(assertion.passed, condition(assertion, play.lastObservedState), `assertion ${index}`);
      }
      for (const [ref, conditions] of [[play.stopEvidence?.match, play.stopWhen?.all],
        [play.stopAfterEvidence, play.stopWhen?.after]]) {
        if (!ref) continue;
        const bytes = await original(join(e.root, main ? 'agent' : '', 'playtests', e.owner, play.id, ref.evidenceRef));
        assert.equal(sha(bytes), ref.evidenceSha256);
        const o = JSON.parse(bytes.toString());
        assert.equal(o.sourceSha256, play.sourceSha256); assert.equal(o.playtestId, play.id);
        assert.deepEqual(o.state, observations.find(x => x.id === ref.observationId).state);
        assert(conditions.every((c: any) => condition(c, o.state)));
      }
      if (play.nativeInputRecipe) {
        const receipt = play.nativeInputRecipe;
        const bytes = await original(join(e.root, main ? 'agent' : '', 'playtests', e.owner, play.id, 'native-recipe.json'));
        assert.equal(sha(bytes), receipt.sha256); assert.equal(bytes.length, receipt.bytes);
        const recipe = JSON.parse(bytes.toString()), request = r.get('godot-playtest-request', play.id);
        assert.equal(recipe.version, 'godot-input-recipe-v1'); assert.equal(recipe.playtestId, play.id);
        assert.equal(recipe.sourceSha256, play.sourceSha256); assert.equal(recipe.engineJobId, job.id);
        assert.equal(recipe.commandsSha256, digest(commands)); assert.equal(recipe.observationsSha256, metadata.sha256);
        assert.equal(recipe.traceSha256, sha(traceBytes)); assert.equal(recipe.requestSha256, digest(request.request));
        assert.equal(request.sha256, play.nativeRequestSha256); assert.deepEqual(request.request, recipe.request);
        assert.equal(recipe.commands.length, presses + waits);
        const driver = r.get('engine-driver', job.id);
        assert.equal(driver.sha256, sha(harness + (driver.movieViewport ? '\n' + setup(driver.movieViewport) : '')));
        assert.equal(recipe.driverSha256, driver.sha256);
        assert.equal(play.status, 'passed'); assert.equal(play.completionReason, 'stop-when');
        assert.equal(play.stopEvidence.satisfied, true); recipesCount++;
        for (const [index, command] of recipe.commands.entries()) {
          assert.equal(command.beforeObservationId, observations[index].id);
          assert.equal(command.afterObservationId, observations[index + 1].id);
          assert.equal(command.beforeEngineFrame, observations[index].engineFrame);
          assert.equal(command.afterEngineFrame, observations[index + 1].engineFrame);
          if (command.operation === 'WAIT') assert.equal(commands[index].waitFrames, command.waitFrames);
          else {
            const action = observations[index].actions.find((a: any) => a.id === commands[index].actionId);
            assert.equal(command.actionId, action.id); assert.equal(command.key, action.key); assert.equal(command.frames, action.frames);
          }
        }
      } else if (play.nativeReplay) assert.equal(play.status, 'failed');
      if (play.nativeMedia?.status === 'available') {
        const movie = job.nativeMovie.receipt;
        const { manifestSha256, ...body } = movie;
        assert.equal(manifestSha256, digest(body));
        const directory = join(e.root, main ? 'agent' : '', 'engine-jobs', sha(e.owner), job.id, 'movie');
        assert.deepEqual(JSON.parse((await original(join(directory, 'receipt.json'))).toString()), movie);
        const avi = await original(join(directory, 'original.avi'));
        const pcm = await original(join(directory, 'mix.wav'));
        const frames = await original(join(directory, 'frames.log'));
        const nativeCommands = await original(join(directory, 'commands.json'));
        assert.equal(sha(avi), movie.container.sha256); assert.equal(avi.length, movie.container.bytes);
        assert.equal(sha(pcm), movie.pcm.sha256); assert.equal(pcm.length, movie.pcm.bytes);
        assert.equal(sha(frames), movie.video.decodedFramesSha256);
        assert.equal(sha(nativeCommands), movie.commandsSha256);
        assert.deepEqual(JSON.parse(nativeCommands.toString()), commands);
        assert.equal(avi.toString('ascii', 0, 4), 'RIFF'); assert.equal(avi.toString('ascii', 8, 12), 'AVI ');
        assert.equal(pcm.toString('ascii', 0, 4), 'RIFF'); assert.equal(pcm.toString('ascii', 8, 12), 'WAVE');
        assert.equal(movie.sourceSha256, play.sourceSha256); assert.equal(movie.commandsSha256, digest(commands));
        assert.equal(movie.observationsSha256, metadata.sha256);
        assert.equal(movie.video.frameSeconds.length, movie.video.frameCount);
        assert(movie.video.frameSeconds.every((v: number, i: number) => v === i / 60));
        assert.equal(movie.semanticSynchronization, 'unverified'); assert.equal(movie.acceptance, false);
      }
    }
    if (main) {
      const replay = plays.find(p => p.nativeReplay), baseline = plays.find(p => !p.nativeReplay);
      assert.equal(replay.nativeReplay.confirmedCommands, 3);
      assert.equal(replay.status, e.outcome === 'passed' ? 'passed' : 'failed');
      assert.equal(replay.assertions[1].observed, e.outcome === 'passed' ? 1 : 2);
      assert.equal(replay.sourceSha256, e.currentSha); assert.notEqual(replay.sourceSha256, baseline.sourceSha256);
      assert.equal(e.decisions.length, 3);
      for (const decision of e.decisions) {
        assert.equal(sha(decision.body), decision.sha256); assert.equal(sha(decision.reply.body), decision.reply.sha256);
        const before = JSON.parse(decision.body).state.game_state;
        const requests = events.filter(v => v.kind === 'model.decision.request' &&
          digest(payload(v).observation.gameState) === digest(before));
        assert.equal(requests.length, 1);
        const { model: alias, ...requested } = payload(requests[0]).request;
        const { model: physical, ...submitted } = JSON.parse(decision.body);
        assert.equal(alias, 'system-one'); assert.deepEqual(requested, submitted);
        const response = events.find(v => v.kind === 'model.decision.response' && v.spanId === requests[0].spanId);
        assert(response);
        const { requestId, ...received } = payload(response).response;
        const { requestId: upstreamId, ...upstream } = JSON.parse(decision.reply.body);
        assert(upstreamId.startsWith('unbilled-replay-main-decision-'));
        assert.deepEqual(received, upstream);
        const usage = cloudUsage.find(u => u.id === requestId);
        assert(usage); assert.equal(usage.model, physical); assert.equal(usage.capability, 'decision');
        assert.equal(usage.status, 'completed'); assert.equal(usage.userId, e.owner);
      }
    }
    return { evidence: resolve(path), kind, plays: plays.length, engineJobs: jobs.length,
      traceEvents: events.length, checkpoints: checkpoints.length, toolArchives: archives.length,
      mainRequests: e.requests.length, decisions: main ? e.decisions.length : e.requests.length,
      commands: commandsCount, observations: observationCount, recipes: recipesCount };
  } finally { db.exec('ROLLBACK'); db.close(); }
}
const cases = [];
for (const path of values.main!) cases.push(await audit(path, 'main'));
cases.push(await audit(values.direct!, 'direct'), await audit(values.control!, 'control'));
for (const file of sources) assert.equal(sha(await readFile(file.path)), file.sha256, file.path);
const report = { protocol: 'godot-input-replay-original-audit-v1', status: 'passed',
  cases, sources, paidCalls: 0, grantsAcceptance: false, fullGoalComplete: false,
  note: 'Actual native input/observations and ordinary Main HTTP/SSE, using unbilled local protocol replies. Media presence is not recording fidelity or synchronization acceptance.' };
await writeFile(values.output!, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ status: report.status, cases, sourceReads: sources.length }));
