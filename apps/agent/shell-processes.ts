import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { IsolatedProcess } from './isolation.ts';

export interface ShellScope {
  owner: string;
  project: string;
  session: string;
  run: string;
  root: string;
  revision?: number;
  fullDisk?: boolean;
  protectedPaths?: readonly string[];
  attachmentPaths?: ReadonlySet<string>;
}
export interface ShellCommand {
  command: string;
  cwd?: string;
  timeout_ms?: number;
  yield_time_ms?: number;
  background?: boolean;
  interactive?: boolean;
}
type Launcher = (scope: ShellScope, input: ShellCommand, signal: AbortSignal) => Promise<IsolatedProcess>;
type ReadRequest = { process_id: string; cursor?: number; limit?: number; yield_time_ms?: number };
type WriteRequest = { process_id: string; input: string; eof?: boolean; yield_time_ms?: number };
type StopReason = 'stopped' | 'timed_out';
type State = 'starting' | 'running' | 'exited' | 'failed' | StopReason;

export const shellOutputPageSize = 16 * 1024;
const pageSize = shellOutputPageSize;
const maxPages = 16;
const maxCompleted = 32;
const hour = 60 * 60 * 1000;

export class ShellRequestError extends Error {
  constructor(readonly code: string, message: string, readonly fields: Record<string, unknown> = {}) {
    super(message);
  }
}

function errorCode(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z_0-9]{1,63}$/.test(code) ? code : undefined;
}

// Offsets count UTF-16 code units in the merged output, starting at zero.
// The stream decoders handle split UTF-8 input; page edges must not split pairs.
class Output {
  private chunks: string[] = [];
  private base = 0;
  position = 0;
  end = 0;

  append(text: string) {
    this.end += text.length;
    for (let offset = 0; offset < text.length;) {
      if (!this.chunks.length || this.chunks.at(-1)!.length === pageSize) this.chunks.push('');
      const index = this.chunks.length - 1;
      const part = text.slice(offset, offset + pageSize - this.chunks[index].length);
      this.chunks[index] += part;
      offset += part.length;
    }
    while (this.chunks.length > maxPages) this.base += this.chunks.shift()!.length;
  }

  preview() {
    return this.chunks.slice(-2).join('').slice(-2048).replace(/^[\udc00-\udfff]/, '');
  }

  validate(from = this.position, limit = pageSize) {
    if (!Number.isSafeInteger(from) || from < 0 || from > this.end)
      throw new ShellRequestError('PROCESS_CURSOR_INVALID', '进程输出游标无效，请使用上页返回的 cursor 或省略游标读取未读内容。',
        { cursor: this.position, total_chars: this.end });
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > pageSize)
      throw new ShellRequestError('PROCESS_LIMIT_INVALID', '每页输出长度须为 1 至 16384 个 UTF-16 单元。');
  }

  read(from = this.position, limit = pageSize) {
    this.validate(from, limit);
    const offset = Math.max(0, from - this.base);
    const i = Math.floor(offset / pageSize);
    const text = this.chunks.slice(i, i + 2).join('');
    let start = offset % pageSize;
    if (/[\udc00-\udfff]/.test(text.charAt(start))) {
      if (offset) throw new ShellRequestError('PROCESS_CURSOR_INVALID', '游标位于字符中间，请使用上一页返回的 cursor。');
      start++; // The start of the oldest retained chunk lost its high surrogate.
    }
    let end = Math.min(start + limit, text.length);
    if (/[\ud800-\udbff]/.test(text.charAt(end - 1))) end--;
    if (end === start && start < text.length)
      throw new ShellRequestError('PROCESS_LIMIT_INVALID', '首个字符占两个 UTF-16 单元，请传 limit 至少为 2。');
    const output = text.slice(start, end);
    const cursor = this.base + i * pageSize + end;
    this.position = Math.max(this.position, cursor);
    const output_start = cursor - output.length;
    return { output, cursor, output_start, truncated: from < output_start, has_more: cursor < this.end };
  }
}

function milliseconds(value: number | undefined, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new ShellRequestError('PROCESS_WAIT_INVALID', '时间范围为 ' + min + ' 至 ' + max + ' 毫秒');
  return value;
}

class Job {
  readonly id = randomUUID();
  readonly output = new Output();
  private readonly listeners = new Set<() => void>();
  private readonly controller = new AbortController();
  private proc?: IsolatedProcess;
  private reason?: StopReason;
  private status: State = 'starting';
  private error?: string;
  private code?: string;
  private statusCode?: number;
  private stdinCode?: string;
  private exit: Awaited<IsolatedProcess['done']> = { code: null, signal: null };
  private readonly started = Date.now();
  readonly done: Promise<void>;
  finished?: number;

