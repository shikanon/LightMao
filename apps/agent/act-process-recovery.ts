import type { ShellProcesses, ShellScope } from './shell-processes.ts';

type Pending = ReturnType<ShellProcesses['pendingReceipts']>[number];
type Receipt = Pick<Pending, 'process_id' | 'status' | 'exit_code' | 'total_chars'> & {
  ref: string;
  failed: boolean;
  has_more: boolean;
};
const terminal = (job: Pending) =>
  job.purpose === 'command' &&
  (job.status === 'exited' || job.status === 'failed' || job.status === 'timed_out');

// Host metadata only. Command output belongs in the tool archive, never the system prompt.
export class ActProcessRecovery {
  private previous = '';
  private retries = 0;
  private receipts = new Map<string, Receipt>();

  constructor(
    private manager: Pick<ShellProcesses, 'pendingReceipts' | 'acceptance' | 'waitForSettlement'>,
    private scope: ShellScope,
  ) {}

  hint() {
    const pending = this.manager.pendingReceipts(this.scope);
    const receipts = [...this.receipts.values()];
    return [
      pending.length &&
        (this.previous ? '命令尚未取得终态回执或服务未就绪。' : '') +
          '待核验进程（仅本次任务）。独立工作完成后用 process_read 只传完整 process_id，宿主会等待完成。无需轮询或重提命令。其他进程退出不能替代。' +
          JSON.stringify(pending.map(({ elapsed_ms: _, ...job }) => job)),
      receipts.length &&
        '宿主已自动收取以下终态回执。按需用 read_tool_result 读取 ref，或用 process_read 按原编号和 cursor 分页核对。退出码不证明业务结果。' +
          JSON.stringify(receipts.slice(-16)),
    ]
      .filter(Boolean)
      .join('\n');
  }

  async check(
    signal: AbortSignal,
    collect: (jobs: Pending[]) => Promise<Receipt[]>,
    hasNewInput: () => boolean = () => false,
  ) {
    signal.throwIfAborted();
    await this.manager.acceptance(this.scope);
    signal.throwIfAborted();
    let pending = this.manager.pendingReceipts(this.scope);
    // A draft races ongoing work. Sleep on the scoped completion event, not
    // stdout changes. Never wait on a process that needs interactive input.
    if (!hasNewInput() && pending.length && !pending.some(job => terminal(job) || job.interactive)) {
      await this.manager.waitForSettlement(this.scope, signal);
      signal.throwIfAborted();
      if (hasNewInput()) return { action: 'continue' as const };
      pending = this.manager.pendingReceipts(this.scope);
    }
    const finished = pending.filter(terminal);
    const collected = finished.length ? await collect(finished) : [];
    for (const receipt of collected) this.receipts.set(receipt.process_id, receipt);
    pending = this.manager.pendingReceipts(this.scope);
    const blocked = pending.map((job) => job.process_id);
    // Progress is a change in output or state, not just elapsed time.
    // An interactive prompt may produce a banner while waiting for the same
    // input. It must not keep an unattended conversation running.
    const key = JSON.stringify(
      pending.map((job) =>
        job.interactive ? [job.process_id] : [job.process_id, job.status, job.total_chars],
      ),
    );
    const stalled = this.previous === key || this.retries >= 4;
    this.previous = blocked.length ? key : '';
    this.retries = blocked.length ? this.retries + 1 : 0;
    // Always give the model a chance to interpret a newly collected result,
    // including failures. Never release the draft written before that result.
    if (collected.length || hasNewInput()) return { action: 'continue' as const };
    if (!blocked.length) return;
    if (!stalled) return { action: 'continue' as const };
    return { action: 'end' as const, blocked };
  }
}
