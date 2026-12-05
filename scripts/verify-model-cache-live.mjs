import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID, createHash } from 'node:crypto';
import { parseEnv } from 'node:util';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';

// Real, bounded provider calls on a fresh local project and account.
const mode = process.argv.includes('--baseline') ? 'baseline' : 'verification';
const directory = await mkdtemp(join(tmpdir(), 'lightmao-model-cache-'));
const receipt = { mode, at: new Date().toISOString(), calls: [], passed: false };
const nativeFetch = globalThis.fetch;
let api, agent, token;
const requestCap = 5;
const numeric = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : undefined);
try {
  const env = { ...parseEnv(await readFile('.env', 'utf8')), ...process.env };
  const provider = new URL(env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3');
  assert(env.ARK_API_KEY && env.ARK_MODEL_ID, 'Configure ARK_API_KEY and ARK_MODEL_ID in .env');
  assert.equal(provider.hostname, 'ark.cn-beijing.volces.com', 'Use the real Ark endpoint');
  receipt.model = env.ARK_MODEL_ID;
  const upstream = provider.href.replace(/\/$/, '') + '/chat/completions';
  globalThis.fetch = async (input, init) => {
    if (String(input) !== upstream) return nativeFetch(input, init);
    assert(receipt.calls.length < requestCap, 'Live request cap reached');
    const body = JSON.parse(init.body);
    const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const call = {
      prefix: hash([body.messages[0], body.tools]).slice(0, 16),
      messages: body.messages.length,
      streamUsage: body.stream_options?.include_usage,
      routingKeyPresent: typeof body.prompt_cache_key === 'string',
    };
    receipt.calls.push(call);
    const response = await nativeFetch(input, init).catch((error) => {
      call.transportError = error.cause?.code || error.name;
      throw error;
    });
    call.status = response.status;
    call.providerRequestId = response.headers.get('x-request-id') || undefined;
    if (!response.ok || !response.body || !body.stream) return response;
    const decoder = new TextDecoder();
    let pending = '';
    const observed = response.body.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          pending += decoder.decode(chunk, { stream: true });
          const lines = pending.split('\n');
          pending = lines.pop();
          for (const line of lines) {
            if (!line.startsWith('data:') || !line.includes('"usage"')) continue;
            const u = JSON.parse(line.slice(5)).usage;
            if (u && numeric(u.prompt_tokens) !== undefined) {
              call.promptTokens = numeric(u.prompt_tokens);
              call.cachedPromptTokens = numeric(u.prompt_tokens_details?.cached_tokens);
              call.completionTokens = numeric(u.completion_tokens);
              call.totalTokens = numeric(u.total_tokens);
            }
          }
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(observed, { status: response.status, headers: response.headers });
  };
  api = await createApi({
    dataDir: join(directory, 'api'),
    demo: true,
    arkKey: env.ARK_API_KEY,
    arkBase: provider.href,
    modelId: env.ARK_MODEL_ID,
    contextWindowTokens: Number(env.ARK_CONTEXT_WINDOW_TOKENS) || undefined,
    maxOutputTokens: Number(env.ARK_MAX_OUTPUT_TOKENS) || undefined,
  });
  const apiBase = await api.app.listen({ host: '127.0.0.1', port: 0 });
  agent = await createLocalAgent({ dataDir: join(directory, 'agent'), apiUrl: apiBase });
  const agentBase = await agent.app.listen({ host: '127.0.0.1', port: 0 });
  const request = async (path, payload) => {
    const response = await fetch((path.startsWith('/local/') ? agentBase : apiBase) + path, {
      method: payload ? 'POST' : 'GET',
      headers: {
        ...(token && { authorization: `Bearer ${token}` }),
        ...(payload && { 'content-type': 'application/json' }),
      },
      ...(payload && { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(15000),
    });
    assert(response.ok, `${response.status} ${path}`);
    return response.json();
  };
  const login = await request('/api/auth/demo', {});
  token = login.token;
  const project = (await request('/local/bootstrap')).projects[0];
  const marker = `CACHE-${randomUUID()}`;
  await writeFile(join(project.root, 'cache-check.txt'), marker);
  const session = await request('/local/sessions', {
    projectId: project.id,
    title: '方舟缓存实测',
  });
  const run = await request(`/local/sessions/${session.id}/runs`, {
    mode: 'ark',
    prompt:
      '这是一次只读工单。请直接调用 read_file 读取项目根目录的 cache-check.txt，然后只输出文件中那一行验收标记。不修改文件，不调用其他工具。',
  });
  receipt.runId = run.id;
  console.log(JSON.stringify({ phase: 'agent-running', runId: run.id, model: receipt.model }));
  const deadline = Date.now() + 90000;
  let finished;
  while (Date.now() < deadline) {
    finished = await request(`/local/runs/${run.id}`);
    if (finished.status !== 'running') break;
    await delay(250);
  }
  const events = await request(`/local/runs/${run.id}/events`);
  receipt.tools = events
    .filter((event) => event.type === 'tool.finished' && !event.data.isError)
    .map((event) => event.data.name);
  receipt.execution = events.filter((event) => event.type === 'model.usage').map((e) => e.data);
  receipt.gateway = api.store
    .list('usage', 'system')
    .filter((u) => u.traceId === run.id)
    .map(
      ({
        id,
        spanId,
        status,
        promptTokens,
        cachedPromptTokens,
        completionTokens,
        totalTokens,
      }) => ({
        id,
        spanId,
        status,
        promptTokens,
        cachedPromptTokens,
        completionTokens,
        totalTokens,
      }),
    );
  const trace = await request(`/local/traces/${run.id}?limit=100`);
  receipt.workbench = trace.events
    .filter((event) => event.kind === 'model.attempt.finished')
    .map(({ spanId, modelUsage }) => ({ spanId, modelUsage }));
  assert.equal(finished?.status, 'completed', finished?.error);
  assert(finished.text.includes(marker), 'Final answer did not echo the file marker');
  assert(receipt.tools.includes('read_file'));
  assert(receipt.calls.length >= 2, 'Agent test did not make repeated provider calls');
  assert(
    receipt.calls.some((u) => u.cachedPromptTokens > 0),
    'No provider cache hit was observed',
  );
  if (mode === 'verification') {
    assert.equal(receipt.calls.length, receipt.gateway.length);
    assert.equal(receipt.calls.length, receipt.workbench.length);
    assert.equal(receipt.calls.length, receipt.execution.length);
    receipt.gateway.forEach((u, i) => {
      const observed = receipt.calls[i];
      assert.equal(u.promptTokens, observed.promptTokens);
      assert.equal(u.cachedPromptTokens, observed.cachedPromptTokens);
      assert.deepEqual(receipt.workbench.find((event) => event.spanId === u.spanId)?.modelUsage, {
        promptTokens: observed.promptTokens,
        cachedPromptTokens: observed.cachedPromptTokens,
      });
      assert.deepEqual(
        receipt.execution.find((event) => event.spanId === u.spanId),
        {
          spanId: u.spanId,
          promptTokens: observed.promptTokens,
          cachedPromptTokens: observed.cachedPromptTokens,
        },
      );
    });
  }
  receipt.passed = true;
} catch (error) {
  receipt.error = error.message;
  process.exitCode = 1;
} finally {
  globalThis.fetch = nativeFetch;
  await agent?.app.close();
  await api?.app.close();
  await rm(directory, { recursive: true, force: true });
  const out = resolve('.lightmao/verification');
  await mkdir(out, { recursive: true, mode: 0o700 });
  const path = join(out, `model-cache-${mode}-${randomUUID()}.json`);
  await writeFile(path, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ receiptPath: path, ...receipt }));
}
