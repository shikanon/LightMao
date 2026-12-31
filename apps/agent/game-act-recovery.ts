import type { ActLoopCheckpoint, ActLoopStamp } from './act-loop-watchdog.ts';

type Evidence = { name: string; stamp?: ActLoopStamp; failed?: boolean; reused?: boolean };

// Per-run only. An unchanged plan or library receipt is not project progress.
// Unknown effects invalidate the read cache, as in the general Act watchdog.
export class GameActRecovery {
  private seen = new Set<string>();
  private repeats = 0;
  private repeated = new Set<string>();
  private turns = 0;
  private planErrors = 0;
  private pending?: string;
  private retries = 0;
  private failures = 0;

  get skipPlan() {
    return this.planErrors >= 2;
  }
  get needsReview() {
    return !!this.pending;
  }
  get hint() {
    return [
      this.pending &&
        '隔离预检仍有问题：' +
          this.pending +
          '。根据最后一次写入回执做最小修复并复验，不要宣称通过。预检不替代正式试玩。',
      this.repeats >= 2 &&
        '重复操作未带来新证据。停止重复列目录或改计划，利用已有结果执行下一项具体工作。需要更多源码时换用不同范围。',
      this.skipPlan && '计划连续校验失败，本轮不再调用 update_plan，直接执行用户要求的项目操作。',
    ]
      .filter(Boolean)
      .join('\n');
  }

  report(problem?: string) {
    this.pending = problem;
    this.failures = problem ? this.failures + 1 : 0;
    if (!problem) this.retries = 0;
  }

  finish(terminal: boolean): 'retry' | string | undefined {
    if (!this.pending) return;
    if (this.failures >= 5 || (terminal && this.retries++ >= 2))
      return '隔离试玩未通过，已停止自动修复。' + this.pending;
    if (terminal) return 'retry';
  }

  observe(calls: Evidence[]): ActLoopCheckpoint | undefined {
    this.turns++;
    if (!calls.length) return;
    let novel = false,
      effect = false;
    const additions = new Set<string>();
    for (const call of calls) {
      if (call.name === 'update_plan') {
        if (call.failed) this.planErrors++;
        else if (!this.skipPlan) this.planErrors = 0;
      } else if (call.name === 'prepare_frontend_engine' && call.reused) {
        continue;
      } else if (call.stamp) {
        if (!this.seen.has(call.stamp.sha256)) novel = true;
        additions.add(call.stamp.sha256);
      } else {
        effect = true;
      }
    }
    if (effect) this.seen.clear();
    else for (const sha of additions) this.seen.add(sha);
    if (this.seen.size > 2048) this.seen.clear();
    if (effect || novel) {
      this.repeats = 0;
      this.repeated.clear();
      return;
    }
    for (const call of calls) this.repeated.add(call.name);
    this.repeats++;
    if (this.repeats !== 2 && this.repeats < 6) return;
    return {
      turn: this.turns,
      interval: 1,
      decision: this.repeats >= 6 ? 'stop' : 'continue',
      consecutiveRepeatedTurns: this.repeats,
      requiredRepeatedTurns: 6,
      repeatedTools: [...this.repeated].sort(),
    };
  }
}
