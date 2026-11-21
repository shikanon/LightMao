import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// Builtins only: exact original HTTP bytes, immutable record snapshots and
// saved GETs, without API/Agent/fixture/schema imports or provider access.
const [logPath, outputPath] = process.argv.slice(2);
if (!logPath || !outputPath) throw Error('Provide completed native control log and audit path.');
const workspace = resolve(import.meta.dirname, '..');
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
function must(value: unknown, reason: string): asserts value { if (!value) throw Error(reason); }
const log = await readFile(logPath, 'utf8');
must(/ℹ fail \d+(?:\r?\n|$)/u.test(log), 'Control log is not complete.');
const roots = [...log.matchAll(/^perception-native-originals=(\/tmp\/lm-perception-native-[\w-]+)$/gmu)].map(m => m[1]);
must(roots.length === 8 && new Set(roots).size === 8, 'Expected all eight independent native controls.');
const readRows = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as any[]; }
  finally { db.close(); }
};
const optional = async (path: string) => {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
};
const counts: Record<string, number> = {};
let calls = 0, fullBodies = 0, partialBodies = 0, fullGets = 0, legacyGets = 0, adapterPackets = 0, legacyRecords = 0;
const runs: any[] = [];
for (const root of roots) {
  must(/^\/private\/tmp\/lm-perception-native-[\w-]+$/u.test(await realpath(root)), 'Unexpected root.');
  const runtime = JSON.parse(await readFile(join(root, 'protocol-runtime-files.json'), 'utf8'));
  must(runtime.before.length === 19 && JSON.stringify(runtime.before) === JSON.stringify(runtime.after), 'Runtime changed during control.');
  for (const file of runtime.before) {
    must(/^(?:apps\/(?:agent|api)|packages\/shared|tests|scripts)\/[\w-]+(?:\.test)?\.(?:mts|ts)$/u.test(file.path),
      'Unexpected runtime path.');
    const raw = await readFile(join(workspace, file.path));
    must(raw.length === file.bytes && sha(raw) === file.sha256, 'Runtime changed before independent audit: ' + file.path);
  }
  const http = JSON.parse(await readFile(join(root, 'control-originals.json'), 'utf8'));
  must(http.scope === 'free-native-response-archive-only' && http.mainSdkValidated === false &&
    http.semanticModelValidated === false && http.wholeGameVerified === false && http.grantsAcceptance === false, 'Scope upgraded.');
  must(!counts[http.scenario], 'Duplicate scenario.');
  counts[http.scenario] = http.native.length;
  const rows = readRows(join(root, 'backend.sqlite')), local = readRows(join(root, 'local.sqlite'));
  const source = await readFile(join(root, 'reference-media', sha(http.owner), http.referenceId, 'original'));
  must(source.length === http.source.bytes && sha(source) === http.source.sha256, 'Source changed.');
  const missing = await optional(join(root, 'missing-native.json'));
  for (const call of http.native) {
    calls++;
    const request = call.requestAtArrival, { sha256, ...requestBody } = request;
    must(sha(JSON.stringify(requestBody)) === sha256 && request.id === call.jobId && request.ownerId === http.owner &&
      request.requestBodySha256 === sha(call.requestText) && request.requestBodyBytes === Buffer.byteLength(call.requestText),
    'Before-POST archive detached from actual request.');
    const wire = JSON.parse(call.requestText);
    must(wire.stream === false && wire.max_tokens === 4096 &&
      wire.messages[0].content === request.systemPrompt, 'Original request parameters changed.');
    const current = rows.find(row => row.kind === 'perception-native-response' && row.id === call.jobId);
    const mutation = http.mutations.find((row: any) => row.kind === 'perception-native-response' && row.id === call.jobId);
    const original = mutation?.before || (missing?.id === call.jobId ? missing.original : current && JSON.parse(current.data));
    must(original, 'Missing original native archive, including intentional damage.');
    const { sha256: archivedSha, ...body } = original;
    const bytes = Buffer.from(body.bodyBase64, 'base64');
    must(sha(JSON.stringify(body)) === archivedSha && original.id === call.jobId && original.ownerId === http.owner &&
      original.requestArchiveSha256 === request.sha256 && original.requestBodySha256 === sha(call.requestText) &&
      bytes.toString('base64') === original.bodyBase64 && bytes.length === original.bodyBytes &&
      sha(bytes) === original.bodySha256 && original.status === call.status &&
      original.coverage === 'fetch-visible-body-and-normalized-headers' && original.boundaryBytes === 524288,
    'Native record identity, scope or exact retained bytes mismatch.');
    for (const [name, value] of Object.entries(call.headers))
      must(original.headers.some(([key, seen]: string[]) => key === name && seen === value), 'Original provider header lost.');
    if (original.capture === 'complete') {
      fullBodies++;
      must(bytes.equals(Buffer.from(call.responseText)) && original.wholeBodySha256 === sha(call.responseText) &&
        original.observedBytes === bytes.length, 'Full body does not match actual HTTP.');
    } else {
      partialBodies++;
      must(['over-boundary', 'incomplete', 'body-unavailable'].includes(original.capture) &&
        original.wholeBodySha256 === null &&
        bytes.equals(Buffer.from(call.responseText).subarray(0, bytes.length)), 'Partial stream falsely complete.');
      if (original.capture === 'over-boundary') must(bytes.length === 524288 &&
        original.observedBytes > bytes.length, 'Over-limit boundary lost.');
      else must(call.interrupted, 'Unexpected partial stream.');
    }
    if (mutation) must(JSON.stringify(JSON.parse(current.data)) === JSON.stringify(mutation.after), 'Intentional drift not preserved.');
    const metadata = rows.find(row => row.kind === 'perception-response' && row.id === call.jobId);
    must(metadata && JSON.parse(metadata.data).nativeResponseArchive.sha256 === archivedSha, 'Metadata lost native archive link.');
  }
  for (const get of http.gets) {
    must(get.method === 'GET' && /^\/api\/perception\/[\w-]+(?:\/originals)?$/u.test(get.path), 'Effect or unexpected GET.');
    if (get.status !== 200) { must(get.status === 404, 'Unexpected read failure.'); continue; }
    const packet = JSON.parse(get.responseText);
    if (!packet.protocol) {
      must(!get.path.endsWith('/originals') && packet.id === get.path.split('/')[3], 'Original job GET mismatch.');
      continue;
    }
    if (packet.protocol === 'perception-native-originals-v1') fullGets++;
    else { legacyGets++; must(packet.protocol === 'perception-saved-originals-v1' &&
      packet.responseEnvelope === 'not-archived' && packet.records.length === 6, 'Legacy response upgraded.'); }
    must(new Set(packet.records.map((row: any) => row.kind)).size === packet.records.length &&
      packet.jobId === get.path.split('/')[3], 'GET address or original rows mismatch.');
    for (const row of packet.records)
      must(row.bytes === Buffer.byteLength(row.text) && row.sha256 === sha(row.text) &&
        JSON.parse(row.text).id === row.id, 'GET changed record bytes.');
    if (packet.protocol === 'perception-native-originals-v1')
      must((packet.responseEnvelope === 'native-record-present') ===
        packet.records.some((row: any) => row.kind === 'perception-native-response'), 'Native availability flag fabricated.');
  }
  for (const row of local.filter(row => row.kind === 'perception-original-read-v1')) {
    const original = JSON.parse(row.data);
    must(row.owner === http.owner && original.responseSha256 === sha(original.responseText) &&
      original.responseBytes === Buffer.byteLength(original.responseText) &&
      original.id === sha(JSON.stringify([http.owner, http.backend, original.jobId, original.httpStatus, original.responseText])) &&
      http.gets.some((get: any) => get.responseText === original.responseText &&
        get.path === '/api/perception/' + original.jobId + '/originals'), 'Adapter capture not actual GET.');
  }
  const packet = await optional(join(root, 'adapter-packet.json'));
  if (packet) {
    adapterPackets++;
    must(packet.grantsAcceptance === false && packet.wholeGameVerified === false && packet.gaps.length > 0, 'Semantic gap hidden.');
    const host = packet.hostReferenceEvidence, candidate = host.candidates[0], archive = candidate.providerArchive;
    const saved = JSON.parse(local.find(row => row.id === archive.receipt.ref && row.kind === 'perception-original-read-v1')!.data);
    must(saved.responseSha256 === archive.receipt.responseSha256, 'Packet detached from GET archive.');
    if (http.scenario === 'adapter') {
      must(host.responseEnvelopeValidation === 'complete-native-response-authenticated' &&
        archive.originals.nativeResponse.bodySha256 === sha(http.native[0].responseText) &&
        !packet.gaps.some((gap: any) => gap.code.startsWith('provider-response-envelope-')), 'Exact full body not independently authenticated.');
    } else must(host.responseEnvelopeValidation === 'not-authenticated' && archive.status === 'unavailable' &&
      packet.gaps.some((gap: any) => gap.code === 'provider-response-envelope-unverified') &&
      packet.units.some((unit: any) => unit.original?.providerArchive?.status === 'unavailable'),
    'Unknown native envelope disappeared.');
  }
  const legacy = await optional(join(root, 'legacy-source.json'));
  if (legacy) {
    const old = readRows(join(legacy.root, 'backend.sqlite'));
    for (const row of legacy.originals) {
      must(old.some(value => value.kind === row.kind && value.id === row.id && value.owner === row.owner && value.data === row.data) &&
        rows.some(value => value.kind === row.kind && value.id === row.id && value.owner === row.owner && value.data === row.data),
      'Historical originals changed or repaired.');
      legacyRecords++;
    }
    must(http.native.length === 0 && http.gets.every((get: any) => JSON.parse(get.responseText).responseEnvelope === 'not-archived'),
    'Historical original gained native identity or invoked provider.');
  }
  runs.push({ root, scenario: http.scenario, calls: http.native.length, gets: http.gets.length });
}
must(JSON.stringify(Object.entries(counts).sort()) === JSON.stringify(Object.entries({
  complete: 1, unsupported: 8, transport: 4, tamper: 5, adapter: 1, 'adapter-unknown': 1, 'adapter-drift': 1, legacy: 0,
}).sort()) && calls === 21 && partialBodies === 2 && adapterPackets === 2 && legacyRecords === 6,
'Original control coverage incomplete.');
const audit = { protocol: 'independent-perception-native-response-audit-v1', auditedAt: new Date().toISOString(),
  controlsPassed: /ℹ fail 0(?:\r?\n|$)/u.test(log), roots: roots.length, calls, fullBodies, partialBodies,
  fullGets, legacyGets, adapterPackets, legacyRecords, runs,
  responseCoverage: 'fetch-visible-body-and-normalized-headers', rawSocketOrTlsAuthenticated: false,
  mainSdkValidated: false, semanticModelValidated: false, wholeGameVerified: false, grantsAcceptance: false };
await writeFile(outputPath, JSON.stringify(audit, null, 2));
console.log(JSON.stringify(audit, null, 2));
