import { PassThrough, Writable } from 'node:stream';
import { constants } from 'node:os';
import { rm } from 'node:fs/promises';
import type { IsolatedProcess } from './isolation.ts';

export type TerminalSize = { cols: number; rows: number };

// The macOS caller passes the prepared sandbox command, never the original
// command. Loading the native addon lazily also keeps ordinary pipes usable
// on distributions without a matching node-pty build.
export async function launchTerminal(command: string, args: string[], cwd: string,
  env: NodeJS.ProcessEnv, scratch: string, size: TerminalSize): Promise<IsolatedProcess> {
  const windows = process.platform === 'win32';
  let terminal: import('node-pty').IPty;
  try {
    const { spawn } = await import('node-pty');
    terminal = spawn(command, args, {
      name: 'xterm-256color', ...size, cwd, env: { ...env, TERM: 'xterm-256color' },
      encoding: 'utf8', ...(windows && { useConpty: true }),
    });
  } catch (error) {
    throw Object.assign(Error('无法启动伪终端，请检查 node-pty 运行组件。' + (error as Error).message),
      { code: 'PTY_UNAVAILABLE' });
  }
  const stdout = new PassThrough(), stderr = new PassThrough();
  const stdin = new Writable({
    write(data, _, callback) {
      try { terminal.write(data.toString('utf8')); callback(); } catch (error) { callback(error as Error); }
    },
    final(callback) {
      try { terminal.write(windows ? '\x1a\r' : '\x04'); callback(); } catch (error) { callback(error as Error); }
    },
  });
  terminal.onData(data => stdout.write(data));
  let ended = false, stopped = false;
  const terminate = () => {
    if (ended || stopped) return;
    stopped = true;
    if (!windows) {
      try { process.kill(-terminal.pid, 'SIGKILL'); return; } catch { /* group already closed */ }
    }
    try { terminal.kill(); } catch { /* already gone */ }
  };
  const done: IsolatedProcess['done'] = new Promise(resolve => {
    terminal.onExit(({ exitCode, signal }) => {
      ended = true;
      if (!windows) {
        try { process.kill(-terminal.pid, 'SIGKILL'); } catch { /* no descendants */ }
      }
      stdin.destroy();
      stdout.end();
      stderr.end();
      const name = Object.entries(constants.signals).find(([, n]) => n === signal)?.[0] as NodeJS.Signals | undefined;
      resolve({ code: signal ? null : exitCode, signal: name ?? null });
    });
  });
  return {
    child: { stdin, stdout, stderr, pid: terminal.pid }, scratch, done, terminate,
    close: async () => {
      terminate();
      await done;
      await rm(scratch, { recursive: true, force: true });
    },
  };
}
