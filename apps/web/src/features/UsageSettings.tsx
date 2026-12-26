import { useEffect, useRef, useState } from 'react';
import { Activity, Blocks, Brain } from 'lucide-react';
import type {
  AccountUsage,
  BillingOverview,
  DeviceActivity,
  TokenDay,
} from '../../../../packages/shared/account';
import { AccountLoad, number, useAccountResource } from './account-view';

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const modes = ['每日', '每周', '累计'] as const;
type Mode = (typeof modes)[number];

function dayValue(d: TokenDay) {
  return d.measured
    ? `${number(d.tokens)} Token${d.requests > d.measured ? '（部分调用无用量）' : ''}`
    : d.requests
      ? '无 Token 回执'
      : '无调用';
}

function DailyActivity({ days }: { days: TokenDay[] }) {
  const offset = (new Date(`${days[0].day}T00:00:00Z`).getUTCDay() + 6) % 7;
  const [picked, pick] = useState(days.length - 1);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = scroller.current;
    if (element) element.scrollLeft = element.scrollWidth;
  }, []);
  const max = Math.max(1, ...days.map((d) => d.tokens));
  return (
    <>
      <div className="account-chart-scroll" ref={scroller}>
        <div className="account-calendar">
          <div className="account-calendar-axis" aria-hidden="true">
            <span>一</span>
            <span>三</span>
            <span>五</span>
            <span>日</span>
          </div>
          <div className="account-calendar-body">
            <div className="account-months" aria-hidden="true">
              {days.map(
                ({ day }, i) =>
                  (day.endsWith('-01') || i === 0) && (
                    <span key={day} style={{ gridColumn: Math.floor((i + offset) / 7) + 1 }}>
                      {Number(day.slice(5, 7))}月
                    </span>
                  ),
              )}
            </div>
            <div
              className="account-heatmap"
              role="group"
              aria-label="近 52 周每日 Token；用方向键选择日期"
            >
              {Array.from({ length: offset }, (_, i) => (
                <span key={`pad-${i}`} />
              ))}
              {days.map((d, i) => {
                const tone =
                  d.tokens > 0
                    ? Math.ceil((d.tokens / max) ** 0.45 * 4)
                    : d.requests > d.measured
                      ? 'unknown'
                      : 0;
                const label = `${d.day}：${dayValue(d)}`;
                return (
                  <button
                    key={d.day}
                    ref={(el) => {
                      buttons.current[i] = el;
                    }}
                    type="button"
                    tabIndex={i === picked ? 0 : -1}
                    aria-label={label}
                    aria-pressed={i === picked}
                    data-tooltip={label}
                    data-tone={tone}
                    onFocus={() => pick(i)}
                    onClick={() => pick(i)}
                    onKeyDown={(event) => {
                      const movement = { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 }[
                        event.key
                      ];
                      if (!movement) return;
                      event.preventDefault();
                      buttons.current[
                        Math.min(days.length - 1, Math.max(0, i + movement))
                      ]?.focus();
                    }}
                  />
                );
              })}
            </div>
          </div>
        </div>
      </div>
      <div className="account-chart-caption">
        <span>
          {days[picked].day} · {dayValue(days[picked])}
        </span>
        <span className="account-legend">
          少
          {[0, 1, 2, 3, 4].map((i) => (
            <i key={i} data-tone={i} />
          ))}
          多
        </span>
      </div>
    </>
  );
}

function WeeklyActivity({ usage, cumulative }: { usage: AccountUsage; cumulative: boolean }) {
  const start = Math.max(0, usage.days.length - 84);
  const [selected, setSelected] = useState<number>();
  let total =
    usage.tokensBeforeWindow + usage.days.slice(0, start).reduce((sum, d) => sum + d.tokens, 0);
  const groups: {
    first: string;
    last: string;
    tokens: number;
    requests: number;
    measured: number;
  }[] = [];
  for (let index = start; index < usage.days.length; index += 7) {
    const slice = usage.days.slice(index, index + 7);
    const tokens = slice.reduce((sum, d) => sum + d.tokens, 0);
    total += tokens;
    groups.push({
      first: slice[0].day,
      last: slice.at(-1)!.day,
      tokens: cumulative ? total : tokens,
      requests: slice.reduce((sum, d) => sum + d.requests, 0),
      measured: slice.reduce((sum, d) => sum + d.measured, 0),
    });
  }
  const max = Math.max(1, ...groups.map((group) => group.tokens));
  const caption = (group: (typeof groups)[number]) =>
    `${group.first} 至 ${group.last} · ${cumulative ? `累计 ${number(group.tokens)} Token` : dayValue({ ...group, day: group.last })}`;
  const current = groups[selected ?? groups.length - 1];
  return (
    <>
      <div
        className="account-bars"
        role="group"
        aria-label={cumulative ? '最近 12 周累计 Token' : '最近 12 周每周 Token'}
      >
        {groups.map((group, i) => (
          <button
            type="button"
            key={group.first}
            aria-label={caption(group)}
            aria-pressed={current === group}
            data-tooltip={caption(group)}
            onFocus={() => setSelected(i)}
            onClick={() => setSelected(i)}
          >
            <span
              aria-hidden="true"
              style={{ height: `${Math.max(3, (group.tokens / max) * 100)}%` }}
            />
          </button>
        ))}
      </div>
      <div className="account-chart-caption">
        <span>{caption(current)}</span>
        <span>近 12 周</span>
      </div>
    </>
  );
}

