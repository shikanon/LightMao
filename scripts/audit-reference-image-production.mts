import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { gameReferenceImageProductionGuide } from '../packages/shared/reference-image-production-guidance.ts';
import { generationPromptReviewEvidence } from '../apps/agent/generation-prompt-review-evidence.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';

// Read-only audit: no Store, provider, resume, generation or engine operation.
const { values } = parseArgs({ options: {
  original: { type: 'string' }, overview: { type: 'string' },
  three: { type: 'string' }, godot: { type: 'string' },
  previousAudit: { type: 'string' }, output: { type: 'string' },
} });
assert(values.original && values.overview && values.three && values.previousAudit && values.output);
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const text = (value: any): string => typeof value === 'string' ? value :
  Array.isArray(value) ? value.map(p => p.type === 'text' ? p.text : text(p.content)).join('\n') :
    JSON.stringify(value);
const wireKey = (body: any) => JSON.stringify([body.messages, body.tools ?? [],
  body.tool_choice, body.max_tokens, body.max_completion_tokens,
  body.parallel_tool_calls, body.stream]);
function open(root: string, database = 'agent/local.sqlite') {
  const db = new DatabaseSync(join(root, database), { readOnly: true });
  db.exec('BEGIN');
  const rows = (kind: string) => (db.prepare('SELECT data FROM records WHERE kind=? ORDER BY rowid')
    .all(kind) as { data: string }[]).map(row => JSON.parse(row.data));
  const events = rows('trace-event'), payloads = new Map(rows('trace-payload').map(row => [row.id, row]));
  const payload = (event: any) => {
    const row = payloads.get(event.payloadRef);
    assert(row); assert.equal(sha(row.text), row.sha256);
    assert.equal(row.sha256, event.payloadSha256);
    return JSON.parse(row.text);
  };
  const chains = rows('trace-head').map(head => {
    const chain = events.filter(event => event.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
      assert.equal(sha(JSON.stringify(body)), hash); previous = hash;
      if (event.payloadRef) payload(event);
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
    return { traceId: head.id, events: chain.length, lastHash: previous };
  });
  assert.equal(chains.reduce((n, chain) => n + chain.events, 0), events.length);
  return { db, rows, events, payload, chains };
}
const priorBytes = await readFile(resolve(values.previousAudit));
assert.equal(sha(priorBytes), 'ece3d83c512b57a50a836d7cc1db452d5a024a53335f7729bad4c8c6457f4336');
const prior = JSON.parse(priorBytes.toString());
assert.equal(prior.originalDatabasesOpenedReadOnly, true);
const guarded = [];
for (const file of prior.guarded) {
  assert.equal(sha(await readFile(file.path)), file.sha256);
  guarded.push(file);
}
const original = open(resolve(values.original));
let old: any;
try {
  const artist = original.rows('subagent-task').find(task => task.role.id === 'assets');
  assert(artist);
  const requests = original.events.filter(event => event.traceId === artist.id && event.kind === 'model.request');
  assert.equal(requests.length, 8);
  const declarations = requests.map(event => {
    const body = original.payload(event);
    const image = body.tools.find((tool: any) => tool.function.name === 'generate_image').function;
    const layers = body.tools.find((tool: any) => tool.function.name === 'decompose_reference_image').function;
    assert.equal(image.parameters.properties.additionalReferenceAssetIds.minItems, 1);
    assert.equal(image.parameters.properties.additionalReferenceAssetIds.maxItems, 3);
    assert(image.description.includes('单帧被遮挡'));
    assert.equal(layers.parameters.properties.additionalReferenceAssetIds, undefined);
    assert(!text(body.messages).includes(gameReferenceImageProductionGuide));
    return { eventId: event.id, payloadSha256: event.payloadSha256, multipleImagesExposed: true,
      singleImageDecomposition: true, newRoutingGuidePresent: false };
  });
  const activationEvent = original.events.find(event => event.traceId === artist.id && event.kind === 'skill.activated');
  const activation = original.payload(activationEvent);
  assert.equal(activation.text.length, 4000);
  assert.equal(sha(activation.text), 'c24a1e558d6881be9493a7d582b347601fa6c709bb38fff40bd5d56334d8e7a1');
  assert(activation.text.includes('同一主体2–4张native互补视图'));
  const reviews = prior.rows.map((row: any) => {
    const saved = original.rows('tool-payload').find(payload => payload.id === row.id);
    assert(saved); assert.equal(sha(saved.text), row.originalPayloadSha256);
    const raw = JSON.parse(JSON.parse(saved.text).result.content[0].text);
    assert.deepEqual(generationPromptReviewEvidence('decompose_reference_image', raw), row.sources);
    return { payloadId: row.id, payloadSha256: row.originalPayloadSha256, sources: row.sources };
  });
  old = { directory: resolve(values.original), artistTaskId: artist.id,
    chains: original.chains, declarations, reviews,
    activeSkill: { skillId: activation.skillId, bodySha256: sha(activation.text), chars: activation.text.length,
      preexistingMultiFrameGuidance: true } };
} finally { original.db.close(); }

const cases = [];
for (const directory of [values.overview, values.three, ...(values.godot ? [values.godot] : [])]) {
  const root = resolve(directory);
  const bytes = await readFile(join(root, 'evidence.private.json')), evidence = JSON.parse(bytes.toString());
  assert.equal(evidence.protocol, 'lightmao-reference-production-native-v1');
  assert.equal(evidence.paidSubmissions, 0); assert.equal(evidence.grantsAcceptance, false);
  assert.deepEqual(evidence.errors, []);
  const record = open(root, 'local.sqlite');
  try {
    const unusedGateway = new Set<any>(evidence.gatewayWires), unusedUpstream = new Set<any>(evidence.wires);
    const witnessed = record.events.filter(event => event.kind === 'model.request').map(event => {
      const declared = record.payload(event);
      const gateway = [...unusedGateway].find(wire => wireKey(JSON.parse(wire.body)) === wireKey(declared));
      assert(gateway, 'missing actual gateway HTTP body'); unusedGateway.delete(gateway);
      const upstream = [...unusedUpstream].find(wire =>
        wireKey(JSON.parse(wire.body)) === wireKey(JSON.parse(gateway.body)));
      assert(upstream, 'missing actual provider HTTP body'); unusedUpstream.delete(upstream);
      for (const wire of [gateway, upstream]) {
        assert.equal(sha(wire.body), wire.sha256);
        assert.equal(Buffer.byteLength(wire.body), wire.bytes);
      }
      return { event, body: JSON.parse(upstream.body), gatewaySha256: gateway.sha256,
        upstreamSha256: upstream.sha256 };
    });
    const tasks = record.rows('subagent-task'), artist = tasks.find(task => task.role.id === 'assets');
    assert(artist); assert(artist.objective.includes(gameReferenceImageProductionGuide));
    const art = witnessed.filter(request => request.event.traceId === artist.id);
    assert(art.length > 0);
    for (const request of art) {
      assert(text(request.body.messages).includes(gameReferenceImageProductionGuide));
      const image = request.body.tools.find((tool: any) => tool.function.name === 'generate_image').function;
      assert.equal(image.parameters.properties.additionalReferenceAssetIds.minItems, 1);
      assert.equal(image.parameters.properties.additionalReferenceAssetIds.maxItems, 3);
      const layers = request.body.tools.find((tool: any) => tool.function.name === 'decompose_reference_image').function;
      assert.equal(layers.parameters.properties.additionalReferenceAssetIds, undefined);
    }
    let implementationPage: { chars: number; bodySha256: string; nextOffset: null;
      requestPayloadSha256: string; gatewaySha256: string; upstreamSha256: string } | undefined;
    if (evidence.evidenceMode === 'godot-startup') {
      const framework = tasks.find(task => task.role.id === 'framework');
      assert(framework);
      const request = witnessed.find(value => value.event.traceId === framework.id);
      assert(request);
      const system = request.body.messages.filter((message: any) => message.role === 'system')
        .map((message: any) => text(message.content)).join('\n');
      const active = JSON.parse(system.match(
        /<activated_game_skill permissions="unchanged">(\{.*\})<\/activated_game_skill>/u,
      )?.[1] ?? 'null');
      const stock = gameDevelopmentSkills.find(skill => skill.slug === 'game-implementation')!;
      assert.equal(active.text, stock.content);
      assert.equal(active.phase, 'implementation');
      assert.equal(active.nextOffset, null);
      assert.equal(active.text.length, 3965);
      assert(active.text.endsWith('遇版本冲突保留当前修改并重新协调。'));
      const activation = record.events.find(event => event.traceId === framework.id && event.kind === 'skill.activated');
      assert(activation);
      assert.deepEqual(record.payload(activation).text, active.text);
      implementationPage = { chars: active.text.length, bodySha256: sha(active.text), nextOffset: null,
        requestPayloadSha256: request.event.payloadSha256, gatewaySha256: request.gatewaySha256,
        upstreamSha256: request.upstreamSha256 };
    }
    const archived = record.rows('tool-payload');
    const details = new Map(record.rows('tool-detail').map(row => [row.id, row]));
    for (const row of archived) {
      const detail = details.get(row.id);
      assert(detail); assert.equal(sha(row.text), detail.sha256);
    }
    assert.equal(record.rows('media-submission-inbox-v1').length, 0);
    assert.equal(record.rows('generation-budget-reservation').length, 0);
    const api = new DatabaseSync(join(root, 'server.sqlite'), { readOnly: true });
    try {
      assert.equal((api.prepare('SELECT count(*) n FROM records WHERE kind=?').get('generation') as { n: number }).n, 0);
    } finally { api.close(); }
    cases.push({ directory: root, evidenceMode: evidence.evidenceMode,
      evidenceSha256: sha(bytes), chains: record.chains, toolArchives: archived.length,
      streamRequests: witnessed.length, nonStreamRequests: unusedUpstream.size,
      artistTaskId: artist.id, artistObjectiveSha256: sha(artist.objective),
      artistWritePaths: artist.writePaths,
      ...(implementationPage ? { implementationPage } : {}),
      artRequests: art.map(request => ({ eventId: request.event.id,
        payloadSha256: request.event.payloadSha256, gatewaySha256: request.gatewaySha256,
        upstreamSha256: request.upstreamSha256, guidePresent: true })),
      paidSubmissions: 0, grantsAcceptance: false });
  } finally { record.db.close(); }
}
for (const file of guarded) assert.equal(sha(await readFile(file.path)), file.sha256);
const result = { protocol: 'reference-image-production-audit-v1', readOnlyDatabases: true,
  previousAuditSha256: sha(priorBytes), guideSha256: sha(gameReferenceImageProductionGuide),
  guarded, original: old, cases, paidCalls: 0, evaluatedCaseWrites: 0,
  grantsAcceptance: false, fullGoalComplete: false };
await writeFile(resolve(values.output), JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), originalArtRequests: old.declarations.length,
  originalReviews: old.reviews.length, cases: cases.map(c => ({ mode: c.evidenceMode,
    requests: c.streamRequests, artRequests: c.artRequests.length, toolArchives: c.toolArchives })),
  paidCalls: 0, fullGoalComplete: false }));
