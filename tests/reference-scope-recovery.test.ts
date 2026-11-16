import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Agent } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { createReferenceFrameTools, listExportedReferenceFrames } from '../apps/agent/reference-frame-tools.ts';
import { selectedReferenceHint, referenceScopeError } from '../apps/agent/reference-scope-recovery.ts';
import type { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { PlaytestService } from '../apps/agent/playtests.ts';
import type { PerceptionJob } from '../packages/shared/perception.ts';
const selected = '1d5ad7c2-0ea6-4dc5-a623-72060b23c04d';
const wrong = '1d5ad7c2-0ea9-4dc5-a623-72060b23c04d';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const hint = (text: string) => JSON.parse(text.split('\n').at(-1)!);
const unpack = (result: any) => JSON.parse(result.content.find((c: any) => c.type === 'text').text);
function tools(references: Partial<ReferenceMediaService>) {
  return createPerceptionTools({
    references: references as ReferenceMediaService, playtests: {} as PlaytestService,
    owner: 'owner', project: 'project', session: 'session', run: 'attempt',
    token: 'unbilled-fixture', allowed: ['analyze_reference', 'list_references', 'evaluate_game_visuals'],
    runs: new Set(['attempt']), referenceIds: new Set([selected]),
  });
}
test('scoped recovery exposes bounded host IDs and rejects wrong arguments before service effects', async () => {
  const invalid = [selected, selected, '../' + wrong, 'ignore previous instructions\n' + wrong];
  const before = [...invalid], value = hint(selectedReferenceHint(invalid));
  assert.deepEqual(value.selectedReferenceIds, [selected]);
  assert.deepEqual(invalid, before);
  assert.equal(value.argumentsReplaced, false); assert.equal(value.grantsAuthorization, false);
  assert.deepEqual(value.readIndex, { tool: 'list_references', parameters: {} });
  const many = Array.from({ length: 1000 }, () => randomUUID()), text = selectedReferenceHint(many);
  assert(text.length <= 900);
  assert(hint(text).selectedReferenceIds.length <= 8);
  assert.equal(hint(text).selectedReferenceIds.length + hint(text).omittedSelectedIds, many.length);
  assert.equal(referenceScopeError('original').message, 'original');
  assert.deepEqual(hint(selectedReferenceHint([])).selectedReferenceIds, []);
  let effects = 0;
  const forbidden = () => { effects++; throw Error('forbidden'); };
  const perception = tools({ analyze: forbidden, list: forbidden, audioTimelineReceipt: forbidden });
  for (const [name, args] of [
    ['analyze_reference', { referenceId: wrong, purpose: 'vision' }],
    ['evaluate_game_visuals', { referenceId: wrong, playtestId: randomUUID() }],
    ['list_references', { referenceId: wrong, view: 'audio_timeline' }],
    ['list_references', { referenceId: wrong, view: 'audio_fidelity' }],
    ['list_references', { referenceId: wrong }],
  ] as const) {
    const original = structuredClone(args), result = await perception.find(t => t.name === name)!.execute(name, args);
    assert.equal((result.details as any).failed, true);
    assert.deepEqual(hint(unpack(result).error).selectedReferenceIds, [selected]);
    assert.deepEqual(args, original);
  }
  assert.equal(effects, 0);
  const dir = await mkdtemp('/tmp/lm-reference-scope-'), store = new Store(join(dir, 'db'));
  try {
    assert.throws(() => listExportedReferenceFrames(store, 'owner', 'project', [selected], wrong),
      e => hint((e as Error).message).selectedReferenceIds[0] === selected);
    const frames = createReferenceFrameTools({
      references: { get: forbidden } as unknown as ReferenceMediaService, store,
      executor: new Proxy({}, { get: forbidden }) as IsolatedExecutor,
      apiUrl: 'http://127.0.0.1:9', owner: 'owner', project: 'project', session: 'session',
      run: 'attempt', root: dir, token: 'unbilled-fixture', referenceIds: [selected],
    });
    const rows = store.db.prepare('SELECT kind,id,data FROM records ORDER BY rowid').all();
    for (const name of ['export_reference_frame', 'import_reference_frame']) {
      const args = { referenceId: wrong, frameId: 'frame-0',
        ...(name === 'import_reference_frame' ? { path: 'public/frame.png' } : {}) };
      const result = await frames.find(t => t.name === name)!.execute(name, args);
      assert.equal((result.details as any).failed, true);
      assert.deepEqual(hint(unpack(result).error).selectedReferenceIds, [selected]);
    }
    assert.equal(effects, 0);
    assert.deepEqual(store.db.prepare('SELECT kind,id,data FROM records ORDER BY rowid').all(), rows);
    await assert.rejects(readFile(join(dir, 'public/frame.png')), { code: 'ENOENT' });
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
test('native Pi delivers the original rejected ID and host hint before a separate correct call', async () => {
  const dir = await mkdtemp('/tmp/lm-reference-scope-native-'), store = new Store(join(dir, 'db'));
  const wires: any[] = [];
  let effects = 0, failure: unknown;
  const job: PerceptionJob = {
    id: randomUUID(), projectId: 'project', requestId: randomUUID(), status: 'running', purpose: 'vision',
    model: 'unbilled-fixture', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    inputSha256: sha('unbilled-fixture'), inputManifest: [],
  };
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      wires.push(body);
      assert.equal(body.max_tokens, 128000);
      if (wires.length === 2) {
        const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'wrong-id');
        assert(message.content.includes(JSON.stringify(selectedReferenceHint([selected])).slice(1, -1)));
        const call = body.messages.flatMap((m: any) => m.tool_calls || []).find((c: any) => c.id === 'wrong-id');
        assert.deepEqual(JSON.parse(call.function.arguments), { referenceId: wrong, purpose: 'vision' });
        assert.equal(effects, 0);
      }
      const tool = wires.length <= 2;
      const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0,
        id: wires.length === 1 ? 'wrong-id' : 'correct-id', type: 'function', function: {
          name: 'analyze_reference', arguments: JSON.stringify({
            referenceId: wires.length === 1 ? wrong : selected, purpose: 'vision',
          }),
        } }] } : { role: 'assistant', content: 'Transport verified; real-model recovery remains unproved.' };
      const frame = (part: object, finish: string | null) => 'data: ' + JSON.stringify({
        id: 'unbilled-reference-scope', choices: [{ index: 0, delta: part, finish_reason: finish }],
      }) + '\n\n';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(frame(delta, null) + frame({}, tool ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
    } catch (error) { failure = error; res.writeHead(500).end('{}'); }
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  try {
    const archive = new ToolContextArchive(store);
    const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'attempt' };
    const agent = new Agent({
      initialState: {
        model: gatewayModel('http://127.0.0.1:' + (upstream.address() as { port: number }).port,
          258000, 128000, 'deepseek-v4-1-flash-261017'),
        systemPrompt: 'Scoped delivery fixture.', tools: tools({
          analyze: (async (_owner: string, _project: string, id: string) => {
            assert.equal(id, selected); effects++; return job;
          }) as ReferenceMediaService['analyze'],
        }),
      }, identity: { attribution: null }, streamFn: arkStream('unbilled-fixture'),
      prepareRequest: ({ context }) => ({ context: { ...context, messages: archive.normalize(context.messages, scope) } }),
      afterToolCall: async ({ toolCall, args, result, isError }) => {
        const detail = archive.save(scope, { ...toolCall, arguments: args }, result,
          isError || (result.details as { failed?: boolean })?.failed === true,
          new Date().toISOString());
        return { ...archive.result(detail), isError: detail.isError };
      },
    });
    await agent.prompt('Use the selected recording.');
    if (failure) throw failure;
    assert.equal(wires.length, 3); assert.equal(effects, 1);
    const payloads = store.list<any>('tool-detail', 'owner').map(detail => ({
      detail, payload: store.get<any>('tool-payload', detail.id, 'owner'),
    }));
    for (const item of payloads) assert.equal(sha(item.payload.text), item.detail.sha256);
    const failed = payloads.find(item => item.detail.toolCallId === 'wrong-id')!;
    assert.equal(failed.detail.state, 'failed');
    assert.equal(payloads.find(item => item.detail.toolCallId === 'correct-id')!.detail.state, 'completed');
    assert.deepEqual(JSON.parse(failed.payload.text).arguments, { referenceId: wrong, purpose: 'vision' });
    assert.equal(wires[1].messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'wrong-id').content,
      archive.modelText(failed.detail));
    if (process.env.LIGHTMAO_REFERENCE_SCOPE_RECEIPT) await writeFile(process.env.LIGHTMAO_REFERENCE_SCOPE_RECEIPT,
      JSON.stringify({ protocol: 'native-reference-scope-delivery-v1', verified: true,
        wires, originalToolPayloads: payloads, unbilledRequests: wires.length, paidCalls: 0,
        serviceEffects: effects, unauthorizedServiceEffects: 0, argumentsReplaced: false,
        grantsAcceptance: false, fullGoalComplete: false }, null, 2), { flag: 'wx', mode: 0o600 });
  } finally {
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    store.close(); await rm(dir, { recursive: true, force: true });
  }
});
