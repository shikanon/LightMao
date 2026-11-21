import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';

// Independent read-only audit: builtin imports only, no product parser,
// fixtures, Store, generated verdicts or paid service calls.
const [logPath, outputPath] = process.argv.slice(2);
if (!logPath || !outputPath) throw Error('Provide the completed control log and audit output path.');
const workspace = resolve(import.meta.dirname, '..');
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
function canonical(value: any): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value)
    .filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value)).join(',') + '}';
  return JSON.stringify(value);
}
const hash = (value: any) => digest(canonical(value));
function check(value: unknown, reason: string): asserts value {
  if (!value) throw Error(reason);
}
const log = await readFile(logPath, 'utf8');
const controlsPassed = /ℹ fail 0(?:\r?\n|$)/u.test(log);
check(controlsPassed || process.argv[4] === '--failed-control' &&
  /ℹ fail 1(?:\r?\n|$)/u.test(log) && /6 !== 4/u.test(log) &&
  /game-required-rule-reference\.test\.ts/u.test(log), 'Expected completed controls or the explicit adapter-failure original audit.');
const roots = [...log.matchAll(/^required-rule-originals=(\/tmp\/lm-required-rule-inventory-[\w-]+)$/gmu)]
  .map(match => match[1]);
check(roots.length === 24 && new Set(roots).size === 24, 'Expected all 24 distinct final original control directories.');
const outcomes: any[] = [];
let modifiedResponses = 0, substitutedSources = 0, httpCaptures = 0, mappingRecords = 0;
for (const root of roots) {
  const actualRoot = await realpath(root);
  check(/^\/private\/tmp\/lm-required-rule-inventory-[\w-]+$/u.test(actualRoot), 'Unexpected original directory.');
  const identity = JSON.parse(await readFile(join(root, 'protocol-runtime-files.json'), 'utf8'));
  check(identity.scope === 'focused-host-protocol-control-only' &&
    identity.wholeGameVerified === false && identity.semanticModelValidated === false &&
    identity.mainSdkValidated === false && identity.files.length === 11, 'Original protocol identity/scope missing.');
  for (const file of identity.files) {
    check(/^(?:apps\/agent\/[\w-]+\.ts|tests\/game-required-rule-inventory\.test\.ts)$/u.test(file.path),
      'Unexpected identity path.');
    const bytes = await readFile(join(workspace, file.path));
    check(file.sha256 === digest(bytes) && file.bytes === bytes.length, 'Monitored file changed before original audit: ' + file.path);
  }
  const db = new DatabaseSync(join(root, 'original.sqlite'), { readOnly: true });
  const records = db.prepare("SELECT kind,id,owner,data FROM records WHERE kind LIKE 'required-rule-%' ORDER BY kind,id")
    .all() as { kind: string; id: string; owner: string; data: string }[];
  db.close();
  const parsed = records.map(row => ({ ...row, record: JSON.parse(row.data) }));
  const authentic = [];
  const detected: string[] = [];
  for (const row of parsed) {
    const { id: recordId, sha256, ...rest } = row.record;
    check(row.id === recordId && row.owner === 'owner', 'Original row identity/owner mismatch.');
    const body = row.kind === 'required-rule-mapping-v1' ? rest : { id: recordId, ...rest };
    if (sha256 !== hash(body)) {
      check(row.kind === 'required-rule-inventory-response-v1', 'Unexpected damaged original kind.');
      modifiedResponses++; detected.push('intentional-original-response-hash-mismatch');
      continue;
    }
    authentic.push(row);
    if (row.kind === 'required-rule-mapping-v1') {
      mappingRecords++;
      check(recordId === hash([row.kind, row.owner, sha256]) && row.record.semanticCoverage === 'unknown' &&
        row.record.wholeGameVerified === false && row.record.grantsAcceptance === false &&
        row.record.rows.every((value: any, index: number) => value.index === index &&
          value.rule?.id && value.semanticCoverage === 'unknown'), 'Mapping promoted structure into semantics.');
    }
  }
  for (const row of authentic.filter(row => row.kind === 'required-rule-inventory-request-v1')) {
    const request = row.record, packet = request.snapshot;
    check(request.sourcePacketSha256 === hash(packet) && packet.units.length === 6 &&
      new Set(packet.units.map((value: any) => value.id)).size === 6 &&
      packet.units.filter((value: any) => value.kind === 'reference-unknown').length === 2 &&
      packet.availableSources.every((value: any) => value.kind !== 'contract') &&
      !Object.hasOwn(packet, 'contract') && !Object.hasOwn(packet.goal, 'acceptanceAnchors'),
    'Original extraction source packet was narrowed or contaminated by implementation.');
    for (const unit of packet.units) {
      const { id: _, ...body } = unit;
      check(unit.id === hash(body), 'Original unit identity changed.');
    }
    check(request.id === hash({ protocol: 'lightmao-required-rule-inventory-v1',
      ownerId: packet.ownerId, projectId: packet.projectId, sessionId: packet.sessionId,
      goalId: packet.goal.id, goalContractHash: packet.goal.contractHash, sourcePacketSha256: hash(packet) }),
    'Original extraction identity does not bind source requirements.');
    const wire = JSON.parse(request.request.messages[1].content);
    const { unitRegistry, ...body } = wire;
    check(hash(body) === hash(packet) && hash(unitRegistry) === hash(packet.units.map((value: any, index: number) =>
      ({ key: `u${index + 1}`, id: value.id }))) &&
      request.request.tools.length === 0 && request.request.stream === false &&
      request.request.tool_choice === 'none', 'Original outbound request is incomplete or tool-bearing.');
    if (digest(await readFile(join(root, 'source.bin'))) !== packet.references[0].sourceRef.sha256) {
      substitutedSources++; detected.push('intentional-current-source-substitution');
    }
    const frame = packet.references[0].analyses[0].frames[0];
    const frameBytes = await readFile(join(root, 'frame.bin'));
    check(frame.sourceRef.sha256 === digest(frameBytes) && frame.bytes === frameBytes.length,
      'Original submitted frame fixture bytes changed.');
    const response = authentic.find(value => value.kind === 'required-rule-inventory-response-v1' &&
      value.id === request.id)?.record;
    if (response) check(response.requestSha256 === request.sha256 &&
      response.responseSha256 === digest(response.responseText), 'Original response is not bound to the request.');
    const result = authentic.find(value => value.kind === 'required-rule-inventory-result-v1' &&
      value.id === request.id)?.record;
    if (result) {
      check(result.requestSha256 === request.sha256, 'Original result request binding changed.');
      const derived = result.parsedRef ? authentic.find(value =>
        value.kind === 'required-rule-inventory-parsed-v1' && value.id === result.parsedRef)?.record : undefined;
      if (derived) {
        check(derived.sha256 === result.parsedSha256 && hash(derived.interpretation) === hash(result.interpretation) &&
          derived.requestSha256 === request.sha256 && derived.responseSha256 === result.responseSha256,
        'Original parser/result chain mismatch.');
        if (response) check(derived.responseSha256 === response.responseSha256, 'Parser refers to a different response.');
      }
      const inventory = result.interpretation.inventory;
      if (inventory) {
        check(inventory.status === 'partial' && inventory.requiredRuleCompleteness === 'not-certified' &&
          inventory.grantsAcceptance === false && inventory.wholeGameVerified === false &&
          inventory.unitReview.length === packet.units.length, 'Inventory falsely promoted investigation.');
        check(new Set(inventory.unitReview.map((value: any) => value.unitId)).size === packet.units.length &&
          packet.units.every((unit: any) => inventory.unitReview.some((value: any) => value.unitId === unit.id)),
        'Original source units were omitted from the inventory.');
        for (const rule of inventory.rules) {
          const { id, sourceRefs: _, ...body } = rule;
          check(id === hash({ protocol: 'required-rule-parser-v1', rule: body }) &&
            rule.unitIds.every((id: string) => packet.units.some((unit: any) => unit.id === id)),
          'Inventory rule has fabricated identity or source units.');
        }
      }
    }
    try {
      const originalRequest = await readFile(join(root, 'original-http-request.json'), 'utf8');
      const originalResponse = await readFile(join(root, 'original-http-response.txt'), 'utf8');
      check(hash(JSON.parse(originalRequest)) === hash(request.request) && response &&
        originalResponse === response.responseText, 'Actual local HTTP originals differ from persisted records.');
      httpCaptures++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  outcomes.push({ root, monitoredFiles: identity.files.length, records: records.length,
    authenticRecords: authentic.length, detected });
}
check(modifiedResponses === 1 && substitutedSources === 1 && httpCaptures === 1 && mappingRecords === 2,
  'Expected response/source fault controls, actual HTTP capture and both complete structural mapping records.');
const report = {
  protocol: 'lightmao-required-rule-original-audit-v1', auditedAt: new Date().toISOString(),
  controlsPassed,
  logPath: resolve(logPath), logSha256: digest(log), artifacts: outcomes,
  boundaries: { modifiedResponses, substitutedSources, httpCaptures, mappingRecords },
  verifiedScope: 'focused-unpaid-host-protocol-originals',
  mainSdkValidated: false, intactInstalledRuntimeValidated: false, semanticModelValidated: false,
  requiredRuleCompleteness: 'not-certified', wholeGameVerified: false,
};
await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ audit: outputPath, artifacts: roots.length, ...report.boundaries, verifiedScope: report.verifiedScope }));
