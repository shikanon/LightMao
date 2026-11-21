import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// Read-only independent original audit. No product modules, fixtures,
// generated parser/verdict, network, model or credential file is loaded.
const [logPath, outputPath] = process.argv.slice(2);
if (!logPath || !outputPath) throw Error('Provide the completed control log and audit output path.');
const workspace = resolve(import.meta.dirname, '..');
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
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
const failedOriginalAudit = process.argv[4] === '--failed-control';
check(controlsPassed || failedOriginalAudit && /ℹ fail 1(?:\r?\n|$)/u.test(log) &&
  /6 !== 4/u.test(log) && /game-required-rule-reference\.test\.ts/u.test(log),
'Expected completed controls or the explicitly requested original unknown-count failure audit.');
const roots = [...log.matchAll(/^required-rule-reference-originals=(\/tmp\/lm-required-rule-reference-[\w-]+)$/gmu)]
  .map(match => match[1]);
check(roots.length === 8 && new Set(roots).size === 8, 'Expected eight distinct original adapter controls.');
let packetCount = 0, requestCount = 0, originalGetCount = 0, deliveredPages = 0, changedSources = 0, changedImages = 0;
const originals: any[] = [];
const optionalJson = async (path: string) => {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
};
for (const root of roots) {
  check(/^\/private\/tmp\/lm-required-rule-reference-[\w-]+$/u.test(await realpath(root)), 'Unexpected original path.');
  const runtime = JSON.parse(await readFile(join(root, 'protocol-runtime-files.json'), 'utf8'));
  check(runtime.files.length === 16 && runtime.scope === 'free-host-reference-adapter-only' &&
    runtime.mainSdkValidated === false && runtime.wholeGameVerified === false, 'Original control scope missing.');
  for (const file of runtime.files) {
    check(/^(?:apps\/(?:agent|api)\/[\w-]+\.ts|packages\/shared\/[\w-]+\.ts|tests\/game-required-rule-reference\.test\.ts)$/u.test(file.path), 'Unexpected monitored path.');
    const bytes = await readFile(join(workspace, file.path));
    check(bytes.length === file.bytes && digest(bytes) === file.sha256, 'Monitored source changed before audit: ' + file.path);
  }
  const http = JSON.parse(await readFile(join(root, 'actual-http-originals.json'), 'utf8'));
  check(http.providerArchiveValidated === false && http.wholeGameVerified === false, 'Original GET scope falsely upgraded.');
  for (const get of http.gets) {
    check(get.method === 'GET' && /^\/api\/perception\/[\w-]+(?:\/originals)?$/u.test(get.path), 'Original adapter did more than GET.');
    JSON.parse(get.responseText); originalGetCount++;
  }
  const folder = join(root, 'reference-media', digest(http.owner), http.id);
  if (digest(await readFile(join(folder, 'original'))) !== http.source.sha256) changedSources++;
  const db = new DatabaseSync(join(root, 'original.sqlite'), { readOnly: true });
  const rows = db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as any[];
  db.close();
  const records = rows.map(row => ({ ...row, body: JSON.parse(row.data) }));
  const media = records.find(row => row.kind === 'reference-media' && row.id === http.id)!.body;
  for (const frame of media.frames)
    if (digest(await readFile(join(folder, frame.id + '.jpg'))) !== frame.sha256) changedImages++;
  const packets: any[] = [];
  const packet = await optionalJson(join(root, 'adapter-packet.json'));
  if (packet) { packets.push(packet); packetCount++; }
  const inventories = records.filter(row => row.kind.startsWith('required-rule-inventory-'));
  for (const row of inventories) {
    const { sha256, ...body } = row.body;
    check(row.id === body.id && row.owner === http.owner && hash(body) === sha256, 'Original inventory row identity/SHA changed.');
  }
  for (const row of inventories.filter(row => row.kind === 'required-rule-inventory-request-v1')) {
    requestCount++;
    const request = row.body, packet = request.snapshot;
    packets.push(packet);
    check(request.sourcePacketSha256 === hash(packet), 'Original request does not bind complete source packet.');
    const { unitRegistry, ...wire } = JSON.parse(request.request.messages[1].content);
    check(hash(wire) === hash(packet) && hash(unitRegistry) === hash(packet.units.map((unit: any, index: number) =>
      ({ key: `u${index + 1}`, id: unit.id }))) &&
      request.request.tools.length === 0 && request.request.tool_choice === 'none', 'Original wire lost source units or no-tool boundary.');
    const response = inventories.find(row => row.kind === 'required-rule-inventory-response-v1' && row.id === request.id)!.body;
    check(response.requestSha256 === request.sha256 && response.responseSha256 === digest(response.responseText),
      'Original model reply chain changed.');
    const raw = JSON.parse(response.responseText);
    check(raw.choices.length === 1 && raw.choices[0].finish_reason === 'stop', 'Original control reply did not complete.');
    const decision = JSON.parse(raw.choices[0].message.content);
    check(decision.unitReview.length === packet.units.length &&
      new Set(decision.unitReview.map((unit: any) => unit.unitId)).size === packet.units.length &&
      packet.units.every((unit: any) => decision.unitReview.some((review: any) => review.unitId === unit.id)),
    'Original model control reply omitted units.');
    const result = inventories.find(row => row.kind === 'required-rule-inventory-result-v1' && row.id === request.id)!.body;
    const parsed = inventories.find(row => row.kind === 'required-rule-inventory-parsed-v1' && row.id === result.parsedRef)!.body;
    check(result.requestSha256 === request.sha256 && result.responseSha256 === response.responseSha256 &&
      result.parsedSha256 === parsed.sha256 && hash(result.interpretation) === hash(parsed.interpretation) &&
      parsed.responseSha256 === response.responseSha256, 'Original parser/result lineage changed.');
    check(result.interpretation.inventory.requiredRuleCompleteness === 'not-certified' &&
      result.interpretation.inventory.wholeGameVerified === false && result.interpretation.inventory.grantsAcceptance === false,
    'Protocol control promoted extraction into completeness.');
  }
  for (const packet of packets) {
    check(packet.wholeGameVerified === false && packet.grantsAcceptance === false &&
      packet.gaps.some((gap: any) => gap.code === 'provider-original-archive-unverified'), 'Missing provider archive gap was hidden.');
    const host = packet.hostReferenceEvidence;
    check(host.protocol === 'lightmao-required-rule-reference-originals-v1' && host.backendSha256 === digest(http.backend) &&
      host.providerArchiveValidation === 'not-authenticated' &&
      hash(host.sources.map((source: any) => source.referenceId).sort()) === hash(packet.selectedReferenceIds),
    'Complete selected-reference host scope changed.');
    for (const candidate of host.candidates) {
      check(packet.selectedReferenceIds.includes(candidate.referenceId), 'Foreign reference leaked into source evidence.');
      if (candidate.receipt) check(candidate.receipt.responseSha256 === digest(candidate.receipt.responseText) &&
        http.gets.some((get: any) => get.responseText === candidate.receipt.responseText &&
          get.path === '/api/perception/' + candidate.jobId), 'Host candidate is not an actual original GET receipt.');
      if (candidate.status === 'unavailable')
        check(packet.units.some((unit: any) => unit.original !== undefined && hash(unit.original) === hash(candidate)),
          'Unusable original task disappeared from unknown units.');
    }
    for (const unit of packet.units) {
      const { id, ...body } = unit;
      check(id === hash(body), 'Original source unit hash changed.');
    }
  }
  const tool = await optionalJson(join(root, 'actual-tool-pages.json'));
  if (tool) {
    check(tool.sdkValidated === false && tool.pages.length > 1, 'Direct tool pages were falsely called SDK evidence.');
    let text = '';
    for (const page of tool.pages) {
      check(page.offset === text.length && page.text.length > 0 && page.grantsAcceptance === false &&
        page.snapshot === tool.pages[0].snapshot, 'Delivered tool cursor or snapshot skipped original text.');
      text += page.text;
      check(page.nextOffset === (text.length < page.totalChars ? text.length : null), 'Delivered continuation jumped past undisplayed text.');
      deliveredPages++;
    }
    check(text === tool.complete && hash(JSON.parse(text)) === tool.pages[0].snapshot, 'Delivered pages did not reconstruct the original outcome.');
  }
  originals.push({ root, runtimeFiles: runtime.files, getCount: http.gets.length,
    packets: packets.length, inventoryRecords: inventories.length, deliveredToolPages: tool?.pages.length || 0 });
}
check(packetCount === (controlsPassed ? 5 : 4) && requestCount === 1 && changedSources === 1 && changedImages === 1 &&
  originalGetCount > 8 && deliveredPages > 1, 'Expected complete source, drift and direct-tool controls are missing.');
const audit = { protocol: 'independent-required-rule-reference-original-audit-v1', auditedAt: new Date().toISOString(),
  controlsPassed,
  originalDirectories: roots.length, packetCount, requestCount, originalGetCount, deliveredPages, changedSources, changedImages,
  originals, providerArchiveValidated: false, mainSdkValidated: false, wholeGameVerified: false, grantsAcceptance: false };
await writeFile(outputPath, JSON.stringify(audit, null, 2));
console.log(JSON.stringify({ ...audit, originals: originals.map(({ root, getCount, deliveredToolPages }) =>
  ({ root, getCount, deliveredToolPages })) }, null, 2));
