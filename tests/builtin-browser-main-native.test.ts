import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { Project, Run, Session } from '../packages/shared/types.ts';

test(
  'ordinary Act requires a visible local interaction, projects the private view and archives only receipts',
  { skip: !['darwin', 'win32'].includes(process.platform), timeout: 60_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-browser-main-'));
    const observations: { tools: string[]; text: string; image: boolean }[] = [];
    let unexpected = 0;
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (!body.stream) {
        unexpected++;
        res.writeHead(400).end('{}');
        return;
      }
      const text = body.messages
        .flatMap((m: { content: string | { text?: string }[] }) =>
          Array.isArray(m.content) ? m.content.map((c) => c.text ?? '') : [m.content],
        )
        .join('\n');
      observations.push({
        tools: body.tools.map((t: { function: { name: string } }) => t.function.name),
        text,
        image: JSON.stringify(body.messages).includes('data:image/jpeg;base64,'),
      });
      const step = observations.length;
      // Premature claims before opening and before any input must both be withheld.
      const call =
        step === 2
          ? { name: 'browser_open', args: { path: 'index.html' } }
          : step === 4
            ? { name: 'browser_action', args: { action: 'click', ref: 'node-1:click', view: 'v1' } }
            : undefined;
      const delta = call
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'browser-' + step,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              },
            ],
          }
        : {
            role: 'assistant',
            content: step < 5 ? 'premature-browser-claim' : '已在内置浏览器点击按钮。',
          };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const final of [false, true])
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'fixture',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'fixture',
              choices: [
                {
                  index: 0,
                  delta: final ? {} : delta,
                  finish_reason: final ? (call ? 'tool_calls' : 'stop') : null,
                },
              ],
              ...(final
                ? { usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } }
                : {}),
            }) +
            '\n\n',
        );
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + (upstream.address() as { port: number }).port;
    const api = await createApi({
      dataDir: dir,
      demo: true,
      arkKey: 'fixture',
      arkBase: base + '/api/v3',
      modelId: 'doubao-seed-evolving',
      contextWindowTokens: 258000,
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const unavailable = async (): Promise<never> => {
      unexpected++;
      throw Error('unexpected desktop access');
    };
    const local = await createLocalAgent({
      dataDir: dir,
      apiUrl: api.app.listeningOrigin,
      tickMs: 250,
      computerHost: {
        platform: { nativeWindows: true, browsers: ['chrome'] },
        ask: unavailable,
        chooseFile: unavailable,
        preview: unavailable,
        end: () => {},
      },
    });
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const headers = { authorization: 'Bearer ' + login.token };
      await local.app.inject({ url: '/local/bootstrap', headers });
      async function post<T>(url: string, payload: Record<string, unknown>) {
        const response = await local.app.inject({ url, headers, method: 'POST', payload });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<T>();
      }
      const project = await post<Project>('/local/projects', { name: 'Visible preview' });
      const session = await post<Session>('/local/sessions', { projectId: project.id });
      await writeFile(
        join(project.root, 'index.html'),
        '<button onclick="this.textContent=\'private-clicked\'">private-ready</button>',
      );
      const run = await post<Run>('/local/sessions/' + session.id + '/runs', {
        prompt: '打开项目里的 index.html，在内置浏览器中操作给我看。',
        mode: 'ark',
        workMode: 'act',
      });
      const deadline = Date.now() + 40_000;
      let current: Run;
      do {
        await delay(75);
        current = local.store.get<Run>('run', run.id, login.user.id)!;
      } while (current.status === 'running' && Date.now() < deadline);
      const debug = () =>
        JSON.stringify({
          status: current.status,
          error: current.error,
          answer: current.text,
          calls: observations.map(({ tools, text, image }) => ({
            tools: tools.filter((t) => t.includes('browser')),
            last: text.slice(-390),
            image,
          })),
        });
      assert.equal(current.status, 'completed', debug());
      assert.equal(observations.length, 5, debug());
      assert.equal(unexpected, 0);
      assert.equal(current.toolErrorCount, 0, debug());
      assert.equal(current.toolCount, 2);
      assert.match(current.text, /已在内置浏览器点击按钮/);
      assert.doesNotMatch(current.text, /premature-browser-claim/);
      const [initial, retry, opened, action, finished] = observations;
      assert.ok(initial.tools.includes('browser_open'));
      assert.ok(!initial.tools.includes('browser_action'));
      for (const { tools } of observations) {
        for (const forbidden of [
          'computer_session',
          'computer_action',
          'start_game_preview',
          'run_browser_playtest',
          'run_godot_playtest',
        ])
          assert.ok(!tools.includes(forbidden), forbidden);
      }
      assert.match(retry.text, /至少一次真实交互/);
      assert.match(action.text, /至少一次真实交互/);
      for (const view of [opened, action, finished]) {
        assert.ok(view.tools.includes('browser_action'));
        assert.match(view.text, /lightmao-private-view/);
        assert.ok(view.image, debug());
      }
      assert.match(opened.text, /private-ready/);
      assert.match(action.text, /node-1:click/);
      assert.match(finished.text, /private-clicked/);
      assert.doesNotMatch(finished.text, /private-ready/);
      const archive = local.store
        .list<{ text: string }>('tool-payload', login.user.id)
        .map((x) => JSON.parse(x.text));
      const receipts = archive.map((x) => JSON.parse(x.result.content[0].text));
      assert.deepEqual(
        receipts.map((x) => [x.mode, x.visible, x.interacted]),
        [
          ['project', true, false],
          ['project', true, true],
        ],
      );
      for (const kind of ['tool-payload', 'trace-payload', 'event', 'session']) {
        const raw = JSON.stringify(local.store.list(kind, login.user.id));
        const leaked =
          /private-ready|private-clicked|lightmao-private-view|data:image\/jpeg;base64,/.test(raw);
        assert.ok(!leaked, `private browser view leaked into ${kind}`);
      }
    } finally {
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      upstream.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 4 });
    }
  },
);
