import { setTimeout as wait } from 'node:timers/promises';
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
    private manager: Pick<ShellProcesses, 'pendingReceipts' | 'acceptance'>,
    private scope: ShellScope,
  ) {}

  hint() {
    const pending = this.manager.pendingReceipts(this.scope);
    const receipts = [...this.receipts.values()];
    return [
      pending.length &&
        (this.previous ? '命令尚未取得终态回执或服务未就绪。' : '') +
          '待核验进程（仅本次任务）。用 process_read 逐一核对，原样复制 process_id，不要重提命令。其他进程退出不能替代。' +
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
    await this.manager.acceptance(this.scope);
    let pending = this.manager.pendingReceipts(this.scope);
    // Give short non-interactive jobs a chance to settle when a response
    // races exit. Waiting does not consume any process output.
    const until = Date.now() + (this.previous ? 30_000 : 750);
    while (
      Date.now() < until &&
      !pending.some(terminal) &&
      pending.some((job) => job.purpose === 'command' && !job.interactive)
    ) {
      await wait(150, undefined, { signal });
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
