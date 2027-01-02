import { initialContentSkills, materialSkills } from '../../packages/shared/content-creation-skills.ts';
import { transportCode } from '../../packages/shared/transport-code.ts';
import Fastify, { type FastifyRequest, type FastifyReply } from 'fastify';
import multipart from '@fastify/multipart';
import staticFiles from '@fastify/static';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprintRuntime } from '../agent/runtime-identity.ts';
import { finalModelRequestPayload } from '../agent/model-request-budget.ts';
import { Readable } from 'node:stream';
import type { Socket } from 'node:net';
import { z, ZodError } from 'zod';
import { Store } from '../../packages/shared/store.ts';
import { seedSubagentDispositionTool } from './subagent-disposition-migration.ts';
import { seedGameArtProductionSkill } from './game-art-skill-migration.ts';
import { seedReferenceFrameSkills } from './reference-frame-skill-migration.ts';
import { seedReferenceImageProductionSkill } from './reference-image-skill-migration.ts';
import {
  LocalObjectStorage,
  OssObjectStorage,
  type OssOptions,
  type ObjectStorage,
} from './object-storage.ts';
import { AssetService, registerAssetRoutes } from './assets.ts';
import { registerMusic } from './official-music.ts';
import { registerPublications } from './publications.ts';
import { officialCredentials } from './official-credentials.ts';
import { registerPetVoice } from './pet-voice.ts';
import { AdminService, registerAdminRoutes } from './admin.ts';
import { boundedJson, registerDecisionRoutes } from './decisions.ts';
import { providerFailureSummary } from '../../packages/shared/provider-error.ts';
import { modelProtocolPayload } from '../../packages/shared/model-protocol.ts';
import {
  createProviderOutputLimitHint,
  OUTPUT_LIMIT_CONTEXT_HEADER,
  outputLimitHash,
  outputLimitScopeSchema,
} from '../../packages/shared/provider-output-limit.ts';
import { GenerationService, registerGenerationRoutes } from './generations.ts';
import { registerCapabilityModels } from './capability-models.ts';
import { AgentModelSelectionService } from './agent-model-selection.ts';
import { BillingService, registerBillingRoutes, type BillingOptions } from './billing.ts';
import { accountUsage, prepareAccountUsage } from './account-usage.ts';
import { chatUsage, ChatStreamUsage } from '../../packages/shared/chat-usage.ts';
import { wechatNotifyPath } from './wechat-pay.ts';
import type { PersonalSpace } from '../../packages/shared/account.ts';
import { agentModelRoles } from '../../packages/shared/agent-model-routing.ts';
import { PermissionService, type PermissionMode } from './permissions.ts';
import { PerceptionService, registerPerceptionRoutes } from './perception.ts';
import { assetPromptReviewVersion } from '../../packages/shared/generation-prompt-review.ts';
import {
  AuthService,
  safeUser,
  readRefreshCookie,
  refreshCookie,
  type StoredUser,
  type Principal,
  type AuthOptions,
} from './auth.ts';
import {
  catalog,
  defaultSkills,
  gameAssetChromaGridSkill,
  gameVisualReviewSkill,
  upgradeSkills,
  sampleDesign,
} from '../../packages/shared/catalog.ts';
import { skillSummary } from '../../packages/skills/format.ts';
import { capabilityScopeSchema } from '../../packages/shared/capability-scope-schema.ts';
import { fixedWorkbenchSkill } from '../../packages/shared/expert-teams.ts';
import { officialPackage } from '../../packages/skills/official-source.ts';
import { skillMarket } from '../../packages/skills/marketplace.ts';
import { computerSkill, previousComputerSkill } from '../../packages/shared/computer-use.ts';
import { gameDevelopmentSkills } from '../../packages/shared/game-development-skills.ts';
import { frontendDevelopmentSkills } from '../../packages/shared/frontend-development-skills.ts';
import { seedFrontendMediaSkill } from './frontend-skill-migration.ts';
import {
  DEFAULT_AGENT_MODEL,
  COZE_TURBO_261215,
  DEFAULT_VISION_MODEL,
  MAX_CONFIGURED_OUTPUT,
  goalSummaryVisibleLimit,
  maxGoalSummaryVisibleChars,
  standardSummaryVisibleChars,
  modelDefaults,
  workingContextWindow,
  workingOutputTokenBudget,
} from '../../packages/shared/model-budget.ts';
import {
  now,
  type User,
  type Plugin,
  type Skill,
  type Asset,
  type ModelConfig,
  type Audit,
  type Usage,
} from '../../packages/shared/types.ts';

export interface ApiOptions {
  dataDir: string;
  demo?: boolean;
  arkKey?: string;
  arkBase?: string;
  modelId?: string;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
  decisionModelId?: string;
  imageModelId?: string;
  videoModelId?: string;
  visionModelId?: string;
  audioModelId?: string;
  voiceKey?: string;
  /** Programmatic protocol fixture only. Deployment uses the fixed Seed-Audio endpoint. */
  voiceEndpoint?: string;
  /** Test fixture only. The deployed pet voice provider is fixed to Beijing. */
  petVoiceEndpoint?: string;
  generationPollMs?: number;
  adminEmail?: string;
  adminPassword?: string;
  serveWeb?: boolean;
  webRoot?: string;
  trustProxy?: false | 'loopback';
  storage?: 'local' | 'oss';
  oss?: OssOptions;
  objectStorage?: ObjectStorage;
  assetQuotaBytes?: number;
  auth?: AuthOptions;
  billing?: BillingOptions;
  secureCookies?: boolean;
  allowedOrigins?: string[];
  modelTimeoutMs?: number;
  permissionMode?: PermissionMode;
}
function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}
const skillSchema = z.object({
  scope: capabilityScopeSchema.optional(),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(300),
  content: z.string().min(1).max(30000),
  category: z.string().max(30).default('自定义'),
  enabled: z.boolean().default(true),
});
const skillPatchSchema = skillSchema
  .extend({ category: z.string().max(30), enabled: z.boolean() })
  .partial()
  .extend({ revision: z.number().int().min(0).optional() })
  .strict();

const recompositionBase = '/api/v1/context-recomposition';
const recompositionEndpoint = recompositionBase + '/chat/completions';
const chatRequestSchema = z.object({
  model: z.literal('doubao'),
  messages: z.array(z.record(z.string(), z.unknown())).min(1).max(300),
  stream: z.boolean().optional(),
  tools: z.array(z.record(z.string(), z.unknown())).max(64).optional(),
  tool_choice: z.unknown().optional(),
  parallel_tool_calls: z.boolean().optional(),
  response_format: z
    .object({ type: z.literal('json_object') })
    .strict()
    .optional(),
  max_tokens: z.number().int().positive().max(MAX_CONFIGURED_OUTPUT).optional(),
  max_completion_tokens: z.number().int().positive().max(MAX_CONFIGURED_OUTPUT).optional(),
  reasoning_effort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  temperature: z.number().min(0).max(2).optional(),
  stream_options: z.unknown().optional(),
});
const roleText = z.union([
  z.string().min(1),
  z.array(z.object({ type: z.literal('text'), text: z.string().min(1) }).strict()).min(1),
]);
const recompositionRequestSchema = chatRequestSchema
  .omit({ tools: true, tool_choice: true, parallel_tool_calls: true })
  .extend({
    messages: z.tuple([
      z.object({ role: z.literal('system'), content: roleText }).strict(),
      z.object({ role: z.literal('user'), content: roleText }).strict(),
    ]),
    response_format: z.object({ type: z.literal('json_object') }).strict(),
    reasoning_effort: z.literal('none'),
    temperature: z.literal(0).optional(),
    stream_options: z.object({ include_usage: z.boolean() }).strict().optional(),
  })
  .strict();
const roleSha = z.string().regex(/^[a-f0-9]{64}$/);
const roleRef = z.string().regex(/^p\d+$/);
const roleSource = z
  .object({
    messageId: z.string().min(1),
    role: z.enum(['user', 'assistant']),
    origin: z.enum(['goal-supervisor', 'host-diagnostic', 'browser-delegation']).optional(),
    authority: z.enum(['user', 'data']),
    parts: z
      .array(
        z
          .object({
            part: z.number().int().nonnegative(),
            parts: z.number().int().positive(),
            hash: roleSha,
          })
          .strict(),
      )
      .min(1),
  })
  .strict();
const recompositionPayloadSchema = z
  .object({
    operation: z
      .object({
        version: z.literal('host-previous-reported-group-v2'),
        name: z.literal('recompose_previous_working_memory'),
        composition: z.literal('host_preserved_protected_plus_model_rewritten'),
        sourceRef: z
          .object({
            kind: z.enum(['conversation-work', 'conversation-work-recomposition']),
            id: roleSha,
            sha256: roleSha,
          })
          .strict(),
        witness: z
          .object({
            attemptId: roleSha,
            inputArchiveSha256: roleSha,
            responseArchiveSha256: roleSha,
          })
          .strict(),
        newlyConsumedUnits: z.literal(0),
      })
      .strict(),
    groups: z.tuple([
      z
        .object({
          kind: z.literal('reported'),
          sourceRefs: z.array(roleRef).min(1),
          maxTextChars: z.number().int().positive().max(600),
          originals: z
            .array(z.object({ sourceRef: roleRef, text: z.string().min(1).max(standardSummaryVisibleChars) }).strict())
            .min(1),
        })
        .strict(),
    ]),
    citationCatalog: z
      .array(
        z.union([
          z
            .object({
              ref: roleRef,
              citationRef: roleSha,
              sourceCount: z.number().int().positive(),
              authority: z.enum(['user', 'data']),
            })
            .strict(),
          z.object({ ref: roleRef, sources: z.array(roleSource).min(1) }).strict(),
        ]),
      )
      .min(1),
    sourceParts: z.array(z.never()).length(0),
    maxChars: z.number().int().positive().max(maxGoalSummaryVisibleChars),
    protectedRefs: z.array(roleRef),
    rewritableRefs: z.array(roleRef).min(1),
    visibleTarget: z.number().int().positive().max(Math.floor(maxGoalSummaryVisibleChars * 0.8)),
    textTarget: z.number().int().positive().max(600),
  })
  .strict()
  .refine((payload) => {
    const refs = [...payload.protectedRefs, ...payload.rewritableRefs];
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    return (
      new Set(refs).size === refs.length &&
      same([...payload.citationCatalog.map((item) => item.ref)].sort(), [...refs].sort()) &&
      same(payload.groups[0].sourceRefs, payload.rewritableRefs) &&
      same(
        payload.groups[0].originals.map((item) => item.sourceRef),
        payload.rewritableRefs,
      ) &&
      payload.groups[0].maxTextChars === payload.textTarget &&
      payload.visibleTarget === Math.floor(payload.maxChars * 0.8)
    );
  }, '旧记忆重编排目录、reported分组或预算不匹配');
