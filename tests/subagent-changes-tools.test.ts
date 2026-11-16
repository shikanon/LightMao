import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createCollaborationTools,
  collaborationToolNames,
} from '../apps/agent/collaboration-tools.ts';
import type { CollaborationService } from '../apps/agent/collaboration.ts';
import type { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { createApi } from '../apps/api/server.ts';
import type { CloudBootstrap, Plugin } from '../packages/shared/types.ts';

test('Main private-diff tool preserves host inspection separately and binds the authenticated chat scope', async () => {
  const taskId = randomUUID(),
    project = randomUUID(),
    session = randomUUID(),
    run = randomUUID();
  const calls: unknown[] = [];
  const inspection = {
    origin: 'subagent-changes' as const,
    taskId,
    path: 'src/art.js',
    view: 'after' as const,
    sourceSha256: 'a'.repeat(64),
    beforeSha256: null,
    afterSha256: 'b'.repeat(64),
    fileSha256: 'c'.repeat(64),
    offset: 0,
    end: 5,
    totalChars: 5,
    archiveRef: 'd'.repeat(64),
    referenceOnly: true as const,
  };
  const service = {
    assertModelTask: (owner: string, p: string, s: string, id: string) => {
      assert.deepEqual([owner, p, s, id], ['owner', project, session, taskId]);
      return { id };
    },
  } as unknown as CollaborationService;
  const tool = createCollaborationTools({
    service,
    ground: {} as GroundTruthService,
    changes: {
      review: async (input) => {
        calls.push(input);
        return {
          version: 'subagent-change-review-v1',
          taskId,
          projectId: project,
          sessionId: session,
          taskStatus: 'reported',
          status: 'sealed',
          baseSourceSha256: 'e'.repeat(64),
          privateSourceSha256: 'a'.repeat(64),
          mainSourceSha256: 'f'.repeat(64),
          view: 'after',
          ref: 'd'.repeat(64),
          sha256: 'c'.repeat(64),
          text: 'abc\n中',
          offset: 0,
          nextOffset: null,
          totalChars: 5,
          totalFiles: 1,
          inspection,
          referenceOnly: true,
          contentStatus: 'text',
          format: 'source',
          grantsAcceptance: false,
          grantsPermissions: false,
          applied: false,
        };
      },
    },
    owner: 'owner',
    project,
    session,
    run,
    token: 'test',
    mode: 'ark',
  }).find((tool) => tool.name === 'read_subagent_changes')!;
  assert(collaborationToolNames.includes(tool.name));
  const response = await tool.execute(
    'call',
    { taskId, path: 'src/art.js', view: 'after' },
    new AbortController().signal,
  );
  const value = JSON.parse(
    response.content
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('\n'),
  );
  assert.equal(value.text, 'abc\n中');
  assert.equal(value.inspection, undefined);
  assert.equal(value.applied, false);
  assert.deepEqual((response.details as { inspection: unknown }).inspection, inspection);
  assert.deepEqual(calls, [
    {
      taskId,
      path: 'src/art.js',
      view: 'after',
      ownerId: 'owner',
      projectId: project,
      sessionId: session,
    },
  ]);
});

test('foreign child is rejected before private-diff service reads any source bytes', async () => {
  let read = false;
  const tool = createCollaborationTools({
    service: {
      assertModelTask: () => {
        throw Error('not this chat');
      },
    } as unknown as CollaborationService,
    changes: {
      review: async () => {
        read = true;
        throw Error('must not run');
      },
    },
    ground: {} as GroundTruthService,
    owner: 'owner',
    project: 'p',
    session: 's',
    run: 'r',
    token: 't',
    mode: 'ark',
  }).find((tool) => tool.name === 'read_subagent_changes')!;
  const result = await tool.execute('call', { taskId: randomUUID() }, new AbortController().signal);
  assert.equal(read, false);
  assert.equal((result.details as { failed: boolean }).failed, true);
});

test('source review rejects original coerced parameters before scope and source access', async () => {
  let scopeCalls = 0, sourceCalls = 0;
  const tool = createCollaborationTools({
    service: { assertModelTask: () => { scopeCalls++; } } as unknown as CollaborationService,
    changes: { review: async () => { sourceCalls++; throw Error('must not read'); } },
    ground: {} as GroundTruthService,
    owner: 'owner', project: 'p', session: 's', run: 'r', token: 't', mode: 'ark',
  }).find(t => t.name === 'read_subagent_changes')!;
  assert(tool.prepareArguments);
  for (const patch of [
    { limit: 1.5 }, { limit: '173' }, { limit: null }, { limit: true },
    { limit: 0 }, { limit: -1 }, { limit: 4001 },
    { offset: 1.5 }, { offset: '3' }, { offset: null }, { offset: true },
    { offset: -1 }, { offset: Number.MAX_SAFE_INTEGER + 1 },
    { path: null }, { view: null }, { ref: null }, { unexpected: 'field' },
    { path: '' }, { path: '../source.js' }, { ref: 'bad-ref' },
  ]) {
    const input = { taskId: randomUUID(), path: 'src/module.js', view: 'after', ...patch };
    const before = JSON.stringify(input);
    assert.throws(() => tool.prepareArguments!(input), new RegExp(Object.keys(patch)[0]));
    assert.equal(JSON.stringify(input), before);
    const result = await tool.execute('invalid', input, new AbortController().signal);
    assert.equal((result.details as { failed: boolean }).failed, true);
    assert.equal((result.details as { inspection?: unknown }).inspection, undefined);
  }
  assert.equal(scopeCalls, 0);
  assert.equal(sourceCalls, 0);
});

test('source review preparation preserves the raw object and leaves defaults to the service', () => {
  const tool = createCollaborationTools({
    service: {} as CollaborationService, ground: {} as GroundTruthService,
    changes: { review: async () => { throw Error('must not read'); } },
    owner: 'owner', project: 'p', session: 's', run: 'r', token: 't', mode: 'ark',
  }).find(t => t.name === 'read_subagent_changes')!;
  for (const input of [
    { taskId: randomUUID() },
    { taskId: randomUUID(), path: 'src/module.js' },
    { taskId: randomUUID(), path: 'src/module.js', view: 'after', offset: 0, limit: 1 },
    { taskId: randomUUID(), path: 'src/module.js', view: 'before', limit: 4000, ref: 'a'.repeat(64) },
  ]) {
    const before = JSON.stringify(input);
    assert.equal(tool.prepareArguments!(input), input);
    assert.equal(JSON.stringify(input), before);
  }
});

test('read-diff catalog migration preserves disabled/custom plugin settings and is idempotent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-changes-tool-migration-'));
  const api = await createApi({
    dataDir: dir,
    demo: true,
    storage: 'local',
    permissionMode: 'custom',
  });
  try {
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const owner = login.user.id as string,
      headers = { authorization: 'Bearer ' + login.token };
    await api.app.inject({ url: '/api/bootstrap', headers });
    const id = owner + ':collaboration';
    const plugin = api.store.get<Plugin & { catalogId: string }>('plugin', id, owner)!;
    api.store.put('plugin', owner, {
      ...plugin,
      enabled: false,
      name: 'custom name',
      tools: ['get_subagent_result'],
    });
    api.store.remove('plugin-upgrade', owner + ':collaboration-changes-v1', owner);
    for (let i = 0; i < 2; i++) {
      const response = await api.app.inject({ url: '/api/bootstrap', headers });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json<CloudBootstrap>().features?.generationHistory, true);
    }
    const current = api.store.get<Plugin>('plugin', id, owner)!;
    assert.equal(current.enabled, false);
    assert.equal(current.name, 'custom name');
    assert.deepEqual(current.tools, ['get_subagent_result', 'read_subagent_changes']);
    assert.equal(api.store.list('usage', 'system').length, 0);
  } finally {
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
