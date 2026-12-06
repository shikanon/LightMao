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
        <span className="mode-label">{user.role === 'admin' ? '管理员' : '成员'}</span>
      </div>
      <div className="account-pair">
        <article className="account-card">
          <h3>
            <HardDrive size={17} /> 云端素材空间
          </h3>
          <p className="account-balance">
            {storage.usedBytes === undefined ? '—' : formatSize(storage.usedBytes)}
            <small> / {formatSize(storage.quotaBytes)}</small>
          </p>
          {storage.usedBytes !== undefined && storage.quotaBytes > 0 && (
            <progress
              aria-label="已用素材空间"
              value={Math.min(storage.usedBytes, storage.quotaBytes)}
              max={storage.quotaBytes}
            />
          )}
          <p>单个文件上限 {formatSize(storage.fileLimitBytes)}</p>
          <button className="text-button" onClick={() => w.setPage('assets')}>
            查看素材库
          </button>
        </article>
        <article className="account-card">
          <h3>
            <Monitor size={17} /> 本地工作空间
          </h3>
          <p className="account-balance">
            {number(w.local.projects.length)} <small>个项目</small>
          </p>
          <p>项目文件和会话保存在当前设备。</p>
          <button className="text-button" onClick={() => w.setPage('projects')}>
            查看项目
          </button>
        </article>
      </div>
    </div>
  );
}

const sections = [
  { id: 'plan', name: '套餐管理', icon: Wallet },
  { id: 'orders', name: '我的订单', icon: ReceiptText },
  { id: 'usage', name: '使用额度', icon: Activity },
  { id: 'space', name: '个人空间', icon: UserRound },
] as const;

export function AccountSettings() {
  const [section, setSection] = useState<(typeof sections)[number]['id']>('plan');
  const [version, setVersion] = useState(0);
  return (
    <section className="account-settings settings-section" aria-label="套餐、订单、额度和个人空间">
      <div className="account-toolbar">
        <div className="account-nav" role="group" aria-label="个人账号设置">
          {sections.map(({ id, name, icon: Icon }) => (
            <button
              type="button"
              key={id}
              aria-pressed={section === id}
              onClick={() => setSection(id)}
            >
              <Icon size={16} /> {name}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="刷新账号数据"
          title="刷新账号数据"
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
