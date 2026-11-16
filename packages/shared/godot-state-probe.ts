import { z } from 'zod';
import { Type } from 'typebox';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const method = z.string().regex(/^[a-z_][a-z0-9_]{0,79}$/iu);
const resource = z.string().min(1).max(400).refine(path =>
  path.endsWith('.gd') && !/[\\:\u0000-\u001f\u007f?#]/u.test(path) &&
  path.split('/').every(p => p && p !== '..' && !p.startsWith('.') &&
    !/^(?:password|secrets?)(?:\..*)?$/iu.test(p) &&
    !['node_modules', 'credentials', 'id_rsa', 'id_ed25519', 'lightmao_artifacts'].includes(p.toLowerCase())),
  '状态探针模块必须是工程内相对 .gd 路径');
const pointer = z.string().max(300).regex(/^(?:\/(?:[^~\/]|~[01])*){0,8}$/u);
const assertion = z.union([
  z.object({ path: pointer, equals: z.json() }).strict(),
  z.object({ path: pointer, equalsResult: pointer }).strict(),
]);

export const godotStateProbeSchema = z.object({
  sourceSha256: sha, producer: resource, consumer: resource,
  setup: z.array(z.object({
    target: z.enum(['producer', 'consumer']), method, args: z.array(z.json()).max(8),
  }).strict()).max(8).default([]),
  steps: z.array(z.object({
    method, args: z.array(z.json()).max(8), consumeMethod: method.optional(),
  }).strict()).min(1).max(8),
  attachNodes: z.boolean().default(false),
  settleFrames: z.number().int().min(0).max(120).default(0),
  observeMethod: method,
  assertions: z.array(assertion).min(1).max(32),
}).strict().superRefine((value, ctx) => {
  if (!value.steps.some(s => s.consumeMethod))
    ctx.addIssue({ code: 'custom', message: '状态探针至少需要一次真实返回值消费' });
  let entries = 0;
  const bounded = (v: unknown, depth = 0): boolean => {
    if (++entries > 2048 || depth > 8) return false;
    if (typeof v === 'string') return v.length <= 4000;
    if (typeof v === 'number') return Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER;
    if (Array.isArray(v)) return v.length <= 128 && v.every(x => bounded(x, depth + 1));
    if (v && typeof v === 'object') return Object.entries(v).length <= 128 &&
      Object.entries(v).every(([k, x]) => k.length <= 300 && bounded(x, depth + 1));
    return true;
  };
  if (Buffer.byteLength(JSON.stringify(value)) > 16000 ||
    !bounded([value.steps.map(s => s.args), value.setup.map(s => s.args),
      value.assertions.map(a => 'equals' in a ? a.equals : a.equalsResult)]))
    ctx.addIssue({ code: 'custom', message: '状态探针JSON超过16KB、8层或2048值范围' });
});
export type GodotStateProbe = z.infer<typeof godotStateProbeSchema>;

export const godotStateProbeStepSchema = z.object({
  index: z.number().int().min(0).max(7), method,
  result: z.json(), consumeMethod: method.optional(), consumerResult: z.json().optional(),
  after: z.json(),
}).strict();
const moduleIdentity = z.object({ path: z.string().max(400), sha256: sha }).strict();
export const godotStateProbeReportSchema = z.object({
  protocol: z.literal('godot-state-probe-v1'), sourceSha256: sha, driverSha256: sha,
  producer: moduleIdentity, consumer: moduleIdentity,
  steps: z.array(godotStateProbeStepSchema).max(8),
  before: z.json().optional(),
  assertions: z.array(z.union([
    assertion.options[0].extend({
      passed: z.boolean(), observedMissing: z.boolean(), observed: z.json().optional(),
    }).strict(),
    assertion.options[1].extend({
      passed: z.boolean(), observedMissing: z.boolean(), observed: z.json().optional(),
      expectedMissing: z.boolean(), expected: z.json().optional(),
    }).strict(),
  ])).max(32),
  status: z.enum(['passed', 'mismatch', 'unavailable']), reason: z.string().max(200).optional(),
  inputOrigin: z.literal('host-called-producer-methods'),
  transferOrigin: z.literal('native-producer-return'),
  consumerObservationOrigin: z.literal('project-method-return'),
  scope: z.literal('producer-return-consumer-interface-diagnostic'),
  grantsAcceptance: z.literal(false),
}).strict();
export type GodotStateProbeReport = z.infer<typeof godotStateProbeReportSchema>;

const methodParameter = () => Type.String({ pattern: '^[a-zA-Z_][a-zA-Z0-9_]{0,79}$' });
export const godotStateProbeParameters = Type.Object({
  sourceSha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  producer: Type.String({ maxLength: 400 }), consumer: Type.String({ maxLength: 400 }),
  setup: Type.Optional(Type.Array(Type.Object({
    target: Type.Union([Type.Literal('producer'), Type.Literal('consumer')]),
    method: methodParameter(), args: Type.Array(Type.Unknown(), { maxItems: 8 }),
  }), { maxItems: 8 })),
  steps: Type.Array(Type.Object({
    method: methodParameter(), args: Type.Array(Type.Unknown(), { maxItems: 8 }),
    consumeMethod: Type.Optional(methodParameter()),
  }), { minItems: 1, maxItems: 8 }),
  attachNodes: Type.Optional(Type.Boolean()),
  settleFrames: Type.Optional(Type.Integer({ minimum: 0, maximum: 120 })),
  observeMethod: methodParameter(),
  assertions: Type.Array(Type.Union([
    Type.Object({ path: Type.String({ maxLength: 300 }), equals: Type.Unknown() }),
    Type.Object({ path: Type.String({ maxLength: 300 }), equalsResult: Type.String({ maxLength: 300 }) }),
  ]), { minItems: 1, maxItems: 32 }),
});
