import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Run, RunEvent } from '../packages/shared/types.ts';
import { computerPlugin, computerSkill } from '../packages/shared/computer-use.ts';
import {
  createVoiceAgent, type VoiceUpdate, type VoiceWorkspace,
} from '../apps/web/src/features/voice-agent.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

type Host = Parameters<typeof createVoiceAgent>[0];
const task = { id: 'utterance', command: '在刚才的窗口里找到文档并按时间排序' };
const initial: Run = {
  id: 'run', projectId: 'project', sessionId: 'chat', status: 'running',
  startedAt: '', text: '', mode: 'ark', prompt: task.command,
};
function fixture(overrides: Partial<Host> = {}) {
  const context: VoiceWorkspace = {
    cloud: {
      user: { id: 'user', name: '测试', role: 'member', status: 'active', email: '', createdAt: '' },
      arkConfigured: true, plugins: [computerPlugin],
      skills: [{ ...computerSkill, origin: 'cloud', id: 'authorized-guide' }],
    },
    local: {
      projects: [{ id: 'project', access: 'write', name: 'test', root: '', description: '', engine: '', createdAt: '' }],
      runtime: { online: true, framework: '', sandbox: '' },
    },
    session: { id: 'chat', projectId: 'project', expertTeamChoice: 'content-creation' },
  };
  const updates: VoiceUpdate[] = [];
  const starts: Parameters<Host['start']>[] = [];
  const stops: string[] = [];
  const bridge = createVoiceAgent({
    context: () => context,
    owner: () => 'user',
    start: async (...args) => { starts.push(args); return initial; },
    watch: async () => {},
    read: async () => ({ ...initial, status: 'completed', text: '已按时间排序' }),
    stop: async id => { stops.push(id); },
    update: event => updates.push(event),
    refresh: () => {},
    ...overrides,
  });
  return { ...bridge, context, starts, stops, updates };
}

test('spoken act turns retain selected session, workbench and scoped computer guide, never the draft', async () => {
  const fixtureRun = fixture({
    watch: async (runId, emit) => {
      const send = (type: string, data: RunEvent['data']) =>
        emit({ id: 'event', type, data, seq: 1, at: '', runId });
      send('tool.started', { name: 'computer_observe', args: { text: 'private text' } });
      send('decision.requested', { question: 'private question' });
      send('tool.started', { name: 'browser_action', args: { action: 'handoff' } });
    },
  });
  const { receive, starts, updates, context } = fixtureRun;
  await receive(task);
  await receive(task);
  assert.deepEqual(starts, [['chat', {
    mode: 'ark', prompt: task.command, workMode: 'act',
    expertTeamChoice: 'content-creation', expertTeamScope: 'turn', skillIds: ['authorized-guide'],
  }]]);
  assert(updates.some(e => /选择下一步/.test(e.text)));
  assert(updates.some(e => /接管/.test(e.text)));
  assert(!JSON.stringify(updates).includes('private'));
  assert.deepEqual(updates.at(-1), { id: task.id, status: 'completed', text: '已按时间排序' });
  context.local!.projects[0].capabilityPauses = { plugins: ['computer-use'] };
  await receive({ ...task, id: 'next' });
  assert.deepEqual(starts[1][1].skillIds, []);
});

test('voice control never replaces, steers or cancels a busy session, or dispatches a stale account', async () => {
  const { receive, context, starts, stops, updates } = fixture();
  context.session!.activeRunId = 'typed';
  await receive(task);
  await receive({ ...task, cancel: true });
  delete context.session!.activeRunId;
  context.cloud!.user.id = 'other';
  await receive({ ...task, id: 'stale' });
  assert.deepEqual(starts, []);
  assert.deepEqual(stops, []);
  assert.deepEqual(updates.map(e => e.status), ['error', 'error']);
});

test('cancel during admission waits for the actual voice run ID, despite a session switch', async () => {
  const admission = deferred<Run>();
  const { receive, context, stops, updates } = fixture({ start: () => admission.promise });
  const running = receive(task);
  context.session!.id = 'another';
  await receive({ ...task, id: 'busy' });
  await receive({ ...task, cancel: true });
  admission.resolve(initial);
  await running;
  assert.deepEqual(stops, ['run']);
  assert(updates.some(e => e.id === 'busy' && e.status === 'error'));
  assert.equal(updates.at(-1)?.text, '已停止语音任务');
});

test('cancel interrupts the live stream and never acknowledges an unconfirmed stop', async () => {
  const watching = deferred<void>();
  const { receive, cancel, updates } = fixture({
    watch: async (_, __, signal) => {
      watching.resolve();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    },
    stop: async () => { throw Error('offline'); },
  });
  const running = receive(task);
  await watching.promise;
  cancel();
  await running;
  assert.match(updates.at(-1)!.text, /未能确认停止/);
  assert(!updates.some(e => e.status === 'completed'));
});
