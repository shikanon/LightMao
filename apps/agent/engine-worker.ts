import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { writeSync } from 'node:fs';
import { IsolatedExecutor } from './isolation.ts';
import { godotPlaytestCommand } from './godot-playtest-protocol.ts';
import { godotMovieLimits } from '../../packages/shared/godot-movie.ts';
import { godotSignalProbeDriverPath } from './godot-signal-probe.ts';
import { godotStateProbeDriverPath } from './godot-state-probe.ts';
import {
  captureProcess,
  engineDiagnostics,
  engineRunPhases,
  type EngineWorkerRequest,
  type EnginePhaseResult,
} from './engine-runner.ts';

// This trusted supervisor owns the sandboxed engine. An Agent crash closes IPC;
// this process then kills its engine and removes its own sandbox scratch.
let executor: IsolatedExecutor | undefined;
let started = false,
  active: Promise<void> | undefined;
const controller = new AbortController();
let phase = 'starting', pendingMessages = 0, completedMessages = 0, completionQueued = false;
const pending = new Set<Promise<void>>();
const diagnostic = (event: string, details: Record<string, unknown> = {}) => {
  try {
    writeSync(2, JSON.stringify({ supervisor: event, phase, pendingMessages, completedMessages,
      completionQueued, ...details }) + '\n');
  } catch {}
};
const abort = (cause: string) => {
  diagnostic('abort', { cause });
  controller.abort();
};
process.once('disconnect', () => abort('ipc-disconnect'));
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => abort(signal));
process.once('exit', code => diagnostic('exit', { code }));
// A terminal phase may contain the entire bounded output buffer. Queueing it
// does not mean IPC has sent it; disconnect only after every callback settles.
const send = (data: unknown): Promise<void> => {
  const sent = new Promise<void>(resolve => {
    if (!process.connected || !process.send) {
      abort('ipc-unavailable');
      process.exitCode = 1;
      resolve();
      return;
    }
    if ((data as { type?: string }).type === 'done') completionQueued = true;
    pendingMessages++;
    const complete = (error: Error | null) => {
      pendingMessages--;
      completedMessages++;
      if (error) {
        diagnostic('ipc-send-failed', { error: error.message });
        abort('ipc-send-failed');
        process.exitCode = 1;
      }
      resolve();
    };
    try { process.send(data, complete); }
    catch (error) { complete(error instanceof Error ? error : new Error('IPC发送失败')); }
  });
  pending.add(sent);
  void sent.then(() => pending.delete(sent));
  return sent;
};
process.on('message', (data: unknown) => {
  if ((data as { type?: string })?.type === 'cancel') {
    abort('parent-cancel');
    return;
  }
  if (started || (data as { type?: string })?.type !== 'start') return;
  started = true;
  const request = data as EngineWorkerRequest;
  active = (async () => {
    try {
      executor = new IsolatedExecutor(request.dataDir);
      if (!(await executor.ready()).available)
        throw new Error(executor.status.error || '引擎隔离不可用');
      controller.signal.throwIfAborted();
      await mkdir(join(request.runtime, 'editor_data'), { mode: 0o700 });
      const actions = engineRunPhases(request.input);
      for (const name of actions) {
        phase = name;
        controller.signal.throwIfAborted();
        await send({ type: 'stage', stage: name });
        const remaining = request.deadline - Date.now();
        if (remaining <= 0) {
          await send({ type: 'done', reason: 'timeout' });
          return;
        }
        const args = [
          ...(name === 'import' || name === 'capture-setup' || !request.input.visible ? ['--headless'] : []),
          '--path',
          request.project,
          '--log-file',
          join(request.runtime, 'editor_data', `${name}.log`),
        ];
        if (name === 'import') args.push('--import');
        else if (name === 'check_script')
          args.push('--check-only', '--script', `res://${request.input.script}`);
        else {
          args.push(
            '--quit-after',
            String(request.input.frames),
            name === 'run' && request.input.visible ? '--max-fps' : '--fixed-fps',
            '60',
          );
          if (name === 'script') args.push('--script', `res://${request.input.script}`);
          if (name === 'probe_signal') args.push('--script', `res://${godotSignalProbeDriverPath}`);
          if (name === 'probe_state') args.push('--script', `res://${godotStateProbeDriverPath}`);
          if (name === 'capture-setup') args.push('--script', 'res://lightmao_autoplay_media_setup.gd');
          if (name === 'playtest') args.push('--script', 'res://lightmao_autoplay_driver.gd');
          if (name === 'playtest' || request.input.visible) args.push('--audio-driver', 'Dummy');
          if (name === 'playtest' && request.input.movieCapture) {
            const { width, height } = request.input.movieCapture;
            args.push('--resolution', `${width}x${height}`,
              '--write-movie', join(request.runtime, 'editor_data', 'native-movie.avi'));
          }
        }
        const result = await captureProcess(
          executor,
          request.binary,
          args,
          {
            root: request.project,
            writable: true,
            sensitive: false,
            readPaths: [request.runtime],
            writePaths: [join(request.runtime, 'editor_data')],
            timeoutMs: remaining,
            outputBytes: 256 * 1024,
            graphics: name !== 'import' && name !== 'capture-setup' && request.input.visible,
          },
          controller.signal,
          (pid) => send({ type: 'engine-process', pid }),
          name === 'playtest'
            ? {
                onLine: (line) => {
                  if (line.startsWith('LIGHTMAO_PLAYTEST_OBSERVATION:')) {
                    const raw = line.slice('LIGHTMAO_PLAYTEST_OBSERVATION:'.length);
                    if (raw.length <= 24000) {
                      try {
                        send({ type: 'playtest-observation', observation: JSON.parse(raw) });
                      } catch {}
                    }
                  }
                },
                subscribe: (write) => {
                  const handle = (raw: unknown) => {
                    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
                    const { type, ...command } = raw as Record<string, unknown>;
                    if (type !== 'playtest-action') return;
                    const parsed = godotPlaytestCommand.safeParse(command);
                    if (parsed.success) write(parsed.data);
                  };
                  process.on('message', handle);
                  return () => {
                    process.off('message', handle);
                  };
                },
              }
            : undefined,
          name === 'playtest' && request.input.movieCapture
            ? { path: join(request.runtime, 'editor_data', 'native-movie.avi'), bytes: godotMovieLimits.bytes }
            : undefined,
        );
        const { errorCount, warningCount, diagnostics } = engineDiagnostics(
          result.stdout,
          result.stderr,
        );
        diagnostic('phase-captured', { code: result.code, signal: result.signal, reason: result.reason,
          stdoutBytes: Buffer.byteLength(result.stdout), stderrBytes: Buffer.byteLength(result.stderr) });
        const value: EnginePhaseResult = {
          phase: {
            name,
            code: result.code,
            signal: result.signal,
            durationMs: result.durationMs,
            errorCount,
            warningCount,
          },
          stdout: result.stdout,
          stderr: result.stderr,
          diagnostics,
          reason: result.reason,
        };
        await send({ type: 'phase', value });
        if (result.reason || result.code !== 0 || errorCount) {
          await send({ type: 'done', reason: result.reason || 'engine_failed' });
          return;
        }
      }
      await send({ type: 'done' });
    } catch (error) {
      await send({
        type: 'done',
        reason: controller.signal.aborted ? 'cancelled' : 'worker_failed',
        error: error instanceof Error ? error.message : '引擎监督进程失败',
      });
    } finally {
      diagnostic('closing');
      await executor?.close();
      await Promise.all(pending);
      diagnostic('closed');
      if (process.connected) process.disconnect();
    }
  })();
  void active.catch(() => {
    process.exitCode = 1;
  });
});