function TokenActivity({ data }: { data: AccountUsage }) {
  const [mode, setMode] = useState<Mode>('每日');
  return (
    <article className="account-card">
      <div className="account-card-heading">
        <div>
          <h3>
            <Activity size={17} /> Token 活跃度
          </h3>
          <p>
            北京时间 ·{' '}
            {data.measured === data.requests
              ? `调用 ${number(data.requests)} 次`
              : `已统计 ${number(data.measured)} / ${number(data.requests)} 次`}
          </p>
        </div>
        <div className="account-segments" role="group" aria-label="活跃度视图">
          {modes.map((name) => (
            <button
              type="button"
              key={name}
              aria-pressed={mode === name}
              onClick={() => setMode(name)}
            >
              {name}
            </button>
          ))}
        </div>
      </div>
      {!!data.days.length &&
        (mode === '每日' ? (
          <DailyActivity key={data.today} days={data.days} />
        ) : (
          <WeeklyActivity usage={data} cumulative={mode === '累计'} key={mode} />
        ))}
    </article>
  );
}

const efforts = {
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
};
function duration(ms: number | null | undefined) {
  if (ms == null) return '—';
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return seconds ? `${seconds} 秒` : '< 1 秒';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分`;
}

export function UsageSettings({ version }: { version: number }) {
  const cloud = useAccountResource<AccountUsage>('/api/account/usage', version);
  const local = useAccountResource<DeviceActivity>('/local/account/activity', version);
  const billing = useAccountResource<BillingOverview>('/api/account/billing', version);
  const data = cloud?.data;
  const device = local?.data;
  const quota = billing?.data?.remainingTokens;
  return (
    <div className="account-content">
      <dl className="account-stats">
        <div>
          <dt>剩余猫粮</dt>
          <dd>{quota === null ? '不限量' : quota === undefined ? '—' : number(quota)}</dd>
        </div>
        <div>
          <dt>总用量 · Token</dt>
          <dd data-tooltip={data?.measured ? number(data.totalTokens) : undefined}>
            {data?.measured ? compact.format(data.totalTokens) : '—'}
          </dd>
        </div>
        <div>
          <dt>单日峰值 · Token</dt>
          <dd data-tooltip={data?.measured ? number(data.peakTokens) : undefined}>
            {data?.measured ? compact.format(data.peakTokens) : '—'}
          </dd>
        </div>
      </dl>
      {data?.deductedFood !== undefined && (
        <p className="form-hint">
          新计价启用后累计实扣 {number(data.deductedFood)} 猫粮。Token
          是模型用量，猫粮按各模型的人民币费用换算。
        </p>
      )}
      {billing?.error && (
        <p className="account-hint" role="status">
          额度读取失败，请刷新
        </p>
      )}
      {data ? <TokenActivity data={data} /> : <AccountLoad error={cloud?.error} />}
      <details className="settings-disclosure">
        <summary>使用详情</summary>
        <div className="account-pair">
          <article className="account-card">
            <div className="account-card-heading">
              <div>
                <h3>
                  <Blocks size={17} /> 高频插件
                </h3>
                <p>本机前五名</p>
              </div>
            </div>
            {!device ? (
              <AccountLoad error={local?.error} />
            ) : device.plugins.length ? (
              <ol className="account-plugin-list">
                {device.plugins.map((plugin, i) => (
                  <li key={plugin.id}>
                    <span className="account-rank">{i + 1}</span>
                    <strong>{plugin.name}</strong>
                    <span>{number(plugin.count)} 次</span>
                  </li>
                ))}
              </ol>
            ) : (
              <p>暂无记录</p>
            )}
          </article>
          <article className="account-card">
            <div className="account-card-heading">
              <div>
                <h3>
                  <Brain size={17} /> 使用洞察
                </h3>
              </div>
            </div>
            <dl className="account-insights">
              <div>
                <dt>本机最长任务</dt>
                <dd>{duration(device?.longestRunMs)}</dd>
              </div>
              <div>
                <dt>最长连续使用</dt>
                <dd>{data ? `${number(data.longestStreak)} 天` : '—'}</dd>
              </div>
              <div>
                <dt>当前连续使用</dt>
                <dd>{data ? `${number(data.currentStreak)} 天` : '—'}</dd>
              </div>
              <div>
                <dt>快速模式占比</dt>
                <dd>
                  {data?.fast.samples
                    ? `${Math.round((data.fast.count / data.fast.samples) * 100)}%`
                    : '—'}
                </dd>
              </div>
              <div>
                <dt>最常用推理强度</dt>
                <dd>{data?.reasoning ? efforts[data.reasoning.level] : '—'}</dd>
              </div>
              <div>
                <dt>本机已用技能</dt>
                <dd>{device ? `${number(device.exploredSkills)} 个` : '—'}</dd>
              </div>
              <div>
                <dt>本机技能调用</dt>
                <dd>{device ? `${number(device.skillUses)} 次` : '—'}</dd>
              </div>
            </dl>
          </article>
        </div>
      </details>
    </div>
  );
}
