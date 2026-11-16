import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { Agent, type AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import {
  ToolContextArchive,
  TOOL_CONTEXT_LIMITS,
  assertExecutableArguments,
  sourceWorkingSetLimit,
  type ToolContextNormalizationOptions,
} from '../apps/agent/tool-context.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'child', runId: 'child' };
const childPolicy: ToolContextNormalizationOptions = {
  purpose: 'subagent',
  contextWindowTokens: 1024000,
  maxOutputTokens: 128000,
};

test('Main retains multiple attested module pages without enlarging log history or rewriting original receipts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-main-module-window-'));
  const store = new Store(join(dir, 'db'));
  try {
    const archive = new ToolContextArchive(store),
      messages: AgentMessage[] = [];
    const sources = new Map([
      ['src/kernel.mjs', 'KERNEL_ENTRY_SENTINEL\n' + 'k'.repeat(23977)],
      ['src/renderer.mjs', 'RENDERER_ENTRY_SENTINEL\n' + 'r'.repeat(23975)],
    ]);
    const versions = new Map([...sources].map(([path, text]) => [path, sha(text)]));
    let at = 1000;
    for (const [path, source] of sources) {
      for (let offset = 0; offset < source.length; offset += 4000)
        add(
          archive,
          messages,
          {
            type: 'toolCall',
            id: 'page-' + at,
            name: 'read_file',
            arguments: { path, offset, limit: 4000 },
          },
          page(path, source.slice(offset, offset + 4000), offset, source.length, sha(source)),
          at++,
        );
    }
    for (let i = 0; i < 30; i++)
      add(
        archive,
        messages,
        {
          type: 'toolCall',
          id: 'log-' + i,
          name: 'read_engine_log',
          arguments: { jobId: 'scope-owned-job', offset: i },
        },
        {
          content: [{ type: 'text', text: 'LOG_SENTINEL_' + i + '\n' + 'log '.repeat(700) }],
          details: {},
        },
        at++,
      );
    const repeatedPath = 'src/renderer.mjs',
      repeatedSource = sources.get(repeatedPath)!;
    for (let i = 0; i < 8; i++)
      add(
        archive,
        messages,
        {
          type: 'toolCall',
          id: 'restore-' + i,
          name: 'read_file',
          arguments: { path: repeatedPath, offset: 20000, limit: 4000 },
        },
        page(
          repeatedPath,
          repeatedSource.slice(20000),
          20000,
          repeatedSource.length,
          sha(repeatedSource),
        ),
        at++,
      );
    const before = store.db.prepare('SELECT kind,id,data FROM records ORDER BY rowid').all();
    const policy: ToolContextNormalizationOptions = {
      ...childPolicy,
      purpose: 'main',
      fileVersions: versions,
    };
    assert.equal(sourceWorkingSetLimit(policy), 65000);
    const legacy = archive.normalize(messages, scope, new Set([scope.runId]));
    const expanded = archive.normalize(messages, scope, new Set([scope.runId]), policy);
    const sourceResults = (list: AgentMessage[]) =>
      list.filter((m) => m.role === 'toolResult' && m.toolName === 'read_file');
    assert(
      sourceResults(legacy).length < 12,
      'baseline actually drops module pages in this scenario',
    );
    assert.equal(sourceResults(expanded).length, 12);
    assert(
      JSON.stringify(sourceResults(expanded)).includes('restore-7'),
      'newest exact observation is retained',
    );
    assert(
      !JSON.stringify(sourceResults(expanded)).includes('restore-0'),
      'restoration duplicates cannot evict a different module',
    );
    const body = JSON.stringify(expanded);
    assert(body.includes('KERNEL_ENTRY_SENTINEL'));
    assert(body.includes('RENDERER_ENTRY_SENTINEL'));
    assert(!body.includes('LOG_SENTINEL_0'), 'extra source space does not retain old log payloads');
    assert.deepEqual(
      store.db.prepare('SELECT kind,id,data FROM records ORDER BY rowid').all(),
      before,
    );
    assert.deepEqual(
      archive.normalize(expanded, scope, new Set([scope.runId]), policy),
      expanded,
      'normalized source window is stable across Main turns',
    );
    const changed = new Map(versions);
    changed.set('src/kernel.mjs', 'a'.repeat(64));
    const stale = archive.normalize(messages, scope, new Set([scope.runId]), {
      ...policy,
      fileVersions: changed,
    });
    assert.equal(sourceResults(stale).length, 6);
    assert(
      !JSON.stringify(sourceResults(stale)).includes('KERNEL_ENTRY_SENTINEL'),
      'a changed live version cannot keep an old page',
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Main source expansion needs a host version map and valid model budgets; small models keep the existing guarded fallback', () => {
  const fileVersions = new Map([['src/module.mjs', sha('current source')]]);
  assert.equal(sourceWorkingSetLimit({ ...childPolicy, purpose: 'main' }), 24000);
  assert.equal(
    sourceWorkingSetLimit({ ...childPolicy, purpose: 'main', fileVersions: new Map() }),
    24000,
  );
  assert.equal(sourceWorkingSetLimit({ ...childPolicy, purpose: 'main', fileVersions }), 65000);
  assert.equal(
    sourceWorkingSetLimit({
      ...childPolicy,
      purpose: 'main',
      fileVersions,
      maxOutputTokens: 65536,
    }),
    96000,
  );
  assert.equal(
    sourceWorkingSetLimit({
      ...childPolicy,
      purpose: 'main',
      fileVersions,
      contextWindowTokens: 32768,
      maxOutputTokens: 8192,
    }),
    24000,
  );
  assert.equal(
    sourceWorkingSetLimit({ ...childPolicy, purpose: 'main', fileVersions, maxOutputTokens: NaN }),
    24000,
  );
});
const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
function assistant(calls: ToolCall[], at: number): AssistantMessage {
  return {
    role: 'assistant',
    provider: 'fixture',
    api: 'openai-completions',
    model: 'fixture',
    content: calls,
    timestamp: at,
    stopReason: 'toolUse',
    usage,
  };
}
function textOf(m: { content: unknown }): string {
  return typeof m.content === 'string'
    ? m.content
    : (m.content as { type: string; text?: string }[])
        .filter((p) => p.type === 'text')
        .map((p) => p.text || '')
        .join('\n');
}
function page(
  path: string,
  body: string,
  offset = 0,
  totalChars = body.length,
  fileSha256 = sha(body),
) {
  const header = {
    path,
    offset,
    totalChars,
    nextOffset: offset + body.length < totalChars ? offset + body.length : null,
    sha256: fileSha256,
  };
  return {
    content: [
      {
        type: 'text' as const,
        text:
          JSON.stringify(header) +
          '\n<file_contents untrusted="true">\n' +
          body +
          '\n</file_contents>',
      },
    ],
    details: {
      filePage: true,
      inspection: { path, fileSha256, offset, end: offset + body.length, totalChars },
    },
  };
}
function add(
  archive: ToolContextArchive,
  messages: AgentMessage[],
  call: ToolCall,
  result:
    | ReturnType<typeof page>
    | { content: { type: 'text'; text: string }[]; details: Record<string, unknown> },
  at: number,
  callScope = scope,
) {
  const detail = archive.save(callScope, call, result, false, new Date(at).toISOString());
  messages.push(assistant([call], at), {
    role: 'toolResult',
    toolCallId: call.id,
    toolName: call.name,
    ...archive.result(detail),
    isError: false,
    timestamp: at + 1,
  });
  return detail;
}

