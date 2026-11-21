import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// Builtins only. Inspect exact SQLite/HTTP/file originals without product
// validators, model calls, fixture imports or credentials.
const [logPath, outputPath] = process.argv.slice(2);
if (!logPath || !outputPath) throw Error('Provide a completed original-control log and audit path.');
const workspace = resolve(import.meta.dirname, '..');
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
function must(value: unknown, reason: string): asserts value {
  if (!value) throw Error(reason);
}
function canonical(value: any): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value)
    .filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value)).join(',') + '}';
  return JSON.stringify(value);
}
const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const log = await readFile(logPath, 'utf8');
must(/ℹ fail \d+(?:\r?\n|$)/u.test(log), 'Control command has not completed.');
const roots = [...log.matchAll(/^perception-originals=(\/tmp\/lm-perception-original-[\w-]+)$/gmu)].map(match => match[1]);
must(roots.length === 8 && new Set(roots).size === 8, 'Expected eight distinct retained original controls.');
let nativeCalls = 0, originalGets = 0, archivedGets = 0, packetCount = 0, requestDrift = 0, missingRequests = 0;
const originals: any[] = [];
const readRows = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return (db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as any[])
    .map(row => ({ ...row, body: JSON.parse(row.data) })); }
  finally { db.close(); }
};
const optional = async (path: string) => {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
};
for (const root of roots) {
  must(/^\/private\/tmp\/lm-perception-original-[\w-]+$/u.test(await realpath(root)), 'Unexpected control path.');
  const runtime = JSON.parse(await readFile(join(root, 'protocol-runtime-files.json'), 'utf8'));
  must(runtime.files.length === 15, 'Missing original runtime identities.');
  for (const file of runtime.files) {
    must(/^(?:apps\/(?:api|agent)\/[\w-]+\.ts|packages\/shared\/[\w-]+\.ts|tests\/perception-original-archive\.test\.ts)$/u
      .test(file.path), 'Unexpected monitored path.');
    const raw = await readFile(join(workspace, file.path));
    must(raw.length === file.bytes && digest(raw) === file.sha256, 'Source changed before original audit: ' + file.path);
  }
  const http = JSON.parse(await readFile(join(root, 'control-originals.json'), 'utf8'));
  must(http.scope === 'free-saved-native-archives-only' && http.mainSdkValidated === false &&
    http.wholeGameVerified === false, 'Original control scope was upgraded.');
  const backend = readRows(join(root, 'backend.sqlite')), local = readRows(join(root, 'local.sqlite'));
  const folder = join(root, 'reference-media', digest(http.owner), http.referenceId);
  const source = await readFile(join(folder, 'original'));
  must(source.length === http.source.bytes && digest(source) === http.source.sha256, 'Original source bytes changed.');
  for (const native of http.native) {
    nativeCalls++;
    const request = native.requestAtArrival;
    const { sha256, ...body } = request;
    must(request.id === native.jobId && request.ownerId === http.owner && digest(JSON.stringify(body)) === sha256 &&
      request.requestBodySha256 === digest(native.requestText) &&
      request.requestBodyBytes === Buffer.byteLength(native.requestText), 'Before-POST archive does not match actual native HTTP.');
    const wire = JSON.parse(native.requestText), response = JSON.parse(native.responseText);
    must(request.systemPrompt === wire.messages[0].content && wire.messages[1].role === 'user' &&
      wire.stream === false && wire.max_tokens === 4096, 'Original native prompt or parameters changed.');
    const content = wire.messages[1].content, evidence = JSON.parse(content[0].text).evidence;
    must(evidence.length === request.evidenceManifest.length, 'Original native evidence subset changed.');
    const media = content.filter((part: any) => part.type === 'image_url' || part.type === 'input_audio' || part.type === 'video_url');
    must(media.length === evidence.length, 'Original native media count changed.');
    for (const [index, part] of media.entries()) {
      const encoded = part.input_audio?.data || (part.image_url?.url || part.video_url?.url).split(';base64,')[1];
      const bytes = Buffer.from(encoded, 'base64'), original = request.evidenceManifest[index];
      must(bytes.toString('base64') === encoded && bytes.length === original.bytes &&
        digest(bytes) === original.sha256 && evidence[index].id === original.id, 'Native wire/media manifest mismatch.');
    }
    const current = backend.find(row => row.kind === 'perception-request' && row.id === native.jobId);
    if (!current) missingRequests++;
    else if (!equal(current.body, request)) requestDrift++;
    const output = backend.find(row => row.kind === 'perception-output' && row.id === native.jobId);
    if (native.status === 200 && output && output.body.text === response.choices[0].message.content)
      must(output.body.id === native.jobId, 'Original native output address changed.');
  }
  for (const get of http.gets) {
    must(get.method === 'GET' && /^\/api\/perception\/[\w-]+(?:\/originals)?$/u.test(get.path), 'Original reader performed an effect.');
    const response = JSON.parse(get.responseText);
    if (response.protocol !== 'perception-saved-originals-v1') continue;
    originalGets++;
    must(response.responseEnvelope === 'not-archived' && response.jobId === get.path.split('/')[3] &&
      new Set(response.records.map((row: any) => row.kind)).size === response.records.length, 'GET scope or missing-envelope boundary changed.');
    for (const row of response.records) {
      must(row.bytes === Buffer.byteLength(row.text) && row.sha256 === digest(row.text) &&
        JSON.parse(row.text).id === row.id, 'GET lost exact saved record bytes.');
      if (row.kind === 'usage') {
        const usage = JSON.parse(row.text);
        must(usage.userId === http.owner && usage.perceptionJobId === response.jobId, 'Foreign usage leaked.');
      }
    }
  }
  for (const capture of local.filter(row => row.kind === 'perception-original-read-v1')) {
    archivedGets++;
    const body = capture.body;
    must(capture.owner === http.owner && capture.id === body.id && body.ownerId === http.owner &&
      body.backendSha256 === digest(http.backend) && body.responseSha256 === digest(body.responseText) &&
      body.responseBytes === Buffer.byteLength(body.responseText) &&
      body.id === digest(JSON.stringify([http.owner, http.backend, body.jobId, body.httpStatus, body.responseText])) &&
      http.gets.some((get: any) => get.path === '/api/perception/' + body.jobId + '/originals' &&
        get.responseText === body.responseText), 'Stored archive GET is not an actual original.');
  }
  const packet = await optional(join(root, 'adapter-packet.json'));
  if (packet) {
    packetCount++;
    must(packet.wholeGameVerified === false && packet.grantsAcceptance === false &&
      packet.gaps.some((gap: any) => gap.code === 'provider-response-envelope-unarchived'),
    'Missing HTTP envelope or full-game uncertainty hidden.');
    const host = packet.hostReferenceEvidence;
    must(host.responseEnvelopeValidation === 'not-archived' && host.sources.length === 1 &&
      host.sources[0].sourceSha256 === http.source.sha256, 'Source or response envelope falsely upgraded.');
    for (const candidate of host.candidates) {
      const receipt = candidate.providerArchive.receipt;
      const saved = local.find(row => row.kind === 'perception-original-read-v1' && row.id === receipt.ref)!.body;
      must(saved.responseSha256 === receipt.responseSha256 && saved.jobId === candidate.jobId,
        'Source packet detached from archived native GET.');
      if (candidate.providerArchive.status === 'recorded-archives-authenticated') {
        const original = candidate.providerArchive.originals, response = JSON.parse(saved.responseText);
        for (const [kind, value] of [['perception-request', original.request], ['perception-response', original.response],
          ['perception-output', original.output]] as const) {
          const record = response.records.find((row: any) => row.kind === kind);
          must(equal(JSON.parse(record.text), value), 'Authenticated source packet changed original archived content.');
        }
        must(original.responseEnvelopeValidation === 'not-archived' &&
          original.requestWireValidation === 'reconstructed-exact-original-sha' &&
          original.outputSha256 === digest(original.output.text) && original.response.finishReason === 'stop' &&
          http.native.some((native: any) => native.jobId === candidate.jobId &&
            digest(native.requestText) === original.request.requestBodySha256 &&
            JSON.parse(native.responseText).choices[0].message.content === original.output.text),
        'Authenticated saved archive does not match complete native control wire/output.');
      } else must(packet.units.some((unit: any) => equal(unit.original, candidate)),
        'Unavailable native archive disappeared from original unknown units.');
    }
  }
  const authentication = await optional(join(root, 'authentication.json'));
  if (authentication) must(authentication.status === 'recorded-archives-authenticated' &&
    authentication.responseEnvelopeValidation === 'not-archived' &&
    authentication.request.requestBodySha256 === digest(http.native[0].requestText) &&
    authentication.output.text === JSON.parse(http.native[0].responseText).choices[0].message.content,
  'Independent authentication control output detached from native original.');
  originals.push({ root, nativeCalls: http.native.length, getCount: http.gets.length, packet: !!packet });
}
must(packetCount === 2 && missingRequests === 1 && requestDrift === 3 && nativeCalls === 21,
  'Expected complete missing, corruption and native control scope not retained.');
const audit = { protocol: 'independent-perception-saved-original-audit-v1', auditedAt: new Date().toISOString(),
  controlsPassed: /ℹ fail 0(?:\r?\n|$)/u.test(log), originalDirectories: roots.length,
  nativeCalls, originalGets, archivedGets, packetCount, missingRequests, requestDrift, originals,
  responseEnvelopeValidation: 'not-archived', mainSdkValidated: false, wholeGameVerified: false, grantsAcceptance: false };
await writeFile(outputPath, JSON.stringify(audit, null, 2));
console.log(JSON.stringify(audit, null, 2));
