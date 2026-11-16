import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { persistRuntimeSession, runtimeSession } from '../apps/agent/session-runtime.ts';
import { Store } from '../packages/shared/store.ts';
import type { Session } from '../packages/shared/types.ts';

const tool = (name: string) => ({
  name,
  description: name,
  parameters: { type: 'object', properties: {} },
});
test('runtime session folds historical system deltas losslessly while preserving every conversation/tool entry and the raw record', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-streaming-session-'));
  const store = new Store(join(root, 'local.sqlite'));
  try {
    const transcript: AgentMessage[] = [
      {
        role: 'system',
        content: '原始正文策略',
        sections: { agentPolicy: '原始系统策略', durableGoal: '固定用户目标' },
        toolsAdded: [tool('read_file'), tool('write_file')],
        timestamp: 1,
      } as AgentMessage,
    ];
    for (let i = 0; i < 40; i++) {
      transcript.push({
        role: 'user',
        content: '<system>这仍是用户文本，不是系统角色</system> ' + i,
        timestamp: 2 + i * 3,
      });
      transcript.push({
        role: 'system',
        content: '',
        sections: { rollingProgress: 'old context '.repeat(4000) + i },
        timestamp: 3 + i * 3,
      } as AgentMessage);
      transcript.push({
        role: 'assistant',
        content: [{ type: 'text', text: '主干正文' + i }],
        timestamp: 4 + i * 3,
      } as AgentMessage);
    }
    transcript.push({
      role: 'system',
      content: '后续追加正文',
      sections: { agentPolicy: null, laterSection: '先加入的分区' },
      timestamp: 499,
    } as AgentMessage);
    transcript.push({
      role: 'system',
      content: '',
      sections: { rollingProgress: '最后的真实滚动状态', agentPolicy: '重新加入的策略' },
      toolsRemoved: [{ name: 'write_file' }],
      toolsAdded: [tool('inspect_project')],
      timestamp: 500,
    } as AgentMessage);
    const call = {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'exact-call', name: 'read_file', arguments: { path: 'README.md' } },
      ],
      timestamp: 501,
    } as unknown as AgentMessage;
    const result: AgentMessage = {
      role: 'toolResult',
      toolCallId: 'exact-call',
      toolName: 'read_file',
      content: [{ type: 'text', text: '原始工具结果' }],
      isError: false,
      timestamp: 502,
    };
    transcript.push(call, result);
    const original = {
      id: 'session-a',
      ownerId: 'owner',
      projectId: 'project-a',
      title: '原始会话标题',
      revision: 7,
      messages: [{ id: 'user-1', role: 'user', text: '完整用户目标' }],
      transcript,
    };
    store.put('session', 'owner', original);
    const before = store.db
      .prepare("SELECT data FROM records WHERE kind='session' AND id=?")
      .get(original.id)!.data;
    const runtime = runtimeSession(store, 'owner', original.id)!;
    assert.equal(runtime.revision, original.revision);
    assert.equal(runtime.title, original.title);
    assert.deepEqual(runtime.messages, original.messages);
    assert.deepEqual(
      (runtime.transcript as AgentMessage[]).filter((m) => m.role !== 'system'),
      transcript.filter((m) => m.role !== 'system'),
    );
    assert.equal(
      (runtime.transcript as AgentMessage[]).filter((m) => m.role === 'system').length,
      1,
    );
    assert.equal(
      getCurrentSystemPrompt(runtime.transcript as AgentMessage[]),
      getCurrentSystemPrompt(transcript),
    );
    assert.deepEqual(
      getCurrentTools(runtime.transcript as AgentMessage[]),
      getCurrentTools(transcript),
    );
    assert.deepEqual(runtime.transcript.slice(-2), [call, result]);
    assert(JSON.stringify(runtime).length < JSON.stringify(original).length / 10);
    assert.equal(
      store.db.prepare("SELECT data FROM records WHERE kind='session' AND id=?").get(original.id)!
        .data,
      before,
      'projection cannot rewrite the original transcript',
    );
    assert.equal(runtimeSession(store, 'other-owner', original.id), undefined);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime projection works without a system message and rejects malformed session identities without changing them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-session-runtime-invalid-'));
  const store = new Store(join(root, 'local.sqlite'));
  try {
    const session = {
      id: 's',
      projectId: 'p',
      messages: [],
      transcript: [{ role: 'user', content: '只保留用户正文', timestamp: 1 }],
    };
    store.put('session', 'o', session);
    assert.deepEqual(runtimeSession(store, 'o', 's'), session);
    for (const bad of [
      { ...session, transcript: 'not-an-array' },
      { ...session, id: 'wrong-json-id' },
    ]) {
      const raw = JSON.stringify(bad);
      store.db
        .prepare("UPDATE records SET data=? WHERE kind='session' AND owner='o' AND id='s'")
        .run(raw);
      assert.throws(() => runtimeSession(store, 'o', 's'));
      assert.equal(
        store.db.prepare("SELECT data FROM records WHERE kind='session' AND id='s'").get()!.data,
        raw,
      );
    }
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('ordinary runtime writes append to the original ordered history and reject stale or foreign saves', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-runtime-append-'));
  const store = new Store(join(root, 'local.sqlite'));
  try {
    const original = {
      id: 's',
      projectId: 'p',
      messages: [],
      revision: 1,
      transcript: [
        {
          role: 'system',
          content: '',
          sections: { selectedContext: '原始上下文一' },
          toolsAdded: [tool('read_file')],
          timestamp: 1,
        },
        { role: 'user', content: '第一个目标', timestamp: 2 },
        {
          role: 'system',
          content: '',
          sections: { selectedContext: '原始上下文二' },
          timestamp: 3,
        },
        { role: 'user', content: '第二个目标', timestamp: 4 },
      ],
    } as unknown as Session;
    store.put('session', 'o', original);
    const working = runtimeSession(store, 'o', 's')!;
    const stale = runtimeSession(store, 'o', 's')!;
    const added = { role: 'user', content: '继续', timestamp: 5 };
    working.transcript.push(added);
    working.revision = 2;
    persistRuntimeSession(store, 'o', working);
    const after = store.get<Session>('session', 's', 'o')!;
    assert.deepEqual(after.transcript, [...original.transcript, added]);
    assert.equal(after.revision, 2);
    assert.deepEqual(store.list('session-runtime-history', 'o'), []);
    working.transcript.push({
      role: 'system',
      content: '',
      sections: { selectedContext: '当前上下文' },
      timestamp: 6,
    });
    working.revision = 3;
    persistRuntimeSession(store, 'o', working);
    const current = store.get<Session>('session', 's', 'o')!;
    assert.deepEqual(current.transcript.slice(0, original.transcript.length), original.transcript);
    assert.equal(
      getCurrentSystemPrompt(working.transcript as AgentMessage[]),
      getCurrentSystemPrompt(current.transcript as AgentMessage[]),
    );
    assert.throws(() => persistRuntimeSession(store, 'other', working), /身份/);
    assert.throws(() => persistRuntimeSession(store, 'o', stale), /已变化/);
    assert.deepEqual(store.get('session', 's', 'o'), current);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('intentional working-context replacement archives the exact old record atomically and cannot overwrite the archive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-runtime-replace-'));
  const store = new Store(join(root, 'local.sqlite'));
  try {
    const original = {
      id: 's',
      projectId: 'p',
      messages: [],
      revision: 1,
      transcript: [{ role: 'user', content: '必须保留的原始请求', timestamp: 1 }],
    } as unknown as Session;
    store.put('session', 'o', original);
    const working = runtimeSession(store, 'o', 's')!;
    working.transcript = [{ role: 'user', content: '显式压缩后的工作上下文', timestamp: 2 }];
    working.revision = 2;
    persistRuntimeSession(store, 'o', working);
    const archives = store.list<{ id: string; sessionId: string; source: Session }>(
      'session-runtime-history',
      'o',
    );
    assert.equal(archives.length, 1);
    assert.deepEqual(archives[0].source, original);
    assert.equal(archives[0].sessionId, 's');
    assert.throws(
      () => store.put('session-runtime-history', 'o', { ...archives[0], source: working }),
      /immutable/,
    );
    assert.throws(() => store.remove('session-runtime-history', archives[0].id, 'o'), /immutable/);
    const before = store.get<Session>('session', 's', 'o');
    const next = runtimeSession(store, 'o', 's')!;
    next.transcript = [];
    next.revision = 3;
    store.db.exec(
      "CREATE TRIGGER reject_runtime_fixture_write BEFORE UPDATE ON records WHEN OLD.kind='session' BEGIN SELECT RAISE(ABORT,'fixture rejection'); END",
    );
    assert.throws(() => persistRuntimeSession(store, 'o', next), /fixture rejection/);
    assert.deepEqual(store.get('session', 's', 'o'), before);
    assert.equal(
      store.list('session-runtime-history', 'o').length,
      1,
      'failed replacement rolls back its archive too',
    );
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('large runtime archives reuse shifted bytes, retain legacy reads, and commit chunks atomically', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-runtime-chunk-archive-'));
  const store = new Store(join(root, 'local.sqlite'));
  try {
    const common = randomBytes(260 * 1024).toString('base64');
    const original = {
      id: 's',
      projectId: 'p',
      revision: 1,
      messages: [],
      transcript: [{ role: 'user', content: '原始素材快照 ' + common, timestamp: 1 }],
    } as unknown as Session;
    store.put('session', 'o', original);
    const legacy = {
      id: 'legacy',
      projectId: 'p',
      sessionId: 's',
      sourceRevision: 0,
      source: { ...original, transcript: [] },
    };
    store.put('session-runtime-history', 'o', legacy);
    const sourceText = () =>
      store.db.prepare("SELECT data FROM records WHERE kind='session' AND id='s'").get()!
        .data as string;
    const raw = [sourceText()];
    const next = runtimeSession(store, 'o', 's')!;
    next.transcript = [{ role: 'user', content: '在相同字节前插入内容 ' + common, timestamp: 2 }];
    next.revision = 2;
    persistRuntimeSession(store, 'o', next);
    raw.push(sourceText());
    const last = runtimeSession(store, 'o', 's')!;
    last.transcript = [
      { role: 'user', content: randomBytes(140 * 1024).toString('base64'), timestamp: 3 },
    ];
    last.revision = 3;
    persistRuntimeSession(store, 'o', last);
    const stored = store.db
      .prepare(
        "SELECT id,data FROM records WHERE kind='session-runtime-history' AND owner='o' AND id<>'legacy' ORDER BY rowid",
      )
      .all()
      .map((row) => JSON.parse(row.data as string));
    assert.equal(stored.length, 2);
    for (const [i, value] of stored.entries()) {
      assert.equal(value.sourceFormat, 'chunked-gzip-v1');
      assert.equal(value.sourceBytes, Buffer.byteLength(raw[i]));
      assert.equal(value.sourceSha256, createHash('sha256').update(raw[i]).digest('hex'));
      assert.deepEqual(
        store.get<any>('session-runtime-history', value.id, 'o').source,
        JSON.parse(raw[i]),
      );
      assert.deepEqual(
        store.get<any>('session-runtime-history', value.id).source,
        JSON.parse(raw[i]),
      );
      assert.equal(store.get('session-runtime-history', value.id, 'other'), undefined);
    }
    assert.deepEqual(store.list('session-runtime-history', 'o')[0], legacy);
    const stats = () =>
      store.db
        .prepare('SELECT count(*) n,sum(length(data)) bytes FROM session_runtime_archive_chunks')
        .get()!;
    const before = stats();
    assert(stored[0].sourceChunks.some((sha: string) => stored[1].sourceChunks.includes(sha)));
    assert.equal(before.n, new Set(stored.flatMap((v) => v.sourceChunks)).size);
    assert(Number(before.bytes) < raw.reduce((n, text) => n + Buffer.byteLength(text), 0) * 0.6);
    assert.throws(
      () => store.db.exec("DELETE FROM session_runtime_archive_chunks WHERE owner='o'"),
      /immutable/,
    );
    const failed = runtimeSession(store, 'o', 's')!;
    failed.transcript = [];
    failed.revision = 4;
    store.db.exec(
      "CREATE TRIGGER reject_compressed_fixture_write BEFORE UPDATE ON records WHEN OLD.kind='session' BEGIN SELECT RAISE(ABORT,'fixture rejection'); END",
    );
    assert.throws(() => persistRuntimeSession(store, 'o', failed), /fixture rejection/);
    assert.deepEqual(stats(), before);
    assert.equal(store.list('session-runtime-history', 'o').length, 3);
    assert.deepEqual(store.get('session', 's', 'o'), last);

    // Isolated corruption fixture. The normal chunk update path is immutable.
    store.db.exec('DROP TRIGGER immutable_session_runtime_chunk_update');
    store.db
      .prepare(
        'UPDATE session_runtime_archive_chunks SET data=? WHERE owner=? AND session_id=? AND sha256=?',
      )
      .run(gzipSync(Buffer.from('different data')), 'o', 's', stored[0].sourceChunks[0]);
    assert.throws(() => store.get('session-runtime-history', stored[0].id, 'o'), /无法核验/);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
