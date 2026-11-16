import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, access } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { authenticateComparisonRuntime, authenticateComparisonSource } from './game-engine-comparison-evidence.ts';
import { referenceProductionToolEvolutionV33Runtime } from './reference-production-tool-evolution-v33.mts';
import { referenceProductionToolEvolutionV34Runtime } from './reference-production-tool-evolution-v34.mts';

// Original bytes only: no Store, migration, provider, native worker or source writer.
const { values } = parseArgs({ options: {
  control: { type: 'string' }, evidence: { type: 'string' },
  probe: { type: 'string' }, output: { type: 'string' },
  'runtime-root': { type: 'string' }, 'runtime-sha256': { type: 'string' },
} });
assert(values.control && values.evidence && values.probe && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
assert.equal(!!values['runtime-root'], !!values['runtime-sha256']);
const expectedRuntime = values['runtime-root']
  ? await authenticateReferenceRuntime(values['runtime-root'], values['runtime-sha256']) : undefined;
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : JSON.stringify(v);
const wireKey = (v: any) => JSON.stringify([v.messages, v.tools ?? [], v.tool_choice,
  v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls, v.stream]);
function originalErrorCount(log: string) {
  const lines = log.replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '').replaceAll('\r', '').split('\n');
  return lines.reduce((count, line, i) => {
    const value = line.trim();
    const offlineCA = value === 'ERROR: Condition "ret != noErr" is true. Returning: ""' &&
      /at: get_system_ca_certificates \(platform\/macos\/os_macos\.mm:\d+\)/u.test(lines[i + 1] ?? '');
    return count + (!offlineCA && /^(?:SCRIPT ERROR:|ERROR:)|\b(?:Parse Error|Failed to load script):/u.test(value) ? 1 : 0);
  }, 0);
}
const cases: any[] = [];
let oldTools: any[] | undefined;
for (const [path, control] of [[values.control, true], [values.evidence, false]] as const) {
  const bytes = await readFile(resolve(path)), e = JSON.parse(bytes.toString());
  assert.equal(e.protocol, 'unbilled-native-godot-independent-script-check-v1');
  assert.equal(e.cleanupComplete, true); assert.equal(e.paidCalls, 0);
  assert.equal(e.originalCaseWrites, 0); assert.equal(e.grantsAcceptance, false);
  assert.equal(e.fullGoalComplete, false); assert.deepEqual(e.errors, []);
  if (control) {
    assert.equal(e.evaluatedRuntime.sha256, 'dc702b478bc2bb23e24a760fe1bfa5d12071492ba576adf593f36ed965e3736d');
    const identity = await authenticateReferenceRuntime(e.evaluatedRuntime.root, e.evaluatedRuntime.sha256);
    assert.equal(identity.sha256, e.exitAuthentication.sha256);
  } else if (expectedRuntime) {
    assert.equal(e.evaluatedRuntime.mode, 'frozen-release');
    const identity = await authenticateReferenceRuntime(e.evaluatedRuntime.root, e.evaluatedRuntime.sha256);
    assert.equal(identity.root, expectedRuntime.root);
    assert.equal(identity.sha256, expectedRuntime.sha256);
    assert.equal(identity.fileCount, e.evaluatedRuntime.fileCount);
    assert.equal(identity.root, e.exitAuthentication.root);
    assert.equal(identity.sha256, e.exitAuthentication.sha256);
  } else assert.equal(e.evaluatedRuntime.mode, 'working-tree');
  const database = e.databases.find((v: any) => v.path.endsWith('/agent/local.sqlite'));
  const cloudDatabase = e.databases.find((v: any) => v.path.endsWith('/api/server.sqlite'));
  assert(database && cloudDatabase);
  assert.equal(sha(await readFile(database.path)), database.sha256);
  assert.equal(sha(await readFile(cloudDatabase.path)), cloudDatabase.sha256);
  const db = new DatabaseSync(database.path, { readOnly: true });
  const cloud = new DatabaseSync(cloudDatabase.path, { readOnly: true });
  try {
    db.exec('BEGIN'); cloud.exec('BEGIN');
    const rows = (kind: string) => (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
      .all(kind, e.owner) as { data: string }[]).map(r => JSON.parse(r.data));
    const get = (kind: string, id: string) => {
      const row = db.prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
        .get(kind, e.owner, id) as { data: string } | undefined;
      assert(row, kind + ':' + id); return JSON.parse(row.data);
    };
    for (const [kind, expected] of Object.entries(e.records)) assert.deepEqual(rows(kind), expected);
    const events = rows('trace-event'), heads = rows('trace-head'), archives: any[] = [];
    const linked = new Set<string>(), chains: any[] = [];
    const payload = (event: any) => {
      const p = get('trace-payload', event.payloadRef);
      assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
      return JSON.parse(p.text);
    };
    for (const head of heads) {
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(sha(JSON.stringify(body)), hash); previous = hash;
        if (event.payloadRef) payload(event);
        if (event.kind === 'tool.finished' && event.toolDetailRef) {
          assert(!linked.has(event.toolDetailRef)); linked.add(event.toolDetailRef);
          const detail = get('tool-detail', event.toolDetailRef), p = get('tool-payload', detail.id);
          assert.equal(sha(p.text), detail.sha256);
          assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
          assert.equal(detail.ownerId, e.owner); assert.equal(detail.projectId, e.project.id);
          assert.equal(detail.sessionId, e.sessionId); assert.equal(detail.name, event.name);
          assert.equal(detail.runId, e.final.id);
          const original = JSON.parse(p.text);
          assert.equal(original.isError, detail.isError);
          assert(['completed', 'failed'].includes(detail.state));
          archives.push({ detail, original, event });
        }
      }
      assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
      chains.push({ id: head.id, events: chain.length, lastHash: previous });
    }
    assert.equal(chains.reduce((n, c) => n + c.events, 0), events.length);
    assert.deepEqual(linked, new Set(rows('tool-detail').map(d => d.id)));
    const upstream = new Set<any>(e.rawRequests), gateway = new Set<any>(e.gatewayRawRequests);
    const requests = events.filter(v => v.kind === 'model.request'), witnessed: any[] = [];
    for (const event of requests) {
      const sent = events.filter(v => v.kind === 'model.http_request' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(sent.length, 1);
      const observation = payload(sent[0]);
      assert.equal(new URL(observation.endpoint.origin).hostname, '127.0.0.1');
      const g = [...gateway].find(w => w.sha256 === observation.requestBody.sha256);
      assert(g); gateway.delete(g);
      assert.equal(sha(g.body), g.sha256); assert.equal(Buffer.byteLength(g.body), g.bytes);
      const declared = payload(event), received = JSON.parse(g.body);
      assert.equal(wireKey(received), wireKey(declared));
      const u = [...upstream].find(w => wireKey(JSON.parse(w.body)) === wireKey(received));
      assert(u); upstream.delete(u);
      assert.equal(sha(u.body), u.sha256); assert.equal(Buffer.byteLength(u.body), u.bytes);
      const actual = JSON.parse(u.body);
      const declarations = events.filter(v => v.kind === 'context.tools.declared' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      if (actual.tools) {
        assert.equal(declarations.length, 1);
        assert.deepEqual(payload(declarations[0]).tools, actual.tools.map((t: any) => t.function.name));
      }
      witnessed.push({ event, actual, gatewaySha256: g.sha256, upstreamSha256: u.sha256 });
    }
    assert.equal(upstream.size, 0); assert.equal(gateway.size, 0);
    const calls = (id: string) => {
      const found = archives.filter(v => v.detail.toolCallId === id);
      assert.equal(found.length, 1, id); return found[0];
    };
    const jobs = rows('engine-job');
    let independentChecks: any[] | undefined;
    let mainTools = witnessed.find(w => w.actual.tools)?.actual.tools;
    assert(mainTools?.some((t: any) => t.function.name === 'run_godot'));
    if (control) {
      assert.equal(e.stage, 3); assert.equal(jobs.length, 0);
      const refusal = calls('check-before-config');
      assert.equal(refusal.detail.isError, true);
      assert.match(text(refusal.original.result.content), /Validation failed for tool "run_godot"/u);
      assert.deepEqual(refusal.original.arguments,
        { action: 'check_script', script: e.source.goodPath, timeoutSeconds: 30 });
      assert.deepEqual(refusal.detail, e.originalRefusal);
      oldTools = mainTools;
    } else {
      assert.equal(e.stage, 11); assert.equal(e.final.status, 'completed');
      assert.equal(e.originalRefusal, undefined);
      assert.equal(jobs.length, 6);
      assert(oldTools!);
      const expectedTools = structuredClone(oldTools!);
      const declared = expectedTools.find((v: any) => v.function.name === 'run_godot').function;
      const next = mainTools.find((v: any) => v.function.name === 'run_godot').function;
      // Default and frozen32 retain their exact compiler-only declaration.
      // The explicitly authenticated frozen33 has one further diagnostic
      // action and its bounded spec. Pin all current bytes before extraction.
      assert(next.description.includes('check_script仅--check-only'));
      const producedRelease = expectedRuntime?.sha256 === referenceProductionToolEvolutionV34Runtime;
      const signalRelease = producedRelease || expectedRuntime?.sha256 === referenceProductionToolEvolutionV33Runtime;
      if (producedRelease) {
        assert.equal(sha(JSON.stringify(mainTools)), 'a9931ddce85c455fd13355004e7d46dee23650cfb253b1858fd9e6323305c9c6');
        assert.equal(sha(JSON.stringify(mainTools.find((v: any) => v.function.name === 'run_godot'))),
          '500d134d84a7ef6eb4ceaa32c0ee7151b53a34fe50ef1ad7c8d33ef2b640f715');
        assert.equal(sha(next.description), '183dad4acbb824fa6930552c1d76821cf84a7c14d9973e115696e9e642ef213f');
        assert.equal(sha(JSON.stringify(next.parameters.properties.signalProbe)),
          'ea6dba8dabacc5078043f1a676dba2b9bad7405db7c3371c75b132172e0a6e4a');
      } else if (signalRelease) {
        assert.equal(sha(JSON.stringify(mainTools)), '4813dbe49cdb8556ad637629f687135a9df2499d4aa4ae6dd8976d5c8fe4b766');
        assert.equal(sha(JSON.stringify(mainTools.find((v: any) => v.function.name === 'run_godot'))),
          '225252d51ad455bf25f50f003e7d3f0a2978299a3ffc512de4d15e00a44daf87');
        assert.equal(sha(next.description), '15e28af25c582508c406dbcffa98f1c3b7a5790bdc160a2b3c3ff9ac79c535d2');
        assert.equal(sha(JSON.stringify(next.parameters.properties.signalProbe)),
          '55df8779de36622c61869f818e79b5ef924f0da327f517d8168e68db530943c4');
      } else assert.equal(sha(next.description), '4636240e08c2661a15d25a117ea2d67db618a41a6f00f78dea88c0051d403081');
      declared.description = next.description;
      declared.parameters.properties.action.anyOf.push({ type: 'string', const: 'check_script' });
      if (signalRelease) {
        declared.parameters.properties.action.anyOf.push({ type: 'string', const: 'probe_signal' });
        declared.parameters.properties.signalProbe = structuredClone(next.parameters.properties.signalProbe);
      }
      assert.deepEqual(mainTools, expectedTools);
      for (const w of witnessed.filter(w => w.actual.tools)) assert.deepEqual(w.actual.tools, mainTools);
      const checked: any[] = [];
      for (const id of ['check-before-config', 'ordinary-import-failure', 'check-broken-view', 'check-repaired-view']) {
        const archive = calls(id), body = JSON.parse(text(archive.original.result.content));
        const job = get('engine-job', body.id), input = get('engine-input', job.id), log = get('engine-log', job.id);
        assert.equal(job.projectId, e.project.id); assert.equal(job.runId, e.final.id);
        assert.equal(job.requestId, e.final.id + ':' + id);
        assert.equal(input.sha256, sha(JSON.stringify(input.files)));
        assert.equal(input.totalBytes, input.files.reduce((n: number, f: any) => n + f.bytes, 0));
        assert.equal(job.snapshot.sha256, input.sha256);
        assert.equal(job.snapshot.fileCount, input.files.length);
        assert.equal(job.snapshot.totalBytes, input.totalBytes);
        assert.equal(body.snapshot.sha256, input.sha256);
        assert.equal(body.status, job.status); assert.equal(body.verification, job.verification);
        assert.equal(originalErrorCount(log.text), job.phases.reduce((n: number, p: any) => n + p.errorCount, 0));
        assert.equal(job.executableSha256, 'c7cccbf8fb143e34e02fd6521e09be2c2b974f0d5db080b19071c9c570718ccf');
        assert.equal(input.files.some((f: any) => f.path === 'secrets.gd' || f.path === '.private.gd'), false);
        if (id === 'ordinary-import-failure') {
          assert.equal(job.action, 'validate'); assert.equal(job.status, 'failed');
          assert.deepEqual(job.phases.map((p: any) => p.name), ['import']);
          assert(log.text.includes('missing.tscn'));
        } else {
          assert.equal(job.action, 'check_script');
          assert.deepEqual(job.phases.map((p: any) => p.name), ['check_script']);
          assert.equal(job.phases[0].code, 0);
          assert(log.text.includes('[check_script / stdout]'));
          assert.equal(job.status, id === 'check-broken-view' ? 'failed' : 'completed');
          assert.equal(archive.detail.isError, id === 'check-broken-view');
          if (id === 'check-broken-view') {
            assert(job.phases[0].errorCount > 0);
            assert(log.text.includes('Parse Error') && log.text.includes(e.source.brokenPath + ':2'));
          } else {
            assert.equal(job.phases[0].errorCount, 0); assert.equal(job.verification, 'process_only');
          }
          const file = input.files.find((f: any) => f.path === job.script); assert(file);
          assert.equal(file.sha256, sha(id === 'check-before-config' ? e.source.goodSource :
            id === 'check-broken-view' ? e.source.brokenSource :
              e.source.brokenSource.replace(e.source.badLine, e.source.fixedLine)));
          assert.equal(job.artifacts.some((a: any) => a.path === 'instance-ran.txt'), false);
          const points = rows('goal-checkpoint').filter(c => c.input.operation?.name === 'run_godot' &&
            c.input.operation.argsSha256 === sha(JSON.stringify(archive.original.arguments)));
          assert(points.length >= 1);
          assert(points.every(c => !c.input.execution &&
            !c.input.verifiedEvidence?.some((v: any) => v.kind === 'engine-job')));
          if (id === 'check-before-config')
            assert.equal(input.files.some((f: any) => f.path === 'project.godot'), false);
          checked.push({ jobId: job.id, status: job.status, sourceSha256: input.sha256,
            script: job.script, scriptSha256: file.sha256, phase: job.phases[0], logSha256: sha(log.text) });
        }
      }
      const repair = calls('repair-own-view');
      assert.equal(repair.detail.isError, false);
      assert.deepEqual(repair.original.arguments, { path: e.source.brokenPath,
        expectedSha256: sha(e.source.brokenSource), oldText: e.source.badLine, newText: e.source.fixedLine });
      const refusal = calls('reject-compiler-as-completion');
      assert.equal(refusal.detail.isError, true);
      if (signalRelease) assert.deepEqual(JSON.parse(text(refusal.original.result.content)), {
        error: '独立脚本编译和注入事件探针仅为诊断，不能作为目标完成的引擎运行证据',
      });
      else assert(text(refusal.original.result.content).includes('独立脚本编译检查仅为诊断'));
      for (const key of ['changedRequestRejected', 'foreignRunLogRejected', 'foreignOwnerRejected', 'disabledEngineRejected'])
        assert.equal(e.boundaries[key], true);
      assert.equal(e.boundaries.reusedJobId, checked[0].jobId);
      for (const rejected of e.boundaries.rejectedTargets) {
        const saved = get('engine-job', rejected.id);
        const { inputHash, connectionRevision, ...publicJob } = saved;
        assert.deepEqual(rejected, publicJob);
        assert.equal(connectionRevision, 1);
        assert.equal(inputHash, sha(JSON.stringify({
          action: saved.action, script: saved.script, frames: saved.frames,
          timeoutSeconds: saved.timeoutSeconds, requestId: saved.requestId, visible: saved.visible,
        })));
        assert.equal(rejected.status, 'failed'); assert.equal(rejected.phases.length, 0);
        assert.equal(rejected.code, 'ENGINE_CHECK_SCRIPT_MISSING');
      }
      const goal = get('agent-goal', e.goalId);
      assert.notEqual(goal.status, 'completed'); assert.equal(goal.evidence.length, 0);
      assert(goal.runtime.validationDebt > 0);
      assert.equal(rows('playtest').length, 0);
      assert.equal(rows('goal-completion-candidate').length, 0);
      assert.equal(await readFile(join(e.project.root, e.source.goodPath), 'utf8'), e.source.goodSource);
      assert.equal(await readFile(join(e.project.root, e.source.brokenPath), 'utf8'),
        e.source.brokenSource.replace(e.source.badLine, e.source.fixedLine));
      assert.equal(await readFile(join(e.project.root, 'project.godot'), 'utf8'), e.source.configuration);
      await assert.rejects(access(join(e.project.root, '.godot')), { code: 'ENOENT' });
      await assert.rejects(access(join(e.project.root, 'lightmao_artifacts')), { code: 'ENOENT' });
      independentChecks = checked;
    }
    for (const kind of ['generation', 'perception-job'])
      assert.equal(cloud.prepare('SELECT count(*) n FROM records WHERE kind=? AND owner=?')
        .get(kind, e.owner)?.n, 0);
    cases.push({ evidence: resolve(path), evidenceSha256: sha(bytes), control,
      runtime: e.evaluatedRuntime, databaseSha256: database.sha256, cloudDatabaseSha256: cloudDatabase.sha256,
      chains, events: events.length, archives: archives.length, requests: requests.length,
      originalHttpBodies: e.rawRequests.length + e.gatewayRawRequests.length,
      toolsSha256: sha(JSON.stringify(mainTools)), jobs: jobs.length,
      ...(independentChecks ? { independentChecks } : {}), grantsAcceptance: false });
    db.exec('COMMIT'); cloud.exec('COMMIT');
  } finally { db.close(); cloud.close(); }
  assert.equal(sha(await readFile(database.path)), database.sha256);
  assert.equal(sha(await readFile(cloudDatabase.path)), cloudDatabase.sha256);
}
const probeBytes = await readFile(values.probe), probe = JSON.parse(probeBytes.toString());
assert.equal(probe.protocol, 'readonly-original-godot-script-check-probe-v1');
assert.equal(probe.originalCaseWrites, 0); assert.equal(probe.paidCalls, 0);
const receiptBytes = await readFile(join(probe.caseRoot, 'receipt.json')), receipt = JSON.parse(receiptBytes.toString());
assert.equal(sha(receiptBytes), probe.receiptSha256);
const source = await authenticateComparisonSource(probe.caseRoot, receipt);
assert(source);
const frozen = await authenticateComparisonRuntime(receipt);
assert.equal(source.sha256, probe.sourceBefore.sha256); assert.equal(source.sha256, probe.sourceAfter.sha256);
assert.equal(frozen.sha256, probe.frozen.sha256);
assert.equal(probe.rows.length, 5);
assert.equal(probe.rows[1].label, 'import'); assert.equal(probe.rows[1].diagnostics.errorCount, 2);
const renderer = probe.rows.find((r: any) => r.target === 'runtime/battle_view.gd');
assert(renderer); assert.equal(renderer.process.code, 0); assert.equal(renderer.diagnostics.errorCount, 4);
for (const line of [549, 551, 814])
  assert(renderer.diagnostics.diagnostics.some((v: string) => v.includes('battle_view.gd:' + line)));
for (const row of probe.rows) {
  assert.equal(originalErrorCount(row.process.stdout + '\n' + row.process.stderr), row.diagnostics.errorCount);
  assert.equal(row.args.includes('--check-only'), row.label !== 'import');
  assert.equal(row.args.includes('--import'), row.label === 'import');
  if (row.label !== 'import') assert(row.args.includes('res://' + row.target));
}
const originalCases: any[] = [];
for (const [name, expectedReceipt] of [
  ['three-recording-11', '821a53c4ded053c1a8510b9a93ba921cc087223adfcbfb58328c14479f2274be'],
  ['godot-recording-11', '5cfe2535174870711d7caf5afdbb94f610802fcde3b5c67c9c6fee5dde7e4d25'],
]) {
  const root = resolve(probe.caseRoot, '..', name);
  const originalBytes = await readFile(join(root, 'receipt.json'));
  assert.equal(sha(originalBytes), expectedReceipt);
  const original = JSON.parse(originalBytes.toString());
  const currentSource = await authenticateComparisonSource(root, original);
  const currentRuntime = await authenticateComparisonRuntime(original);
  assert(currentSource);
  assert.equal(currentRuntime.sha256, 'f74d1218e2924d5291d1bf2cdba29d7d8d4b7be9d628a0ad64d7004f169e4ff3');
  assert.equal(original.reference.sha256, '5f6dc41f09315012bdfa5db7ebf7b60297c342e3c871215a23d92ff3b9ca5b29');
  originalCases.push({ root, receiptSha256: expectedReceipt, sourceSha256: currentSource.sha256,
    runtimeSha256: currentRuntime.sha256, files: currentSource.fileCount });
}
const report = { protocol: 'godot-independent-script-check-native-audit-v1', at: new Date().toISOString(),
  verified: true, readOnlyDatabases: true, paidCalls: 0, originalCaseWrites: 0, grantsAcceptance: false,
  fullGoalComplete: false, cases, originalCases, originalProbe: { path: resolve(values.probe), sha256: sha(probeBytes),
    receiptSha256: probe.receiptSha256, originalSourceSha256: source.sha256, originalRuntimeSha256: frozen.sha256,
    codeZeroCompilerErrors: renderer.diagnostics.diagnostics },
  limitations: ['Local protocol replies do not prove real-model selection or faithful game production.',
    'Compilation does not instantiate the selected script or prove gameplay, pixels, motion or complete synchronized audio.'] };
await writeFile(values.output, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ verified: true, output: values.output, cases: cases.length,
  paidCalls: 0, fullGoalComplete: false }));
