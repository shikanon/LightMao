import { monthWindow } from '../../packages/shared/account.ts';
import { amount, scale } from '../../packages/shared/pricing.ts';
import type { Store } from '../../packages/shared/store.ts';

// OSS Standard LRS, mainland China. One sample per hour, 30 days per pricing month.
// https://help.aliyun.com/zh/oss/storage-fees
const fenPerGB = 12;
const hourMs = 3600000;
const divisor = 100n * 720n * 1024n ** 3n;
const meterKind = 'storage-meter';
const billKind = 'storage-month';
interface Meter {
  id: string;
  hour: number;
  bytes: number;
  remainder: string;
  unpaid: string;
}
interface Bill {
  id: string;
  byteHours: string;
  accrued: string;
  deducted: string;
}

export class StorageBilling {
  constructor(
    private readonly store: Store,
    private readonly clock: () => number,
    private readonly metered: (owner: string) => boolean,
    private readonly rate: () => number,
    private readonly debit: (owner: string, at: number, units: bigint) => bigint,
  ) {}

  // For existing installations the first sample starts now. Never infer historic
  // occupancy from creation dates. Local assets and unconfirmed PUTs are excluded.
  initialize() {
    const owners = this.store.db
      .prepare(
        `SELECT DISTINCT owner FROM records WHERE
      kind='asset' AND json_extract(data,'$.object.driver')='oss'
      UNION SELECT owner FROM records WHERE kind='storage-meter'`,
      )
      .all();
    for (const { owner } of owners) this.sync(String(owner));
  }

  settleAll() {
    for (const meter of this.store.list<Meter>(meterKind))
      if (meter.bytes || meter.unpaid !== '0') this.settle(meter.id);
  }

  // Recalculate after publishing (including reconciliation) or purging in the
  // same SQLite transaction as the asset change. Trash still occupies OSS.
  sync(owner: string) {
    const row = this.store.db
      .prepare(
        `SELECT SUM(json_extract(data,'$.size')) AS bytes
      FROM records WHERE kind='asset' AND owner=? AND json_extract(data,'$.object.driver')='oss'`,
      )
      .get(owner);
    this.settle(owner, Number(row?.bytes ?? 0));
  }

  private bill(owner: string, at: number): Bill {
    const id = owner + ':' + monthWindow(at).start;
    return (
      this.store.get<Bill>(billKind, id, owner) ?? {
        id,
        byteHours: '0',
        accrued: '0',
        deducted: '0',
      }
    );
  }

  settle(owner: string, bytes?: number) {
    const now = this.clock();
    const hour = Math.floor(now / hourMs);
    const read = () => this.store.get<Meter>(meterKind, owner, owner);
    const current = read();
    if (
      bytes === undefined &&
      (!current || (current.unpaid === '0' && (!current.bytes || current.hour >= hour)))
    )
      return current;
    const ownTransaction = !this.store.db.isTransaction;
    if (ownTransaction) this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const meter = read() ?? { id: owner, hour, bytes: 0, unpaid: '0', remainder: '0' };
      const enabled = this.metered(owner);
      let debt = BigInt(meter.unpaid);
      if (enabled && (meter.bytes || debt)) {
        const rate = BigInt(this.rate()) * BigInt(fenPerGB) * scale;
        let carry = BigInt(meter.remainder);
        let bill: Bill | undefined;
        const month = (at: number) => {
          if (bill && bill.id === owner + ':' + monthWindow(at).start) return bill;
          if (bill) this.store.put(billKind, owner, bill);
          return (bill = this.bill(owner, at));
        };
        // Charge the balance valid at the end of each completed hour, including
        // across plan changes or a restart. Sub-unit fractions survive purges.
        if (meter.bytes)
          for (let h = meter.hour; h < hour; h++) {
            const at = (h + 1) * hourMs - 1;
            const receipt = month(at);
            const numerator = BigInt(meter.bytes) * rate + carry;
            const units = numerator / divisor;
            carry = numerator % divisor;
            receipt.byteHours = String(BigInt(receipt.byteHours) + BigInt(meter.bytes));
            receipt.accrued = String(BigInt(receipt.accrued) + units);
            debt += units;
            const paid = this.debit(owner, at, debt);
            receipt.deducted = String(BigInt(receipt.deducted) + paid);
            debt -= paid;
          }
        if (debt) {
          const paid = this.debit(owner, now, debt);
          if (paid) {
            const receipt = month(now);
            receipt.deducted = String(BigInt(receipt.deducted) + paid);
            debt -= paid;
          }
        }
        if (bill) this.store.put(billKind, owner, bill);
        meter.remainder = String(carry);
      }
      meter.hour = Math.max(meter.hour, hour);
      meter.bytes = enabled ? (bytes ?? meter.bytes) : 0;
      meter.unpaid = String(debt);
      this.store.put(meterKind, owner, meter);
      if (ownTransaction) this.store.db.exec('COMMIT');
      return meter;
    } catch (err) {
      if (ownTransaction) this.store.db.exec('ROLLBACK');
      throw err;
    }
  }

  info(owner: string) {
    const meter = this.settle(owner);
    const bill = this.bill(owner, this.clock());
    return {
      metered: this.metered(owner),
      yuanPerGBMonth: fenPerGB / 100,
      foodPerYuan: this.rate(),
      bytes: meter?.bytes ?? 0,
      monthYuan: (Number(bill.byteHours) * fenPerGB) / Number(divisor),
      deductedFood: amount(BigInt(bill.deducted)),
      unpaidFood: amount(BigInt(meter?.unpaid ?? '0')),
    };
  }
}
