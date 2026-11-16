import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent original-byte audit: no application mapper, verifier, Store,
// engine, model, migration, project write or Goal mutation.
const { values } = parseArgs({ options: {
  main: { type: 'string', multiple: true }, output: { type: 'string' },
} });
assert.equal(values.main?.length, 2); assert(values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const sources = new Map<string, { path: string; sha256: string; bytes: number }>();
async function original(path: string) {
  path = resolve(path);
  const bytes = await readFile(path), entry = { path, sha256: sha(bytes), bytes: bytes.length };
  const previous = sources.get(path); if (previous) assert.deepEqual(entry, previous, path);
  sources.set(path, entry); return bytes;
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
const core = ({ requestId: _, maxDurationSeconds: __, captureTargets: ___, audioSampleSeconds: ____,
  audioSampleWhen: _____, videoSample: ______, motionProbe: _______, ...rest }: any) => rest;
const stripOwner = ({ ownerId: _, ...rest }: any) => rest;
const definition = (s: any) => ({ id: s.id, action: s.action, target: s.target,
  dependsOn: s.dependsOn || [], expectedEvidence: s.expectedEvidence });
const wire = (v: any) => JSON.stringify([v.messages, v.tools, v.tool_choice,
  v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls]);
const matches = (c: any, state: any) => {
  const v = c.field.split('.').reduce((s: any, key: string) => s?.[key], state);
  return v !== undefined && (c.op === 'eq' ? v === c.value : c.op === 'ne' ? v !== c.value :
    c.op === 'truthy' ? !!v : c.op === 'gte' ? v >= c.value : c.op === 'lte' && v <= c.value);
};
const operations = ['TYPE_TEXT', 'SELECT', 'CLICK', 'PRESS_KEY', 'SCROLL_DOWN', 'SCROLL_UP', 'WAIT'];
const keys: Record<string, string> = { UP: 'Up', DOWN: 'Down', LEFT: 'Left', RIGHT: 'Right',
  SPACE: 'Space', ENTER: 'Return', ESCAPE: 'Escape', SHIFT: 'Shift' };
const results: any[] = [];
try {
  for (const path of values.main!) {
    const proofBytes = await original(path), e = JSON.parse(proofBytes.toString());
    assert.equal(e.protocol, 'structured-browser-replay-main-v1'); assert(['source', 'dist'].includes(e.runtime));
    assert.equal(e.passed, true); assert.deepEqual(e.errors, []);
    assert.equal(e.fixtureAuthored, true); assert.equal(e.paidCalls, 0);
    assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.fullGoalComplete, false); assert.equal(e.count, 7);
    assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
    for (const pin of e.sourceAtEnd) assert.equal(sha(await original(pin.path)), pin.sha256, pin.path);
    const database = join(e.root, 'agent/local.sqlite'); await original(database);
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
      const replayed = plays.find(p => p.inputReplay); assert(replayed);
      const baseline = r.get('playtest', replayed.inputReplay.baselinePlaytestId);
      const ordinary = plays.find(p => p.id !== baseline.id && p.id !== replayed.id); assert(ordinary);
      assert.notEqual(baseline.sourceSha256, replayed.sourceSha256);
      assert.equal(ordinary.sourceSha256, replayed.sourceSha256); assert.deepEqual(replayed.requestIds, []);
      assert.equal(e.decisions.length, 14); assert.equal(e.inputText.length, 2);
      for (const [index, d] of e.decisions.entries()) {
        assert.equal(sha(d.body), d.sha256); assert.equal(sha(d.reply), d.replySha256);
        const body = JSON.parse(d.body), reply = JSON.parse(d.reply);
        assert.equal(reply.model, 'unpaid-local-fixture');
        assert.equal(reply.answers.operation.choice, operations[index % 7]);
        assert(Object.hasOwn(body.questions.operation.criteria, reply.answers.operation.choice));
      }
      for (const t of e.inputText) {
        assert.equal(sha(t.body), t.sha256); assert.equal(sha(t.reply), t.replySha256);
        assert.equal(JSON.parse(JSON.parse(t.reply).choices[0].message.content).text, 'LightMao');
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
        const saved = r.get('tool-payload', detail.id); assert.equal(sha(saved.text), detail.sha256);
        assert.equal(events.filter(v => v.kind === 'tool.finished' && v.toolDetailRef === detail.id).length, 1);
        assert.equal(detail.projectId, e.project.id); assert.equal(detail.sessionId, e.session.id);
        return { detail, value: JSON.parse(saved.text) };
      });
      assert.equal(archives.length, 6);
      const gateways = new Set<any>(e.gatewayWires), upstreams = new Set<any>(e.requests);
      const modelRequests = events.filter(v => v.kind === 'model.request'); assert.equal(modelRequests.length, 7);
      let forced = 0;
      for (const event of modelRequests) {
        const http = events.filter(v => v.kind === 'model.http_request' &&
          v.traceId === event.traceId && v.spanId === event.spanId); assert.equal(http.length, 1);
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
            if (call.name === 'run_browser_playtest') {
              forced++;
              assert.deepEqual(call.arguments, { replayOf: baseline.id, expectedSourceSha256: replayed.sourceSha256,
                expectedRecipeSha256: baseline.browserInputRecipe.sha256 });
              assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'run_browser_playtest' } });
              assert.equal(body.tools.length, 1); const tool = body.tools[0].function;
              assert.equal(tool.name, 'run_browser_playtest');
              for (const [key, value] of Object.entries(call.arguments))
                assert.deepEqual(tool.parameters.properties[key].enum, [value]);
            }
          }
        } else assert(payload(parsed).content.some((c: any) => c.type === 'text' && c.text === delta.content));
      }
      // Text-generation baseline requests also use this gateway endpoint.
      assert.equal(gateways.size, 2); assert.equal(upstreams.size, 0); assert.equal(forced, 1);
      for (const gateway of gateways) {
        assert.equal(sha(gateway.body), gateway.sha256);
        assert(e.inputText.some((t: any) => wire(JSON.parse(t.body)) === wire(JSON.parse(gateway.body))));
      }
      const preparations = events.filter(v => v.kind === 'goal.request.prepared').map(payload);
      const decisions = events.filter(v => v.kind === 'goal.action.arbitrated').map(payload);
      assert.equal(preparations.length, 7); assert.equal(decisions.length, 7);
      for (const p of preparations) {
        const { sha256, ...unsigned } = p; assert.equal(digest(unsigned), sha256);
        assert.equal(p.executesTool, false); assert.equal(p.grantsAcceptance, false); assert.equal(p.progressGranted, false);
        assert(p.records.some((row: any) => row.facts.operation === 'structured-browser-replay'));
        for (const row of p.records.filter((v: any) => v.stage === 'execution' &&
          v.facts.operation && v.facts.disposition !== 'selected'))
          assert(row.reasons.length);
      }
      for (const d of decisions) {
        const { sha256: snapshotSha, ...snapshot } = d.snapshot; assert.equal(digest(snapshot), snapshotSha);
        assert(preparations.some(p => p.sha256 === d.snapshot.preparation.sha256));
        const ordered = [...d.snapshot.candidates].sort((a, b) => b.priority - a.priority || a.key.localeCompare(b.key));
        const first = ordered.find(c => !c.reasons.length);
        const body = { protocol: 'lightmao-main-action-decision-v1', snapshot: d.snapshot,
          selected: first && { kind: first.kind, key: first.key },
          candidates: ordered.map(c => ({ ...c, status: c.reasons.length ? 'unavailable' : c === first ? 'selected' : 'deferred',
            reason: c.reasons.length ? c.reasons.join(',') : c === first ? 'highest-ready-priority'
              : `higher-priority:${first?.kind}:${first?.key}` })) };
        assert.equal(digest(body), d.sha256); assert.deepEqual(body.candidates, d.candidates);
        assert.deepEqual(body.selected, d.selected); assert.equal(d.progressGranted, false);
      }
      const selected = decisions.filter(d => d.selected.kind === 'execution'); assert.equal(selected.length, 1);
      assert.equal(selected[0].snapshot.planIntent.origin, 'structured');
      assert.equal(selected[0].snapshot.planIntent.action, 'playtest');
      const selectedKey = selected[0].selected.key;
      const candidates = preparations.flatMap(p => p.records.filter((v: any) => v.facts.operation === 'structured-browser-replay'));
      assert.equal(candidates.filter(c => c.facts.disposition === 'selected').length, 1);
      assert.equal(candidates.filter(c => c.facts.key === selectedKey && c.reasons.includes('claim-already-recorded')).length, 3);
      const executed = events.filter(v => v.kind === 'goal.action.executed').map(payload); assert.equal(executed.length, 1);
      assert.equal(executed[0].decisionSha256, selected[0].sha256); assert.equal(executed[0].key, selectedKey);
      assert.equal(executed[0].executesTool, true); assert.equal(executed[0].toolCallId, 'browser-plan-3');
      assert.equal(executed[0].progressGranted, false);
      assert.deepEqual(e.initialPlan, e.rejectedPlan); assert.deepEqual(e.initialPlan, e.wrongRecipePlan);
      for (const id of ['browser-plan-4', 'browser-plan-5']) {
        const rejected = archives.find(a => a.detail.toolCallId === id)!;
        assert.equal(rejected.detail.isError, true); assert.equal(rejected.value.result.details.failed, true);
        assert.match(rejected.value.result.content[0].text, /结构化目标/u);
      }
      const accepted = archives.find(a => a.detail.toolCallId === 'browser-plan-6')!;
      assert.equal(accepted.detail.isError, false);
      assert.equal(accepted.value.arguments.steps[0].expectedEvidence[0].ref, replayed.id);
      assert.deepEqual(r.rows('agent-plan'), [e.finalPlan]);
      const phase = e.finalPlan.steps[0], completion = phase.completion; assert.equal(phase.status, 'completed');
      assert.equal(completion.definitionHash, digest(definition(phase))); assert.equal(completion.goalId, goal.id);
      assert.equal(completion.contractHash, goal.contractHash); assert.equal(completion.sourceVersion, replayed.sourceSha256);
      assert.equal(completion.environmentVersion, goal.runtime.environmentVersion);
      assert.deepEqual(phase.target, e.initialPlan.steps[0].target); assert.notEqual(phase.text, e.initialPlan.steps[0].text);
      assert.equal(completion.evidence.length, 1); const evidence = completion.evidence[0];
      assert.equal(evidence.engine, 'browser'); assert.equal(evidence.ref, replayed.id);
      assert.equal(evidence.sourceVersion, replayed.sourceSha256); assert.equal(evidence.environmentVersion, completion.environmentVersion);
      const recipes = new Map<string, any>();
      for (const play of plays) {
        assert.equal(play.status, 'passed'); assert.equal(play.rendering, 'browser-window'); assert(!play.engineJobId);
        assert.equal(play.projectId, e.project.id); assert.equal(play.sessionId, e.session.id);
        assert(runs.some(run => run.id === play.runId)); assert.equal(play.inputActions, 4);
        assert.equal(play.completionReason, 'stop-when'); assert.equal(play.stopEvidence.satisfied, true);
        const preview = r.get('game-preview', play.previewId);
        assert.equal(preview.ownerId, e.owner); assert.equal(preview.projectId, play.projectId);
        assert.equal(preview.sessionId, play.sessionId);
        // The same-source preview is reused by Main and its last user run is
        // updated. Authenticate frozen bytes and both Goal runs separately;
        // command/request archives below still bind each original run exactly.
        assert(runs.some(run => run.id === preview.runId && run.goalId === goal.id));
        assert.equal(preview.sourceSha256, play.sourceSha256); assert.equal(preview.snapshot.sha256, play.sourceSha256);
        assert.equal(digest(preview.snapshot.files), play.sourceSha256);
        assert.equal(preview.folder, join(e.root, 'agent/playtests', e.owner, play.previewId));
        let total = 0;
        for (const f of preview.snapshot.files) {
          assert(!f.path.split('/').some((v: string) => !v || v === '.' || v === '..'));
          const bytes = await original(join(preview.folder, 'project', f.path));
          assert.equal(sha(bytes), f.sha256); assert.equal(bytes.length, f.bytes); total += bytes.length;
          if (play.sourceSha256 === replayed.sourceSha256)
            assert.equal(sha(await original(join(e.project.root, f.path))), f.sha256);
        }
        assert.equal(total, preview.snapshot.totalBytes);
        const folder = join(e.root, 'agent/playtests', e.owner, play.id);
        const traceBytes = await original(join(folder, 'trace.json')), trace = JSON.parse(traceBytes.toString());
        const inputBytes = await original(join(folder, 'browser-inputs.json')), input = JSON.parse(inputBytes.toString());
        assert.equal(sha(inputBytes), play.browserInputLog.sha256); assert.equal(inputBytes.length, play.browserInputLog.bytes);
        assert.equal(input.version, 'browser-input-archive-v1'); assert.equal(input.playtestId, play.id);
        for (const key of ['projectId', 'sessionId', 'runId', 'sourceSha256']) assert.equal(input[key], play[key]);
        const transitions = trace.filter((v: any) => v.executed); assert.equal(transitions.length, 7);
        assert.equal(input.receipts.length, 7);
        const observations = new Map<string, any>();
        for (const row of trace) for (const key of ['observation', 'after', 'stopMatch', 'stopHoldObservation', 'finalObservation', 'observedState']) {
          const o = row?.[key]; if (!o?.id) continue;
          if (observations.has(o.id)) assert.deepEqual(observations.get(o.id).gameState, o.gameState);
          observations.set(o.id, o);
        }
        for (const [i, receipt] of input.receipts.entries()) {
          assert.equal(receipt.protocol, 'browser-input-receipt-v1'); assert.equal(receipt.provenance, 'host-browser-rpc');
          assert.equal(receipt.commandIndex, i + 1); assert(receipt.rpcCommandId > 0 && receipt.sourceWebContentsId > 0);
          assert(BigInt(receipt.endedMonotonicNs) >= BigInt(receipt.startedMonotonicNs));
          assert(Date.parse(receipt.endedAt) >= Date.parse(receipt.startedAt));
          if (i) {
            const p = input.receipts[i - 1]; assert.equal(receipt.sourceWebContentsId, p.sourceWebContentsId);
            assert(receipt.rpcCommandId > p.rpcCommandId);
            assert(BigInt(receipt.startedMonotonicNs) >= BigInt(p.endedMonotonicNs));
          }
          const before = observations.get(receipt.observationId), after = observations.get(receipt.afterObservationId);
          assert(before && after); assert.notEqual(before.id, after.id);
          assert.deepEqual(transitions[i].receipt, receipt); assert.deepEqual(transitions[i].after, after);
          const c = receipt.command, action = before.actions.find((a: any) => a.id === c.actionId); assert(action);
          assert.equal(c.operation, operations[i]); assert.equal(c.operation, action.operation);
          assert.equal(transitions[i].executed, c.operation);
          const decision = trace.slice(0, trace.indexOf(transitions[i])).findLast((r: any) => r.decision);
          assert.equal(decision.observation.id, before.id); assert.equal(decision.decision.action.id, c.actionId);
          assert.equal(decision.decision.operation, c.operation);
          if (c.target) assert.deepEqual(c.target, { node: action.node, label: action.label });
          if (c.operation === 'PRESS_KEY') {
            assert.equal(c.key, keys[action.key] || action.key); assert.equal(c.holdMs, action.holdMs);
            assert.equal(c.key, 'Space'); assert.equal(c.holdMs, 40);
            assert(BigInt(receipt.endedMonotonicNs) - BigInt(receipt.startedMonotonicNs) >= 35000000n);
          }
          if (c.operation === 'CLICK') { assert.equal(c.x, 358); assert.equal(c.y, 60); }
          if (c.operation === 'TYPE_TEXT') assert.equal(c.text, 'LightMao');
          if (c.operation === 'SELECT') { assert.equal(c.value, action.value); assert.equal(c.value, 'b'); }
          if (c.operation.startsWith('SCROLL_')) {
            assert.equal(c.x, 500); assert.equal(c.y, 350); assert.equal(c.deltaX, 0);
            assert.equal(c.deltaY, c.operation === 'SCROLL_DOWN' ? -500 : 500);
          }
          if (c.operation === 'WAIT') {
            assert.equal(c.actionId, 'wait'); assert.equal(c.waitMs, 1000);
            assert(BigInt(receipt.endedMonotonicNs) - BigInt(receipt.startedMonotonicNs) >= 950000000n);
          }
        }
        const commands = input.receipts.map((r: any) => r.command);
        assert.equal(commands.filter((c: any) => !['WAIT', 'SCROLL_UP', 'SCROLL_DOWN'].includes(c.operation)).length, play.inputActions);
        assert.deepEqual(observations.get(play.lastObservation.id)?.gameState, play.lastObservedState);
        const savedRequest = r.get('browser-playtest-request', play.id);
        assert.equal(digest(savedRequest.request), savedRequest.sha256); assert.equal(savedRequest.sha256, play.browserRequestSha256);
        for (const key of ['projectId', 'sessionId', 'runId']) assert.equal(savedRequest[key], play[key]);
        assert.equal(savedRequest.request.requestId, play.requestId); assert.equal(savedRequest.request.goal, play.goal);
        assert.deepEqual(savedRequest.request.stopWhen, play.stopWhen);
        assert.deepEqual(savedRequest.request.assertions, play.assertions.map((a: any) => ({
          field: a.field, op: a.op, value: a.value, ...(a.timing ? { timing: a.timing } : {}),
        })));
        const seal = async (ev: any, conditions: any[]) => {
          assert(ev && !ev.evidenceRef.includes('/'));
          const bytes = await original(join(folder, ev.evidenceRef));
          assert.equal(sha(bytes), ev.evidenceSha256); assert.equal(bytes.length, ev.evidenceBytes);
          const o = JSON.parse(bytes.toString()); assert.equal(o.playtestId, play.id);
          for (const key of ['projectId', 'sessionId', 'runId', 'sourceSha256']) assert.equal(o[key], play[key]);
          assert.equal(o.observationId, ev.observationId); assert.equal(o.step, ev.step);
          assert.deepEqual(o.state, observations.get(o.observationId)?.gameState);
          assert(conditions.every(c => matches(c, o.state))); return o;
        };
        await seal(play.stopAfterEvidence, play.stopWhen.after); await seal(play.stopEvidence.match, play.stopWhen.all);
        assert.notEqual(play.stopAfterEvidence.observationId, play.stopEvidence.match.observationId);
        assert(play.stopAfterEvidence.step <= play.stopEvidence.match.step);
        for (const a of play.assertions) {
          assert.equal(a.passed, true);
          if (a.timing === 'ever') await seal(a.evidence, [a]); else assert(matches(a, play.lastObservedState));
        }
        assert.equal(sha(await original(join(folder, 'screenshot.png'))), play.screenshotSha256);
        const reports = Object.fromEntries(play.resourceLoads.entries.filter((l: any) => l.path.startsWith('report-'))
          .map((l: any) => [l.path, l.requests]));
        assert.deepEqual(reports, Object.fromEntries(['type', 'select', 'click', 'key', 'down', 'up'].map(k => ['report-' + k + '.png', 1])));
        for (const load of play.resourceLoads.entries) {
          const file = preview.snapshot.files.find((f: any) => f.path === load.path); assert(file);
          assert.equal(load.sha256, file.sha256); assert.equal(load.bytes, file.bytes); assert.equal(load.httpStatus, 200);
        }
        const recipeBytes = await original(join(folder, 'browser-recipe.json'));
        assert.equal(sha(recipeBytes), play.browserInputRecipe.sha256); assert.equal(recipeBytes.length, play.browserInputRecipe.bytes);
        const raw = JSON.parse(recipeBytes.toString()); assert.equal(raw.playtestId, play.id);
        assert.equal(raw.version, 'browser-input-recipe-v1'); assert.equal(raw.timing, 'host-command-durations-only');
        for (const key of ['projectId', 'sessionId', 'runId', 'sourceSha256']) assert.equal(raw[key], play[key]);
        assert.equal(raw.requestSha256, savedRequest.sha256); assert.equal(raw.receiptsSha256, sha(inputBytes));
        assert.equal(raw.traceSha256, sha(traceBytes)); assert.equal(raw.commandsSha256, digest(commands));
        assert.deepEqual(raw.commands, commands); assert.deepEqual(raw.request, savedRequest.request);
        const { requestId: _, ...request } = raw.request;
        const recipeRead = { view: 'recipe', engine: 'browser', playtestId: play.id, sourceSha256: play.sourceSha256,
          inputActions: play.inputActions, recipeSha256: sha(recipeBytes), inputScope: 'same-browser-input-commands',
          timing: raw.timing, stopObservationId: play.stopEvidence.match.observationId, commands, request, acceptance: false, original: raw };
        const supplied = e.originals.find((o: any) => o.job.id === play.id); assert(supplied);
        assert.deepEqual(supplied.job, play); assert.deepEqual(supplied.recipe, recipeRead); recipes.set(play.id, recipeRead);
      }
      const originalRecipe = recipes.get(baseline.id), actualRecipe = recipes.get(replayed.id);
      assert.deepEqual(originalRecipe.commands, actualRecipe.commands);
      assert.deepEqual(core(originalRecipe.original.request), core(actualRecipe.original.request));
      assert.deepEqual(evidence.replay, {
        scope: 'same-browser-input-commands', timing: 'host-command-durations-only', baselinePlaytestId: baseline.id,
        baselineSourceVersion: baseline.sourceSha256, recipeSha256: originalRecipe.recipeSha256,
        commandsSha256: digest(actualRecipe.commands), confirmedCommands: 7,
        receiptSha256: digest({ before: digest([stripOwner(replayed), stripOwner(baseline)]),
          recipes: [originalRecipe, actualRecipe] }), mediaFidelityVerified: false,
      });
      assert.equal(replayed.inputReplay.recipeSha256, originalRecipe.recipeSha256);
      assert.equal(replayed.inputReplay.confirmedCommands, 7); assert.equal(replayed.inputReplay.totalCommands, 7);
      assert.equal(replayed.inputReplay.acceptance, false);
      const read = archives.find(a => a.detail.toolCallId === 'browser-plan-1')!;
      assert.equal(read.detail.isError, false);
      assert.deepEqual(JSON.parse(read.value.result.content[0].text).commands, originalRecipe.commands);
      assert.equal(e.directChecks.length, 2);
      for (const n of e.directChecks) {
        assert.equal(n.before, 2); assert.equal(n.after, 2); assert.equal(n.result.details.failed, true);
      }
      results.push({ runtime: e.runtime, proofPath: resolve(path), proofSha256: sha(proofBytes),
        requests: 7, traceEvents: events.length, preparationSnapshots: 7, decisionsReplayed: 7, toolArchives: 6,
        actualPlaytests: 3, originalCommands: 21, confirmedReplayCommands: 7, browserRecipeCount: 3,
        newReplayModelDecisions: 0, refusedOrdinarySubstitution: true, refusedWrongRecipeCompletion: true,
        rejectedPlansUnchanged: true, receiptRecomputedFromOriginals: true, retainedSourceBytesVerified: true,
        currentSourcesVerified: true, timing: 'host-command-durations-only', wallClockGapsVerified: false,
        mediaFidelityVerified: false, fullGoalComplete: false });
    } finally { db.exec('ROLLBACK'); db.close(); }
  }
  assert.deepEqual(results.map(v => v.runtime).sort(), ['dist', 'source']);
  for (const file of sources.values()) assert.equal(sha(await readFile(file.path)), file.sha256, file.path);
  await writeFile(values.output!, JSON.stringify({
    protocol: 'structured-browser-replay-original-audit-v1', passed: true, at: new Date().toISOString(),
    auditorSha256: sha(await readFile(new URL(import.meta.url))), results, sources: [...sources.values()],
    fixtureAuthored: true, paidCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  }, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ passed: true, results, originalFiles: sources.size }));
} catch (error) {
  await writeFile(values.output! + '.failed.json', JSON.stringify({
    passed: false, error: String(error), results, sources: [...sources.values()], fullGoalComplete: false,
  }, null, 2) + '\n', { flag: 'wx' }); throw error;
}