  constructor(
    readonly scope: ShellScope,
    readonly request: ShellCommand,
    launch: Launcher,
    private readonly timeout: number,
    signal?: AbortSignal,
  ) {
    const cancel = () => this.stop('stopped');
    const timer = setTimeout(() => this.stop('timed_out'), timeout);
    signal?.addEventListener('abort', cancel, { once: true });
    // Reserve the ID and duplicate key before the launcher can yield.
    this.done = Promise.resolve().then(async () => {
      try {
        this.controller.signal.throwIfAborted();
        const proc = this.proc = await launch(scope, request, this.controller.signal);
        this.status = 'running';
        for (const pipe of [proc.child.stdout, proc.child.stderr]) {
          pipe.setEncoding('utf8');
          pipe.on('data', (text: string) => {
            this.output.append(text);
            this.notify();
          });
        }
        const stdin = proc.child.stdin;
        stdin.on('error', error => {
          if (request.interactive) this.stdinCode = errorCode(error) ?? 'PROCESS_STDIN_ERROR';
          stdin.destroy();
        });
        if (!request.interactive) stdin.end();
        if (this.reason) proc.terminate();
        this.notify();
        this.exit = await proc.done;
      } catch (error) {
        if (!this.reason) {
          this.error = error instanceof Error ? error.message : '进程启动失败';
          this.code = errorCode(error) ?? (this.proc ? 'PROCESS_EXECUTION_FAILED' : 'PROCESS_LAUNCH_FAILED');
          const status = (error as { statusCode?: number } | null)?.statusCode;
          if (Number.isInteger(status)) this.statusCode = status;
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        this.status = this.reason ?? (this.exit.code === 0 ? 'exited' : 'failed');
        this.finished = Date.now();
        this.notify();
        await this.proc?.close().catch(() => {});
        this.proc = undefined;
      }
    });
  }

  matches(scope: ShellScope) {
    const key = this.scope;
    return key.owner === scope.owner && key.project === scope.project && key.session === scope.session &&
      key.root === scope.root && key.revision === scope.revision && !!key.fullDisk === !!scope.fullDisk;
  }

  stop(reason: StopReason) {
    if (this.finished || this.reason) return;
    this.reason = reason;
    this.controller.abort();
    this.proc?.terminate();
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }

  // One listener per pending call. Long silent processes must not accumulate
  // .then() handlers on an unresolved completion promise with every poll.
  async wait(ms: number, from: number | 'startup' | undefined, signal?: AbortSignal, update?: (text: string) => void) {
    signal?.throwIfAborted();
    const ready = () => this.finished !== undefined ||
      (from === 'startup' ? !!this.proc : from !== undefined && this.output.end > from);
    if (!ms || ready()) return;
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => finish(), ms);
      let lastUpdate = 0;
      const abort = () => finish(signal?.reason);
      const check = () => {
        if (ready()) return finish();
        if (update && this.output.end && Date.now() - lastUpdate >= 400) {
          lastUpdate = Date.now();
          // A disconnected UI cannot interrupt the command or output drain.
          try { update(this.output.preview()); } catch {}
        }
      };
      const finish = (error?: unknown) => {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
        this.listeners.delete(check);
        if (error !== undefined) reject(error);
        else resolve();
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.listeners.add(check);
    });
  }

  write(input: string, eof?: boolean) {
    const stdin = this.proc?.child.stdin;
    if (!this.request.interactive || !stdin?.writable || this.reason || this.finished) {
      const { command: _, command_truncated: _preview, ...state } = this.summary();
      if (!this.request.interactive && !this.error)
        throw new ShellRequestError('PROCESS_NOT_INTERACTIVE', '启动时未启用 interactive，标准输入已关闭', state);
      throw new ShellRequestError(state.code ?? 'PROCESS_INPUT_CLOSED',
        this.error ?? '进程当前不可写，请用 process_read 检查进程状态和剩余输出。', state);
    }
    if (stdin.writableNeedDrain || Buffer.byteLength(input) > 65536)
      throw new ShellRequestError('PROCESS_INPUT_LIMIT', '进程输入缓冲区已满或输入超过 64 KiB，本次未写入');
    if (eof) stdin.end(input);
    else stdin.write(input);
  }

  summary() {
    return {
      process_id: this.id, command: this.request.command.slice(0, 240).replace(/[\ud800-\udbff]$/, ''),
      cwd: this.request.cwd ?? '.',
      ...(this.request.command.length > 240 && { command_truncated: true }),
      status: this.status, exit_code: this.exit.code, signal: this.exit.signal,
      interactive: !!this.request.interactive, elapsed_ms: (this.finished ?? Date.now()) - this.started,
      ...(this.code && { code: this.code }),
      ...(this.statusCode !== undefined && { statusCode: this.statusCode }),
      ...(this.stdinCode && { stdin_code: this.stdinCode }),
      ...(this.status === 'timed_out' && { code: 'PROCESS_TIMEOUT', timeout_ms: this.timeout }),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  result(cursor?: number, limit?: number) {
    return { ...this.summary(), ...this.output.read(cursor, limit) };
  }
}

export class ShellProcesses {
  private readonly jobs = new Map<string, Job>();
  private closed = false;
  constructor(private readonly launch: Launcher) {}

  private get(scope: ShellScope, id: string) {
    const job = this.jobs.get(id);
    if (!job?.matches(scope) || (job.finished && Date.now() - job.finished > hour))
      throw new ShellRequestError('PROCESS_NOT_FOUND', '当前会话没有该进程或输出已过期，请使用 process_list');
    return job;
  }

  private prune() {
    const recent = [...this.jobs.values()].filter(j => j.finished).sort((a, b) => b.finished! - a.finished!);
    for (const [index, job] of recent.entries())
      if (index >= maxCompleted || Date.now() - job.finished! > hour) this.jobs.delete(job.id);
  }

  async start(scope: ShellScope, input: ShellCommand, signal?: AbortSignal, onOutput?: (text: string) => void) {
    signal?.throwIfAborted();
    if (this.closed) throw new ShellRequestError('SHELL_CLOSED', '命令执行器已关闭');
    if (!input.command.trim() || input.command.includes('\0') || input.command.length > 32768)
      throw new ShellRequestError('SHELL_COMMAND_INVALID', '命令不能为空、包含空字符或超过 32768 字符');
    const timeout = milliseconds(input.timeout_ms, hour, 1, 24 * hour);
    const wait = milliseconds(input.yield_time_ms, 10000, 0, 30000);
    this.prune();
    const live = [...this.jobs.values()].filter(j => !j.finished);
    const local = live.filter(j => j.matches(scope));
    const cwd = resolve(scope.root, input.cwd ?? '.');
    const duplicate = local.find(j =>
      j.request.command === input.command && resolve(scope.root, j.request.cwd ?? '.') === cwd &&
      !!j.request.interactive === !!input.interactive);
    if (duplicate) return { ...duplicate.result(), reused: true };
    if (live.length >= 32 || local.length >= 8)
      throw new ShellRequestError('PROCESS_CAPACITY', '并发进程已达上限，请用 process_list 检查运行任务');
    const job = new Job({ ...scope }, { ...input }, this.launch, timeout, signal);
    this.jobs.set(job.id, job);
    void job.done.then(() => this.prune());
    if (!input.background) await job.wait(wait, input.interactive ? 0 : undefined, signal, onOutput);
    signal?.throwIfAborted();
    return { ...job.result(), reused: false };
  }

  list(scope: ShellScope) {
    this.prune();
    return { processes: [...this.jobs.values()].filter(j => j.matches(scope)).reverse().map(j => j.summary()) };
  }

  async read(scope: ShellScope, input: ReadRequest, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const job = this.get(scope, input.process_id);
    job.output.validate(input.cursor, input.limit);
    await job.wait(milliseconds(input.yield_time_ms, 1000, 0, 30000), input.cursor ?? job.output.position, signal);
    return job.result(input.cursor, input.limit);
  }

  async write(scope: ShellScope, input: WriteRequest, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const wait = milliseconds(input.yield_time_ms, 1000, 0, 30000);
    const job = this.get(scope, input.process_id);
    // A background start returns its handle before sandbox startup completes.
    await job.wait(10000, 'startup', signal);
    signal?.throwIfAborted();
    job.write(input.input, input.eof);
    await job.wait(wait, job.output.position, signal);
    return job.result();
  }

  async stop(scope: ShellScope, input: { process_id: string }) {
    const job = this.get(scope, input.process_id);
    job.stop('stopped');
    await job.done;
    return job.result();
  }

  private async stopMatching(match: (scope: ShellScope) => boolean, forget: boolean) {
    const jobs = [...this.jobs.values()].filter(j => match(j.scope));
    for (const job of jobs) {
      if (forget) this.jobs.delete(job.id);
      job.stop('stopped');
    }
    await Promise.all(jobs.map(job => job.done));
  }

  stopRun(scope: Pick<ShellScope, 'owner' | 'run'>) {
    return this.stopMatching(s => s.owner === scope.owner && s.run === scope.run, false);
  }
  stopSession(owner: string, session: string) {
    return this.stopMatching(s => s.owner === owner && s.session === session, true);
  }
  stopProject(owner: string, project: string) {
    return this.stopMatching(s => s.owner === owner && s.project === project, true);
  }
  close() {
    this.closed = true;
    return this.stopMatching(() => true, true);
  }
}
