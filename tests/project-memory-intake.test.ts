import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { Store } from '../packages/shared/store.ts';
import type { ChatMessage } from '../packages/shared/types.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { parseProjectMemoryCorrection } from '../apps/agent/project-memory-correction.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';

test('capture uses exact original ranges and ignores fenced and quoted instructions', () => {
  assert.equal(parseProjectMemoryCorrection('> 更正：引擎版本从 4.1 改为 4.2'), undefined);
  assert.equal(
    parseProjectMemoryCorrection('~~~text\n更正：引擎版本从 4.1 改为 4.2\n~~~'),
    undefined,
  );
  assert.equal(parseProjectMemoryCorrection('有消息提到 4.2，我们是否要升级？'), undefined);
  assert.equal(
    parseProjectMemoryCorrection('以下是读取到的文档。\n更正：引擎版本从 4.1 改为 4.2'),
    undefined,
  );
  const text = '\n  更正：引擎版本从 4.1 改为 4.2。\n';
  const result = parseProjectMemoryCorrection(text)!;
  assert.equal(result.subject, '引擎版本');
  assert.equal(result.previous, '4.1');
  assert.equal(result.current, '4.2');
  assert.equal(text.slice(result.start, result.end), text.trim());
});

test('intake retries after restart and an interrupted receipt creates no second note after approval moved it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-memory-intake-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'db.sqlite');
  const root = join(dir, 'project');
  await mkdir(root);
  let store = new Store(dbPath);
  t.after(() => store.close());
  const owner = 'owner-intake',
    project = 'project-intake',
    session = 'session-intake';
  const message: ChatMessage = {
    id: 'message-intake',
    role: 'user',
    mode: 'ark',
    at: new Date().toISOString(),
    text: '更正：缓存版本从 CacheV1 改为 CacheV2',
  };
  store.put('session', owner, { id: session, projectId: project, messages: [message] });
  const failed = new ProjectMemoryIntake(store, async () => {
    throw new Error('fixture temporarily unavailable');
  });
  assert.equal(
    failed.captureUserMessage(owner, project, session, { ...message, sample: true }),
    undefined,
  );
  assert.equal(
    failed.captureUserMessage(owner, project, session, { ...message, origin: 'goal-supervisor' }),
    undefined,
  );
  const event = failed.captureUserMessage(owner, project, session, message)!;
  assert.equal(failed.captureUserMessage(owner, project, session, message)?.id, event.id);
  await failed.drain(owner, project);
  assert.equal(store.get<typeof event>('project-memory-intake', event.id, owner)?.attempts, 1);
  store.put('project-memory-intake', owner, { ...event, retryAt: '2000-01-01T00:00:00.000Z' });
  store.close();
  store = new Store(dbPath);
  const intake = new ProjectMemoryIntake(store, async () => root);
  await Promise.all([intake.drainIdle(), intake.drain(owner, project)]);
  const memories = new ProjectMemoryFiles(store, root);
  const [draft] = await memories.list(owner, project, '', 0, 8, 'review');
  assert.equal(draft.source?.sha256, memoryContentSha(message.text));
  await memories.review(owner, project, draft.id, draft.revision, 'approved');
  store.put('project-memory-intake', owner, event);
  await intake.drain(owner, project);
  const [approved, extra] = await memories.list(owner, project);
  assert.equal(approved.id, draft.id);
  assert.equal(approved.status, 'approved');
  assert.equal(extra, undefined);
  assert.deepEqual(await readdir(join(root, 'memory', '_inbox')), []);
  assert.equal(store.get<typeof event>('project-memory-intake', event.id, owner)?.noteId, draft.id);

  const tool = intake.tool(owner, project, session, new Set());
  const proposed = {
    title: '缓存版本',
    category: 'decisions',
    claim: '缓存版本：CacheV2',
    source: { kind: 'message', ref: message.id, range: { start: 0, end: message.text.length } },
  };
  const duplicate = (await tool.execute('propose', proposed)).content[0] as { text: string };
  assert.equal(JSON.parse(duplicate.text).noteId, approved.id);
  await assert.rejects(
    tool.execute('wrong-source', {
      ...proposed,
      source: { ...proposed.source, ref: 'other-project-message' },
    }),
    /原始证据/,
  );
});
