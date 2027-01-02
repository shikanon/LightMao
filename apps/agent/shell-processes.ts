import { TerminalHandoff, type TerminalHost, type TerminalAction } from './terminal-handoff.ts';
import { serviceAddress, ensureServicePortFree, serviceHealth } from './shell-service.ts';
import { ShellLog, ShellRequestError } from './shell-log.ts';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { prepareOutputs, outputVersions } from './delivery-files.ts';
import type { IsolatedProcess } from './isolation.ts';

export interface ShellScope {
  owner: string;
  project: string;
  session: string;
  run: string;
  goal?: string;
  root: string;
  revision?: number;
  fullDisk?: boolean;
  protectedPaths?: readonly string[];
  attachmentPaths?: ReadonlySet<string>;
  onOutputs?: (paths: string[], versions: ReadonlyMap<string, string>) => void;
  // New instructions release a wait, not the process or its execution deadline.
  readonly wakeSignal?: AbortSignal;
  // The agent host acknowledges an exit only after persisting its tool receipt.
  archiveExits?: boolean;
}
export interface ShellCommand {
  command: string;
  cwd?: string;
  timeout_ms?: number;
  yield_time_ms?: number;
  background?: boolean;
  outputs?: string[];
  probe?: boolean;
  replaces?: string;
  interactive?: boolean;
  tty?: boolean;
  rows?: number;
  cols?: number;
  service_url?: string;
}
type Launcher = (scope: ShellScope, input: ShellCommand, signal: AbortSignal) => Promise<IsolatedProcess>;
type ReadRequest = { process_id: string; cursor?: number; limit?: number; yield_time_ms?: number;
  wait_for?: 'completion' | 'output' };
type WriteRequest = { process_id: string; input: string; eof?: boolean; yield_time_ms?: number };
type StopReason = 'stopped' | 'timed_out';
type State = 'starting' | 'running' | 'exited' | 'failed' | StopReason;

export { shellOutputPageSize, ShellRequestError } from './shell-log.ts';
const maxCompleted = 32;
const hour = 60 * 60 * 1000;

function errorCode(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z_0-9]{1,63}$/.test(code) ? code : undefined;
}

function milliseconds(value: number | undefined, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new ShellRequestError('PROCESS_WAIT_INVALID', '时间范围为 ' + min + ' 至 ' + max + ' 毫秒');
  return value;
}

// Later tools may move or delete files after a successful shell exit.
// Check only declared deliverables and allow subsequent edits in place.
export async function missingShellOutputs(root: string, paths: string[], fullDisk = false) {
  const current = await outputVersions({root, fullDisk}, paths, true).catch(() => new Map<string,string>());
  return paths.filter(path => !current.get(path));
}

class Job {
  private observedExit = false;
  private outputs?: string[];
  readonly id = randomUUID();
  readonly output = new ShellLog();
  private readonly listeners = new Set<() => void>();
  private readonly controller = new AbortController();
  private proc?: IsolatedProcess;
  private reason?: StopReason;
  private handoff?: TerminalHandoff;
  private health?: Awaited<ReturnType<typeof serviceHealth>>;
  private retired = false;
  private readonly attached = new Set<string>();
  private status: State = 'starting';
  private error?: string;
  private code?: string;
  private statusCode?: number;
  private stdinCode?: string;
  private exit: Awaited<IsolatedProcess['done']> = { code: null, signal: null };
  private readonly started = Date.now();
  readonly done: Promise<void>;
  finished?: number;
  expiry?: NodeJS.Timeout;

