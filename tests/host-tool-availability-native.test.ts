import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Agent, type AgentMessage } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { hostToolAvailabilitySection } from '../apps/agent/host-tool-availability.ts';

for (const invalid of ['missing', 'foreign', 'duplicate'] as const)
  test(`native Pi and Trace reject an unbound host roster before transport (${invalid})`,
    { timeout: 10000 }, async () => {
      const dir = await mkdtemp('/tmp/lm-host-roster-native-');
      const store = new Store(join(dir, 'isolated.sqlite'));
      const traces = new TraceService(store);
      const section = hostToolAvailabilitySection({
        protocol: 'LIGHTMAO_HOST_TOOLS_V1', runId: 'current-run', tools: [],
      }, []);
      let requests = 0;
      const upstream = createServer((_req, response) => {
        requests++;
        response.writeHead(500).end('This fixture forbids transport');
      });
      try {
        await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
        traces.start({ owner: 'owner', project: 'project', session: 'session', run: 'current-run' });
        const messages: AgentMessage[] = [
          { role: 'system', timestamp: 1, content: invalid === 'missing' ? 'No registered section'
            : invalid === 'foreign' ? section.replace('"current-run"', '"other-run"') : section + section },
          { role: 'user', timestamp: 2, content: 'Continue current work; no acceptance granted' },
        ];
        const original = structuredClone(messages);
        const agent = new Agent({
          initialState: { systemPrompt: '', messages, tools: [],
            model: gatewayModel('http://127.0.0.1:' + (upstream.address() as AddressInfo).port,
              258000, 128000, 'deepseek-v4-1-flash-261017', 0) },
          streamFn: traces.wrap('owner', 'current-run', arkStream('unbilled-loopback-roster'),
            'conversation', undefined, () => section),
        });
        await agent.continue();
        assert(agent.state.errorMessage?.includes('当前宿主工具说明与最终请求无法一致绑定'),
          agent.state.errorMessage);
        assert.equal(requests, 0);
        const evidence = traces.events('owner', 'current-run');
        assert.equal(evidence.integrity, true);
        assert(evidence.events.some(event => event.kind === 'model.attempt.started'));
        assert(!evidence.events.some(event =>
          ['model.request', 'model.http_request', 'context.tools.declared'].includes(event.kind)));
        assert.equal(store.list('tool-detail', 'owner').length, 0);
        assert.deepEqual(messages, original);
      } finally {
        if (upstream.listening) await new Promise<void>(resolve => upstream.close(() => resolve()));
        traces.close(); store.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
