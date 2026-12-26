import { contentMedia } from '../../../../packages/shared/content-creation';
import { useState } from 'react';
import { api, post } from '../../../../packages/ui/api';
import { AccountLoad, useAccountResource } from '../../../../packages/ui/account-view';
import { formatTime } from '../../../../packages/ui/UI';
import type {
  PriceVersion,
  PriceBook,
  PriceSummary,
  ModelPrice,
  PriceUnit,
  Rate,
} from '../../../../packages/shared/pricing';
import './model-prices.css';

const path = '/api/admin/billing/prices';
type Catalog = {
  current: PriceVersion;
  configured: string[];
  history: Pick<PriceVersion, 'revision' | 'at' | 'note' | 'actor'>[];
};
const units = {
  tokens: '元 / 百万 Token',
  video: '元 / 百万视频 Token',
  image: '元 / 张',
  minute: '元 / 分钟',
};
const blank = () => ({ input: 0, cached: 0, output: 0 });
const pick = ({ models, foodPerYuan, multiplier, quiet }: PriceVersion): PriceBook => ({
  models,
  foodPerYuan,
  multiplier,
  quiet,
});
export function ModelPrices({ version }: { version: number }) {
  const [refresh, setRefresh] = useState(0);
  const result = useAccountResource<Catalog>(path, version + refresh);
  return result?.data ? (
    <Editor
      key={result.data.current.revision}
      data={result.data}
      reload={() => setRefresh((n) => n + 1)}
    />
  ) : (
    <AccountLoad error={result?.error} />
  );
}

