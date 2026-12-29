import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runToolCall } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { BuiltinBrowser, BrowserWindows } from '../apps/agent/builtin-browser.ts';
import {
  archivedComputerArgs,
  ComputerSession,
  LiveBrowserInputs,
  privateToolResultSanitize,
  redactComputerCalls,
} from '../apps/agent/computer/tools.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { Store } from '../packages/shared/store.ts';

const marker = 'synthetic-private-marker';
const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
function assistant(call: ToolCall): AssistantMessage {
  return {
    role: 'assistant',
    provider: 'test',
    api: 'openai-completions',
    model: 'test',
    content: [call],
    timestamp: Date.now(),
    stopReason: 'toolUse',
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

test('browser addresses and upload paths survive the active run without reusing archive placeholders', () => {
  const live = new LiveBrowserInputs();
  for (const [name, args] of [
    ['browser_open', { url: 'https://creator.example/upload?from=' + marker }],
    ['browser_open', { path: marker + '/index.html' }],
    ['browser_observe', { snapshotId: randomUUID(), query: marker, page: 2 }],
    ['computer_observe', { snapshotId: randomUUID(), query: marker, page: 3 }],
    ['browser_action', { action: 'upload', view: 'v1', ref: 'node-4:upload', paths: [marker + '.mp4'] }],
    ['computer_session', { action: 'open', url: 'https://www.example.org/' + marker }],
  ] as const) {
    const id = randomUUID();
    const message = assistant({ type: 'toolCall', name, id, arguments: args });
    live.remember(id, name, args);
    const archived = redactComputerCalls([message]);
    assert(!JSON.stringify(archived).includes(marker));
    assert.deepEqual(live.project(archived), [message]);
    const other = new LiveBrowserInputs();
    assert.doesNotMatch(JSON.stringify(other.project(archived)), /已隐藏|synthetic-private-marker/);
    assert.equal(JSON.stringify(archived).includes(marker), false);
  }
});

test('reused provider IDs only restore the latest browser call and never replay masked paths', () => {
  const live = new LiveBrowserInputs();
  const args = { url: 'https://example.org/new' };
  const call = { type: 'toolCall', name: 'browser_open', id: 'call1', arguments: args } as const;
  const history = redactComputerCalls([assistant(call), assistant(call)]);
  live.remember(call.id, call.name, args);
  const [older, current] = live.project(history);
  assert.doesNotMatch(JSON.stringify(older), /example.org|已隐藏/);
  assert.match(JSON.stringify(current), /example.org/);
  live.remember(call.id, call.name, {});
  assert.doesNotMatch(JSON.stringify(live.project(history)), /example.org|已隐藏/);
  const upload = { ...call, name: 'browser_action', arguments: { action: 'upload', paths: ['[已隐藏]'] } };
  live.remember(upload.id, upload.name, upload.arguments);
  assert.doesNotMatch(JSON.stringify(live.project(redactComputerCalls([assistant(upload)]))), /已隐藏/);
});

test('rejected private tool calls retain no arbitrary strings or nested values through valid-looking keys', () => {
  for (const name of [
    'computer_action',
    'computer_wait',
    'computer_session',
    'computer_observe',
    'browser_open',
    'browser_observe',
    'browser_action',
    'browser_close',
  ]) {
    const keys = [
      'text',
      'url',
      'query',
      'key',
      'path',
      'app',
      'action',
      'ref',
      'toRef',
      'view',
      'windowId',
      'browser',
      'x',
      'y',
      'timeoutMs',
      'waitMs',
      'durationMs',
      'deltaY',
      'direction',
      'screenshot',
      'foreground',
      'restart',
      'extra',
    ];
    for (const value of [marker, { value: marker }, [marker]]) {
      const raw = Object.fromEntries(keys.map((key) => [key, value]));
      const safe = archivedComputerArgs(name, raw);
      assert(!JSON.stringify(safe).includes(marker), name);
      assert.deepEqual(archivedComputerArgs(name, safe), safe);
      assert.equal(raw.url, value);
    }
  }
  const view = randomUUID();
  assert.deepEqual(
    archivedComputerArgs('computer_action', {
      action: 'drag',
      view,
      ref: '@sa:e1',
      toRef: 'e2',
      foreground: true,
      x: 100000,
      y: -1,
      key: marker,
      text: marker,
    }),
    { action: 'drag', view, ref: '@sa:e1', toRef: 'e2', foreground: true, text: '[已隐藏]' },
  );
  assert.deepEqual(
    archivedComputerArgs('computer_session', {
      action: 'open',
      app: 'Google Chrome',
      windowId: 'w-122',
      browser: 'chrome',
    }),
    { action: 'open', app: 'Google Chrome', windowId: 'w-122', browser: 'chrome' },
  );
  assert.deepEqual(
    archivedComputerArgs('browser_action', {
      action: 'fill',
      view: 'v3',
      ref: 'node-4:fill',
      waitMs: 200,
      screenshot: true,
      text: marker,
    }),
    {
      action: 'fill',
      view: 'v3',
      ref: 'node-4:fill',
      waitMs: 200,
      screenshot: true,
      text: '[已隐藏]',
    },
  );
  assert.deepEqual(
    archivedComputerArgs('browser_action', {
      action: 'click',
      view: 'v1',
      ref: 'node-5:select:0',
      x: 1.2,
      waitMs: 99999,
      durationMs: 0,
    }),
    { action: 'click', view: 'v1', ref: 'node-5:select:0' },
  );
  assert.deepEqual(
    archivedComputerArgs('browser_action', {
      action: 'click',
      view: 'v1' + marker,
      ref: 'node-1:click:' + marker,
    }),
    { action: 'click' },
  );
  assert.deepEqual(
    archivedComputerArgs('computer_action', {
      action: 'click',
      view: view + marker,
      ref: '@sa:e1' + marker,
    }),
    { action: 'click' },
  );
});

test('private SDK schema failures and malformed model JSON are scrubbed before archive, transcript and trace', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-private-'));
  const store = new Store(join(dir, 'test.db'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const archive = new ToolContextArchive(store);
  const traces = new TraceService(store);
  const signal = new AbortController().signal;
  const blocked = () => assert.fail('malformed call executed');
  const common = { run: scope.runId, signal, stop: blocked };
  const computer = new ComputerSession({
    ...common,
    validate: blocked,
    modelCanSee: () => false,
    host: { ask: blocked, chooseFile: blocked, preview: blocked, end: blocked },
  });
  const browser = new BuiltinBrowser(new BrowserWindows(), {
    ...common,
    authorize: blocked,
    images: () => false,
    key: 'test',
    root: dir,
    dataDir: dir,
    executor: {} as IsolatedExecutor,
  });
  const tools = [...computer.tools(), ...browser.tools()];
  const cases: Array<[string, ToolCall['arguments']]> = [
    ['browser_open', { url: 'https://example.org/?p=' + marker, waitMs: 99999 }],
    ['browser_action', { action: 'fill', ref: 'node-1:fill', text: marker, waitMs: 99999 }],
    [
      'computer_session',
      { action: 'open', url: 'https://example.org/?p=' + marker, windowId: 'w-' + marker },
    ],
    ['computer_action', { action: 'fill', text: marker, ref: 'e1', view: marker }],
    ['computer_observe', { query: marker, view: marker }],
    ['computer_wait', { text: marker, timeoutMs: 99999 }],
  ];
  for (const [name, args] of cases)
    for (const malformed of [false, true]) {
      const call: ToolCall = {
        type: 'toolCall',
        name,
        id: randomUUID(),
        arguments: malformed ? {} : args,
        ...(malformed ? { argumentsError: 'Invalid JSON ' + marker } : {}),
      };
      const message = assistant(call);
      const result = await runToolCall(call, {
        tools,
        assistantMessage: message,
        context: { messages: [], tools },
      });
      assert.equal(result.isError, true);
      assert(JSON.stringify(result.result).includes(marker), name);
      const history = redactComputerCalls([
        message,
        {
          role: 'toolResult',
          toolCallId: call.id,
          toolName: name,
          content: result.result.content,
          details: result.result.details,
          isError: true,
          timestamp: Date.now(),
        },
      ]);
      assert(!JSON.stringify(history).includes(marker), name);
      assert(JSON.stringify(message).includes(marker), 'must not mutate the original model call');
      const clean = privateToolResultSanitize(name, result.result);
      assert.equal(clean, result.result);
      assert(!JSON.stringify(clean).includes(marker), name);
      assert.match(JSON.stringify(clean), /参数校验失败/);
      if (!malformed && name.startsWith('browser_')) assert.match(JSON.stringify(clean), /waitMs/);
      const d = archive.save(
        scope,
        { ...call, arguments: archivedComputerArgs(name, args) },
        clean,
        true,
        new Date().toISOString(),
      );
      const page = archive.read(scope.ownerId, scope.projectId, d.id, {
        view: 'archive',
        limit: 4000,
      });
      assert.equal(page.nextOffset, null);
      assert(!JSON.stringify(page).includes(marker), name);
      const trace = traces.payload(scope.ownerId, { content: message.content });
      assert(
        !store
          .get<{ text: string }>('trace-payload', trace.id, scope.ownerId)!
          .text.includes(marker),
        name,
      );
    }
});

test('normal results, unrelated validation errors and non-browser arguments are untouched', () => {
  const other = {
    content: [
      {
        type: 'text',
        text: 'Validation failed for tool "read_file":\nReceived arguments: ' + marker,
      },
    ],
  };
  assert.equal(privateToolResultSanitize('read_file', other), other);
  assert(other.content[0].text.includes(marker));
  const args = { ref: marker, query: marker };
  assert.equal(archivedComputerArgs('search_project', args), args);
  const success = { content: [{ type: 'text', text: '{"visible":true}' }] };
  assert.deepEqual(privateToolResultSanitize('browser_action', structuredClone(success)), success);
});