function checkRecompositionMessages(
  messages: z.infer<typeof recompositionRequestSchema>['messages'],
  contextWindow: number | undefined,
) {
  const text = (content: z.infer<typeof roleText>) =>
    typeof content === 'string' ? content : content.map((part) => part.text).join('\n');
  if (!text(messages[0].content).startsWith('LIGHTMAO_PREVIOUS_MEMORY_RECOMPOSITION_V2\n'))
    fail(400, '此模型角色仅接受已声明的旧记忆reported重编排');
  let value: unknown;
  try {
    value = JSON.parse(text(messages[1].content));
  } catch {
    fail(400, '旧记忆重编排需要完整JSON输入');
  }
  const parsed = recompositionPayloadSchema.parse(value);
  if (parsed.maxChars > goalSummaryVisibleLimit(contextWindow))
    fail(400, '旧记忆重编排超出当前模型窗口允许的可见预算');
}

export async function createApi(options: ApiOptions) {
  const runtimeIdentity = await fingerprintRuntime({
    entryFile: fileURLToPath(import.meta.url),
    sourceRoots: [
      fileURLToPath(new URL('.', import.meta.url)),
      fileURLToPath(new URL('../../packages/shared/', import.meta.url)),
    ],
  });
  const app = Fastify({
    logger: false,
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: options.trustProxy || false,
  });
  const store = new Store(join(options.dataDir, 'server.sqlite'));
  const passwordDeveloper = !!store.get('config', 'password-developer', 'system');
  if (passwordDeveloper) options = { ...options, demo: false };
  prepareAccountUsage(store);
  const billing = new BillingService(store, options.billing);
  const auth = new AuthService(store, options.auth);
  auth.prune();
  const authMaintenance = setInterval(() => auth.prune(), 3600000);
  authMaintenance.unref();
  const objects = join(options.dataDir, 'objects');
  await mkdir(objects, { recursive: true, mode: 0o700 });
  const localObjects = new LocalObjectStorage(objects);
  const primaryObjects =
    options.objectStorage ||
    (options.storage === 'oss'
      ? new OssObjectStorage(
          options.oss || { region: '', bucket: '', accessKeyId: '', accessKeySecret: '' },
        )
      : localObjects);
  const storageBilling = primaryObjects.driver === 'oss' ? billing.enableStorage() : undefined;
  const storageTimer = storageBilling && setInterval(() => {
    try {
      storageBilling.settleAll();
    } catch (err) {
      app.log.error({ err }, '个人云空间结算失败，下次按原进度重试');
    }
  }, 3600000).unref();
  const assets = new AssetService(
    store,
    localObjects,
    primaryObjects,
    options.assetQuotaBytes,
    storageBilling && billing,
  );
  await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024, files: 1, fields: 3 } });
  const audit = (userId: string, action: string, detail: string) =>
    store.put<Audit>('audit', 'system', {
      id: randomUUID(),
      actor: userId,
      action,
      detail,
      at: now(),
    });
  const model = () => store.get<ModelConfig & { id: string }>('config', 'model')!;
  if (!model())
    store.put('config', 'system', {
      id: 'model',
      alias: 'doubao',
      label: modelDefaults(options.modelId).label,
      modelId: options.modelId || DEFAULT_AGENT_MODEL,
      enabled: true,
      contextWindowTokens:
        options.contextWindowTokens ?? modelDefaults(options.modelId).contextWindowTokens,
      maxOutputTokens: options.maxOutputTokens ?? modelDefaults(options.modelId).maxOutputTokens,
    });
  // Derived role metadata only: no new setting or copy of the Main configuration.
  const contextRecompositionRole = (main = model()) => {
    const vision = store.get<{ enabled: boolean; revision?: number }>('config', 'vision-model');
    const contextWindowTokens = Math.min(
      workingContextWindow(main.modelId, main.contextWindowTokens),
      workingContextWindow(DEFAULT_VISION_MODEL),
    );
    return {
      modelId: DEFAULT_VISION_MODEL,
      contextWindowTokens,
      maxOutputTokens: workingOutputTokenBudget(
        contextWindowTokens,
        modelDefaults(DEFAULT_VISION_MODEL).maxOutputTokens,
        DEFAULT_VISION_MODEL,
      ),
      route: recompositionBase,
      enabled: main.enabled && vision?.enabled === true,
      revision: (main.revision || 0) + (vision?.revision || 0),
      mainRevision: main.revision || 0,
      visionRevision: vision?.revision || 0,
    };
  };
  if (
    options.adminEmail &&
    options.adminPassword &&
    !store.list<StoredUser>('user').some((u) => u.email === options.adminEmail!.toLowerCase())
  ) {
    if (options.adminPassword.length < 12)
      throw new Error('Administrator password must be at least 12 characters');
    await auth.createUser(
      'Administrator',
      options.adminEmail.toLowerCase(),
      options.adminPassword,
      'admin',
    );
  }
  const principals = new WeakMap<object, Principal>();
  const rate = new Map<string, { start: number; count: number }>();
  const modelActive = new Map<string, number>();
  const modelControllers = new Set<AbortController>();
  const modelSettlements = new Set<Promise<void>>();
  let closing = false;
  // A pool may preconnect a TCP socket without ever issuing an HTTP request.
  // Node's idle HTTP connection cleanup does not settle every such socket.
  const socketRequests = new Map<Socket, number>();
  app.server.on('connection', (socket) => {
    if (closing) {
      socket.destroy();
      return;
    }
    socketRequests.set(socket, 0);
    socket.once('close', () => socketRequests.delete(socket));
  });
  app.server.on('request', (request, response) => {
    const socket = request.socket;
    socketRequests.set(socket, (socketRequests.get(socket) || 0) + 1);
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      const count = Math.max(0, (socketRequests.get(socket) || 1) - 1);
      if (!socket.destroyed) socketRequests.set(socket, count);
      if (closing && !count) socket.destroy();
    };
    response.once('finish', done);
    response.once('close', done);
  });
  app.addHook('preClose', async () => {
    closing = true;
    for (const controller of modelControllers) controller.abort();
    for (const [socket, requests] of socketRequests) if (!requests) socket.destroy();
    await Promise.all(modelSettlements);
  });
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    if (req.url.startsWith('/api/admin/')) reply.header('Cache-Control', 'no-store');
    const path = req.url.split('?')[0];
    if (path.startsWith('/api/account/')) reply.header('Cache-Control', 'no-store');
    if (req.method === 'POST' && path === wechatNotifyPath) return;
    if (
      [
        '/api/auth/demo',
        '/api/auth/register',
        '/api/auth/login',
        '/api/auth/refresh',
        '/api/auth/desktop/challenge',
        '/api/auth/desktop/refresh',
        '/api/health',
      ].includes(path)
    ) {
      if (req.method === 'POST') {
        const key = req.ip;
        let r = rate.get(key);
        if (!r || Date.now() - r.start > 60000) {
          r = { start: Date.now(), count: 0 };
          rate.set(key, r);
        }
        if (++r.count > 30) fail(429, '请求过于频繁，请稍后再试');
        if (rate.size > 10000) rate.clear();
      }
      return;
    }
    const principal = auth.authenticate(req.headers.authorization);
    // This fixed data-only role requires the same existing device chat grant.
    auth.authorize(
      principal,
      path === recompositionEndpoint ? '/api/v1/chat/completions' : path,
      req.method,
    );
    const user = principal.user;
    principals.set(req, principal);
    if (req.url.startsWith('/api/admin/') && user.role !== 'admin') fail(403, '需要管理员权限');
  });
  const actor = (req: object) => principals.get(req)!.user;
  const principal = (req: object) => principals.get(req)!;
  const credential = officialCredentials(app, store, options, actor, audit);
  registerPetVoice(app, auth, principal, () => credential('bailian'), options.petVoiceEndpoint);
  const agentModels = new AgentModelSelectionService(store, model);
  agentModels.register(app, actor, audit);
  const decisions = registerDecisionRoutes(app, store, actor, {
    ...options,
    accounting: billing,
    get arkKey() {
      return credential('decision');
    },
  });
  const generations = new GenerationService(store, assets, {
    ...options,
    accounting: billing,
    generationKey: (kind) => credential(kind === 'audio' ? 'ark' : kind),
    get voiceKey() {
      return credential('voice');
    },
    pollMs: options.generationPollMs,
    authorize: (owner, kind) => {
      if (!plugins(owner).some((p) => p.id === kind + '-generation' && p.installed && p.enabled))
        fail(403, '请先启用对应生成插件');
    },
  });
  registerGenerationRoutes(app, generations, actor);
  const admin = new AdminService(store, auth, options.dataDir, model, audit, () => !!credential('ark'));
  const permissions = new PermissionService(
    store,
    (id) => admin.policy(id).available,
    audit,
    options.permissionMode,
  );
  const perception = new PerceptionService(store, {
    ...options,
    accounting: billing,
    get arkKey() {
      return credential('perception');
    },
    authorize: (owner) => {
      if (store.get<StoredUser>('user', owner)?.status !== 'active')
        fail(403, '当前用户不可执行感知任务');
      if (!plugins(owner).some((p) => p.id === 'perception' && p.installed && p.enabled))
        fail(403, '视觉与音频理解插件已停用');
    },
  });
  registerPerceptionRoutes(app, perception, actor);
  app.addHook('preClose', async () => perception.close());
  registerCapabilityModels(app, store, actor, kind =>
    !!credential(kind === 'vision' || kind === 'audio' ? 'perception' : kind), audit);
  app.setErrorHandler((error, _, reply) => {
    const e = error as Error & { statusCode?: number; code?: string };
    reply.code(error instanceof ZodError ? 400 : e.statusCode || 500).send({
      error:
        error instanceof ZodError
          ? error.issues.map((i) => i.message).join('；')
          : e.statusCode
            ? e.message
            : '服务暂时不可用，请重试',
      ...(e.statusCode && e.code ? { code: e.code } : {}),
    });
  });
  const seedPending = new Map<string, Promise<void>>();
  function seedAccount(user: User) {
    if (store.get('seed', user.id, user.id) || store.get('account-seed', user.id, user.id)) return;
    store.db.exec('BEGIN');
    try {
      for (const p of catalog) {
        const id = `${user.id}:${p.id}`;
        if (!store.get('plugin', id, user.id))
          store.put('plugin', user.id, { ...p, id, catalogId: p.id });
      }
      for (const s of defaultSkills)
        store.put('skill', user.id, { ...s, slug: s.slug ?? s.id, id: randomUUID(), updatedAt: now() });
      store.put('account-seed', user.id, { id: user.id });
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
  }
  function seedUpgradeSkills(user: User) {
    const versions = new Map<string, string>([
      ...gameDevelopmentSkills.map((skill) => [skill.id, 'v5'] as const),
      ['reference-game-replication', 'v4'],
      [gameAssetChromaGridSkill.id, 'v6'],
      [gameVisualReviewSkill.id, 'v7'],
    ]);
    for (const version of ['v3', 'v4', 'v5', 'v6', 'v7']) {
      const id = user.id + ':game-workflow-' + version;
      if (store.get('skill-upgrade', id, user.id)) continue;
      store.db.exec('BEGIN IMMEDIATE');
      try {
        if (!store.get('skill-upgrade', id, user.id)) {
          const existing = store.list<Skill>('skill', user.id);
          for (const skill of upgradeSkills) {
            if ((versions.get(skill.id) ?? 'v3') !== version) continue;
            if (
              !existing.some(
                (value) => value.name === skill.name || (skill.slug && value.slug === skill.slug),
              )
            )
              store.put('skill', user.id, { ...skill, slug: skill.slug ?? skill.id, id: randomUUID(), updatedAt: now() });
          }
          store.put('skill-upgrade', user.id, { id });
        }
        store.db.exec('COMMIT');
      } catch (error) {
        store.db.exec('ROLLBACK');
        throw error;
      }
    }
  }
  function seedWorkspaceSearchTools(user: User) {
    const id = user.id + ':workspace-search-v1';
    if (store.get('plugin-upgrade', id, user.id)) return;
    const workspaceId = user.id + ':workspace';
    const workspace = store.get<Plugin & { catalogId?: string }>('plugin', workspaceId, user.id);
    if (!workspace || workspace.catalogId !== 'workspace') return;
    store.db.exec('BEGIN IMMEDIATE');
    try {
      if (!store.get('plugin-upgrade', id, user.id)) {
        const current = store.get<Plugin & { catalogId?: string }>('plugin', workspaceId, user.id)!;
        if (Array.isArray(current.tools) && !current.tools.includes('search_project'))
          store.put('plugin', user.id, { ...current, tools: [...current.tools, 'search_project'] });
        store.put('plugin-upgrade', user.id, { id });
      }
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
  }
  function seedWorkspaceVersionTools(user: User) {
    const id = user.id + ':workspace-game-version-v1';
    if (store.get('plugin-upgrade', id, user.id)) return;
    const workspaceId = user.id + ':workspace';
    const workspace = store.get<Plugin & { catalogId?: string }>('plugin', workspaceId, user.id);
    if (!workspace || workspace.catalogId !== 'workspace') return;
    store.db.exec('BEGIN IMMEDIATE');
    try {
      if (!store.get('plugin-upgrade', id, user.id)) {
        const current = store.get<Plugin & { catalogId?: string }>('plugin', workspaceId, user.id)!;
        if (Array.isArray(current.tools) && !current.tools.includes('read_game_version'))
          store.put('plugin', user.id, {
            ...current,
            tools: [...current.tools, 'read_game_version'],
          });
        store.put('plugin-upgrade', user.id, { id });
      }
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
  }
  function seedWorkspaceModuleTools(user: User) {
    const id = user.id + ':workspace-module-links-v1';
    if (store.get('plugin-upgrade', id, user.id)) return;
    const pluginId = user.id + ':workspace';
    const workspace = store.get<Plugin & { catalogId?: string }>('plugin', pluginId, user.id);
    if (!workspace || workspace.catalogId !== 'workspace') return;
    store.db.exec('BEGIN IMMEDIATE');
    try {
      if (!store.get('plugin-upgrade', id, user.id)) {
        const current = store.get<Plugin & { catalogId?: string }>('plugin', pluginId, user.id)!;
        if (Array.isArray(current.tools) && !current.tools.includes('inspect_module_links'))
          store.put('plugin', user.id, { ...current, tools: [...current.tools, 'inspect_module_links'] });
        store.put('plugin-upgrade', user.id, { id });
      }
      store.db.exec('COMMIT');
    } catch (error) { store.db.exec('ROLLBACK'); throw error; }
  }
  function seedWorkspaceGodotIntegrationTools(user: User) {
    const id = user.id + ':workspace-godot-integration-v1';
    if (store.get('plugin-upgrade', id, user.id)) return;
    const pluginId = user.id + ':workspace';
    const workspace = store.get<Plugin & { catalogId?: string }>('plugin', pluginId, user.id);
    if (!workspace || workspace.catalogId !== 'workspace') return;
    store.db.exec('BEGIN IMMEDIATE');
    try {
      if (!store.get('plugin-upgrade', id, user.id)) {
        const current = store.get<Plugin & { catalogId?: string }>('plugin', pluginId, user.id)!;
        if (Array.isArray(current.tools) && !current.tools.includes('inspect_godot_integration'))
          store.put('plugin', user.id, { ...current,
            tools: [...current.tools, 'inspect_godot_integration'] });
        store.put('plugin-upgrade', user.id, { id });
      }
      store.db.exec('COMMIT');
    } catch (error) { store.db.exec('ROLLBACK'); throw error; }
  }
  function seedSubagentMemoryTools(user: User) {
    const id = user.id + ':collaboration-memory-v1';
    if (store.get('plugin-upgrade', id, user.id)) return;
    const pluginId = user.id + ':collaboration';
    const current = store.get<Plugin & { catalogId?: string }>('plugin', pluginId, user.id);
    if (!current || current.catalogId !== 'collaboration') return;
    store.db.exec('BEGIN IMMEDIATE');
    try {
      if (!store.get('plugin-upgrade', id, user.id)) {
        const plugin = store.get<Plugin & { catalogId?: string }>('plugin', pluginId, user.id)!;
        store.put('plugin', user.id, {
          ...plugin,
          tools: [...new Set([...plugin.tools, 'read_subagent_memory', 'resume_subagent'])],
        });
        store.put('plugin-upgrade', user.id, { id });
      }
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
  }
  function seedSubagentChangesTool(user: User) {
    const id = user.id + ':collaboration-changes-v1';
    if (store.get('plugin-upgrade', id, user.id)) return;
    const pluginId = user.id + ':collaboration';
    const plugin = store.get<Plugin & { catalogId?: string }>('plugin', pluginId, user.id);
    if (!plugin || plugin.catalogId !== 'collaboration') return;
    store.db.exec('BEGIN IMMEDIATE');
    try {
      if (!store.get('plugin-upgrade', id, user.id)) {
        const current = store.get<Plugin & { catalogId?: string }>('plugin', pluginId, user.id)!;
        store.put('plugin', user.id, {
          ...current,
          tools: [...new Set([...current.tools, 'read_subagent_changes'])],
        });
        store.put('plugin-upgrade', user.id, { id });
      }
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
  }
  const roleEvidencePreviousBodies: Record<string, string> = {
    'game-development-orchestration':
      '4521e7f1a64b6b78cdb2c7b97838b118e6a7e328b1daca5839b94c36ec1d29f3',
    'game-art-production': '79ebd315c438221b24f82a4ba0c45b546ebc99d26668dddd9ec2338c67ee0aef',
    'game-architecture': 'bcadb572380b10224fc17e20d40e3181dad433e1a67bbe497960fa48ee79df5a',
    'game-implementation': '6354b70c0c00cdd97fca7b722344325024d8016ecaf65190879eb8c6f57cedb5',
    'game-static-audit': 'd6b82e59bbdd5027b67a0af4871e5561d51534f1ff372abab8ff29ed850f1ff3',
    'game-player-testing': 'abd80a74a28c60177398fae2724b85e8fcaf58b95b45b15b5b779876bfe1ab24',
    'game-artifact-review': '1f425dbc0434f891e54d95ec72e03cb86e2ec7030ffee8a6cbd69b7966685fb1',
  };
  function seedGodotAnimationGuidance(user: User) {
    const id = user.id + ':godot-animation-consumption-v1';
    if (store.get('skill-upgrade', id, user.id)) return;
    const next = upgradeSkills.find(skill => skill.id === 'godot-game-loop')!;
    const before = 'b328b6c07a85e1bfd091663aa1ce7ec50d48b2cf6349d0f076e00b48a115aa46';
    store.db.exec('BEGIN IMMEDIATE');
    try {
      const changed: { id: string; before: string; after: string; revision: number }[] = [];
      for (const current of store.list<Skill>('skill', user.id)) {
        if (current.name !== next.name || current.description !== next.description ||
            (current.slug && current.slug !== (next.slug ?? next.id)) ||
            (current.format ?? 'markdown') !== (next.format ?? 'markdown') ||
            createHash('sha256').update(current.content).digest('hex') !== before) continue;
        const revision = (current.revision || 0) + 1;
        store.put('skill', user.id, { ...current, content: next.content, revision, updatedAt: now() });
        changed.push({ id: current.id, before, after: createHash('sha256').update(next.content).digest('hex'), revision });
      }
      store.put('skill-upgrade', user.id, { id, changed, at: now(), policy: 'exact-stock-body-and-identity-only' });
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
  }
  function seedStockGameSkills(
    user: User,
    migration: string,
    previousBodies: Record<string, string>,
  ) {
    seedStockSkills(user, migration, previousBodies, gameDevelopmentSkills);
  }
  function seedStockSkills(
    user: User,
    migration: string,
    previousBodies: Record<string, string | string[]>,
    stock: readonly Skill[],
    match: 'body' | 'description-and-body' = 'body',
  ) {
    const id = user.id + ':' + migration;
    if (store.get('skill-upgrade', id, user.id)) return;
    const digest = (text: string) => createHash('sha256').update(text).digest('hex');
    const updateDescription = match === 'description-and-body';
    store.db.exec('BEGIN IMMEDIATE');
    try {
      if (!store.get('skill-upgrade', id, user.id)) {
        const changed: { id: string; before: string; after: string; revision: number }[] = [];
        for (const current of store.list<Skill>('skill', user.id)) {
          const renameComputer = stock.includes(computerSkill) &&
            current.slug === computerSkill.slug && current.name === previousComputerSkill.name &&
            current.description === previousComputerSkill.description;
          const next = renameComputer ? computerSkill : stock.find((candidate) => candidate.name === current.name);
          const previous = next && previousBodies[next.id];
          if (
            !next || !previous ||
            (current.format ?? 'markdown') !== (next.format ?? 'markdown') ||
            (current.slug && current.slug !== (next.slug ?? next.id)) ||
            !(Array.isArray(previous) ? previous : [previous]).includes(digest(
              updateDescription ? JSON.stringify([current.description, current.content]) : current.content,
            ))
          )
            continue;
          const revision = (current.revision || 0) + 1;
          store.put('skill', user.id, {
            ...current,
            ...((renameComputer || updateDescription) && { name: next.name, description: next.description }),
            content: next.content,
            revision,
            updatedAt: now(),
          });
          changed.push({
            id: current.id,
            before: digest(current.content),
            after: digest(next.content),
            revision,
          });
        }
        store.put('skill-upgrade', user.id, {
          id,
          changed,
          at: now(),
          policy: updateDescription ? 'exact-stock-description-and-body' : 'exact-stock-body-only',
        });
      }
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
  }
  function seedFrontendDevelopment(user: User) {
    const marker = user.id + ':frontend-development-v1';
    if (store.get('skill-upgrade', marker, user.id)) return;
    store.db.exec('BEGIN IMMEDIATE');
    try {
      const plugin = catalog.find(p => p.id === 'frontend-engine')!;
      const id = user.id + ':frontend-engine';
      if (!store.get('plugin', id, user.id))
        store.put('plugin', user.id, { ...plugin, id, catalogId: plugin.id });
      const existing = store.list<Skill>('skill', user.id);
      for (const skill of frontendDevelopmentSkills)
        if (!existing.some(s => s.slug === skill.slug || s.name === skill.name))
          store.put('skill', user.id, { ...skill, id: randomUUID(), updatedAt: now() });
      store.put('skill-upgrade', user.id, { id: marker });
      store.db.exec('COMMIT');
    } catch (error) { store.db.exec('ROLLBACK'); throw error; }
  }
  async function seed(user: User) {
    // Migrate existing accounts exactly once. Later user edits, pauses and deletions win.
    for (const [version, additions] of [
      ['content-creation-v1', initialContentSkills],
      ['content-video-materials-v1', materialSkills],
    ] as const) {
      const contentMarker = user.id + ':' + version;
      if (store.get('skill-upgrade', contentMarker, user.id)) continue;
      store.db.exec('BEGIN IMMEDIATE');
      try {
        if (store.get('seed', user.id, user.id) || store.get('account-seed', user.id, user.id)) {
          const existing = store.list<Skill>('skill', user.id);
          for (const skill of additions)
            if (!existing.some(s => s.slug === skill.slug || s.name === skill.name))
              store.put('skill', user.id, { ...skill, id: randomUUID(), updatedAt: now() });
        }
        store.put('skill-upgrade', user.id, { id: contentMarker });
        store.db.exec('COMMIT');
      } catch (error) { store.db.exec('ROLLBACK'); throw error; }
    }
    if (!store.get('computer-use-v1', user.id, user.id)) {
      if ((store.get('seed', user.id, user.id) || store.get('account-seed', user.id, user.id)) &&
          !store.list<Skill>('skill', user.id).some(s => s.slug === computerSkill.slug))
        store.put('skill', user.id, { ...computerSkill, id: randomUUID(), updatedAt: now() });
      store.put('computer-use-v1', user.id, { id: user.id });
    }
    seedStockSkills(user, 'computer-handoff-v1', {
      'computer-use': [
        '813bf27e5f45963bb52ce2ee2269e5ae3d919135ea670f10e7927bf48657aca8',
        '5c3a1fe769ad83a4356a630ee3ea3f253fc9c32084d19425ee0989929ce3f7bf',
      ],
    }, [computerSkill]);
    seedStockSkills(user, 'computer-download-v1', {
      'computer-use': 'a1ed05aa02d1eef72d0c554ccc2b305cdfc8dad0767e49cfddfbfdaf9213f529',
    }, [computerSkill]);
    seedStockSkills(user, 'computer-observe-v1', {
      'computer-use': '833b9c8b8ce5849b81bf799669e7e91df52058b23047178975ed2975d5f06a4b',
    }, [computerSkill]);
    seedStockSkills(user, 'computer-browsers-v1', {
      'computer-use': 'c216013ab35da6f5538716a9931751ebe8bef69771963e8c982b1d8a482cc0ea',
    }, [computerSkill]);
    seedStockSkills(user, 'computer-auto-v1', {
      'computer-use': 'c09ef5d0caa97c32a762aecaaeaf455766e6b86807e33e10b0622f32aa6191a3',
    }, [computerSkill]);
    seedStockSkills(user, 'computer-background-v1', {
      'computer-use': 'e924920561ad5e17f64bb16a9767914ef8117d40f282543ade4fbf87a47348f8',
    }, [computerSkill]);
    seedStockSkills(user, 'computer-task-scope-v1', {
      'computer-use': [
        '59f2ed78261aa1c3aedf9cc88643e224236247e7c491ca02c36142f2fca4bafc',
        '8d022501f7b350155c049c86c05c2f8e346b967f50db8222fffd62cb12a3a82d',
      ],
    }, [computerSkill]);
    seedStockSkills(user, 'computer-browser-chapters-v1', {
      'computer-use': previousComputerSkill.bodySha256,
    }, [computerSkill]);
    // Only upgrade untouched originals. A user's description alone is enough
    // to opt their copy out, even when the Markdown still matches stock.
    seedStockSkills(user, 'skill-usage-descriptions-v1', {
      'modern-web-guidance': '50efccb4c7175341b271fb619415e76f184afd36930024c80a73f933ab47cef6',
      'game-art-production': '5abfcf90f6d192ff59cfaddad198f2388c8722f9d44e08baf8f396f53ee0bad7',
      'game-player-testing': 'd104f950514b5fd3a6a640ecdf74ada1a199fb1334ae038aa76a17011c58010b',
    }, [...frontendDevelopmentSkills, ...gameDevelopmentSkills], 'description-and-body');
    if (store.get('seed', user.id, user.id) || store.get('account-seed', user.id, user.id))
      seedFrontendDevelopment(user);
    seedFrontendMediaSkill(store, user.id);
    seedWorkspaceSearchTools(user);
    seedWorkspaceVersionTools(user);
    seedWorkspaceModuleTools(user);
    seedWorkspaceGodotIntegrationTools(user);
    seedSubagentMemoryTools(user);
    seedSubagentChangesTool(user);
    seedSubagentDispositionTool(store, user.id);
    if (store.get('seed', user.id, user.id) || store.get('account-seed', user.id, user.id))
      seedUpgradeSkills(user);
    seedGodotAnimationGuidance(user);
    // The engine guides are Markdown, while the shared lead is an Agent Skill.
    // Compare the full previous description and body in both formats.
    seedStockSkills(user, 'workbench-practice-v1', {
      'game-development-orchestration': 'd521df62f7a9adcd546ce95b521cb2ef0ed15c19db972c38615ddd63b1b18f98',
      'browser-game-loop': 'ba7410b3d7233cbf9627ce27cb7e054b7697ef847c4e519735dbc9bd1a5659bd',
      'threejs-game-loop': '48128be8a3425ee72af3c1e816f2dff93f1bb0b12613f50bba0db56aaeb55b4c',
      'godot-game-loop': [
        '8865ef125024c4739e01c1cff7f89c7b2bb0ebb5e381660ab3da736a5a432ba2',
        // Earlier accounts could have the migration receipt but miss the
        // animation guidance because the seeded Markdown slug was its id.
        '6d3474b5090424abf8512341a87c12efa9260effd77062e04dfe071466fedfdb',
      ],
    }, upgradeSkills, 'description-and-body');
    seedReferenceImageProductionSkill(store, user.id);
    seedStockGameSkills(user, 'game-role-evidence-v1', roleEvidencePreviousBodies);
    seedStockGameSkills(user, 'game-player-testing-v2', {
      'game-player-testing': 'ce6410158bb4beb90caf56cfc9aa93084aba4c5805dc4386a084c635c649b3e5',
    });
    seedStockGameSkills(user, 'game-player-testing-v3', {
      'game-player-testing': 'a7d86d161efa651bb04917cf1b49ffade6ed0cda3ef194e35f6d53dd042c00c8',
    });
    seedStockGameSkills(user, 'game-player-audio-fidelity-v1', {
      'game-player-testing': '3102589b6d5d1295479f77c792d148355c11914c1993e8ad2a004374f3fed0be',
    });
    seedStockGameSkills(user, 'game-player-audio-timeline-v1', {
      'game-player-testing': 'd8425224fd5709e12cbe51ddf4ccbbe99c6f9a70a52f4290e3a2f956894de998',
    });
    seedStockGameSkills(user, 'game-player-continuous-audio-v1', {
      'game-player-testing': '49248e31662b4984dc081845b28a0ed63ff756655d25895c00a7d913f46bc7d2',
    });
    seedStockGameSkills(user, 'game-player-continuous-video-v1', {
      'game-player-testing': 'c5dbd408f908bb1fa271a06c8eb55c725fe049a641e36752fccaf9626db11096',
    });
    seedStockGameSkills(user, 'game-player-direct-image-v1', {
      'game-player-testing': '86f61ac98b540998af68ac541e6cc143818c59833056995a5b575612d8e44ed0',
    });
    seedStockGameSkills(user, 'game-player-native-movie-v1', {
      'game-player-testing': '04b3f14727b3742c5c54146d4bc190e0a70d18a9b1d3edd7f12e0cdfb8793c67',
    });
    seedStockGameSkills(user, 'game-player-browser-audiovisual-v1', {
      'game-player-testing': '1a05cefb2c7a7b454f64af9e0e6f9fe6fa8c9636e20b3cac1282a4bb45284303',
    });
    seedStockGameSkills(user, 'game-player-native-audio-selection-v1', {
      'game-player-testing': '1f8f6765ecc90c9c94c9fab3a574ad3d1892ae65a5a5eb8918cf3cef6242f262',
    });
    seedStockGameSkills(user, 'game-player-native-audiovisual-timeline-v1', {
      'game-player-testing': '73fab0dcf79cb21a3ff8652557beb4f77c4549f84f67ccb080d289afbc9c86a5',
    });
    seedStockGameSkills(user, 'game-player-video-observation-times-v1', {
      'game-player-testing': 'dc0092e3bc28599ec07b009d9bd83f8453f532a714e679255522d1b8032200ef',
    });
    seedStockGameSkills(user, 'game-player-video-motion-review-v1', {
      'game-player-testing': 'eba02c8c5f55fc942f604c24c666d79353b84cf488a6a2a4df483cdaaa549749',
    });
    seedStockGameSkills(user, 'game-role-motion-inbox-v1', {
      'game-development-orchestration': '19303967f4d70ff76aed146682c57c9c8d306d863c8b24dbbce89088caec706d',
      'game-player-testing': '13d5877ca9cefcc421a1e04a03052400c5ba9280273a794fe8fd127d4f0b5344',
      'game-artifact-review': '97a29732d185bcb3a438d8191a5954bfa806694a8c2a763d7ad0b0bcb030c07e',
    });
    seedStockGameSkills(user, 'game-player-paired-audio-times-v1', {
      'game-player-testing': '6b33564ed64d7e42e65091feab7be5ca8120e7e283a2b3024249191b225efa37',
    });
    seedStockGameSkills(user, 'game-player-event-pair-v1', {
      'game-player-testing': '232d1db51d64470019ed3083aff89eeb6114dca75a56b3c6fec93f627d3d3061',
    });
    seedStockGameSkills(user, 'game-player-four-side-v1', {
      'game-player-testing': '7f7c4133f540e4f8f2e72ed7fbcbaf03afeb688b54048a9552f5f0f4af2e1419',
    });
    seedStockGameSkills(user, 'gameplay-reference-coordinate-v1', {
      'gameplay-design': '20bc9f5e081316fc1c5bcc7177870dd1e95027d94a18a00816b169d991afe75e',
    });
    seedStockGameSkills(user, 'game-player-action-pages-v1', {
      'game-player-testing': 'c09d1dae62eda1411eb72fc6b16ec06ea9c743e5304608759f02de28c904fd0e',
    });
    seedStockGameSkills(user, 'game-player-original-state-v1', {
      'game-player-testing': '7b11b6f1e11fbf450e315a2151e4e316de4db405805bb3d8e4850ee54ea186d4',
    });
    seedStockGameSkills(user, 'game-player-execution-boundary-v1', {
      'game-player-testing': '9868c5e997992a3a1fcc7992eada7d78c19c6dfa1378b1ec9160b7879ce73e58',
    });
    seedStockGameSkills(user, 'game-implementation-placement-v1', {
      'game-implementation': 'f30165ea0444c0f9f9b5860bc51c34cbe4355ce680587de948aed1ac7538017d',
    });
    seedGameArtProductionSkill(store, user.id);
    seedStockGameSkills(user, 'game-visual-production-v1', {
      'game-development-orchestration':
        '1e03c5af7eaedbab8bd7f4a586541321f57b9306b45d85d991002c7b1c9d86bf',
      'game-art-production': '8723a0095dd353b86c7a70d30e4f25c5fa39515ab6974a469325cad181cd569c',
    });
    seedStockGameSkills(user, 'game-execution-cycle-v1', {
      'game-development-orchestration': '4a4c4eb2e72bd0f5b93677d92dc491d87aa36a2132e1a0ad237cb4bbe6909125',
      'game-implementation': 'e9d50783a7cbf42c4ad95e99bcdafe9843b0a043444f19320627bbc77d3b6ff4',
      'game-art-production': '541d67c21c02f99da258a780237abb3593933b0d6a0a8916dd15dde5d2b281bb',
    });
    seedStockGameSkills(user, 'game-asset-coverage-v1', {
      'game-development-orchestration': '8a70cbe7d2d0dd2369aed707399033ddf1008b2a7fb60fcd5adc57196dc56bf4',
    });
    seedStockGameSkills(user, 'game-remaining-plan-routing-v1', {
      'game-development-orchestration': '9917bc600fae4c1d22e146b34fff9be3f4b525e28fc49c9d2990ef34db838cda',
    });
    seedStockGameSkills(user, 'game-motion-phase-calibration-v1', {
      'game-development-orchestration': '8554825878b4e6a8d0ae5de6d3444ab7399160ca7dddb4432bbb5626c07a65d0',
    });
    seedStockGameSkills(user, 'game-module-links-v1', {
      'game-architecture': '7e857b3abd844fdc6dc40759131e24181e4438ddea286dc0d5eb0705cbbc3085',
      'game-implementation': 'e692e4bff03edcec3410e06c420518e6d21b877777170844b3de9dd6c10bbfef',
      'game-static-audit': '57ed84bf78bdab393ef00494a60342261eb261147ddf5b5604e8b5259b47eba4',
    });
    seedStockGameSkills(user, 'game-godot-independent-script-check-v1', {
      'game-implementation': '77af3beae00e0d2a34848e6161e16d8c3fddc79c23b6b7e8c91e2af67ddd2a84',
    });
    seedStockGameSkills(user, 'game-godot-signal-probe-v1', {
      'game-architecture': 'df9773eebd7916f9502885abdc9cdd25737ce8dab6562f53755476a822077680',
      'game-implementation': '671be03c463e5e47b592e45c37c186deb8ff6138f7d207fb2241ea2624e5d0e6',
      'game-static-audit': '29b09235371c166dc4e872e60d3a8e546b500483c8bc564ca44cde285a907e42',
    });
    seedStockGameSkills(user, 'game-godot-produced-signal-probe-v1', {
      'game-architecture': '8903fb49acb2e8a6449fa32a7716624fb20f96f56d24e89485eba4a325f1521b',
      'game-implementation': '0dbc5f615a9c6f3c41b8e72dfcf2749a8ff5c69d2758e2272f0bc7caf9c92b8c',
      'game-static-audit': 'fd3001caea72ba8a791a7d7ae7f67acdf18c83046bec16989745a897c42c7d95',
    });
    seedStockGameSkills(user, 'game-godot-state-probe-v1', {
      'game-architecture': '1542a2f82226a65e3bcfce4d65a698df32c9ecacb4b838228c08125d7ded367e',
      'game-implementation': '28cc98698b6a9d151841768c625688ebb6b68bd15aebf13f05300ffec3085865',
      'game-static-audit': '9a3dc523aae77226de75bade8c308534543d8b870a8bc851afdc8099fe6eda0f',
    });
    seedStockGameSkills(user, 'game-godot-state-guidance-v2', {
      'game-architecture': '788b03be7f1c81345501e20235812c0f2d1acd500b750ffe9468a6f0fd917308',
      'game-implementation': '482f72fb06e68a5e3eb7cf484df4634878e482c1b666ec83b2c4dc78cad2e133',
      'game-static-audit': 'c6c572280135ece8fb3a7d9aad872ed27d57b614c781852b95edfb963865c9c0',
    });
    seedStockGameSkills(user, 'game-json-source-selection-v1', {
      'game-implementation': 'd6202408136b4a4d9e54d10f32ac8b113b0571039c82dd1713304b47c43476ba',
    });
    seedStockGameSkills(user, 'game-canvas-blob-provenance-v1', {
      'game-architecture': '926740a6f3057d77fd2983858a61d2733c39079d7d4a598f8f5da88e88283e68',
    });
    seedReferenceFrameSkills(store, user.id);
    if (store.get('seed', user.id, user.id)) return;
    if (seedPending.has(user.id)) return seedPending.get(user.id);
    const work = (async () => {
      seedAccount(user);
      seedFrontendDevelopment(user);
      seedWorkspaceSearchTools(user);
      seedWorkspaceVersionTools(user);
      seedWorkspaceModuleTools(user);
      seedWorkspaceGodotIntegrationTools(user);
      seedSubagentMemoryTools(user);
      seedSubagentChangesTool(user);
      seedSubagentDispositionTool(store, user.id);
      // Automatic example objects belong to explicit demo mode. Production
      // login and first workspace access do not depend on cloud writes.
      if (options.demo) {
        const content = Buffer.from(sampleDesign);
        await assets.upload(user.id, '森林入口 · 关卡设计.md', 'text/markdown', content);
      }
      store.put('seed', user.id, { id: user.id });
    })();
    seedPending.set(user.id, work);
    try {
      await work;
    } finally {
      seedPending.delete(user.id);
    }
  }
  function plugins(userId: string): Plugin[] {
    return permissions.plugins(userId);
  }
  app.get('/api/health', async () => ({
    ok: true,
    service: 'LightMao API',
    protocolVersion: 1,
    demoAllowed: !!options.demo,
    features: {
      ...(passwordDeveloper && { passwordDeveloper: true }),
      publications: true,
      officialMusic: true,
      accountBootstrap: true,
      systemOne: true,
      generations: true,
      generationHistory: true,
      referenceLayerHistory: true,
      assetPromptReview: true,
      assetPromptReviewPolicyVersion: assetPromptReviewVersion,
      capabilityModels: true,
      permissionDefaults: true,
      perception: true,
    },
  }));
  const desktopBinding = (req: FastifyRequest) => {
    const header = req.headers['x-lightmao-login-key'];
    if (header === undefined) return;
    const [deviceId, publicKey] = z.tuple([z.uuid(), z.string().regex(/^[A-Za-z0-9_-]{43}$/)])
      .parse(z.string().max(80).parse(header).split('.'));
    return { deviceId, publicKey };
  };
  const loginResponse = (
    user: User,
    req: import('fastify').FastifyRequest,
    reply: import('fastify').FastifyReply,
    desktop?: ReturnType<typeof desktopBinding>,
  ) => {
    const response = auth.login(
      user,
      req.headers['user-agent']?.slice(0, 120) || 'LightMao client',
      desktop,
    );
    if (response.desktopSession)
      reply.header('x-lightmao-login-session', response.desktopSession);
    reply
      .header('Cache-Control', 'no-store')
      .header(
        'Set-Cookie',
        refreshCookie(response.refreshToken, response.cookieMaxAge, !!options.secureCookies),
      );
    return { token: response.token, expiresAt: response.expiresAt, user: response.user };
  };
  app.addHook('onRequest', async (req) => {
    if (!req.url.startsWith('/api/auth/')) return;
    const origin = req.headers.origin;
    const allowed = options.allowedOrigins || ['http://127.0.0.1:4317', 'http://localhost:4317', 'http://127.0.0.1:4320'];
    if (origin && origin !== `${req.protocol}://${req.headers.host}` && !allowed.includes(origin))
      fail(403, '不受信任的登录来源');
  });
  const loginFixture = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!options.demo) fail(403, '演示入口未启用');
    let user = store.list<StoredUser>('user').find((u) => u.email === 'demo@lightmao.local');
    if (!user)
      user = await auth.createUser(
        '开发者',
        'demo@lightmao.local',
        randomBytes(32).toString('hex'),
        'admin',
      );
    if (user.status !== 'active') fail(403, '账号已停用');
    billing.grantTestCredit(user.id, 'demo');
    await seed(user);
    return loginResponse(user, req, reply);
  };
  app.post('/api/auth/demo', loginFixture);
  app.post('/api/auth/register', async (req, reply) => {
    const desktop = desktopBinding(req);
    const input = z
      .object({
        name: z.string().trim().min(1).max(60),
        email: z.email().max(200),
        password: z.string().min(12).max(200),
      })
      .parse(req.body);
    if (input.email.toLowerCase() === 'demo@lightmao.local') fail(400, '此邮箱为系统保留地址');
    const user = await auth.createUser(
      input.name,
      input.email.toLowerCase(),
      input.password,
      'member',
    );
    seedAccount(user);
    audit(user.id, 'user.register', '创建账号');
    return loginResponse(user, req, reply, desktop);
  });
  app.post('/api/auth/login', async (req, reply) => {
    const desktop = desktopBinding(req);
    const { email, password } = z
      .object({ email: z.email(), password: z.string().min(1).max(200) })
      .parse(req.body);
    const user = await auth.verifyPassword(email, password);
    seedAccount(user);
    audit(user.id, 'user.login', '登录');
    return loginResponse(user, req, reply, desktop);
  });
  app.post('/api/auth/desktop/challenge', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id } = z.object({ id: z.uuid() }).strict().parse(req.body);
    return auth.desktopChallenge(id);
  });
  app.post('/api/auth/desktop/refresh', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id, signature } = z.object({
      id: z.uuid(),
      signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
    }).strict().parse(req.body);
    return auth.desktopRefresh(id, signature);
  });
  app.post('/api/auth/refresh', async (req, reply) => {
    z.object({}).strict().parse(req.body);
    const cookie = readRefreshCookie(req.headers.cookie);
    // Provision the test account only for direct, local development sessions.
    // Proxied deployments and supplied refresh tokens always use normal validation.
    if (options.demo && !options.trustProxy && req.ip === '127.0.0.1' && !cookie)
      return loginFixture(req, reply);
    const response = auth.refresh(cookie);
    reply.header('Cache-Control', 'no-store');
    if (response.refreshToken)
      reply.header(
        'Set-Cookie',
        refreshCookie(response.refreshToken, response.cookieMaxAge, !!options.secureCookies),
      );
    return { token: response.token, expiresAt: response.expiresAt, user: response.user };
  });
  app.post('/api/auth/upgrade', async (req, reply) => {
    const current = principal(req);
    if (
      current.token.kind ||
      current.token.sessionId ||
      store.get('auth-upgrade', current.token.id)
    )
      return reply.code(409).send({ error: '此登录无需升级', code: 'ALREADY_UPGRADED' });
    const response = loginResponse(current.user, req, reply);
    store.put('auth-upgrade', 'system', { id: current.token.id, at: now() });
    return response;
  });
  app.get('/api/me', async (req) => actor(req));
  app.get('/api/account/local-session', async (req) => actor(req));
  app.post('/api/logout', async (req, reply) => {
    auth.logout(principal(req));
    reply.header('Set-Cookie', refreshCookie('', 0, !!options.secureCookies));
    audit(actor(req).id, 'user.logout', '退出当前登录；设备授权独立管理');
    return { ok: true };
  });
  app.post('/api/auth/device', async (req, reply) => {
    const input = z
      .object({ deviceId: z.uuid(), label: z.string().trim().min(1).max(80) })
      .parse(req.body);
    const result = auth.device(principal(req), input.deviceId, input.label);
    reply.header('Cache-Control', 'no-store');
    audit(actor(req).id, 'device.authorize', input.label);
    return result;
  });
  app.get('/api/account/sessions', async (req) =>
    auth.sessions(actor(req).id, principal(req).token.sessionId),
  );
  app.get('/api/account/space', async (req): Promise<PersonalSpace> => {
    const user = actor(req);
    return { user, storage: assets.info(user.id) };
  });
  app.get('/api/account/usage', async (req) => accountUsage(store, actor(req).id));
  registerBillingRoutes(app, billing, actor);
  app.delete<{ Params: { id: string } }>('/api/account/sessions/:id', async (req) => {
    auth.revokeSession(actor(req).id, req.params.id);
    return { ok: true };
  });
  app.get('/api/account/devices', async (req) => auth.devices(actor(req).id));
  app.delete<{ Params: { id: string } }>('/api/account/devices/:id', async (req) => {
    auth.revokeDevice(actor(req).id, req.params.id);
    audit(actor(req).id, 'device.revoke', req.params.id);
    return { ok: true };
  });
  app.patch('/api/account/profile', async (req) => {
    const { name } = z.object({ name: z.string().trim().min(1).max(60) }).parse(req.body);
    const user = store.get<StoredUser>('user', actor(req).id)!;
    store.put('user', 'system', { ...user, name });
    return safeUser({ ...user, name });
  });
  app.post('/api/account/password', async (req, reply) => {
    const desktop = desktopBinding(req);
    const input = z
      .object({
        currentPassword: z.string().min(1).max(200),
        password: z.string().min(12).max(200),
      })
      .parse(req.body);
    const user = await auth.changePassword(actor(req).id, input.currentPassword, input.password);
    audit(user.id, 'user.password', '密码已修改；旧登录及设备授权已撤销');
    return loginResponse(user, req, reply, desktop);
  });
  app.get('/api/account/bootstrap', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return {
      runtimeVersion: runtimeIdentity.version,
      user: actor(req),
      plugins: [],
      skills: [],
      assets: [],
      folders: [],
      storage: assets.info(actor(req).id),
      model: agentModels.read(actor(req).id).roles.main,
      agentModelRouting: agentModels.read(actor(req).id),
      contextRecompositionRole: contextRecompositionRole(),
      arkConfigured: !!credential('ark'),
      demoAllowed: !!options.demo,
      permissions: permissions.info(actor(req).id),
      features: {
        systemOne: true,
        generations: true,
        contentGeneration: generations.contentAvailability(),
        generationConfigured: { image: !!credential('image'), video: !!credential('video') },
        generationHistory: true,
        referenceLayerHistory: true,
        audioGeneration: !!credential('voice'),
        imageMultipleReferences: generations.supportsMultipleImageReferences(),
        videoLastFrame: true,
        videoAlphaAnchors: true,
        videoAlphaAnchorPadding: true,
        assetPromptReview: true,
        assetPromptReviewPolicyVersion: assetPromptReviewVersion,
        publications: true,
        officialMusic: true,
        capabilityModels: true,
        permissionDefaults: true,
        perception: true,
        agentModelRouting: true,
      },
    };
  });
  app.get('/api/bootstrap', async (req) => {
    const user = actor(req);
    await seed(user);
    const routing = agentModels.forRequest(user.id, req.headers['x-lightmao-task-model']);
    return {
      runtimeVersion: runtimeIdentity.version,
      user,
      plugins: plugins(user.id),
      skills: store.list<Skill>('skill', user.id).map((s) => skillSummary(s)),
      assets: assets.list(user.id),
      folders: assets.folders(user.id),
      storage: assets.info(user.id),
      model: routing.roles.main,
      agentModelRouting: routing,
      contextRecompositionRole: contextRecompositionRole(),
      arkConfigured: !!credential('ark'),
      demoAllowed: !!options.demo,
      permissions: permissions.info(user.id),
      features: {
        publications: true,
        officialMusic: true,
        systemOne: true,
        generations: true,
        contentGeneration: generations.contentAvailability(),
        generationConfigured: { image: !!credential('image'), video: !!credential('video') },
        generationHistory: true,
        referenceLayerHistory: true,
        audioGeneration: !!credential('voice'),
        imageMultipleReferences: generations.supportsMultipleImageReferences(),
        videoLastFrame: true,
        videoAlphaAnchors: true,
        videoAlphaAnchorPadding: true,
        assetPromptReview: true,
        assetPromptReviewPolicyVersion: assetPromptReviewVersion,
        capabilityModels: true,
        permissionDefaults: true,
        perception: true,
        agentModelRouting: true,
      },
    };
  });
  app.get('/api/permissions', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return permissions.info(actor(req).id);
  });
  app.patch('/api/permissions', async (req, reply) => {
    const change = z
      .object({ mode: z.enum(['full', 'custom']), revision: z.number().int().min(0) })
      .strict()
      .parse(req.body);
    reply.header('Cache-Control', 'no-store');
    return permissions.setMode(actor(req).id, change.mode, change.revision);
  });
  app.patch<{ Params: { id: string } }>('/api/plugins/:id', async (req) => {
    const patch = z
      .object({ installed: z.boolean().optional(), enabled: z.boolean().optional() })
      .strict()
      .parse(req.body);
    return permissions.patchPlugin(actor(req).id, req.params.id, patch);
  });
  app.get('/api/skill-market', async () => skillMarket);
  app.get<{ Params: { id: string; version: string } }>(
    '/api/skill-market/:id/:version',
    async (req) =>
      officialPackage(req.params.id, req.params.version, message => req.log.warn(message)) ||
      fail(404, '该技能版本已不在市场，请刷新目录'),
  );
  app.post('/api/skills', async (req) => {
    const s = {
      ...skillSchema.strict().parse(req.body),
      id: randomUUID(),
      updatedAt: now(),
      revision: 1,
    };
    store.put('skill', actor(req).id, s);
    audit(actor(req).id, 'skill.create', s.name);
    return s;
  });
  app.get<{ Params: { id: string } }>('/api/skills/:id', async (req) => {
    const s = store.get<Skill>('skill', req.params.id, actor(req).id) || fail(404, '技能不存在');
    return { ...s, ...skillSummary(s), content: s.content };
  });
  app.patch<{ Params: { id: string } }>('/api/skills/:id', async (req) => {
    const s = store.get<Skill>('skill', req.params.id, actor(req).id);
    if (!s) return fail(404, '技能不存在');
    const { revision, ...change } = skillPatchSchema.parse(req.body);
    if (change.scope && fixedWorkbenchSkill(s)) fail(400, '内置工作台技能的适用范围固定');
    if (revision !== undefined && revision !== (s.revision || 0))
      fail(409, '技能已被修改，请重新打开编辑');
    const next = { ...s, ...change, revision: (s.revision || 0) + 1, updatedAt: now() };
    store.put('skill', actor(req).id, next);
    audit(actor(req).id, 'skill.update', s.name);
    return next;
  });
  app.delete<{ Params: { id: string } }>('/api/skills/:id', async (req) => {
    store.remove('skill', req.params.id, actor(req).id);
    return { ok: true };
  });
  registerAssetRoutes(app, assets, actor, audit);
  registerAdminRoutes(app, admin, actor);
  registerPublications(app, store, actor, audit);
  registerMusic(app, store, assets, actor, audit);
  async function chatCompletions(req: FastifyRequest, reply: FastifyReply, role = false) {
    if (closing) return fail(503, '模型服务正在退出，请稍后明确重试');
    const user = actor(req);
    const main = model();
    if (!main.enabled) return fail(403, '管理员已停用模型');
    const requestedRole =
      req.headers['x-lightmao-agent-role'] === undefined
        ? 'main'
        : z.enum(agentModelRoles).parse(req.headers['x-lightmao-agent-role']);
    if (role && req.headers['x-lightmao-agent-role'] !== undefined)
      return fail(400, '记忆重编排不能选择执行角色');
    const selection = agentModels.forRequest(user.id, req.headers['x-lightmao-task-model']);
    const cfg = role ? contextRecompositionRole(main) : selection.roles[requestedRole];
    if (!cfg.enabled) return fail(403, '视觉模型角色已停用');
    // A running client must prepare history and reasoning for the exact model
    // which will receive this request. Reject a switch race before dispatch or
    // accounting; an old SDK identity must never silently label a new response.
    const expectedModel = req.headers['x-lightmao-expected-model'];
    const expectedRevision = req.headers['x-lightmao-expected-model-revision'];
    if (
      (expectedModel !== undefined && expectedModel !== encodeURIComponent(cfg.modelId)) ||
      (expectedRevision !== undefined && expectedRevision !== String(cfg.revision || 0)) ||
      (!role &&
        req.headers['x-lightmao-expected-selection-revision'] !== undefined &&
        req.headers['x-lightmao-expected-selection-revision'] !== String(selection.revision))
    )
      return reply.code(409).send({
        error: '模型配置已切换，请刷新模型身份和上下文后再发起新的请求。',
        code: 'MODEL_CONFIGURATION_CHANGED',
        submission: 'not_started',
      });
    const arkKey = credential('ark');
    if (!arkKey) return fail(503, '方舟尚未配置，请在后端设置 ARK_API_KEY');
    const oneOutputLimit = (value: { max_tokens?: number; max_completion_tokens?: number }) =>
      value.max_tokens === undefined || value.max_completion_tokens === undefined;
    const outputMessage = 'max_tokens 与 max_completion_tokens 不能同时设置';
    const input = role
      ? recompositionRequestSchema.refine(oneOutputLimit, outputMessage).parse(req.body)
      : chatRequestSchema.strip().refine(oneOutputLimit, outputMessage).parse(req.body);
    if (!role && selection.roles[requestedRole].imageInput === 'off' && input.messages.some(m =>
      Array.isArray(m.content) && m.content.some(p => p?.type === 'image_url' || p?.type === 'input_image')))
      return fail(409, '此模型已关闭原生图片输入，请刷新模型设置。');
    if (role)
      checkRecompositionMessages(recompositionRequestSchema.parse(input).messages, cfg.contextWindowTokens);
    let upstreamBody: Record<string, unknown> = {
      ...Object.fromEntries(
        Object.entries(input).filter(([key]) => key !== 'max_completion_tokens'),
      ),
      model: cfg.modelId,
      max_tokens: Math.min(
        input.max_tokens ||
          input.max_completion_tokens ||
          cfg.maxOutputTokens ||
          modelDefaults(cfg.modelId).maxOutputTokens,
        workingOutputTokenBudget(
          workingContextWindow(cfg.modelId, cfg.contextWindowTokens),
          cfg.maxOutputTokens ?? modelDefaults(cfg.modelId).maxOutputTokens,
          cfg.modelId,
        ),
      ),
      thinking: {
        type:
          (cfg.modelId.startsWith('deepseek-') || cfg.modelId === COZE_TURBO_261215 ||
            (cfg.modelId === DEFAULT_VISION_MODEL && input.reasoning_effort !== undefined)) &&
          input.reasoning_effort !== 'none'
            ? 'enabled'
            : 'disabled',
      },
    };
    upstreamBody = modelProtocolPayload(cfg.modelId, upstreamBody, {
      // LightMao's host output policy bounds reasoning plus answer. Preserve
      // that meaning for models that use max_completion_tokens.
      combinedOutputTokens: Number(upstreamBody.max_tokens),
    });
    if (role)
      upstreamBody = finalModelRequestPayload(upstreamBody, {
        id: 'doubao',
        api: 'openai-completions',
        provider: 'lightmao:' + cfg.modelId,
        contextWindow: cfg.contextWindowTokens!,
        maxTokens: cfg.maxOutputTokens!,
      });
    if (input.stream)
      upstreamBody.stream_options = {
        ...(typeof upstreamBody.stream_options === 'object' && upstreamBody.stream_options),
        include_usage: true,
      };
    const count = modelActive.get(user.id) || 0;
    if (count >= 3)
      return reply.code(429).send({
        error: '模型席位繁忙，等待空闲席位',
        code: 'MODEL_CAPACITY_WAIT',
        submission: 'not_started',
        retryAfterMs: 1000,
      });
    const recent = store
      .list<Usage>('usage')
      .filter(
        (u) =>
          u.userId === user.id &&
          (u.capability || 'chat') === 'chat' &&
          Date.now() - Date.parse(u.at) < 60000,
      );
    if (recent.length >= 30)
      return reply.code(429).send({
        error: '等待本账号下一模型请求时隙',
        code: 'MODEL_RATE_WAIT',
        submission: 'not_started',
        retryAfterMs: Math.min(
          60000,
          Math.max(50, 60050 - (Date.now() - Math.min(...recent.map((u) => Date.parse(u.at))))),
        ),
      });
    const priceRevision = billing.begin(user.id, cfg.modelId);
    const started = Date.now();
    const id = randomUUID();
    const abort = new AbortController();
    let timedOut = false;
    // Headers/non-stream responses retain a deadline. Streaming generation
    // may legitimately exceed it while producing output; bound each upstream
    // read instead, excluding time spent yielding to a slow downstream reader.
    let timer: ReturnType<typeof setTimeout>;
    const armDeadline = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        abort.abort();
      }, options.modelTimeoutMs ?? 180000);
      timer.unref();
    };
    armDeadline();
    reply.raw.on('close', () => {
      if (!reply.raw.writableEnded) abort.abort();
    });
    const usage: Usage = {
      priceRevision,
      capability: 'chat',
      ...(/^[-\w]{1,128}$/.test(String(req.headers['x-lightmao-trace-id'] || ''))
        ? { traceId: String(req.headers['x-lightmao-trace-id']) }
        : {}),
      ...(/^[-\w]{1,128}$/.test(String(req.headers['x-lightmao-span-id'] || ''))
        ? { spanId: String(req.headers['x-lightmao-span-id']) }
        : {}),
      id,
      userId: user.id,
      model: cfg.modelId,
      status: 'running',
      ...(!role &&
        input.reasoning_effort !== undefined && { reasoningEffort: input.reasoning_effort }),
      ...(!role &&
      (selection.mode !== 'configured' || req.headers['x-lightmao-agent-role'] !== undefined)
        ? { agentModelRole: requestedRole, modelSelectionRevision: selection.revision }
        : {}),
      durationMs: 0,
      at: now(),
    };
    store.put('usage', 'system', usage);
    modelActive.set(user.id, count + 1);
    modelControllers.add(abort);
    let settleModel!: () => void;
    const settledModel = new Promise<void>((resolve) => {
      settleModel = resolve;
    });
    modelSettlements.add(settledModel);
    reply.header('X-Request-ID', id);
    // A host calibration must bind the configuration actually used by this
    // authenticated request. Header-safe encoding also supports custom IDs.
    reply.header('X-Lightmao-Model-ID', encodeURIComponent(cfg.modelId));
    reply.header('X-Lightmao-Model-Revision', String(cfg.revision || 0));
    if (role) reply.header('X-Lightmao-Model-Role', 'context-recomposition');
    else if (
      selection.mode !== 'configured' ||
      req.headers['x-lightmao-agent-role'] !== undefined
    ) {
      reply.header('X-Lightmao-Model-Role', 'agent:' + requestedRole);
      reply.header('X-Lightmao-Selection-Revision', String(selection.revision));
    }
    const failed = (reason: Usage['failureReason'], error?: unknown) => {
      if (closing) {
        usage.status = 'interrupted';
        delete usage.failureReason;
        return;
      }
      const code = transportCode(error);
      if (code) usage.transportCode = code;
      usage.status = timedOut ? 'failed' : abort.signal.aborted ? 'cancelled' : 'failed';
      usage.failureReason = timedOut
        ? 'timeout'
        : abort.signal.aborted
          ? 'client_cancelled'
          : reason;
    };
    let finalized = false;
    const finalize = () => {
      if (finalized) return;
      finalized = true;
      clearTimeout(timer);
      modelControllers.delete(abort);
      modelActive.set(user.id, Math.max(0, (modelActive.get(user.id) || 1) - 1));
      usage.durationMs = Date.now() - started;
      try {
        billing.recordUsage(usage);
      } finally {
        modelSettlements.delete(settledModel);
        settleModel();
      }
    };
    try {
      const upstreamText = JSON.stringify(upstreamBody);
      const response = await fetch(
        `${(options.arkBase || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, '')}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${arkKey}`,
          },
          body: upstreamText,
          signal: abort.signal,
        },
      );
      usage.upstreamStatus = response.status;
      if (!response.ok || !response.body) {
        let payload: unknown,
          omitted = false;
        try {
          payload = await boundedJson(response, 16 * 1024);
        } catch (error) {
          // A diagnostic must not turn a real timeout or disconnect into a
          // completed rejection. Other unreadable/oversized bodies stay private.
          if (abort.signal.aborted) throw error;
          omitted = true;
        }
        const diagnostic = providerFailureSummary(
          response.status,
          payload,
          response.headers,
          [arkKey, String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')],
          omitted,
        );
        let providerOutputLimit;
        if (!omitted && !role && response.status === 400)
          try {
            const hostScope = outputLimitScopeSchema.parse(
              JSON.parse(decodeURIComponent(String(req.headers[OUTPUT_LIMIT_CONTEXT_HEADER]))),
            );
            const sourceRunId = String(req.headers['x-lightmao-trace-id'] || '');
            const token = /^Bearer ([^\s]+)$/i.exec(String(req.headers.authorization || ''))?.[1];
            if (hostScope.ownerId === user.id && hostScope.sourceRunId === sourceRunId && token)
              providerOutputLimit = createProviderOutputLimitHint({
                payload,
                status: response.status,
                headers: response.headers,
                scope: { ...hostScope, spanId: String(req.headers['x-lightmao-span-id'] || '') },
                modelId: cfg.modelId,
                modelRevision: cfg.revision || 0,
                gatewayRequestId: id,
                gatewayBodySha256: outputLimitHash(JSON.stringify(req.body)),
                upstreamBody,
                upstreamBodySha256: outputLimitHash(upstreamText),
                token,
              });
          } catch {
            // Legacy/foreign clients receive the original safe error, never a hint.
          }
        usage.status = `upstream_${response.status}`;
        usage.failureReason = 'upstream_error';
        return reply.code(response.status >= 400 ? response.status : 502).send({
          error: `方舟接口拒绝请求：${diagnostic}`,
          requestId: id,
          ...(providerOutputLimit ? { providerOutputLimit } : {}),
        });
      }
      if (input.stream) {
        reply.type('text/event-stream').header('Cache-Control', 'no-cache');
        // Parse usage without buffering the response; only numeric accounting is retained.
        const reader = response.body.getReader();
        const receipt = new ChatStreamUsage();
        async function* chunks() {
          try {
            while (true) {
              armDeadline();
              const chunk = await reader.read();
              clearTimeout(timer);
              if (chunk.done) break;
              receipt.push(chunk.value);
              yield chunk.value;
              if (receipt.done) break;
            }
            if (!receipt.done && !abort.signal.aborted)
              throw new Error('Upstream stream ended before completion');
            if (receipt.done) usage.status = 'completed';
            else failed('stream_incomplete');
          } catch (error) {
            // DONE is authoritative for model accounting, even if the SDK
            // closes its HTTP reader before the upstream socket reaches EOF.
            if (receipt.done) usage.status = 'completed';
            else failed('stream_incomplete', error);
            if (!receipt.done) throw error;
          } finally {
            if (usage.status === 'running')
              if (receipt.done) usage.status = 'completed';
              else failed('stream_incomplete');
            Object.assign(usage, receipt.counts);
            finalize();
            abort.abort();
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          }
        }
        return reply.send(Readable.from(chunks()));
      }
      const result = (await response.json()) as { usage?: unknown };
      Object.assign(usage, chatUsage(result.usage));
      usage.status = 'completed';
      return reply.send(result);
    } catch (error) {
      failed('network_error', error);
      return reply
        .code(502)
        .send({ error: '模型请求未完成，请检查服务端网络与配置', requestId: id });
    } finally {
      if (usage.status !== 'running') {
        finalize();
      }
    }
  }
  app.post('/api/v1/chat/completions', (req, reply) => chatCompletions(req, reply));
  app.post(recompositionEndpoint, (req, reply) => chatCompletions(req, reply, true));
  const webRoot = options.webRoot || resolve('dist/admin');
  if (options.serveWeb && existsSync(join(webRoot, 'index.html'))) {
    await app.register(staticFiles, { root: webRoot });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith('/api/')
        ? reply.code(404).send({ error: '接口不存在' })
        : reply.sendFile('index.html'),
    );
  }
  app.addHook('onClose', async () => {
    clearInterval(authMaintenance);
    clearInterval(storageTimer);
    store.close();
  });
  return { app, store, assets, auth, decisions, generations, perception };
}