  constructor(
    readonly scope: ShellScope,
    readonly request: ShellCommand,
    launch: Launcher,
    private readonly timeout: number,
    before: Map<string, string> | undefined,
    signal?: AbortSignal,
  ) {
    this.attach(scope);
    const cancel = () => this.stop('stopped');
    const timer = setTimeout(() => this.stop('timed_out'), timeout);
    signal?.addEventListener('abort', cancel, { once: true });
    // Reserve the ID and duplicate key before the launcher can yield.
    this.done = Promise.resolve().then(async () => {
      try {
        this.controller.signal.throwIfAborted();
        if (request.service_url) {
          await ensureServicePortFree(request.service_url);
          this.controller.signal.throwIfAborted();
        }
        const proc = this.proc = await launch(scope, request, this.controller.signal);
        this.status = 'running';
        for (const pipe of [proc.child.stdout, proc.child.stderr]) {
          pipe.setEncoding('utf8');
          pipe.on('data', (text: string) => {
            if (this.handoff) { this.handoff.append(text); return; }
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
        if (!this.reason && this.exit.code === 0 && before) {
          const after = await outputVersions(scope,[...before.keys()]).catch(() => new Map<string,string>());
          this.outputs = [...after].filter(([path,v])=>v && before.has(path) && before.get(path)!==v).map(([path])=>path);
          if (this.outputs.length) scope.onOutputs?.(this.outputs, after);
        }
      } catch (error) {
        if (!this.reason) {
          this.error = error instanceof Error ? error.message : '进程启动失败';
          if (!this.proc) this.retired = true;
          this.code = errorCode(error) ?? (this.proc ? 'PROCESS_EXECUTION_FAILED' : 'PROCESS_LAUNCH_FAILED');
          const status = (error as { statusCode?: number } | null)?.statusCode;
          if (Number.isInteger(status)) this.statusCode = status;
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        this.status = this.reason ?? (this.exit.code === 0 ? 'exited' : 'failed');
        this.finished = Date.now();
        this.handoff?.close();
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

  // A process launched under an older policy can still be inspected or
  // stopped, but new work cannot be sent through it under tighter rules.
  checkProtection(scope: ShellScope) {
    if (scope.protectedPaths?.some(path => !this.scope.protectedPaths?.includes(path)))
      throw new ShellRequestError('PROCESS_POLICY_CHANGED',
        '原进程启动后文件保护范围已扩大，不能复用或输入。用 process_read 核对原进程，必要时用 process_stop 停止。',
        { notExecuted: true, process_id: this.id });
  }

  attach(scope: ShellScope) {
    this.attached.add(scope.goal ? 'goal:' + scope.goal : 'run:' + scope.run);
  }
  related(scope: ShellScope) {
    return this.matches(scope) && this.attached.has(scope.goal ? 'goal:' + scope.goal : 'run:' + scope.run);
  }
  async probe() {
    if (this.request.service_url && this.status === 'running' && !this.reason)
      this.health = await serviceHealth(this.request.service_url);
  }
  get ready() {
    return this.status === 'running' && !this.reason && !!this.health?.ready;
  }
  get blocks() {
    return this.request.service_url ? !this.retired && !this.ready : !this.retired && (!this.finished || !this.observedExit);
  }
  stop(reason: StopReason) {
    if (reason === 'stopped') this.retired = true;
    if (this.finished || this.reason) return;
    this.reason = reason;
    this.controller.abort();
    this.proc?.terminate();
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }

  // An unbounded wait uses the command's existing deadline. Ordinary stdout
  // feeds the UI only. Service readiness requires a fresh, local health check.
  async wait(ms: number | undefined, from: number | 'startup' | undefined, signal?: AbortSignal,
    update?: (text: string) => void, wake?: AbortSignal) {
    signal?.throwIfAborted();
    const ready = () => this.finished !== undefined || wake?.aborted ||
      (from === 'startup' ? !!this.proc : from !== undefined && this.output.end > from);
    if (ms === 0 || ready()) return;
    await new Promise<void>((resolve, reject) => {
      const service = ms === undefined && !!this.request.service_url;
      // A service may intentionally stay up all day. Let the agent diagnose
      // a failed health endpoint instead of waiting for the process to exit.
      const timeout = ms !== undefined || service ? setTimeout(() => finish(), ms ?? 30_000) : undefined;
      let complete = false;
      let probeTimer: NodeJS.Timeout | undefined;
      let interval = 100;
      let lastUpdate = 0;
      const abort = () => finish(signal?.reason);
      const interrupt = () => finish();
      const probe = async () => {
        if (complete) return;
        try {
          await this.probe();
          if (complete) return;
          if (this.ready || ready()) return finish();
          probeTimer = setTimeout(probe, interval);
          interval = Math.min(2000, interval * 2);
        } catch (error) { finish(error); }
      };
      const check = () => {
        if (ready()) return finish();
        if (update && this.output.end && Date.now() - lastUpdate >= 400) {
          lastUpdate = Date.now();
          // A disconnected UI cannot interrupt the command or output drain.
          try { update(this.output.preview()); } catch {}
        }
      };
      const finish = (error?: unknown) => {
        if (complete) return;
        complete = true;
        clearTimeout(timeout);
        clearTimeout(probeTimer);
        signal?.removeEventListener('abort', abort);
        wake?.removeEventListener('abort', interrupt);
        this.listeners.delete(check);
        if (error !== undefined) reject(error);
        else resolve();
      };
      signal?.addEventListener('abort', abort, { once: true });
      wake?.addEventListener('abort', interrupt, { once: true });
      this.listeners.add(check);
      if (ready()) finish();
      else if (service) void probe();
    });
  }

  async takeover(channel: TerminalHandoff, notify: TerminalHost['emit'], signal: AbortSignal) {
    if (!this.request.tty || this.status !== 'running' || this.handoff)
      throw new ShellRequestError('PTY_NOT_AVAILABLE', '只能接管正在运行且未被接管的 tty 进程。');
    signal.throwIfAborted();
    this.handoff = channel;
    channel.append(this.output.preview());
    const abort = () => channel.close();
    signal.addEventListener('abort', abort, { once: true });
    try {
      notify('terminal.requested', { id: channel.id, process_id: this.id,
        cols: this.request.cols ?? 100, rows: this.request.rows ?? 28,
        command: this.request.command.slice(0, 512) });
      await channel.done;
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener('abort', abort);
      channel.close();
      this.handoff = undefined;
      notify('terminal.resumed', { id: channel.id });
    }
  }
  write(input: string, eof?: boolean, human = false) {
    if (this.handoff && !human) throw new ShellRequestError('PTY_HANDOFF_ACTIVE', '用户正在接管，不能同时输入。');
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
    if (this.request.tty && process.platform === 'win32') input = input.replace(/\r?\n/g, '\r');
    if (eof) stdin.end(input);
    else stdin.write(input);
  }

  // Only host-generated values. A lookup failure should not reveal command
  // lines, paths or output, and looking up a handle must not consume a receipt.
  receiptSummary() {
    return {
      process_id: this.id, purpose: this.request.service_url ? 'service' : 'command',
      status: this.status, exit_code: this.exit.code, interactive: !!this.request.interactive,
      elapsed_ms: (this.finished ?? Date.now()) - this.started,
    } as const;
  }

  summary() {
    return {
      ...this.receiptSummary(),
      ...(this.request.probe && { probe: true }),
      command: this.request.command.slice(0, 240).replace(/[\ud800-\udbff]$/, ''),
      cwd: this.request.cwd ?? '.',
      ...(this.request.command.length > 240 && { command_truncated: true }),
      run_id: this.scope.run, goal_id: this.scope.goal,
      tty: !!this.request.tty,
      ...(this.request.service_url && { service: { url: this.request.service_url,
        ...this.health, ready: this.ready, stop: 'process_stop', timeout_ms: this.timeout } }),
      signal: this.exit.signal,
      ...(this.code && { code: this.code }),
      ...(this.statusCode !== undefined && { statusCode: this.statusCode }),
      ...(this.stdinCode && { stdin_code: this.stdinCode }),
      ...(this.status === 'timed_out' && { code: 'PROCESS_TIMEOUT', timeout_ms: this.timeout }),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  acknowledge(status: unknown) {
    if (this.finished && status === this.status) this.observedExit = true;
  }
  result(cursor?: number, limit?: number, archiveExits = false) {
    const unresolved = this.outputs && [...new Set(this.request.outputs)].filter(path => !this.outputs!.includes(path));
    const result = {
      ...this.summary(), ...this.output.read(cursor, limit),
      ...(this.outputs && {outputs:this.outputs}),
      ...(unresolved?.length && {
        unverified_outputs: unresolved,
        verification_error: '命令正常退出，但部分声明的交付文件没有可核对的新增或变更。请检查文件，勿重复提交命令。',
      }),
    };
    if (!archiveExits) this.acknowledge(result.status);
    return result;
  }
}

export class ShellProcesses {
  private readonly handoffs = new Map<string, TerminalHandoff>();
  private readonly jobs = new Map<string, Job>();
  private closed = false;
  constructor(private readonly launch: Launcher) {}

  private get(scope: ShellScope, id: string) {
    const job = this.jobs.get(id);
    const cutoff = Date.now() - hour;
    if (!job?.matches(scope) || (job.finished && job.finished <= cutoff)) {
      const candidates = [...this.jobs.values()]
        .filter(j => j.matches(scope) && (!j.finished || j.finished > cutoff))
        .reverse()
        .map(j => ({ ...j.receiptSummary(), pending: j.related(scope) && j.blocks }))
        .sort((a, b) => Number(b.pending) - Number(a.pending));
      throw new ShellRequestError('PROCESS_NOT_FOUND',
        '当前会话没有该进程或输出已过期。用 process_list 核实目标，复制完整 process_id。' +
        '用 process_read 读取待核验进程（pending=true），不要猜测编号或重跑命令。',
        { notExecuted: true, candidates });
    }
    return job;
  }

  private forget(job: Job) {
    this.jobs.delete(job.id);
    clearTimeout(job.expiry);
    job.output.close();
  }
  private prune() {
    const recent = [...this.jobs.values()].filter(j => j.finished).sort((a, b) => b.finished! - a.finished!);
    for (const [index, job] of recent.entries())
      if (index >= maxCompleted || Date.now() - job.finished! >= hour) this.forget(job);
  }

  async start(scope: ShellScope, input: ShellCommand, signal?: AbortSignal, onOutput?: (text: string) => void) {
    signal?.throwIfAborted();
    if (this.closed) throw new ShellRequestError('SHELL_CLOSED', '命令执行器已关闭');
    if (!input.command.trim() || input.command.includes('\0') || input.command.length > 32768)
      throw new ShellRequestError('SHELL_COMMAND_INVALID', '命令不能为空、包含空字符或超过 32768 字符');
    if (input.probe && (input.outputs?.length || input.replaces || input.service_url || input.interactive || input.tty))
      throw new ShellRequestError('PROCESS_PURPOSE_CONFLICT', '探查不能用于交付、替代命令、常驻服务或交互进程。');
    if (input.tty) {
      input = { ...input, interactive: true };
      if (!Number.isInteger(input.cols ?? 100) || !Number.isInteger(input.rows ?? 28) ||
          (input.cols ?? 100) < 20 || (input.cols ?? 100) > 300 || (input.rows ?? 28) < 5 || (input.rows ?? 28) > 120)
        throw new ShellRequestError('PTY_DIMENSIONS', '终端尺寸应为 20–300 列，5–120 行。');
    }
    if (input.service_url !== undefined) {
      if (!scope.fullDisk && process.platform === 'darwin')
        throw new ShellRequestError('SERVICE_NETWORK_DISABLED', '当前项目沙箱不支持本地网络服务。');
      input = { ...input, service_url: serviceAddress(input.service_url, input.command) };
    }
    const before = input.outputs?.length ? await prepareOutputs(scope, input.outputs) : undefined;
    if (before) {
      signal?.throwIfAborted();
      if (this.closed) throw new ShellRequestError('SHELL_CLOSED', '命令执行器已关闭');
      input = { ...input, outputs: [...before.keys()] };
    }
    const timeout = milliseconds(input.timeout_ms, hour, 1, 24 * hour);
    const wait = input.interactive || input.yield_time_ms !== undefined
      ? milliseconds(input.yield_time_ms, 10000, 0, 30000) : undefined;
    this.prune();
    const live = [...this.jobs.values()].filter(j => !j.finished);
    const local = live.filter(j => j.matches(scope));
    const cwd = resolve(scope.root, input.cwd ?? '.');
    const duplicate = local.find(j =>
      j.request.command === input.command && resolve(scope.root, j.request.cwd ?? '.') === cwd &&
      !!j.request.interactive === !!input.interactive && !!j.request.tty === !!input.tty);
    if (duplicate) {
      duplicate.checkProtection(scope);
      const outputs = new Set(input.outputs);
      const original = new Set(duplicate.request.outputs);
      if (duplicate.request.service_url !== input.service_url ||
          original.size !== outputs.size || [...outputs].some(path => !original.has(path)) ||
          !!duplicate.request.probe !== !!input.probe || duplicate.request.replaces !== input.replaces)
        throw new ShellRequestError('PROCESS_PURPOSE_CONFLICT', '相同命令已在执行，不能更改其用途或交付文件。先核对 process_list。');
      duplicate.attach(scope);
      await duplicate.probe();
      return { ...duplicate.result(undefined, undefined, scope.archiveExits), reused: true };
    }
    if (live.length >= 32 || local.length >= 8)
      throw new ShellRequestError('PROCESS_CAPACITY', '并发进程已达上限，请用 process_list 检查运行任务');
    const job = new Job({ ...scope, protectedPaths: scope.protectedPaths?.slice() }, { ...input }, this.launch, timeout, before, signal);
    this.jobs.set(job.id, job);
    void job.done.then(() => {
      this.prune();
      if (this.jobs.has(job.id)) job.expiry = setTimeout(() => this.forget(job), hour).unref();
    });
    if (!input.background) await job.wait(wait, input.interactive ? 0 : undefined, signal, onOutput, scope.wakeSignal);
    signal?.throwIfAborted();
    if (!input.background && wait !== undefined && !scope.wakeSignal?.aborted) await job.probe();
    return { ...job.result(undefined, undefined, scope.archiveExits), reused: false };
  }

  hasPending(scope: ShellScope) {
    return [...this.jobs.values()].some(job => job.related(scope) && job.blocks);
  }
  resumePending(scope: ShellScope, previousRun: string) {
    for (const job of this.jobs.values())
      if (job.blocks && job.related({ ...scope, run: previousRun })) job.attach(scope);
  }
  pendingReceipts(scope: ShellScope) {
    return [...this.jobs.values()]
      .filter(job => job.related(scope) && job.blocks)
      .map(job => ({ ...job.receiptSummary(), total_chars: job.output.end }));
  }
  acknowledge(scope: ShellScope, details: unknown) {
    const receipt = details as { process_id?: unknown; status?: unknown; cursor?: unknown } | undefined;
    // A failed input attempt can include the terminal status but no log page.
    if (typeof receipt?.process_id !== 'string' || typeof receipt.cursor !== 'number') return;
    const job = this.jobs.get(receipt.process_id);
    if (job?.related(scope)) job.acknowledge(receipt.status);
  }
  // Subscribe only to current, non-interactive work. The first settlement
  // releases all listeners; the caller then harvests every available receipt.
  async waitForSettlement(scope: ShellScope, signal: AbortSignal) {
    const jobs = [...this.jobs.values()].filter(job => job.related(scope) && job.blocks &&
      !job.finished && !job.request.interactive);
    if (!jobs.length) return;
    const group = new AbortController();
    const wake = scope.wakeSignal;
    const release = wake ? AbortSignal.any([group.signal, wake]) : group.signal;
    try {
      await Promise.race(jobs.map(job => job.wait(undefined, undefined, signal, undefined, release)));
    } finally {
      group.abort();
    }
  }
  async acceptance(scope: ShellScope) {
    const tasks = [...this.jobs.values()].filter(job => job.related(scope));
    await Promise.all(tasks.map(job => job.probe()));
    const current = [...this.jobs.values()].filter(job => job.related(scope));
    return {
      blocked: current.filter(job => job.blocks).map(job => job.id),
      services: current.filter(job => job.ready).map(job => {
        const { process_id, service, goal_id, run_id } = job.summary();
        return { process_id, service, goal_id, run_id };
      }),
    };
  }
  list(scope: ShellScope) {
    this.prune();
    const processes = [...this.jobs.values()].filter(j => j.matches(scope)).reverse()
      .map(j => ({ ...j.summary(), pending: j.related(scope) && j.blocks }));
    return { processes };
  }

  async read(scope: ShellScope, input: ReadRequest, signal?: AbortSignal, update?: (text: string) => void) {
    signal?.throwIfAborted();
    const job = this.get(scope, input.process_id);
    job.output.validate(input.cursor, input.limit);
    const wait = milliseconds(input.yield_time_ms, 1000, 0, 30000);
    const completion = !job.request.interactive && wait !== 0 &&
      (input.wait_for === 'completion' || (input.wait_for === undefined &&
        input.cursor === undefined && input.limit === undefined && input.yield_time_ms === undefined));
    await job.wait(completion ? undefined : wait, completion ? undefined : input.cursor ?? job.output.position,
      signal, update, scope.wakeSignal);
    signal?.throwIfAborted();
    if (!completion && !scope.wakeSignal?.aborted) await job.probe();
    return job.result(input.cursor, input.limit, scope.archiveExits);
  }

  async write(scope: ShellScope, input: WriteRequest, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const wait = milliseconds(input.yield_time_ms, 1000, 0, 30000);
    const job = this.get(scope, input.process_id);
    // A background start returns its handle before startup completes.
    await job.wait(10000, 'startup', signal);
    signal?.throwIfAborted();
    job.checkProtection(scope);
    job.write(input.input, input.eof);
    await job.wait(wait, job.output.position, signal, undefined, scope.wakeSignal);
    return job.result(undefined, undefined, scope.archiveExits);
  }

  async takeover(scope: ShellScope, id: string, signal: AbortSignal, host: TerminalHost) {
    const job = this.get(scope, id);
    await job.wait(10000, 'startup', signal);
    job.checkProtection(scope);
    await host.authorize();
    const handoff = new TerminalHandoff(scope.owner, scope.run, host, data => job.write(data, false, true));
    this.handoffs.set(handoff.id, handoff);
    try {
      await job.takeover(handoff, host.emit, signal);
      return { ...job.result(undefined, undefined, scope.archiveExits), handoff: 'finished' };
    } finally {
      this.handoffs.delete(handoff.id);
    }
  }
  terminal(owner: string, run: string, action: TerminalAction) {
    const handoff = this.handoffs.get(action.id);
    if (!handoff) throw Object.assign(Error('终端接管已结束'), { statusCode: 409 });
    return handoff.exchange(owner, run, action);
  }

  async stop(scope: ShellScope, input: { process_id: string }) {
    const job = this.get(scope, input.process_id);
    job.stop('stopped');
    await job.done;
    return job.result(undefined, undefined, scope.archiveExits);
  }

  private async stopMatching(match: (scope: ShellScope) => boolean, forget: boolean) {
    const jobs = [...this.jobs.values()].filter(j => match(j.scope));
    for (const job of jobs) {
      if (forget) this.jobs.delete(job.id);
      job.stop('stopped');
    }
    await Promise.all(jobs.map(job => job.done));
    if (forget) for (const job of jobs) this.forget(job);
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
