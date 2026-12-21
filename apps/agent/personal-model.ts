import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { CloudBootstrap, PersonalModel } from '../../packages/shared/types.ts';
import { agentModelRouting } from '../../packages/shared/agent-model-routing.ts';

const kind = 'personal-model';
type Saved = { id: string; revision: number; encrypted?: string };
type Profile = PersonalModel & { apiKey: string };
const active = new AsyncLocalStorage<Profile | undefined>();
export const currentPersonal = () => active.getStore();
function reject(message: string, statusCode = 400): never {
  throw Object.assign(Error(message), { statusCode });
}
const settings = z
  .object({
    enabled: z.boolean(),
    imageInput: z.enum(['auto', 'on', 'off']).optional(),
    baseUrl: z.string().trim().min(1).max(1024),
    modelId: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .regex(/^[A-Za-z0-9_./:-]+$/),
    apiKey: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .regex(/^[!-~]+$/)
      .optional(),
    contextWindowTokens: z.number().int().min(16384).max(2000000).default(128000),
    maxOutputTokens: z.number().int().min(1024).max(128000).default(8192),
  })
  .strict();
function normalize(raw: string) {
  if (!URL.canParse(raw)) reject('请填写有效的 API 地址');
  const url = new URL(raw);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  )
    reject('请使用 HTTPS 地址或本机 HTTP 地址，地址中不能包含凭据、查询参数或片段');
  return url.href.replace(/\/+$/, '').replace(/\/responses$/, '');
}
export class PersonalModels {
  constructor(
    private store: Store,
    private backend: string,
    private encrypt: (value: string) => string,
    private decrypt: (value: string) => string,
  ) {}
  private read(owner: string) {
    const id = createHash('sha256')
      .update(JSON.stringify([this.backend, owner]))
      .digest('hex');
    const saved = this.store.get<Saved>(kind, id, owner);
    const revision = saved?.revision ?? 0;
    if (!saved?.encrypted) return { id, revision };
    const data = JSON.parse(this.decrypt(saved.encrypted));
    if (data.id !== id || data.revision !== revision) reject('本地模型配置与当前账号不匹配', 409);
    return { id, revision, profile: data.profile as Profile };
  }
  view(owner: string): PersonalModel {
    const { revision, profile } = this.read(owner);
    if (!profile)
      return {
        enabled: false,
        configured: false,
        revision,
        baseUrl: '',
        modelId: '',
        contextWindowTokens: 128000,
        maxOutputTokens: 8192,
      };
    const { apiKey: _, ...safe } = profile;
    return safe;
  }
  run<T>(owner: string, fixed: string | undefined, work: () => Promise<T>) {
    const profile = fixed ? undefined : this.read(owner).profile;
    return active.run(profile?.enabled ? profile : undefined, work);
  }
  routes(app: FastifyInstance, actor: (req: FastifyRequest) => string) {
    app.get('/local/personal-model', async (req) => this.view(actor(req)));
    app.patch('/local/personal-model', { bodyLimit: 8192 }, async (req) => {
      const owner = actor(req);
      const body = z
        .object({ revision: z.number().int().nonnegative(), settings: settings.nullable() })
        .strict()
        .parse(req.body);
      const { id, revision, profile } = this.read(owner);
      if (revision !== body.revision) reject('模型配置已更改，请刷新后重试', 409);
      const saved: Saved = { id, revision: revision + 1 };
      if (body.settings) {
        const input = body.settings;
        const baseUrl = normalize(input.baseUrl);
        const apiKey = input.apiKey || (profile?.baseUrl === baseUrl ? profile.apiKey : undefined);
        if (!apiKey) reject('首次配置或修改服务地址时需要输入 API Key');
        if (input.maxOutputTokens > input.contextWindowTokens / 2)
          reject('最大输出不能超过上下文窗口的一半');
        saved.encrypted = this.encrypt(
          JSON.stringify({
            ...saved,
            profile: { ...input, baseUrl, apiKey, configured: true, revision: saved.revision },
          }),
        );
      }
      this.store.put(kind, owner, saved);
      return this.view(owner);
    });
  }
}

export function personalBootstrap(backend: CloudBootstrap) {
  const profile = currentPersonal();
  if (!profile) return backend;
  const { modelId, contextWindowTokens, maxOutputTokens, revision } = profile;
  const model = {
    alias: 'personal',
    imageInput: profile.imageInput,
    modelId,
    label: modelId,
    contextWindowTokens,
    maxOutputTokens,
    revision,
    enabled: true,
  };
  return {
    ...backend,
    arkConfigured: true,
    model,
    agentModelRouting: agentModelRouting(model, { mode: 'configured', revision }),
  };
}

// Only the personal credential may cross this boundary. Never inherit cloud,
// device, trace or SDK headers, and never forward credentials on a redirect.
export async function sendPersonal(profile: Profile, body: string, signal?: AbortSignal | null) {
  const response = await fetch(profile.baseUrl + '/responses', {
    method: 'POST',
    redirect: 'error',
    signal,
    body,
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + profile.apiKey,
      accept: 'application/json, text/event-stream',
    },
  });
  if (response.ok) return response;
  await response.body?.cancel();
  return Response.json(
    { error: { message: '自定义 Responses API 请求失败，HTTP ' + response.status } },
    { status: response.status },
  );
}

// Independent reviews use a non-streaming JSON response and the same run snapshot.
export async function personalReview(profile: Profile, init?: RequestInit) {
  if (typeof init?.body !== 'string') throw Error('无效的审阅请求');
  const request = JSON.parse(init.body);
  if (request.stream || !Array.isArray(request.messages)) throw Error('不支持的审阅请求');
  const response = await sendPersonal(
    profile,
    JSON.stringify({
      model: profile.modelId,
      input: request.messages,
      store: false,
      stream: false,
      max_output_tokens: Math.min(
        profile.maxOutputTokens,
        request.max_completion_tokens ?? request.max_tokens ?? 2048,
      ),
      ...(request.response_format?.type === 'json_object'
        ? { text: { format: { type: 'json_object' } } }
        : {}),
    }),
    init.signal,
  );
  if (!response.ok) return response;
  const data = (await response.json()) as {
    status: string;
    output?: { type: string; content?: { type: string; text: string }[] }[];
    usage?: { input_tokens: number; output_tokens: number; total_tokens: number };
  };
  const content = data.output
    ?.filter((v) => v.type === 'message')
    .flatMap((v) => v.content ?? [])
    .filter((v) => v.type === 'output_text')
    .map((v) => v.text)
    .join('');
  if (data.status !== 'completed' || !content) throw Error('自定义模型未完成审阅');
  return Response.json({
    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: data.usage?.input_tokens,
      completion_tokens: data.usage?.output_tokens,
      total_tokens: data.usage?.total_tokens,
    },
  });
}
