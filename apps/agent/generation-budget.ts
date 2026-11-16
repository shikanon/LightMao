import type { Store } from '../../packages/shared/store.ts';
import type { GenerationKind } from '../../packages/shared/types.ts';

const generationLabels = { image: '图片', video: '视频', audio: '音频' } as const;
export interface GenerationNotStartedReceipt {
  code: 'MEDIA_CAPACITY_WAIT' | 'MEDIA_RATE_WAIT';
  submission: 'not_started';
  requestId: string;
  retryAfterMs: number;
}
type GenerationReceipt = string | { requestId: string; status: string };
type Reservation = {
  id: string;
  scope: string;
  kind: GenerationKind;
  submitted: boolean;
  acknowledged?: boolean;
  lastNotStarted?: GenerationNotStartedReceipt & { at: string };
  needsReconciliation?: boolean;
  at: string;
};
export class GenerationBudgetExceeded extends Error {}
export class GenerationIntentRecorded extends Error {
  constructor(
    readonly uncertain: boolean,
    readonly requestIds: readonly string[] = [],
  ) {
    super('同一媒体请求已有提交或仍由原调用执行；先核对原requestId和已有任务，不自动重提。');
  }
}
/** One ledger per owner/Goal, shared by the main Agent and every isolated worker. */
export class GenerationBudget {
  private reservations = new Map<string, Reservation>();
  private claimed = new Set<string>();
  private claimedLayerSources = new Set<string>();
  private queue = Promise.resolve();
  constructor(
    private scope = 'local',
    private store?: Store,
    private owner = 'local',
  ) {
    for (const row of store?.list<Reservation>('generation-budget-reservation', owner) || [])
      if (
        row.scope === scope &&
        !(row.submitted === false && this.validNotStarted(row.id, row.lastNotStarted))
      )
        this.reservations.set(row.id, row);
  }
  claimLayerSource(sha256: string) {
    if (this.claimedLayerSources.has(sha256)) return;
    this.claimedLayerSources.add(sha256);
    return () => this.claimedLayerSources.delete(sha256);
  }
  private validNotStarted(id: string, receipt?: GenerationNotStartedReceipt) {
    return (
      !!receipt &&
      receipt.requestId === id &&
      receipt.submission === 'not_started' &&
      ['MEDIA_CAPACITY_WAIT', 'MEDIA_RATE_WAIT'].includes(receipt.code) &&
      Number.isInteger(receipt.retryAfterMs) &&
      receipt.retryAfterMs >= 1 &&
      receipt.retryAfterMs <= 60000
    );
  }
  acknowledge(id: string, resolved = false) {
    const row = this.reservations.get(id);
    if (!row) return;
    const needsReconciliation =
      !resolved && (row.needsReconciliation || (!row.acknowledged && !this.claimed.has(id)));
    if (row.acknowledged && !!row.needsReconciliation === !!needsReconciliation) return;
    const known = {
      ...row,
      submitted: true,
      acknowledged: true,
      needsReconciliation: !!needsReconciliation,
    };
    this.store?.put('generation-budget-reservation', this.owner, known);
    this.reservations.set(id, known);
  }
  private unresolved(kind: GenerationKind, except?: string) {
    return [...this.reservations.values()].filter(
      (row) =>
        row.kind === kind &&
        row.id !== except &&
        row.submitted &&
        (!row.acknowledged || row.needsReconciliation) &&
        !this.claimed.has(row.id),
    );
  }
  pending(receipts: ReadonlySet<string>) {
    for (const id of receipts) this.acknowledge(id);
    return [...this.reservations.values()].filter((r) => r.submitted && !r.acknowledged);
  }
  async reserve(
    kind: GenerationKind,
    id: string,
    limit: number | undefined,
    receipts: () => Promise<GenerationReceipt[]>,
  ) {
    const prior = this.queue;
    let unlock!: () => void;
    this.queue = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    await prior;
    try {
      if (this.reservations.has(id) && this.reservations.get(id)!.kind !== kind)
        throw Error('同一媒体意图不能更换任务类型');
      const existing = this.reservations.get(id);
      if (this.claimed.has(id) || existing?.submitted)
        throw new GenerationIntentRecorded(
          !!existing?.submitted && (!existing.acknowledged || !!existing.needsReconciliation),
          [id],
        );
      let received: GenerationReceipt[] = [];
      try {
        if (limit !== undefined || this.unresolved(kind).length) received = await receipts();
      } catch (error) {
        const unknown = this.unresolved(kind);
        if (unknown.length)
          throw new GenerationIntentRecorded(
            true,
            unknown.map((row) => row.id),
          );
        throw error;
      }
      // New tool-call IDs cannot evade a finished/restarted unknown submission.
      // Active claimed calls are intentionally excluded, preserving real parallelism.
      for (const row of this.unresolved(kind)) {
        const receipt = received.find(
          (value) => typeof value !== 'string' && value.requestId === row.id,
        );
        if (
          receipt &&
          typeof receipt !== 'string' &&
          ['completed', 'failed'].includes(receipt.status)
        )
          this.acknowledge(row.id, true);
        else throw new GenerationIntentRecorded(true, [row.id]);
      }
      const submitted = received.map((value) =>
        typeof value === 'string' ? value : value.requestId,
      );
      const intents = new Set([
        ...submitted,
        ...[...this.reservations.values()].filter((r) => r.kind === kind).map((r) => r.id),
        id,
      ]);
      if (limit !== undefined && intents.size > limit)
        throw new GenerationBudgetExceeded(
          `当前Goal的${generationLabels[kind]}任务额度已用满（上限${limit}）；本次未提交。请复用现有任务和产物，或由用户明确增加媒体预算。`,
        );
      this.reservations.set(
        id,
        this.reservations.get(id) || {
          id,
          scope: this.scope,
          kind,
          submitted: false,
          at: new Date().toISOString(),
        },
      );
      this.claimed.add(id);
    } finally {
      unlock();
    }
    return {
      submitting: () => {
        const unknown = this.unresolved(kind, id);
        if (unknown.length)
          throw new GenerationIntentRecorded(
            true,
            unknown.map((row) => row.id),
          );
        const row = { ...this.reservations.get(id)!, submitted: true };
        this.store?.put('generation-budget-reservation', this.owner, row);
        this.reservations.set(id, row);
      },
      notStarted: (receipt: GenerationNotStartedReceipt) => {
        const current = this.reservations.get(id);
        if (!current || current.acknowledged || !this.validNotStarted(id, receipt))
          throw Error('媒体未开始回执与当前提交意图不符，不能解除未知提交');
        const row = {
          ...current,
          submitted: false,
          needsReconciliation: false,
          lastNotStarted: { ...receipt, at: new Date().toISOString() },
        };
        this.store?.put('generation-budget-reservation', this.owner, row);
        this.reservations.set(id, row);
      },
      release: () => {
        // Once a POST could have crossed the boundary, retain its charge intent.
        // A response timeout or a server restart must not create a free retry.
        if (!this.reservations.get(id)?.submitted) {
          this.store?.remove('generation-budget-reservation', id, this.owner);
          this.reservations.delete(id);
        } else {
          const row = this.reservations.get(id)!;
          if (!row.acknowledged) {
            const uncertain = { ...row, needsReconciliation: true };
            this.store?.put('generation-budget-reservation', this.owner, uncertain);
            this.reservations.set(id, uncertain);
          }
        }
        this.claimed.delete(id);
      },
    };
  }
}
