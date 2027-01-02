import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalAgent } from '../apps/agent/server.ts';
import { createApi } from '../apps/api/server.ts';
import type { Project, Run, Session, SkillSummary } from '../packages/shared/types.ts';
import { marketPackage } from '../packages/skills/marketplace.ts';
import { type Call, sse } from './helpers/tool-reply.ts';
import { useProjectFiles } from './helpers/project-file-fixture.ts';

type Request = {
  model: string;
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[];
};

test('Main searches official metadata, installs and reads on demand and honors opt-out',
  { timeout: 45_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-market-disclosure-'));
    await useProjectFiles(t, dir);
    const requests: Request[] = [];
    const downloads: string[] = [];
    const downloadsAtRequest: number[] = [];
    const calls: Call[] = [];
    const model = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const request: Request = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(request);
      downloadsAtRequest.push(downloads.length);
      const latest = JSON.stringify(request.messages.findLast(m => m.role === 'tool') ?? '');
      const skillId = latest.match(/local:[a-f0-9-]{36}/)?.[0];
      if (skillId && latest.includes('用户说“这段太假了”'))
        calls.push(['read_skill_resource', { skillId, path: 'references/editing.md' }]);
      sse(res, request, calls.shift());
    });
    await new Promise<void>((done) => model.listen(0, '127.0.0.1', done));
    const port = (model.address() as { port: number }).port;
    const api = await createApi({
      dataDir: dir,
      demo: true,
      arkKey: 'market-test',
      arkBase: 'http://127.0.0.1:' + port,
    });
    // Keep the authenticated catalog and Agent HTTP calls real, serve the exact
    // reviewed release from the fixture instead of reaching the public repository.
    api.app.addHook('preHandler', async (req, reply) => {
      if (!req.url.startsWith('/api/skill-market/')) return;
      const [, , , id, version] = req.url.split('/');
      downloads.push(id);
      const bundle = marketPackage(id, version);
      return bundle ? reply.send(bundle) : reply.code(404).send();
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: dir,
      apiUrl: api.app.listeningOrigin,
      tickMs: 3_600_000,
    });
    try {
      const { token, user } = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const headers = { authorization: 'Bearer ' + token };
      async function post<T>(
        url: string,
        payload: Record<string, unknown>,
        method: 'POST' | 'PATCH' = 'POST',
      ) {
        const response = await local.app.inject({ method, url, headers, payload });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<T>();
      }
      const project = await post<Project>('/local/projects', { name: '官方技能' });
      const installed = () => local.store.list<SkillSummary>('local-skill', user.id);
      async function turn(id: string, expected: Run['status'] = 'completed') {
        const session = await post<Session>('/local/sessions', { projectId: project.id });
        const start = requests.length;
        calls.push(
          ['search_capabilities', { query: id, scope: 'market' }],
          ['read_skill_resource', { skillId: 'market:' + id }],
        );
        const run = await post<Run>('/local/sessions/' + session.id + '/runs', {
          prompt: '查找合适的创作技能，阅读其使用方法。',
          mode: 'ark',
          workMode: 'act',
        });
        const deadline = Date.now() + 12_000;
        let current: Run;
        do {
          await delay(25);
          current = local.store.get<Run>('run', run.id, user.id)!;
        } while (current.status === 'running' && Date.now() < deadline);
        assert.equal(current.status, expected, current.error);
        const [initial, search, read, chapter] = requests.slice(start);
        assert(initial.tools?.some((tool) => tool.function.name === 'search_capabilities'));
        assert(!JSON.stringify(initial).includes('market:' + id));
        const tools = (request: Request) =>
          JSON.stringify(request.messages.filter((m) => m.role === 'tool'));
        const hits = tools(search);
        assert.equal(downloadsAtRequest[start + 1], downloadsAtRequest[start], 'search does not download a bundle');
        assert(hits.includes('market:' + id), hits);
        assert.match(hits, /metadataOnly/);
        assert.doesNotMatch(hits, /references\/|instructions|bundleSha256|用户说“这段太假了”/);
        assert(search.tools?.some((tool) => tool.function.name === 'read_skill_resource'));
        return { main: tools(read), chapter: chapter && tools(chapter) };
      }
      assert.equal(installed().length, 0);
      const first = await turn('natural-writing');
      assert.match(first.main, /用户说“这段太假了”/);
      assert.doesNotMatch(first.main, /先圈一句原文/);
      assert.match(first.chapter, /先圈一句原文/);
      assert.deepEqual(downloads, ['natural-writing']);
      assert.deepEqual(installed().map(s => s.slug), ['natural-writing']);
      await post('/local/settings/skill-auto-install', { enabled: false }, 'PATCH');
      const blocked = await turn('short-video-storyboard', 'failed');
      assert.match(blocked.main, /手动安装|自动安装.*关闭/);
      assert.deepEqual(downloads, ['natural-writing']);
      assert.deepEqual(installed().map(s => s.slug), ['natural-writing']);
    } finally {
      await local.app.close();
      await api.app.close();
      model.closeAllConnections();
      await new Promise<void>((done) => model.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
