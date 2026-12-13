import { useState } from 'react';
import type { BillingCampaign, BillingCampaignScope } from '../../../../packages/shared/account';
import { post } from '../../../../packages/ui/api';
import { Status } from '../../../../packages/ui/UI';
import { AccountLoad, discountRate, useAccountResource } from '../../../../packages/ui/account-view';

const path = '/api/admin/billing/campaigns';
const scopes: Record<BillingCampaignScope, string> = {
  all: '全部套餐',
  week: '周套餐',
  month: '月套餐',
};
const timestamp = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function BillingCampaigns({ version }: { version: number }) {
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const result = useAccountResource<BillingCampaign[]>(path, version + revision);
  const now = Date.now();
  const run = async (id: string, work: () => Promise<void>, message: string) => {
    if (busy) return;
    setBusy(id);
    setError('');
    setNotice('');
    try {
      await work();
      setNotice(message);
      setRevision((value) => value + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy('');
    }
  };
  return (
    <div className="admin-campaigns">
      <div>
        <h2>购买折扣活动</h2>
        <p className="form-hint">
          按北京时间自动生效。首充与活动同时可用时取最低价。已生成的订单保留创建时的价格。
        </p>
      </div>
      <form
        className="campaign-form"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const data = new FormData(form);
          void run(
            'create',
            async () => {
              const startsAt = new Date(`${data.get('start')}+08:00`).toISOString();
              const endsAt = new Date(`${data.get('end')}+08:00`).toISOString();
              await post(path, {
                name: data.get('name'),
                scope: data.get('scope'),
                payPercent: Number(data.get('percent')),
                startsAt,
                endsAt,
              });
              form.reset();
            },
            '折扣活动已保存',
          );
        }}
      >
        <label>
          活动名称
          <input className="input" name="name" maxLength={32} required placeholder="例如 周年庆" />
        </label>
        <label>
          适用套餐
          <select className="input" name="scope">
            {Object.entries(scopes).map(([key, value]) => (
              <option key={key} value={key}>
                {value}
              </option>
            ))}
          </select>
        </label>
        <label>
          实付比例（%）
          <input
            className="input"
            name="percent"
            type="number"
            min={1}
            max={99}
            step={1}
            required
            placeholder="80 表示 8 折"
          />
        </label>
        <label>
          开始时间（北京时间）
          <input className="input" name="start" type="datetime-local" required />
        </label>
        <label>
          结束时间（北京时间）
          <input className="input" name="end" type="datetime-local" required />
        </label>
        <button className="button primary" disabled={!!busy}>
          {busy === 'create' ? '正在保存…' : '保存活动'}
        </button>
      </form>
      {error && (
        <p className="admin-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="form-hint" role="status">
          {notice}
        </p>
      )}
      {!result?.data ? (
        <AccountLoad error={result?.error} />
      ) : !result.data.length ? (
        <p className="form-hint">还没有折扣活动。</p>
      ) : (
        <div className="admin-records">
          <table>
            <thead>
              <tr>
                <th>活动</th>
                <th>适用套餐</th>
                <th>优惠</th>
                <th>活动时段（北京时间）</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {result.data.map((campaign) => {
                const past = Date.parse(campaign.endsAt) <= now;
                const active =
                  !past && !campaign.disabledAt && Date.parse(campaign.startsAt) <= now;
                const label = campaign.disabledAt
                  ? '已停用'
                  : past
                    ? '已结束'
                    : active
                      ? '进行中'
                      : '待开始';
                return (
                  <tr key={campaign.id}>
                    <td data-label="活动">
                      <strong>{campaign.name}</strong>
                    </td>
                    <td data-label="适用套餐">{scopes[campaign.scope]}</td>
                    <td data-label="优惠">{discountRate(campaign.payPercent)}</td>
                    <td data-label="活动时段">
                      {timestamp.format(new Date(campaign.startsAt))}
                      <br />至 {timestamp.format(new Date(campaign.endsAt))}
                    </td>
                    <td data-label="状态">
                      <Status tone={active ? 'green' : 'neutral'}>{label}</Status>
                    </td>
                    <td data-label="操作">
                      {!past && !campaign.disabledAt ? (
                        <button
                          className="button secondary small-button"
                          disabled={!!busy}
                          aria-label={`停用${campaign.name}`}
                          onClick={() =>
                            void run(
                              campaign.id,
                              async () => {
                                await post(`${path}/${campaign.id}/disable`);
                              },
                              '折扣活动已停用',
                            )
                          }
                        >
                          停用
                        </button>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