function Editor({ data, reload }: { data: Catalog; reload: () => void }) {
  const { current } = data;
  const [book, setBook] = useState(() => pick(current));
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [summary, setSummary] = useState<PriceSummary[]>();
  const [index, setIndex] = useState(0);
  const [id, setId] = useState('');
  const [unit, setUnit] = useState<PriceUnit>('tokens');
  const row = book.models[index];
  const change = (patch: Partial<PriceBook>) => {
    setBook({ ...book, ...patch });
    setSummary(undefined);
    setError('');
  };
  const update = (patch: Partial<ModelPrice>) =>
    change({ models: book.models.map((m, i) => (i === index ? { ...m, ...patch } : m)) });
  const missing = data.configured.filter((m) => !book.models.some((r) => r.model === m));
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const restore = async (revision: number) => {
    const old = await api<PriceVersion>(path + '/' + revision);
    const models = old.models.concat(
      current.models.filter((m) => !old.models.some((o) => o.model === m.model)),
    );
    setIndex(0);
    change({ ...pick(old), models });
    setNote('恢复 v' + revision + ' 的价格，保留后来新增的模型');
  };
  const editor = (key: 'rates' | 'offPeak') => {
    const rows = row[key];
    if (!rows) return null;
    const write = (list: Rate[]) => update({ [key]: list });
    const food = (n: number) =>
      n === undefined
        ? '—'
        : (n * book.foodPerYuan * (row.multiplier ?? book.multiplier)).toLocaleString('zh-CN', {
            maximumFractionDigits: 8,
          });
    return (
      <div className="rate-editor">
        <h4>
          {key === 'rates' ? '常规 / 高峰' : '空闲时段'} · {units[row.unit]}
        </h4>
        {rows.map((r, i) => {
          const field = (name: keyof Rate, label: string, optional = false) => (
            <label>
              {label}
              <input
                type="number"
                required={!optional}
                min={name === 'upTo' ? 1 : 0}
                step={name === 'upTo' ? 1 : 0.0001}
                placeholder={optional ? '未配置' : undefined}
                value={r[name] ?? ''}
                onChange={(e) =>
                  write(
                    rows.map((v, j) =>
                      i === j || (row.unit === 'image' && name === 'input')
                        ? {
                            ...v,
                            [name]: e.target.value === '' ? undefined : Number(e.target.value),
                          }
                        : v,
                    ),
                  )
                }
              />
            </label>
          );
          return (
            <div key={i}>
              <div className="rate-row">
                {i < rows.length - 1 ? (
                  field('upTo', row.unit === 'image' ? '像素上限（含）' : '输入 Token 上限（含）')
                ) : rows.length > 1 ? (
                  <small>其余用量</small>
                ) : null}
                {row.unit === 'tokens' && (
                  <>
                    {field('input', '输入')}
                    {field('cached', '缓存命中')}
                    {field('audio', '音频输入', true)}
                    {field('cachedAudio', '音频缓存', true)}
                  </>
                )}
                {row.unit === 'image' && i === 0 && field('input', row.model === contentMedia.image.modelId ? '每张参考图' : '第 2 张起每张参考图')}
                {field('output', '输出')}
                {row.unit === 'image' && field('layer', '分层输出', true)}
                {i < rows.length - 1 && (
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => write(rows.filter((_, j) => i !== j))}
                  >
                    移除档位
                  </button>
                )}
              </div>
              <p className="form-hint">
                折合
                {row.unit === 'tokens'
                  ? '每百万 Token'
                  : row.unit === 'image'
                    ? '每张'
                    : row.unit === 'video'
                      ? '每百万视频 Token'
                      : '每分钟'}{' '}
                ·{' '}
                {row.unit === 'tokens' && (
                  <>
                    输入 {food(r.input)} · 缓存命中 {food(r.cached)} ·{' '}
                  </>
                )}
                输出 {food(r.output)} 猫粮
              </p>
            </div>
          );
        })}
        {['tokens', 'image'].includes(row.unit) && rows.length < 12 && (
          <button
            type="button"
            className="button secondary"
            onClick={() =>
              write([
                ...rows.slice(0, -1),
                {
                  ...rows.at(-1)!,
                  upTo: (rows.at(-2)?.upTo ?? 0) + (row.unit === 'tokens' ? 32000 : 1000000),
                },
                rows.at(-1)!,
              ])
            }
          >
            ＋ 增加档位
          </button>
        )}
      </div>
    );
  };
  return (
    <div className="price-editor">
      <header>
        <div>
          <h2>模型计价</h2>
          <p className="form-hint">
            当前 v{current.revision} · {formatTime(current.at)} · {current.note}
          </p>
        </div>
        <button
          className="button secondary"
          disabled={busy}
          onClick={() => {
            setBook(pick(current));
            setIndex(0);
            setNote('');
            setSummary(undefined);
            setError('');
            reload();
          }}
        >
          重新载入
        </button>
      </header>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!note.trim()) {
            setError('请填写变更说明');
            return;
          }
          void run(async () => {
            await post(path, { book, revision: current.revision, note });
            reload();
          });
        }}
      >
        <fieldset disabled={busy}>
          <section>
            <h3>人民币换算</h3>
            <div className="rate-row">
              <label>
                每 1 元兑换猫粮
                <input
                  type="number"
                  min="1"
                  step="1"
                  max="100000"
                  value={book.foodPerYuan || ''}
                  required
                  onChange={(e) => change({ foodPerYuan: Number(e.target.value) })}
                />
              </label>
              <label>
                默认成本倍率
                <input
                  type="number"
                  required
                  min=".0001"
                  max="100"
                  step=".0001"
                  value={book.multiplier || ''}
                  onChange={(e) => change({ multiplier: Number(e.target.value) })}
                />
              </label>
              <label className="rate-check">
                <input
                  type="checkbox"
                  checked={!!book.quiet}
                  onChange={(e) =>
                    change({ quiet: e.target.checked ? { start: '', end: '' } : undefined })
                  }
                />
                启用分时计费（北京时间）
              </label>
              {book.quiet &&
                (['start', 'end'] as const).map((k) => (
                  <label key={k}>
                    {k === 'start' ? '空闲开始' : '空闲结束（不含）'}
                    <input
                      type="time"
                      required
                      value={book.quiet![k]}
                      onChange={(e) => change({ quiet: { ...book.quiet!, [k]: e.target.value } })}
                    />
                  </label>
                ))}
            </div>
            <p className="form-hint">
              每元成本默认扣 {book.foodPerYuan * book.multiplier}{' '}
              猫粮。兑换比例也会更新新订单的套餐原价，已有订单和余额不变。未启用分时或未配置空闲价时使用常规价格。
            </p>
          </section>
          <section>
            <h3>模型单价 · {book.models.length} 个模型</h3>
            {missing.length > 0 && (
              <p className="admin-error">待配置的模型：{missing.join('、')}</p>
            )}
            <div className="rate-row">
              <label className="price-id">
                实际调用的模型 ID
                <select value={index} onChange={(e) => setIndex(Number(e.target.value))}>
                  {book.models.map((m, i) => (
                    <option key={m.model} value={i}>
                      {m.model}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                独立倍率（留空跟随默认）
                <input
                  type="number"
                  min=".0001"
                  max="100"
                  step=".0001"
                  placeholder={String(book.multiplier)}
                  value={row.multiplier ?? ''}
                  onChange={(e) =>
                    update({ multiplier: e.target.value ? Number(e.target.value) : undefined })
                  }
                />
              </label>
              <label className="rate-check">
                <input
                  type="checkbox"
                  checked={!!row.offPeak}
                  onChange={(e) => update({ offPeak: e.target.checked ? row.rates : undefined })}
                />
                配置空闲价
              </label>
            </div>
            {editor('rates')}
            {editor('offPeak')}
            <details>
              <summary>新增模型</summary>
              <div className="rate-row">
                <label className="price-id">
                  新模型 ID
                  <input
                    value={id}
                    onChange={(e) => setId(e.target.value)}
                    placeholder="填写供应商的完整模型 ID"
                  />
                </label>
                <label>
                  计价单位
                  <select value={unit} onChange={(e) => setUnit(e.target.value as PriceUnit)}>
                    {Object.entries(units).map(([k, label]) => (
                      <option value={k} key={k}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="button secondary"
                  disabled={!id.trim() || book.models.some((m) => m.model === id.trim())}
                  onClick={() => {
                    change({
                      models: [...book.models, { model: id.trim(), unit, rates: [blank()] }],
                    });
                    setIndex(book.models.length);
                    setId('');
                  }}
                >
                  加入草稿
                </button>
              </div>
            </details>
          </section>
          <section>
            <header>
              <h3>用量试算</h3>
              <button
                type="button"
                className="button secondary"
                onClick={() =>
                  void run(async () =>
                    setSummary(await post<PriceSummary[]>(path + '/preview', book)),
                  )
                }
              >
                用草稿价格重算
              </button>
            </header>
            <p className="form-hint">
              最近 10,000
              条已结束的请求，按请求开始时间试算。缺少单价或计量明细的记录单独统计，不修改历史账单。
            </p>
            {summary && (
              <div className="price-scroll">
                <table>
                  <thead>
                    <tr>
                      {['模型', '请求', '未能试算', '成本（元）', '应扣猫粮'].map((t) => (
                        <th key={t}>{t}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {summary.map((s) => (
                      <tr key={s.model}>
                        <td>{s.model}</td>
                        <td>{s.requests}</td>
                        <td>{s.missing}</td>
                        <td>{s.costYuan.toFixed(8)}</td>
                        <td>{s.food.toFixed(8)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!summary.length && <p>还没有调用记录</p>}
              </div>
            )}
          </section>
          <div className="rate-row">
            <label className="price-id">
              变更说明
              <input
                maxLength={160}
                required
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="例如，更新供应商常规推理单价"
              />
            </label>
            <button className="button primary" type="submit">
              发布 v{current.revision + 1} 并立即生效
            </button>
          </div>
          {error && (
            <p className="admin-error" role="alert">
              {error}
            </p>
          )}
        </fieldset>
      </form>
      <section>
        <h3>版本记录</h3>
        <p className="form-hint">
          恢复时先载入草稿，发布后生成新版本。运行中的请求仍按原版本结算。
        </p>
        {data.history.map((v) => (
          <header key={v.revision}>
            <span>
              v{v.revision} · {formatTime(v.at)} · {v.note}
              <small className="form-hint">发布人 {v.actor}</small>
            </span>
            {v.revision !== current.revision && (
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => void run(() => restore(v.revision))}
              >
                载入此版本
              </button>
            )}
          </header>
        ))}
      </section>
    </div>
  );
}
