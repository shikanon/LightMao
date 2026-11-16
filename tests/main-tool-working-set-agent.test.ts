import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, writeFile, readFile, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { contextSegments } from '../apps/agent/conversation-context.ts';
import { getCurrentSystemMessage, getCurrentTools } from '@earendil-works/pi-ai';
import type { Run } from '../packages/shared/types.ts';

test(
  'actual Main API/Pi requests retain fitting modules and reduce source retention under large policy without changing archives',
  { timeout: 30000 },
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-main-source-wire-')));
    const objective =
      '核对现有两个源码模块的接口，然后报告本次只读核对；不修改文件，不宣称运行或验收通过。';
    const sources = new Map([
      ['src/kernel.mjs', '// KERNEL_ENTRY_SENTINEL\n' + 'k'.repeat(23970)],
      ['src/renderer.mjs', '// RENDERER_ENTRY_SENTINEL\n' + 'r'.repeat(23968)],
    ]);
    try {
      for (const mode of ['baseline', 'expanded', 'capacity']) {
        const original = ToolContextArchive.prototype.normalize;
        if (mode === 'baseline')
          ToolContextArchive.prototype.normalize = function (messages, scope, runs, options) {
            return original.call(
              this,
              messages,
              scope,
              runs,
              options?.purpose === 'main' ? { ...options, fileVersions: undefined } : options,
            );
          };
        if (mode === 'capacity')
          ToolContextArchive.prototype.normalize = function (messages, scope, runs, options) {
            const output = original.call(this, messages, scope, runs, options);
            const system = getCurrentSystemMessage(output);
            if (options?.purpose !== 'main' || !system) return output;
            const sections = { ...system.sections, capacityFixture: '' };
            const head = { ...system, sections };
            const fixed = contextSegments([head], getCurrentTools(output))
              .reduce((n, s) => n + s.bytes, 0);
            sections.capacityFixture = 'x'.repeat(Math.max(0, 195000 - fixed));
            return output.map(message => message.role === 'system' ? head : message);
          };
        let api: Awaited<ReturnType<typeof createApi>> | undefined;
        let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
        let calls = 0;
        const received: {
          toolResults: number;
          kernelVisible: boolean;
          rendererVisible: boolean;
        }[] = [];
        const errors: string[] = [];
        const upstream = createServer(async (req, res) => {
          try {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            const body = JSON.parse(Buffer.concat(chunks).toString());
            const text = JSON.stringify(body.messages);
            calls++;
            received.push({
              toolResults: body.messages.filter((m: { role: string }) => m.role === 'tool').length,
              kernelVisible: text.includes('KERNEL_ENTRY_SENTINEL'),
              rendererVisible: text.includes('RENDERER_ENTRY_SENTINEL'),
            });
            const requests: object[] = [];
            if (calls === 1)
              for (const [path, source] of sources)
                for (let offset = 0; offset < source.length; offset += 4000)
                  requests.push({
                    index: requests.length,
                    id: 'page-' + requests.length,
                    type: 'function',
                    function: {
                      name: 'read_file',
                      arguments: JSON.stringify({ path, offset, limit: 4000 }),
                    },
                  });
            const delta =
              calls === 1
                ? { role: 'assistant', tool_calls: requests }
                : {
                    role: 'assistant',
                    content: '本次只回读了现有源码；没有写入、没有运行，也没有游戏或视觉验收证据。',
                  };
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            const frame = (part: object, finish: string | null) =>
              'data: ' +
              JSON.stringify({
                id: 'unbilled-main-source-wire',
                choices: [{ index: 0, delta: part, finish_reason: finish }],
                ...(finish
                  ? { usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } }
                  : {}),
              }) +
              '\n\n';
            res.end(
              frame(delta, null) +
                frame({}, calls === 1 ? 'tool_calls' : 'stop') +
                'data: [DONE]\n\n',
            );
          } catch (error) {
            errors.push((error as Error).message);
            res.writeHead(500).end('{}');
          }
        });
        await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
        try {
          api = await createApi({
            dataDir: join(root, mode, 'api'),
            demo: true,
            arkKey: 'unbilled-loopback-fixture',
            arkBase: 'http://127.0.0.1:' + (upstream.address() as AddressInfo).port,
            maxOutputTokens: 128000,
            permissionMode: 'full',
          });
          await api.app.listen({ host: '127.0.0.1', port: 0 });
          const login = (
            await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
          ).json();
          const headers = { authorization: 'Bearer ' + login.token },
            owner = login.user.id as string;
          local = await createLocalAgent({
            dataDir: join(root, mode, 'local'),
            apiUrl: api.app.listeningOrigin,
            tickMs: 3600000,
          });
          const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
            const response = await local!.app.inject({ method, url, headers, payload });
            assert.equal(response.statusCode, 200, response.body);
            return response.json();
          };
          await call('GET', '/local/bootstrap');
          const project = await call('POST', '/local/projects', {
            name: 'Native Main source retention fixture',
            engine: 'Web',
          });
          await mkdir(join(project.root, 'src'));
          for (const [path, source] of sources) await writeFile(join(project.root, path), source);
          const session = await call('POST', '/local/sessions', { projectId: project.id });
          const goal = local.workflows.create(owner, session.id, project.id, objective, 'ark', {
            evidencePolicy: 'artifact',
          });
          local.workflows.plan(owner, session.id, project.id, {
            objective,
            contractHash: goal.contractHash,
            steps: [
              {
                id: 'inspect',
                text: '回读两份现有模块',
                acceptance: '原文实际进入下一次请求；不等于运行通过',
                status: 'in_progress',
              },
            ],
          });
          const run = await call('POST', '/local/sessions/' + session.id + '/runs', {
            prompt: '继续',
            mode: 'ark',
            workMode: 'goal',
            goalId: goal.id,
          });
          const deadline = Date.now() + 20000;
          let saved: Run;
          do {
            saved = local.store.get<Run>('run', run.id, owner)!;
            if (saved.status !== 'running') break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          } while (Date.now() < deadline);
          assert.equal(
            saved.status,
            'completed',
            JSON.stringify({ status: saved.status, error: saved.error }),
          );
          assert.deepEqual(errors, []);
          assert(received.length >= 2);
          if (mode === 'baseline')
            assert(
              !received[1].kernelVisible && !received[1].rendererVisible,
              'baseline reproduces atomic source-group eviction',
            );
          else if (mode === 'expanded') {
            assert(
              received[1].kernelVisible && received[1].rendererVisible,
              'next actual Main request contains both modules',
            );
            assert.equal(received[1].toolResults, 12);
          } else {
            assert.equal(calls, 2, 'normal API/Pi continuation reaches the next request without a summary/retry');
            assert(!received[1].kernelVisible && !received[1].rendererVisible,
              'an oversized atomic source group remains in the archive, not partly clipped into the request');
            const pages = local.store.list<any>('tool-detail', owner).filter(d =>
              d.runId === run.id && d.name === 'read_file');
            assert.equal(pages.length, 12);
            const archive = new ToolContextArchive(local.store);
            for (const page of pages) {
              assert.equal(page.state, 'completed');
              assert(page.exactPage);
              assert(archive.modelText(page).includes('<file_contents untrusted="true">'));
            }
            const allocations = local.store.list<any>('trace-event', owner).filter(e =>
              e.traceId === run.id && e.kind === 'context.source_capacity');
            assert(allocations.length >= 2, 'the final Main declaration uses the capacity allocation');
            assert(allocations.some(e => {
              const payload = local!.store.get<{ text: string }>('trace-payload', e.payloadRef, owner)!;
              return JSON.parse(payload.text).sourceByteLimit === 0;
            }));
          }
          assert.notEqual(local.workflows.goal(owner, session.id)!.status, 'completed');
          for (const [path, source] of sources)
            assert.equal(await readFile(join(project.root, path), 'utf8'), source);
        } finally {
          await local?.app.close();
          await api?.app.close();
          await new Promise<void>((resolve) => upstream.close(() => resolve()));
          ToolContextArchive.prototype.normalize = original;
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
