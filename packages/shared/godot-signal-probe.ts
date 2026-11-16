import { z } from 'zod';

const resource = z.string().min(1).max(400).refine(path =>
  path.endsWith('.gd') && !/[\\:\u0000-\u001f\u007f?#]/u.test(path) &&
  path.split('/').every(p => p && p !== '..' && !p.startsWith('.') &&
    !/^(?:password|secrets?)(?:\..*)?$/iu.test(p) &&
    !['node_modules', 'credentials', 'id_rsa', 'id_ed25519', 'lightmao_artifacts'].includes(p.toLowerCase())),
  '探针模块必须是当前工程内的相对 .gd 路径');
const method = z.string().regex(/^[a-z_][a-z0-9_]{0,79}$/iu);
const json = z.json();
const pointer = z.string().max(300).regex(/^(?:\/(?:[^~\/]|~[01])*){0,8}$/u);
const assertion = z.union([
  z.object({ path: pointer, equals: json }).strict(),
  z.object({ path: pointer, equalsEvent: pointer }).strict(),
]);
export const godotSignalProbeSchema = z.object({
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  producer: resource, consumer: resource,
  signal: method,
  args: z.array(json).max(8).optional(),
  emission: z.object({
    calls: z.array(z.object({
      method, args: z.array(json).max(8),
      repeat: z.number().int().min(1).max(120).default(1),
    }).strict()).min(1).max(8),
    minEvents: z.number().int().min(1).max(32).default(1),
    maxEvents: z.number().int().min(1).max(32).default(32),
  }).strict().optional(),
  binding: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('bind'), method }).strict(),
    z.object({ mode: z.literal('direct'), method }).strict(),
  ]),
  setup: z.array(z.object({
    target: z.enum(['producer', 'consumer']), method, args: z.array(json).max(8),
  }).strict()).max(8).default([]),
  attachNodes: z.boolean().default(false),
  settleFrames: z.number().int().min(0).max(120).default(0),
  observeMethod: method,
  assertions: z.array(assertion).min(1).max(32),
}).strict().superRefine((value, ctx) => {
  if ((value.args !== undefined) === (value.emission !== undefined))
    ctx.addIssue({ code: 'custom', message: '事件探针需且仅需注入args或真实生产方法emission' });
  if (!value.emission && value.assertions.some(a => 'equalsEvent' in a))
    ctx.addIssue({ code: 'custom', message: 'equalsEvent仅比较真实生产事件；注入模式使用equals' });
  if (value.emission && (value.emission.minEvents > value.emission.maxEvents ||
    value.emission.calls.reduce((n, call) => n + call.repeat, 0) > 240))
    ctx.addIssue({ code: 'custom', message: '真实生产事件范围无效或方法调用超过240次' });
  let entries = 0;
  const bounded = (v: unknown, depth = 0): boolean => {
    if (++entries > 2048 || depth > 8) return false;
    if (typeof v === 'string') return v.length <= 4000;
    if (typeof v === 'number') return Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER;
    if (Array.isArray(v)) return v.length <= 128 && v.every(x => bounded(x, depth + 1));
    if (v && typeof v === 'object') return Object.entries(v).length <= 128 &&
      Object.entries(v).every(([key, x]) => key.length <= 300 && bounded(x, depth + 1));
    return true;
  };
  const inputValues = value.emission ? value.emission.calls.map(s => s.args) : value.args;
  if (Buffer.byteLength(JSON.stringify(value)) > 16000 ||
    !bounded([inputValues, value.setup.map(s => s.args),
      value.assertions.map(a => 'equals' in a ? a.equals : a.equalsEvent)]))
    ctx.addIssue({ code: 'custom', message: '事件探针 JSON 超过16KB、8层或2048值范围' });
});
export type GodotSignalProbe = z.infer<typeof godotSignalProbeSchema>;
export interface GodotSignalProbeReport {
  protocol: 'godot-signal-probe-v1' | 'godot-produced-signal-probe-v1';
  sourceSha256: string;
  driverSha256: string;
  producer: { path: string; sha256: string };
  consumer: { path: string; sha256: string };
  signal: string;
  signature: { name: string; type: number; className: string }[];
  injectedArgs?: unknown[];
  emission?: NonNullable<GodotSignalProbe['emission']>;
  methodCalls?: { index: number; iteration: number; result: unknown }[];
  capturedArgs: unknown[][];
  before?: unknown;
  after?: unknown;
  assertions: { path: string; equals?: unknown; equalsEvent?: string; passed: boolean;
    observedMissing: boolean; observed?: unknown; expectedMissing?: boolean; expected?: unknown }[];
  status: 'passed' | 'mismatch' | 'unavailable';
  reason?: string;
  inputOrigin: 'host-injected-signal' | 'host-called-producer-methods';
  consumerObservationOrigin: 'project-method-return';
  scope: 'single-injected-event-interface-diagnostic' | 'producer-method-event-interface-diagnostic';
  grantsAcceptance: false;
}
