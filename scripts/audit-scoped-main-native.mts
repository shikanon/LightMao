import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Read only, using Node built-ins. No host Goal reader, SDK wrapper or verifier
// manufactures a current contract, tool result, source version or acceptance.
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : '';
const [input, output, ...extra] = process.argv.slice(2);
assert(input && output && !extra.length, 'usage: audit-scoped-main-native.mts <capture-directory> <report.json>');
const root = await realpath(input), workspace = resolve(import.meta.dirname, '..');
assert(root.startsWith('/private/tmp/lm-scoped-main-'));
const capturePath = join(root, 'capture.private.json'), captureBytes = await readFile(capturePath);
const c = JSON.parse(captureBytes.toString());
assert.equal(c.protocol, 'free-scoped-main-native-capture-v1');
assert.equal(c.paidRequests, 0); assert.equal(c.grantsAcceptance, false);
assert.deepEqual(c.errors, []);
const counts = { implementationIdentities: 0, contracts: 0, genuineMessages: 0,
  originalModelRequests: 0, gatewayRequests: 0, oldCallsRefused: 0,
  staleTerminalsPreserved: 0, actualCurrentReads: 0, actualFiles: 0 };
for (const identity of c.identities) {
  const bytes = await readFile(join(workspace, identity.path));
  assert.equal(hash(bytes), identity.sha256, identity.path);
  assert.equal(bytes.length, identity.bytes); counts.implementationIdentities++;
}
const db = new DatabaseSync(join(root, 'agent', 'local.sqlite'), { readOnly: true });
try {
  const raw = db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as any[];
  const records = (kind: string) => raw.filter(r => r.kind === kind && r.owner === c.owner)
    .map(r => JSON.parse(r.data));
  const get = (kind: string, id: string) => {
    const r = raw.find(r => r.kind === kind && r.id === id && r.owner === c.owner);
    assert(r, kind + ':' + id); return JSON.parse(r.data);
  };
  const session = get('session', c.sessionId), run = get('run', c.mainId),
    goal = get('agent-goal', c.originalGoal.id);
  assert.deepEqual(run, c.final); assert.equal(run.status, 'completed');
  assert.equal(run.goalId, goal.id); assert.equal(run.projectId, c.project.id);
  assert.equal(session.activeRunId, undefined); assert.equal(records('run').length, 1);
  assert.equal(goal.objective, c.originalGoal.objective); assert.notEqual(goal.status, 'completed');
  assert.equal(goal.completion, undefined); assert.deepEqual(goal.userConstraints.map((v: any) => v.text), c.constraints);
  const contracts = records('goal-contract').sort((a, b) => a.version - b.version);
  assert.equal(contracts.length, 3);
  for (const [i, contract] of contracts.entries()) {
    const { sha256, ...body } = contract;
    assert.equal(digest(body), sha256); assert.equal(contract.id, `${goal.id}:v${i + 1}`);
    assert.equal(contract.previousHash, contracts[i - 1]?.sha256);
    for (const key of ['goalId', 'projectId', 'sessionId', 'objective', 'evidencePolicy', 'visualMinScore'])
      assert.equal(contract[key], contracts[0][key]);
    if (i) assert.deepEqual(contract.userConstraints.slice(0, -1), contracts[i - 1].userConstraints);
    counts.contracts++;
  }
  assert.equal(contracts[0].sha256, c.originalGoal.contractHash);
  assert.equal(contracts.at(-1).sha256, goal.contractHash);
  const receipts = records('goal-user-amendment-v1');
  assert.equal(receipts.length, 2);
  for (const receipt of receipts) {
    const { id, sha256, ...body } = receipt;
    assert.equal(digest(body), sha256);
    assert.equal(id, digest(['goal-user-amendment-v1', c.owner, goal.id, receipt.request.messageId]));
    assert.equal(hash(receipt.request.text), receipt.request.textSha256);
    assert.deepEqual(receipt.currentContract, get('goal-contract', receipt.currentContract.id));
    assert.deepEqual(receipt.originalContract, get('goal-contract', receipt.originalContract.id));
    assert.equal(receipt.currentContract.previousHash, receipt.originalContract.sha256);
    assert.equal(receipt.request.text, receipt.currentContract.userConstraints.at(-1).text);
    const message = session.messages.find((v: any) => v.id === receipt.request.messageId);
    assert(message); assert.equal(message.role, 'user'); assert.equal(message.runId, run.id);
    assert.equal(message.text, receipt.request.text); counts.genuineMessages++;
  }
  const requests: any[] = [];
  for (const wire of c.wires) {
    assert.equal(hash(wire.request), wire.sha256);
    const request = JSON.parse(wire.request); assert.equal(request.stream, true);
    const system = request.messages.filter((v: any) => v.role === 'system').map((v: any) => text(v.content)).join('\n');
    if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) continue;
    const marker = system.match(/<lightmao-goal-contract>\n([\s\S]*?)\n<\/lightmao-goal-contract>/u);
    assert(marker); const policy = JSON.parse(marker[1]);
    const index = requests.length;
    const contract = contracts[index < 2 ? 0 : index < 5 ? 1 : 2];
    assert.equal(policy.contractHash, contract.sha256);
    assert.equal(policy.objective, contract.objective);
    assert.deepEqual(policy.userConstraints, contract.userConstraints);
    requests.push(request); counts.originalModelRequests++;
  }
  assert.equal(requests.length, 8);
  let gatewayIndex = 0;
  for (const wire of c.gatewayWires) {
    assert.equal(wire.path, '/api/v1/chat/completions');
    assert.equal(hash(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    const request = JSON.parse(wire.body);
    const system = request.messages.filter((v: any) => v.role === 'system').map((v: any) => text(v.content)).join('\n');
    if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) continue;
    const marker = system.match(/<lightmao-goal-contract>\n([\s\S]*?)\n<\/lightmao-goal-contract>/u);
    assert(marker);
    const policy = JSON.parse(marker[1]);
    const contract = contracts[gatewayIndex < 2 ? 0 : gatewayIndex < 5 ? 1 : 2];
    assert.equal(policy.contractHash, contract.sha256); assert.deepEqual(policy.userConstraints, contract.userConstraints);
    gatewayIndex++; counts.gatewayRequests++;
  }
  assert.equal(gatewayIndex, requests.length);
  assert(requests[1].tools.some((t: any) => t.function.name === 'write_file'));
  const details = records('tool-detail');
  for (const id of c.oldIds) {
    const detail = details.find((d: any) => d.toolCallId === id);
    assert(detail && detail.isError);
    const payload = get('tool-payload', detail.id);
    assert.equal(hash(payload.text), detail.sha256);
    const result = JSON.parse(payload.text).result;
    assert.equal(result.details.code, 'MAIN_REQUEST_GOAL_CHANGED');
    assert.equal(result.details.notExecuted, true); assert.equal(result.details.sourceMutation, undefined);
    assert(result.content[0].text.startsWith('MAIN_REQUEST_GOAL_CHANGED:'));
    counts.oldCallsRefused++;
  }
  for (const id of ['scoped-main-4-0', 'scoped-main-7-0']) {
    const detail = details.find((d: any) => d.toolCallId === id);
    assert(detail && !detail.isError); assert.equal(detail.name, 'read_file');
    const payload = get('tool-payload', detail.id);
    assert.equal(hash(payload.text), detail.sha256);
    const page = JSON.parse(payload.text).result.details.inspection;
    assert(page && page.end === page.totalChars && page.offset === 0);
    const bytes = await readFile(join(c.project.root, page.path));
    assert.equal(hash(bytes), page.fileSha256); counts.actualCurrentReads++;
  }
  assert.equal(digest(c.originalSource.files), c.originalSource.sha256);
  for (const file of c.originalSource.files) {
    assert(!file.path.startsWith('/') && !file.path.split('/').some((p: string) => !p || p === '.' || p === '..'));
    const bytes = await readFile(join(c.project.root, file.path));
    assert.equal(hash(bytes), file.sha256); assert.equal(bytes.length, file.bytes); counts.actualFiles++;
  }
  const traces = records('trace-event');
  assert.equal(traces.filter((e: any) => e.kind === 'goal.request.constraints_refreshed').length, 2);
  const terminals = traces.filter((e: any) => e.kind === 'goal.request.stale_terminal_refused');
  assert.equal(terminals.length, c.staleTerminal ? 1 : 0);
  for (const event of terminals) {
    const payload = JSON.parse(get('trace-payload', event.payloadRef).text);
    assert.equal(payload.requestGoalHash, contracts[1].sha256);
    assert.equal(payload.currentGoalHash, contracts[2].sha256);
    assert.equal(payload.responseReplayed, false); assert.equal(payload.grantsAcceptance, false);
    counts.staleTerminalsPreserved++;
  }
  assert.equal(records('playtest').length, 0);
  assert.deepEqual(db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(), raw);
} finally { db.close(); }
const auditor = await readFile(import.meta.filename);
await writeFile(output, JSON.stringify({
  protocol: 'free-scoped-main-native-audit-v1', counts,
  auditor: { path: 'scripts/audit-scoped-main-native.mts', sha256: hash(auditor) },
  input: { path: capturePath, sha256: hash(captureBytes), runtime: c.runtime },
  coverage: 'ordinary HTTP, same controlled Main/session, two full normative updates in actual SDK model requests, three old tool refusals, fresh plan and actual current reads, unchanged source',
  paidRequests: 0, grantsAcceptance: false, nativeMainSDKBoundariesProven: true,
  nativeMainSDKAutonomyProven: false, wholeGameFidelityProven: false,
}, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify({ report: output, counts }));
