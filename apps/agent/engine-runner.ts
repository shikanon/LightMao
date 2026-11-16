import { z } from 'zod';
import type { EnginePhase } from '../../packages/shared/types.ts';
import type { IsolatedExecutor, ExecutionPolicy } from './isolation.ts';
import { lstat } from 'node:fs/promises';
import { godotMovieViewportSchema } from '../../packages/shared/godot-movie.ts';
import { godotSignalProbeSchema } from '../../packages/shared/godot-signal-probe.ts';
import { godotStateProbeSchema } from '../../packages/shared/godot-state-probe.ts';

export const engineRunSchema = z
  .object({
    action: z.enum(['validate', 'run', 'script', 'check_script', 'probe_signal', 'probe_state', 'playtest']),
    script: z.string().min(1).max(400).optional(),
    frames: z.number().int().min(1).max(3600).default(180),
    timeoutSeconds: z.number().int().min(1).max(120).default(30),
    requestId: z.string().min(1).max(200),
    expectedSourceSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    visible: z.boolean().default(false),
    movieCapture: godotMovieViewportSchema.optional(),
    signalProbe: godotSignalProbeSchema.optional(),
    stateProbe: godotStateProbeSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.movieCapture && (value.action !== 'playtest' || !value.visible))
      ctx.addIssue({ code: 'custom', message: '连续原生录像需要可见的固定试玩驱动' });
    if ((value.action === 'script' || value.action === 'check_script') !== !!value.script)
      ctx.addIssue({ code: 'custom', message: '脚本检查或运行需要项目内的 .gd 路径' });
    if (value.action === 'check_script' && value.visible)
      ctx.addIssue({ code: 'custom', message: '独立脚本检查只支持无窗口编译诊断' });
    if ((value.action === 'probe_signal') !== !!value.signalProbe ||
      value.action === 'probe_signal' && (value.visible || value.frames <= value.signalProbe!.settleFrames + 2))
      ctx.addIssue({ code: 'custom', message: '事件探针需要 signalProbe、无窗口及足够的观察帧预算' });
    if ((value.action === 'probe_state') !== !!value.stateProbe ||
      value.stateProbe && (value.visible ||
        value.frames <= value.stateProbe.steps.length * (value.stateProbe.settleFrames + 1) + 2))
      ctx.addIssue({ code: 'custom', message: '状态探针需要 stateProbe、无窗口及足够的逐步观察帧预算' });
    if (
      value.script &&
      (!value.script.endsWith('.gd') ||
        value.script.startsWith('/') ||
        value.script.split('/').some((p) => p === '..' || p.startsWith('.')) ||
        /[\\:\u0000-\u001f]/.test(value.script))
    )
      ctx.addIssue({ code: 'custom', message: '测试脚本必须是项目内的相对 .gd 路径' });
  });
export type EngineRunInput = z.infer<typeof engineRunSchema>;
/** A compiler check has its own phase, never an import or execution phase. */
export function engineRunPhases(input: EngineRunInput): EnginePhase['name'][] {
  if (input.action === 'check_script') return ['check_script'];
  if (input.action === 'validate') return ['import'];
  return input.movieCapture ? ['import', 'capture-setup', input.action] : ['import', input.action];
}
export interface CapturedProcess {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  reason?: 'timeout' | 'output_limit' | 'cancelled' | 'artifact_limit';
}
export const stripAnsi = (text: string) =>
  text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');