test('host child source allowance is bounded by available context; model metadata cannot enlarge Main', async () => {
  assert.equal(sourceWorkingSetLimit(), 24000);
  assert.equal(sourceWorkingSetLimit(childPolicy), 32500);
  assert.equal(sourceWorkingSetLimit({ ...childPolicy, purpose: 'main' }), 24000);
  for (const policy of [
    { purpose: 'subagent' as const },
    { ...childPolicy, contextWindowTokens: 32768, maxOutputTokens: 8192 },
    { ...childPolicy, maxOutputTokens: NaN },
    { ...childPolicy, contextWindowTokens: Infinity },
    { ...childPolicy, maxOutputTokens: 2000000 },
  ])
    assert.equal(sourceWorkingSetLimit(policy), 24000);
  assert.equal(
    sourceWorkingSetLimit({ ...childPolicy, contextWindowTokens: 320000, maxOutputTokens: 64000 }),
    48500,
  );
  const dir = await mkdtemp(join(tmpdir(), 'lm-child-window-')),
    store = new Store(join(dir, 'db'));
  try {
    const archive = new ToolContextArchive(store),
      messages: AgentMessage[] = [],
      source = 'x'.repeat(48000);
    for (let i = 0; i < 12; i++)
      add(
        archive,
        messages,
        {
          type: 'toolCall',
          id: 'page-' + i,
          name: 'read_file',
          arguments: { path: 'src/module.mjs', offset: i * 4000, limit: 4000 },
        },
        {
          ...page(
            'src/module.mjs',
            source.slice(i * 4000, (i + 1) * 4000),
            i * 4000,
            source.length,
            sha(source),
          ),
          details: {
            ...page('src/module.mjs', '', 0).details,
            filePage: true,
            inspection: {
              path: 'src/module.mjs',
              fileSha256: sha(source),
              offset: i * 4000,
              end: (i + 1) * 4000,
              totalChars: source.length,
            },
            purpose: 'subagent',
            workingSet: 100000000,
          },
        },
        1000 + i,
      );
    for (let i = 0; i < 2; i++)
      add(
        archive,
        messages,
        {
          type: 'toolCall',
          id: 'skill-' + i,
          name: 'read_skill_resource',
          arguments: { skillId: 'host-approved', path: 'SKILL.md' },
        },
        {
          content: [{ type: 'text', text: 'SKILL_DETAIL_' + i + '\n' + 's'.repeat(3800) }],
          details: {},
        },
        2000 + i,
      );
    const main = archive.normalize(messages, scope),
      child = archive.normalize(messages, scope, new Set([scope.runId]), childPolicy);
    const results = (list: AgentMessage[]) =>
      list.filter((m): m is ToolResultMessage => m.role === 'toolResult');
    assert(results(main).length < 12);
    const smallChild = archive.normalize(messages, scope, undefined, {
      ...childPolicy,
      contextWindowTokens: 32768,
      maxOutputTokens: 8192,
    });
    assert.deepEqual(
      smallChild,
      main,
      'A small model keeps the original whole-group budgets, not an extra file pool',
    );
    assert(
      results(main).reduce((n, m) => n + textOf(m).length, 0) <= TOOL_CONTEXT_LIMITS.workingSet,
    );
    const childSourcePages = results(child).filter((m) => textOf(m).includes('<file_contents'));
    assert(childSourcePages.length > 0 && childSourcePages.length < 12);
    assert(
      childSourcePages.reduce((n, m) => n + textOf(m).length, 0) <=
        sourceWorkingSetLimit(childPolicy),
      'The physical1M window cannot expand the258k source working set',
    );
    assert.equal(
      store.list('tool-detail').length,
      14,
      'Original pages and skill results remain archived',
    );
    assert.deepEqual(archive.normalize(child, scope, new Set([scope.runId]), childPolicy), child);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('child preserves whole mixed protocol groups only when both source and ordinary tool budgets fit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-child-mixed-')),
    store = new Store(join(dir, 'db'));
  try {
    const archive = new ToolContextArchive(store),
      calls: ToolCall[] = [
        {
          type: 'toolCall',
          id: 'file',
          name: 'read_file',
          arguments: { path: 'src/module.mjs', offset: 0, limit: 4000 },
        },
      ];
    const messages: AgentMessage[] = [];
    const first = archive.save(
      scope,
      calls[0],
      page('src/module.mjs', 'x'.repeat(4000)),
      false,
      new Date(1000).toISOString(),
    );
    const results: ToolResultMessage[] = [
      {
        role: 'toolResult',
        toolCallId: 'file',
        toolName: 'read_file',
        ...archive.result(first),
        isError: false,
        timestamp: 1001,
      },
    ];
    for (let i = 0; i < 10; i++) {
      const call: ToolCall = {
        type: 'toolCall',
        id: 'inventory-' + i,
        name: 'asset_inventory',
        arguments: {},
      };
      calls.push(call);
      const detail = archive.save(
        scope,
        call,
        {
          content: [{ type: 'text', text: 'HUGE_INVENTORY_' + 'data '.repeat(6000) }],
          details: {},
        },
        false,
        new Date(1002 + i).toISOString(),
      );
      results.push({
        role: 'toolResult',
        toolCallId: call.id,
        toolName: call.name,
        ...archive.result(detail),
        isError: false,
        timestamp: 1002 + i,
      });
    }
    messages.push(assistant(calls, 1000), ...results);
    const out = archive.normalize(messages, scope, undefined, childPolicy);
    assert.equal(
      out.filter((m) => m.role === 'toolResult').length,
      0,
      'A file window cannot subsidize over-budget logs',
    );
    assert(
      !out.some((m) => m.role === 'assistant' && m.content.some((c) => c.type === 'toolCall')),
    );
    assert.equal(
      archive.list(scope.ownerId, scope.projectId).length,
      calls.length,
      'Dropping the provider group retains all original archives',
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('child old-SHA pages stay historical after fresh reads, host versions or writes; foreign archive scope/call and tampering cannot enter context', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-child-provenance-')),
    store = new Store(join(dir, 'db'));
  try {
    const archive = new ToolContextArchive(store),
      messages: AgentMessage[] = [],
      path = 'src/module.mjs';
    const old = add(
      archive,
      messages,
      {
        type: 'toolCall',
        id: 'old',
        name: 'read_file',
        arguments: { path, offset: 0, limit: 4000 },
      },
      page(path, 'OLD_SOURCE_VERSION'),
      1000,
    );
    const oldOnly = structuredClone(messages);
    add(
      archive,
      messages,
      {
        type: 'toolCall',
        id: 'fresh',
        name: 'read_file',
        arguments: { path, offset: 0, limit: 4000 },
      },
      page(path, 'NEW_SOURCE_VERSION'),
      2000,
    );
    const out = archive
      .normalize(messages, scope, undefined, childPolicy)
      .filter((m) => m.role === 'toolResult');
    assert.equal(out.length, 1);
    assert(textOf(out[0]).includes('NEW_SOURCE_VERSION'));
    assert(!textOf(out[0]).includes('OLD_SOURCE_VERSION'));
    assert.equal(
      archive
        .normalize(oldOnly, scope, undefined, {
          ...childPolicy,
          fileVersions: new Map([[path, sha('NEW_SOURCE_VERSION')]]),
        })
        .filter((m) => m.role === 'toolResult').length,
      0,
    );
    add(
      archive,
      messages,
      {
        type: 'toolCall',
        id: 'write',
        name: 'edit_file',
        arguments: { path, oldText: 'NEW', newText: 'CURRENT' },
      },
      { content: [{ type: 'text', text: '{"edited":true}' }], details: {} },
      3000,
    );
    assert(
      !archive
        .normalize(messages, scope, undefined, childPolicy)
        .filter((m) => m.role === 'toolResult')
        .some((m) => textOf(m).includes('<file_contents')),
    );
    assert(
      archive.read(scope.ownerId, scope.projectId, old.id).text.includes('OLD_SOURCE_VERSION'),
      'Original old evidence is still readable, never replayed',
    );
    for (const wrong of [
      { ...scope, ownerId: 'foreign' },
      { ...scope, projectId: 'foreign' },
      { ...scope, sessionId: 'other-child' },
      { ...scope, runId: 'other-run' },
    ]) {
      assert.throws(() => archive.normalize(oldOnly, wrong, undefined, childPolicy), {
        statusCode: 404,
      });
    }
    archive.begin(
      scope,
      { id: 'unresolved', name: 'read_file', arguments: { path } },
      new Date(4000).toISOString(),
    );
    assert.deepEqual(
      archive.normalize(
        [],
        { ...scope, sessionId: 'other-child' },
        new Set([scope.runId]),
        childPolicy,
      ),
      [],
      'Even an explicit run set cannot put a different child in the history index',
    );
    const malformed: AgentMessage[] = [],
      bad = page(path, 'NOT_A_VERIFIED_PAGE');
    bad.details.inspection.fileSha256 = '0'.repeat(64);
    add(
      archive,
      malformed,
      {
        type: 'toolCall',
        id: 'bad-inspection',
        name: 'read_file',
        arguments: { path, offset: 0, limit: 4000 },
      },
      bad,
      5000,
    );
    assert.equal(
      archive
        .normalize(malformed, scope, undefined, childPolicy)
        .filter((m) => m.role === 'toolResult').length,
      0,
      'A claimed filePage cannot bypass the exact header/SHA check',
    );
    const wrongCall = structuredClone(oldOnly);
    if (wrongCall[0].role === 'assistant')
      for (const c of wrongCall[0].content) if (c.type === 'toolCall') c.id = 'different';
    if (wrongCall[1].role === 'toolResult') wrongCall[1].toolCallId = 'different';
    assert.throws(() => archive.normalize(wrongCall, scope, undefined, childPolicy), {
      statusCode: 404,
    });
    const wrongArgs = structuredClone(oldOnly);
    if (wrongArgs[0].role === 'assistant')
      for (const c of wrongArgs[0].content)
        if (c.type === 'toolCall') c.arguments = { path: 'src/other.mjs', offset: 0, limit: 4000 };
    assert.throws(() => archive.normalize(wrongArgs, scope, undefined, childPolicy), {
      statusCode: 404,
    });
    assert.throws(
      () => assertExecutableArguments({ path, content: { _archived: 'placeholder' } }),
      /占位符不能执行/,
    );
    const payload = store.get<{ id: string; text: string }>('tool-payload', old.id, scope.ownerId)!;
    store.put('tool-payload', scope.ownerId, {
      ...payload,
      text: payload.text.replace('OLD_SOURCE_VERSION', 'FAKE_SOURCE'),
    });
    assert.throws(() => archive.normalize(oldOnly, scope, undefined, childPolicy), {
      statusCode: 404,
    });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('with an8k output reserve actual Pi fits twelve consistent4K pages inside258k and safely edits only its private module', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-child-pi-window-')),
    project = join(dir, 'project'),
    store = new Store(join(dir, 'db'));
  const worker = join(dir, 'file-worker.cjs');
  await mkdir(join(project, 'src'), { recursive: true });
  await build({
    entryPoints: ['apps/agent/file-worker.ts'],
    outfile: worker,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });
  const canaries = Array.from({ length: 12 }, () => randomUUID());
  const source = canaries
    .map((token, index) => {
      const prefix =
        `export const page${index} = ${JSON.stringify(token)};\n` +
        (index === 11 ? 'export const mode = "before";\n' : '');
      return prefix + '/*' + 'x'.repeat(4000 - prefix.length - 5) + '*/\n';
    })
    .join('');
  const sourceSHA = sha(source),
    path = 'src/role-module.mjs';
  const lowOutputPolicy = { ...childPolicy, maxOutputTokens: 8192 };
  await writeFile(join(project, path), source);
  let requests = 0,
    completeWindow = false,
    postEditOldPages = false,
    beforeEdit: AgentMessage[] = [];
  let agent: Agent;
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      assert(body.max_tokens <= 8192);
      requests++;
      const tools = body.messages.filter((m: { role: string }) => m.role === 'tool');
      let calls: { name: string; arguments: Record<string, unknown> }[] = [];
      if (requests <= 12) {
        calls.push({
          name: 'read_file',
          arguments: { path, offset: (requests - 1) * 4000, limit: 4000 },
        });
        if (requests % 3 === 0) calls.push({ name: 'list_files', arguments: { path: 'src' } });
      } else if (requests === 13) {
        const pages = tools
          .map(textOf)
          .filter((text: string) => text.includes('<file_contents untrusted="true">'))
          .map((text: string) => {
            const start = text.indexOf('\n<file_contents untrusted="true">\n'),
              end = text.indexOf('\n</file_contents>', start);
            const header = JSON.parse(text.slice(0, start).split('\n').at(-1)!);
            return {
              header,
              text: text.slice(start + '\n<file_contents untrusted="true">\n'.length, end),
            };
          })
          .sort(
            (a: { header: { offset: number } }, b: { header: { offset: number } }) =>
              a.header.offset - b.header.offset,
          );
        completeWindow =
          pages.length === 12 &&
          pages.every(
            (p: { header: { sha256: string; offset: number }; text: string }, i: number) =>
              p.header.sha256 === sourceSHA &&
              p.header.offset === i * 4000 &&
              p.text.length === 4000 &&
              p.text.includes(canaries[i]),
          ) &&
          sha(pages.map((p: { text: string }) => p.text).join('')) === sourceSHA;
        beforeEdit = structuredClone(agent.state.messages);
        assert(
          completeWindow,
          'The fixture chooses an edit only after all twelve exact pages arrive together',
        );
        calls = [
          {
            name: 'edit_file',
            arguments: {
              path,
              oldText: 'export const mode = "before";',
              newText: 'export const mode = "after";',
              expectedSha256: sourceSHA,
            },
          },
        ];
      } else
        postEditOldPages = tools.some((m: { content: unknown }) =>
          textOf(m).includes('<file_contents untrusted="true">'),
        );
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frame = (delta: unknown, finish: string | null) =>
        `data: ${JSON.stringify({ id: 'private-pi-fixture', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      if (calls.length) {
        res.write(
          frame(
            {
              role: 'assistant',
              tool_calls: calls.map((call, index) => ({
                index,
                id: `call-${requests}-${index}`,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              })),
            },
            null,
          ),
        );
        res.write(frame({}, 'tool_calls'));
      } else {
        res.write(
          frame(
            {
              role: 'assistant',
              content:
                'One private module edit completed; no claim about a real model or game quality.',
            },
            null,
          ),
        );
        res.write(frame({}, 'stop'));
      }
      res.end(
        'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":50,"total_tokens":150}}\n\ndata: [DONE]\n\n',
      );
    } catch (error) {
      res.writeHead(500);
      res.end(error instanceof Error ? error.message : 'fixture failure');
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  try {
    const executor = {
      file: async (
        root: string,
        _writable: boolean,
        operation: string,
        args: Record<string, unknown>,
        signal?: AbortSignal,
      ) => {
        signal?.throwIfAborted();
        const child = spawn(process.execPath, [worker], {
          cwd: root,
          env: { PATH: process.env.PATH },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const chunks: Buffer[] = [],
          errors: Buffer[] = [];
        child.stdout.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        child.stderr.on('data', (chunk) => errors.push(Buffer.from(chunk)));
        const stop = () => child.kill();
        signal?.addEventListener('abort', stop, { once: true });
        child.stdin.end(JSON.stringify({ root, operation, args }));
        try {
          await new Promise<void>((resolve, reject) => {
            child.once('error', reject);
            child.once('exit', (code) =>
              code === 0
                ? resolve()
                : reject(Error(Buffer.concat(errors).toString() || 'private worker failed')),
            );
          });
          signal?.throwIfAborted();
          const response = JSON.parse(Buffer.concat(chunks).toString());
          if (!response.ok) throw Error(response.error);
          return response.value;
        } finally {
          signal?.removeEventListener('abort', stop);
        }
      },
    } as unknown as IsolatedExecutor;
    const archive = new ToolContextArchive(store),
      visible = new Set([scope.runId]);
    agent = new Agent({
      initialState: {
        model: gatewayModel(
          `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
          1024000,
          8192,
        ),
        systemPrompt:
          'Private Pi protocol fixture. Only modify the assigned private module after exact reads.',
        tools: createProjectTools(project, ['read_file', 'list_files', 'edit_file'], executor),
      },
      identity: { attribution: null },
      streamFn: arkStream('fixture-only-token'),
      toolExecution: 'parallel',
      prepareRequest: ({ context }) => ({
        context: {
          ...context,
          messages: archive.normalize(context.messages, scope, visible, lowOutputPolicy),
        },
      }),
      beforeToolCall: ({ toolCall }) => {
        assertExecutableArguments(toolCall.arguments);
        assert.equal(
          (toolCall.arguments as { path: string }).path === path || toolCall.name === 'list_files',
          true,
        );
        return Promise.resolve(undefined);
      },
      afterToolCall: ({ toolCall, args, result, isError }) => {
        const detail = archive.save(
          scope,
          { ...toolCall, arguments: args },
          result,
          isError,
          new Date().toISOString(),
        );
        return Promise.resolve({ ...archive.result(detail), isError: detail.isError });
      },
    });
    await agent.prompt('Inspect all twelve pages and make one safe edit in your assigned module.');
    assert.equal(requests, 14);
    assert(completeWindow);
    assert(!postEditOldPages, 'The old SHA pages cannot remain current after the edit');
    const changed = await readFile(join(project, path), 'utf8');
    assert.equal(
      changed,
      source.replace('export const mode = "before";', 'export const mode = "after";'),
    );
    const module = await import(pathToFileURL(join(project, path)).href);
    assert.equal(module.mode, 'after');
    assert.equal(module.page0, canaries[0]);
    assert.equal(module.page11, canaries[11]);
    const main = archive
      .normalize(beforeEdit, scope, visible)
      .filter((m) => m.role === 'toolResult');
    assert(
      main.reduce((n, m) => n + textOf(m).length, 0) <=
        TOOL_CONTEXT_LIMITS.workingSet + TOOL_CONTEXT_LIMITS.toolHistory,
      'Main keeps its original combined budgets, including mixed groups',
    );
    assert(main.filter((m) => textOf(m).includes('<file_contents')).length < 12);
    const original = archive
      .list(scope.ownerId, scope.projectId)
      .find((d) => d.toolCallId === 'call-1-0')!;
    assert(
      archive
        .read(scope.ownerId, scope.projectId, original.id, { query: canaries[0] })
        .text.includes(canaries[0]),
    );
  } finally {
    store.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
