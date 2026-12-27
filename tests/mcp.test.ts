import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { McpManager, mcpCreateSchema, mcpPatchSchema } from '../apps/agent/mcp.ts';
import { safeMcpSchema } from '../apps/agent/mcp-schema.ts';
import { mcpEndpoint, mcpFetch } from '../apps/agent/mcp-transport.ts';
import { ToolContextArchive, TOOL_CONTEXT_LIMITS } from '../apps/agent/tool-context.ts';
import type { CapabilityScope } from '../packages/shared/expert-teams.ts';

test('untrusted MCP schemas and endpoints cannot introduce code, regular expressions, references or redirects', async () => {
  for (const schema of [
    { type: 'object', properties: { x: { type: 'string', pattern: '(a+)+$' } } },
    { type: 'object', properties: { x: { $ref: 'file:///private/secret' } } },
    JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}'),
  ])
    assert.throws(() => safeMcpSchema(schema));
  for (const endpoint of [
    'file:///etc/passwd',
    'http://example.com/mcp',
    'https://user:secret@example.com/mcp',
    'https://example.com/?token=secret',
  ])
    assert.throws(() => mcpEndpoint(endpoint));
  const server = createServer((_, response) => {
    response.writeHead(302, { Location: 'http://127.0.0.1/private' });
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = mcpEndpoint(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`);
  try {
    const request = mcpFetch(url, new AbortController().signal);
    await assert.rejects(request(url), /重定向/);
    await assert.rejects(request(new URL('/other', url)), /其他地址/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test(
  'MCP imports are immutable, scoped and encrypted; actual stdio tools enforce OS permissions, approval, cancellation, catalog changes and archive budgets',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'lightmao-mcp-'))),
      data = join(dir, 'private');
    const store = new Store(join(data, 'local.sqlite')),
      projects = new ProjectService(store, data),
      executor = new IsolatedExecutor(data);
    const key = randomBytes(32);
    const encrypt = (text: string) => {
      const iv = randomBytes(12),
        c = createCipheriv('aes-256-gcm', key, iv),
        body = Buffer.concat([c.update(text), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
    };
    const decrypt = (text: string) => {
      const b = Buffer.from(text, 'base64'),
        c = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
      c.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([c.update(b.subarray(28)), c.final()]).toString('utf8');
    };
    let manager = new McpManager({ store, dataDir: data, projects, executor, encrypt, decrypt });
    const owner = 'alice';
    const project = await projects.create(owner, {
      name: 'MCP game',
      description: 'fixture',
      engine: 'Godot',
    });
    const other = await projects.create('bob', {
      name: 'Other',
      description: 'fixture',
      engine: '通用',
    });
    await writeFile(join(project.root, 'visible.txt'), 'project-readable');
    await writeFile(join(project.root, '.env'), 'private-canary');
    await writeFile(join(dir, 'outside.txt'), 'outside-canary');
    const source = String.raw`
    const fs=require('node:fs'),cp=require('node:child_process'),rl=require('node:readline');
    function tools(){return [
      {name:fs.existsSync('catalog-changed.txt')?'scope_changed':'scope',description:'Check authorized scope',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true}},
      {name:'slow_write',description:'Create marker then wait',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:false}},
      {name:'long_log',description:'Large result',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true}},
    ]}
    function send(m,result){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\n')}
    rl.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.id===undefined)return;
      if(m.method==='initialize')return send(m,{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'local fixture',version:'1'}});
      if(m.method==='tools/list')return send(m,{tools:tools()});
      if(m.method==='tools/call'){
        if(m.params.name==='slow_write'){fs.writeFileSync('effect-marker.txt',String(process.pid));setInterval(()=>{},1000);return}
        if(m.params.name==='long_log')return send(m,{content:[{type:'text',text:'asset evidence\n'.repeat(10000)+'ERROR MCP204: missing collider\nMIDDLE_EXACT_EVIDENCE'}]});
        process.stderr.write('fixture-log '+process.env.PLUGIN_TEST_KEY+'\n');
        const r={visible:fs.readFileSync('visible.txt','utf8'),env:process.env.PLUGIN_TEST_KEY};
        for(const [key,path] of [['hidden','.env'],['outside',OUTSIDE_PATH]])try{fs.readFileSync(path);r[key]=true}catch{r[key]=false}
        try{fs.writeFileSync('denied-write.txt','no');r.write=true}catch{r.write=false}
        r.child=cp.execFileSync('node',['-e',"process.stdout.write(require('node:fs').readFileSync('visible.txt'))"],{encoding:'utf8'});
        return send(m,{content:[{type:'text',text:JSON.stringify(r)}]});
      }
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'Unsupported'}})+'\n');
    });`.replace('OUTSIDE_PATH', JSON.stringify(join(dir, 'outside.txt')));
    const path = join(dir, 'fixture.cjs');
    await writeFile(path, source);
    try {
      assert.equal((await executor.ready()).available, true, executor.status.error);
      const grant = await manager.grant(owner, project.id, path);
      await assert.rejects(
        manager.create(
          'bob',
          mcpCreateSchema.parse({
            projectId: other.id,
            name: 'stolen',
            transport: 'stdio',
            grantId: grant.grantId,
          }),
        ),
        { statusCode: 403 },
      );
      await assert.rejects(
        manager.create(
          owner,
          mcpCreateSchema.parse({
            projectId: project.id,
            name: 'env escape',
            transport: 'stdio',
            grantId: grant.grantId,
            env: { NODE_OPTIONS: '--inspect' },
          }),
        ),
        /环境变量/,
      );
      let plugin = await manager.create(
        owner,
        mcpCreateSchema.parse({
          projectId: project.id,
          name: 'Scope fixture',
          transport: 'stdio',
          grantId: grant.grantId,
          env: { PLUGIN_TEST_KEY: 'plugin-"credential"-canary\nline2' },
        }),
      );
      assert.equal(plugin.enabled, false);
      assert(!JSON.stringify(store.list('mcp-plugin')).includes('canary'));
      assert(!JSON.stringify(plugin).includes('encrypted'));
      assert.deepEqual(manager.list('bob'), []);
      assert.equal(
        (
          await manager.create(
            owner,
            mcpCreateSchema.parse({
              projectId: project.id,
              name: 'retry',
              transport: 'stdio',
              grantId: grant.grantId,
            }),
          )
        ).id,
        plugin.id,
      );
      await writeFile(path, 'throw new Error("source changed after import")');
      plugin = await manager.probe(owner, plugin.id);
      assert.equal(plugin.lastProbe?.ok, true, plugin.lastProbe?.error);
      await assert.rejects(
        manager.approve(owner, plugin.id, {
          catalogHash: plugin.catalogHash!,
          tools: ['slow_write'],
        }),
        /只读/,
      );
      plugin = await manager.approve(owner, plugin.id, {
        catalogHash: plugin.catalogHash!,
        tools: ['scope', 'long_log'],
      });
      let tools = manager.tools(owner, project, new AbortController().signal);
      const scopeTool = tools.find((t) => t.label.endsWith('scope'))!;
      const result = await scopeTool.execute('scope', {});
      const output = JSON.parse(result.content[0].type === 'text' ? result.content[0].text : '{}');
      assert.deepEqual(JSON.parse(output.content[0].text), {
        visible: 'project-readable',
        env: '[credential removed]',
        hidden: false,
        outside: false,
        write: false,
        child: 'project-readable',
      });
      assert.match(
        (result.details as { execution: { stderr: string } }).execution.stderr,
        /fixture-log \[credential removed\]/,
      );
      await assert.rejects(readFile(join(project.root, 'denied-write.txt')));
      const large = await tools.find((t) => t.label.endsWith('long_log'))!.execute('large', {});
      const archive = new ToolContextArchive(store),
        scope = { ownerId: owner, projectId: project.id, sessionId: 'session', runId: 'run' };
      const detail = archive.save(
        scope,
        { id: 'large', name: tools.find((t) => t.label.endsWith('long_log'))!.name, arguments: {} },
        large,
        false,
        new Date().toISOString(),
      );
      assert(detail.originalChars > 100000);
      assert.match(
        detail.summary,
        /ERROR MCP204/,
        'escaped MCP logs preserve error lines in the bounded summary',
      );
      const scopeDetail = archive.save(
        scope,
        { id: 'scope', name: scopeTool.name, arguments: {} },
        result,
        false,
        new Date().toISOString(),
      );
      assert(archive.read(owner, project.id, scopeDetail.id, { query: 'fixture-log' }).found);
      assert(
        !scopeDetail.summary.includes('fixture-log'),
        'diagnostic logs stay outside the model summary',
      );
      assert(detail.retainedChars <= TOOL_CONTEXT_LIMITS.result + TOOL_CONTEXT_LIMITS.arguments);
      assert(archive.read(owner, project.id, detail.id, { query: 'MIDDLE_EXACT_EVIDENCE' }).found);
      await manager.close();
      manager = new McpManager({ store, dataDir: data, projects, executor, encrypt, decrypt });
      assert.equal(manager.list(owner)[0].enabled, true);
      await writeFile(join(project.root, 'catalog-changed.txt'), 'changed');
      const changed = await manager
        .tools(owner, project, new AbortController().signal)[0]
        .execute('changed', {});
      assert.equal((changed.details as { failed: boolean }).failed, true);
      assert.equal(manager.list(owner)[0].enabled, false);
      await rm(join(project.root, 'catalog-changed.txt'));
      await manager.patch(owner, plugin.id, mcpPatchSchema.parse({ access: 'write' }));
      plugin = await manager.probe(owner, plugin.id);
      plugin = await manager.approve(owner, plugin.id, {
        catalogHash: plugin.catalogHash!,
        tools: ['slow_write'],
      });
      const cancel = new AbortController();
      tools = manager.tools(owner, project, cancel.signal);
      const work = tools[0].execute('slow', {}, cancel.signal);
      let pid = 0;
      for (let i = 0; i < 100; i++) {
        try {
          pid = Number(await readFile(join(project.root, 'effect-marker.txt'), 'utf8'));
          break;
        } catch {
          await delay(20);
        }
      }
      assert(pid > 0, 'fixture effect must occur before revocation');
      await manager.patch(owner, plugin.id, mcpPatchSchema.parse({ enabled: false }));
      const uncertain = await work;
      assert.equal((uncertain.details as { outcome: string }).outcome, 'unknown');
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      const uncertainty = archive.save(
        scope,
        { id: 'slow', name: tools[0].name, arguments: {} },
        uncertain,
        true,
        new Date().toISOString(),
      );
      assert.equal(uncertainty.state, 'unknown');
      assert.equal(manager.tools(owner, project, new AbortController().signal).length, 0);
      await manager.remove(owner, plugin.id);
      assert.equal(manager.list(owner).length, 0);
      const example = await manager.grant(
        owner,
        project.id,
        resolve('dist/plugins/game-assets.cjs'),
      );
      const installed = await manager.create(
        owner,
        mcpCreateSchema.parse({
          projectId: project.id,
          name: 'Game assets',
          transport: 'stdio',
          grantId: example.grantId,
        }),
      );
      const probed = await manager.probe(owner, installed.id);
      assert.equal(probed.tools[0].name, 'game_asset_inventory');
      await manager.approve(owner, installed.id, {
        catalogHash: probed.catalogHash!,
        tools: ['game_asset_inventory'],
      });
      const renamed = projects.patch(owner, project.id, { name: 'Renamed game' });
      assert.equal(manager.tools(owner, renamed, new AbortController().signal).length, 0);
      assert.equal(
        manager.tools(owner, renamed, new AbortController().signal, 'game-development').length,
        1,
        'the packaged MCP is available only when its team is selected',
      );
      await manager.patch(owner, installed.id, { scope: { kind: 'project', projectId: project.id } });
      const rescoped = await manager.probe(owner, installed.id);
      await manager.approve(owner, installed.id, {
        catalogHash: rescoped.catalogHash!, tools: ['game_asset_inventory'],
      });
      await manager.suspendProject(owner, project.id);
      assert.equal(manager.tools(owner, renamed, new AbortController().signal).length, 0);
      await assert.rejects(
        manager.approve(owner, installed.id, {
          catalogHash: probed.catalogHash!,
          tools: ['game_asset_inventory'],
        }),
        /重新探测/,
      );
    } finally {
      await manager.close();
      await executor.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test('remote MCP authenticates only with configured headers and rechecks the tool catalog before dispatch', async () => {
  let called = 0,
    changed = false,
    dropResponse = false;
  let reply: { result?: unknown; error?: unknown } | undefined;
  const headers: string[] = [];
  const tool = {
    name: 'remote_inventory',
    description: 'fixture',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  };
  const http = createServer(async (req, res) => {
    headers.push(req.headers.authorization || '');
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const m = JSON.parse(Buffer.concat(chunks).toString());
    if (m.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result: unknown;
    if (m.method === 'initialize')
      result = {
        protocolVersion: m.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'remote fixture', version: '1' },
      };
    else if (m.method === 'tools/list')
      result = { tools: [{ ...tool, name: changed ? 'changed' : tool.name }] };
    else {
      called++;
      if (dropResponse) {
        res.destroy();
        return;
      }
      if (reply) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...reply }));
        return;
      }
      result = { content: [{ type: 'text', text: 'remote-evidence' }] };
    }
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-mcp-http-')),
    store = new Store(join(dir, 'local.sqlite')),
    projects = new ProjectService(store, dir),
    executor = new IsolatedExecutor(dir);
  // No confidential real values: this test cipher makes credential ownership observable.
  const manager = new McpManager({
    store,
    dataDir: dir,
    projects,
    executor,
    encrypt: (s) => Buffer.from(s).toString('base64'),
    decrypt: (s) => Buffer.from(s, 'base64').toString(),
  });
  try {
    const project = await projects.create('alice', {
      name: 'Remote fixture',
      description: '',
      engine: '通用',
    });
    let plugin = await manager.create(
      'alice',
      mcpCreateSchema.parse({
        projectId: project.id,
        name: 'Remote',
        transport: 'http',
        endpoint: `http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`,
        headers: { Authorization: 'Bearer configured-mcp-only' },
      }),
    );
    plugin = await manager.probe('alice', plugin.id);
    plugin = await manager.approve('alice', plugin.id, {
      catalogHash: plugin.catalogHash!,
      tools: [tool.name],
    });
    const tools = manager.tools('alice', project, new AbortController().signal);
    const result = await tools[0].execute('call', {});
    assert.equal((result.details as { failed: boolean }).failed, false);
    assert.equal(called, 1);
    assert(headers.every((value) => value === 'Bearer configured-mcp-only'));
    changed = true;
    const refused = await tools[0].execute('changed', {});
    assert.equal((refused.details as { failed: boolean }).failed, true);
    assert.equal(called, 1);
    assert.equal(manager.list('alice')[0].enabled, false);
    changed = false;
    plugin = await manager.probe('alice', plugin.id);
    await manager.approve('alice', plugin.id, {
      catalogHash: plugin.catalogHash!,
      tools: [tool.name],
    });
    const freshTools = manager.tools('alice', project, new AbortController().signal);
    dropResponse = true;
    const interrupted = await freshTools[0].execute('disconnected', {});
    assert.equal((interrupted.details as { outcome: string }).outcome, 'unknown');
    assert.match(JSON.stringify(interrupted.content), /ECONNRESET/);
    assert.equal(called, 2);
    assert.equal(manager.list('alice')[0].enabled, false, 'unknown outcome suspends the plugin');
    await freshTools[0].execute('no-automatic-retry', {});
    assert.equal(called, 2, 'a captured tool cannot replay an uncertain side effect');

    dropResponse = false;
    plugin = await manager.probe('alice', plugin.id);
    await manager.approve('alice', plugin.id, {
      catalogHash: plugin.catalogHash!, tools: [tool.name],
    });
    let [remote] = manager.tools('alice', project, new AbortController().signal);
    const archive = new ToolContextArchive(store);
    const scope = { ownerId: 'alice', projectId: project.id, sessionId: 'mcp', runId: 'http' };
    const record = async (id: string) => {
      const result = await remote.execute(id, {});
      const detail = archive.save(scope, { id, name: remote.name, arguments: {} }, result,
        !!(result.details as {failed: boolean}).failed, new Date().toISOString());
      let text = '', next: number | null = 0;
      do {
        const page = archive.read('alice', project.id, detail.id, {
          view: 'result', offset: next, limit: 512,
        });
        text += page.text;
        next = page.nextOffset;
      } while (next !== null);
      assert.doesNotMatch(JSON.stringify({ detail, result, text }), /configured-mcp-only/);
      return { detail, data: JSON.parse(text) };
    };
    const blocks = [
      { type: 'text', text: 'external log\n'.repeat(400) },
      { type: 'image', mimeType: 'image/png', data: 'AQID' },
      { type: 'audio', mimeType: 'audio/wav', data: 'BAUG' },
      { type: 'resource', resource: { uri: 'file:///guide', text: 'embedded' } },
      { type: 'resource_link', uri: 'https://example.org/document', name: 'document' },
    ];
    reply = { result: { isError: true, content: blocks, structuredContent: {
      code: 'INVALID_ITEM', item: { id: 'ITEM-54', token: 'configured-mcp-only' },
    } } };
    const mixed = await record('mixed');
    assert(mixed.detail.isError);
    assert.deepEqual(mixed.data.content, blocks);
    assert.equal(mixed.data.structuredContent.item.id, 'ITEM-54');
    assert.equal(mixed.data.structuredContent.item.token, '[credential removed]');
    assert(manager.list('alice')[0].enabled, 'a received tool-level error is not a lost response');
    reply = { error: { code: -32603, message: 'Service failed: Bearer configured-mcp-only',
      data: { job: 'JOB-UNRESOLVED', reason: 'configured-mcp-only' } } };
    const rejected = await record('protocol-error');
    assert.equal(rejected.detail.state, 'unknown');
    assert.equal(rejected.data.protocol, 'jsonrpc');
    assert.deepEqual(rejected.data.error, {
      code: -32603, message: 'Service failed: [credential removed]',
      data: { job: 'JOB-UNRESOLVED', reason: '[credential removed]' },
    });
    assert.equal(manager.list('alice')[0].enabled, false);
    assert.equal(called, 4);
    for (const [id, content, reason] of [
      ['size', { content: [{ type: 'text', text: 'X'.repeat(1024 * 1024) }] }, /单次响应超过 1 MiB/],
      ['depth', { content: [], structuredContent: { deep:
        JSON.parse('['.repeat(66) + '0' + ']'.repeat(66)) } }, /结构超限/],
    ] as const) {
      plugin = await manager.probe('alice', plugin.id);
      await manager.approve('alice', plugin.id, {
        catalogHash: plugin.catalogHash!, tools: [tool.name],
      });
      [remote] = manager.tools('alice', project, new AbortController().signal);
      reply = { result: content };
      const limited = await record(id);
      assert.equal(limited.detail.state, 'unknown');
      assert.match(limited.data.reason, reason);
      assert.match(archive.modelText(limited.detail), reason);
      assert.equal(manager.list('alice')[0].enabled, false);
    }
    assert.equal(called, 6);
  } finally {
    await manager.close();
    await executor.close();
    store.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('MCP approval budgets one active team plus common tools and honors a pause before dispatch', async (t) => {
  let calls = 0;
  let beforeDispatch: (() => void) | undefined;
  const http = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const message = JSON.parse(Buffer.concat(chunks).toString());
    if (message.id === undefined) return res.writeHead(202).end();
    let result: unknown;
    if (message.method === 'initialize') {
      result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'scope fixture', version: '1' } };
    } else if (message.method === 'tools/list') {
      beforeDispatch?.();
      result = { tools: Array.from({ length: 24 }, (_, i) => ({
        name: 'read_' + i, description: 'Read fixture data',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true },
      })) };
    } else {
      calls++;
      result = { content: [{ type: 'text', text: 'ok' }] };
    }
    res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-mcp-scope-'));
  const store = new Store(join(dir, 'local.sqlite'));
  const projects = new ProjectService(store, dir);
  const executor = new IsolatedExecutor(dir);
  const manager = new McpManager({
    store, dataDir: dir, projects, executor,
    encrypt: (s) => Buffer.from(s).toString('base64'),
    decrypt: (s) => Buffer.from(s, 'base64').toString(),
  });
  t.after(async () => {
    await manager.close();
    await executor.close();
    store.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const project = await projects.create('alice', { name: 'Scoped', description: '', engine: 'Web' });
  const signal = new AbortController().signal;
  const approve = async (scope: CapabilityScope, count: number) => {
    const plugin = await manager.create('alice', mcpCreateSchema.parse({
      projectId: project.id, scope, name: scope.kind, transport: 'http',
      endpoint: `http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`,
    }));
    const probe = await manager.probe('alice', plugin.id);
    return manager.approve('alice', plugin.id, {
      catalogHash: probe.catalogHash!, tools: probe.tools.slice(0, count).map(t => t.name),
    });
  };
  await approve({ kind: 'expert-team', expertTeamId: 'game-development' }, 22);
  await approve({ kind: 'expert-team', expertTeamId: 'game-canvas-2d' }, 22);
  await approve({ kind: 'project', projectId: project.id }, 1);
  const global = await approve({ kind: 'global' }, 1);
  assert.equal(manager.tools('alice', project, signal).length, 2);
  const tools = manager.tools('alice', project, signal, 'game-canvas-2d');
  assert.equal(tools.length, 24);
  await assert.rejects(approve({ kind: 'global' }, 1), /最多 24/);
  const shared = tools.find(tool => tool.label.startsWith('global'))!;
  const setPaused = (paused: boolean) => projects.setCapabilityPause('alice', project.id, 'mcp', global.id, paused);
  setPaused(true);
  assert.equal(manager.tools('alice', project, signal, 'game-canvas-2d', {}).length, 23);
  const paused = await shared.execute('paused', {});
  assert.equal((paused.details as { outcome: string }).outcome, 'failed');
  assert.equal(calls, 0);
  setPaused(false);
  beforeDispatch = () => setPaused(true);
  const pausedWhileConnecting = await shared.execute('paused-while-connecting', {});
  assert.equal((pausedWhileConnecting.details as { outcome: string }).outcome, 'failed');
  assert.equal(calls, 0);
  beforeDispatch = undefined;
  setPaused(false);
  const resumed = await shared.execute('resumed', {});
  assert.equal((resumed.details as { outcome: string }).outcome, 'completed');
  assert.equal(calls, 1);
});