export function engineDiagnostics(stdout: string, stderr: string) {
  const lines = stripAnsi(stdout + '\n' + stderr).split('\n');
  const diagnostics: string[] = [];
  let errorCount = 0,
    warningCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    // Godot macOS falls back to bundled CA roots in this offline sandbox.
    // Keep this exact platform diagnostic visible as an environment warning.
    if (
      line === 'ERROR: Condition "ret != noErr" is true. Returning: ""' &&
      /at: get_system_ca_certificates \(platform\/macos\/os_macos\.mm:\d+\)/.test(
        lines[i + 1] || '',
      )
    ) {
      warningCount++;
      if (diagnostics.length < 100)
        diagnostics.push('环境告警：离线沙箱无法读取 macOS 系统证书服务；网络权限未开放。');
      i++;
      continue;
    }
    if (
      /^(SCRIPT ERROR:|ERROR:)|\b(Parse Error|Failed to load script):/.test(line) ||
      /^UNSUPPORTED \(log once\): .*buildPipelineState failed to build fragment-fallback PSO\b/.test(line)
    ) {
      errorCount++;
      if (diagnostics.length < 100) {
        const location = (lines[i + 1] || '').trim();
        diagnostics.push(
          (line + (/^at:|^res:\/\//.test(location) ? '\n' + location : '')).slice(0, 600),
        );
      }
    } else if (/^(WARNING:|FALLBACK \(log once\):)/.test(line)) {
      warningCount++;
      if (diagnostics.length < 100) diagnostics.push(line.slice(0, 600));
    }
  }
  return { errorCount, warningCount, diagnostics };
}

export async function captureProcess(
  executor: IsolatedExecutor,
  command: string,
  args: string[],
  policy: ExecutionPolicy,
  signal?: AbortSignal,
  onSpawn?: (pid: number) => void,
  interactive?: {
    onLine: (line: string) => void;
    subscribe: (write: (value: unknown) => void) => () => void;
  },
  artifactBudget?: { path: string; bytes: number },
): Promise<CapturedProcess> {
  signal?.throwIfAborted();
  const proc = await executor.spawn(command, args, policy);
  if (proc.child.pid) onSpawn?.(proc.child.pid);
  const started = Date.now(),
    limit = policy.outputBytes || 256 * 1024;
  const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  let bytes = 0,
    reason: CapturedProcess['reason'];
  let lineBuffer = '';
  const stop = (value: NonNullable<CapturedProcess['reason']>) => {
    reason ||= value;
    proc.terminate();
  };
  const abort = () => stop('cancelled');
  const timeout = setTimeout(() => stop('timeout'), policy.timeoutMs || 30000);
  let artifactCheck: Promise<void> | undefined;
  const checkArtifact = () => {
    if (!artifactBudget) return Promise.resolve();
    if (artifactCheck) return artifactCheck;
    artifactCheck = (async () => {
      try {
        const stat = await lstat(artifactBudget.path);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > artifactBudget.bytes)
          stop('artifact_limit');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') stop('artifact_limit');
      } finally { artifactCheck = undefined; }
    })();
    return artifactCheck;
  };
  const artifactTimer = artifactBudget ? setInterval(() => void checkArtifact(), 100) : undefined;
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  for (const stream of ['stdout', 'stderr'] as const)
    proc.child[stream].on('data', (chunk: Buffer) => {
      if (bytes + chunk.length > limit) stop('output_limit');
      else {
        chunks[stream].push(chunk);
        bytes += chunk.length;
        if (stream === 'stdout' && interactive) {
          lineBuffer += chunk.toString('utf8');
          const lines = lineBuffer.split('\n');
          lineBuffer = lines.pop() || '';
          for (const line of lines) interactive.onLine(line);
        }
      }
    });
  proc.child.stdin.on('error', () => {});
  const unsubscribe = interactive?.subscribe((value) => {
    if (!proc.child.stdin.destroyed) proc.child.stdin.write(JSON.stringify(value) + '\n');
  });
  if (!interactive) proc.child.stdin.end();
  try {
    const result = await proc.done;
    await checkArtifact();
    return {
      ...result,
      durationMs: Date.now() - started,
      stdout: stripAnsi(Buffer.concat(chunks.stdout).toString('utf8')),
      stderr: stripAnsi(Buffer.concat(chunks.stderr).toString('utf8')),
      ...(reason ? { reason } : {}),
    };
  } finally {
    clearTimeout(timeout);
    clearInterval(artifactTimer);
    signal?.removeEventListener('abort', abort);
    unsubscribe?.();
    await proc.close();
  }
}

export interface EngineWorkerRequest {
  type: 'start';
  dataDir: string;
  project: string;
  runtime: string;
  binary: string;
  input: EngineRunInput;
  deadline: number;
}
export interface EnginePhaseResult {
  phase: EnginePhase;
  stdout: string;
  stderr: string;
  diagnostics: string[];
  reason?: CapturedProcess['reason'];
}
