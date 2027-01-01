import { smallAmount } from './ResourceNav';
import { useState } from 'react';
import {
  Activity,
  HardDrive,
  Monitor,
  ReceiptText,
  RefreshCw,
  UserRound,
  Wallet,
} from 'lucide-react';
import type { PersonalSpace } from '../../../../packages/shared/account';
import { formatSize } from '../components/UI';
import { useWorkspace } from '../context';
import { BillingSettings } from './BillingSettings';
import { UsageSettings } from './UsageSettings';
import { AccountLoad, number, useAccountResource } from './account-view';
import './account-settings.css';

function SpaceSettings({ version }: { version: number }) {
  const w = useWorkspace();
  const result = useAccountResource<PersonalSpace>('/api/account/space', version);
  if (!result?.data) return <AccountLoad error={result?.error} />;
  const { user, storage } = result.data;
  return (
    <div className="account-space">
      <div className="account-profile">
        <div className="avatar large" aria-hidden="true">
          {user.name.slice(0, 1)}
        </div>
        <div>
          <strong>{user.name}</strong>
          <p>{user.email}</p>
        </div>
      </div>
      <div className="account-pair">
        <article className="account-card">
          <h3>
            <HardDrive size={17} /> {storage.driver === 'oss' ? '个人云空间' : '本地素材空间'}
          </h3>
          <p className="account-balance">
            {storage.usedBytes === undefined ? '—' : formatSize(storage.usedBytes)}
            <small> / {formatSize(storage.quotaBytes)}</small>
          </p>
          {storage.usedBytes !== undefined && storage.quotaBytes > 0 && (
            <progress
              aria-label="已用素材空间"
              value={Math.min(storage.usedBytes + (storage.reservedBytes ?? 0), storage.quotaBytes)}
              max={storage.quotaBytes}
            />
          )}
          {!!storage.reservedBytes && (
            <p>
              上传预留 {formatSize(storage.reservedBytes)} · 可用{' '}
              {formatSize(
                Math.max(0, storage.quotaBytes - (storage.usedBytes ?? 0) - storage.reservedBytes),
              )}
            </p>
          )}
          {storage.billing?.metered && (
            <p>
              {storage.billing.yuanPerGBMonth} 元/GB/月 · 本月{' '}
              {smallAmount(storage.billing.monthYuan)} 元 · 已扣{' '}
              {smallAmount(storage.billing.deductedFood)} 猫粮
            </p>
          )}
          <p>单文件上限 {formatSize(storage.fileLimitBytes)}</p>
          <button className="text-button" onClick={() => w.setPage('assets', 'user')}>
            打开我的资源
          </button>
        </article>
        <article className="account-card">
          <h3>
            <Monitor size={17} /> 本地工作空间
          </h3>
          <p className="account-balance">
            {number(w.local.projects.length)} <small>个项目</small>
          </p>
          <button className="text-button" onClick={() => w.setPage('projects')}>
            管理项目
          </button>
        </article>
      </div>
    </div>
  );
}

export const accountSections = [
  { id: 'plan', label: '套餐管理', icon: Wallet },
  { id: 'orders', label: '我的订单', icon: ReceiptText },
  { id: 'usage', label: '使用额度', icon: Activity },
  { id: 'space', label: '个人空间', icon: UserRound },
] as const;
type AccountSection = (typeof accountSections)[number];

export function AccountSettings({ page }: { page?: AccountSection }) {
  const [tab, setTab] = useState<AccountSection['id']>('plan');
  const section = page?.id ?? tab;
  const [version, setVersion] = useState(0);
  return (
    <section
      className={page ? 'account-settings' : 'account-settings settings-section'}
      aria-label={page?.label ?? '套餐、订单、额度和个人空间'}
    >
      <div className={page ? 'page-heading' : 'account-toolbar'}>
        {page ? (
          <h1>{page.label}</h1>
        ) : (
          <div className="account-nav" role="group" aria-label="个人账号设置">
            {accountSections.map(({ id, label, icon: Icon }) => (
              <button
                type="button"
                key={id}
                aria-pressed={section === id}
                onClick={() => setTab(id)}
              >
                <Icon size={16} /> {label}
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          className="icon-button"
          aria-label="刷新账号数据"
          data-tooltip="刷新账号数据"
          onClick={() => setVersion((v) => v + 1)}
        >
          <RefreshCw size={16} />
        </button>
      </div>
      {(section === 'plan' || section === 'orders') && (
        <BillingSettings version={version} view={section} />
      )}
      {section === 'usage' && <UsageSettings version={version} />}
      {section === 'space' && <SpaceSettings version={version} />}
    </section>
  );
}
