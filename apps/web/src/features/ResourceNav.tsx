import { useState, type ReactNode } from 'react';
import { Cloud, Info, Library, UserRound } from 'lucide-react';
import { soundKinds, soundLabels, type SoundKind } from '../../../../packages/shared/music';
import { useWorkspace } from '../context';
import { formatSize, Modal } from '../components/UI';

export function ResourceTitle({
  official = false,
  trash = false,
  openUser,
}: {
  official?: boolean;
  trash?: boolean;
  openUser?: () => void;
}) {
  const w = useWorkspace();
  return (
    <div className="resource-title">
      <h1>{trash ? '回收站' : '资源'}</h1>
      <div className="resource-sources" role="group" aria-label="资源来源">
        <button aria-pressed={!official} onClick={openUser ?? (() => w.setPage('assets', 'user'))}>
          <UserRound size={15} />
          我的资源
        </button>
        <button aria-pressed={official} onClick={() => w.setPage('assets', 'official')}>
          <Library size={15} />
          官方资源
        </button>
      </div>
    </div>
  );
}

export function SoundFilters({
  value,
  onChange,
  children,
}: {
  value?: SoundKind;
  onChange: (value?: SoundKind) => void;
  children?: ReactNode;
}) {
  return (
    <div className="sound-filters" role="group" aria-label="声音分类">
      <button aria-pressed={!value} onClick={() => onChange()}>
        全部
      </button>
      {soundKinds.map((k) => (
        <button key={k} aria-pressed={value === k} onClick={() => onChange(k)}>
          {soundLabels[k]}
        </button>
      ))}
      {children}
    </div>
  );
}

export const smallAmount = (n: number) =>
  n > 0 && n < 0.0001 ? '< 0.0001' : String(+n.toFixed(4));

export function StorageRate({ official = false }: { official?: boolean }) {
  const w = useWorkspace();
  const bill = w.cloud.storage?.billing;
  const [open, setOpen] = useState(false);
  if (!bill) return null;
  if (!bill.metered)
    return (
      <span className="storage-rate">标准价 {bill.yuanPerGBMonth} 元/GB/月 · 当前账号不计费</span>
    );
  return (
    <>
      <button
        className="storage-rate"
        aria-label="查看云空间计费"
        onClick={() => {
          setOpen(true);
          void w.perform(() => w.refresh());
        }}
      >
        {official && (
          <>
            <Cloud size={15} />
            转存后按占用计费 ·{' '}
          </>
        )}
        {bill.yuanPerGBMonth} 元/GB/月
        <Info size={14} />
      </button>
      {bill.unpaidFood > 0 && (
        <span className="storage-due">待补扣 {smallAmount(bill.unpaidFood)} 猫粮</span>
      )}
      {open && (
        <Modal title="个人云空间计费" onClose={() => setOpen(false)}>
          <div className="storage-details">
            <dl>
              <div>
                <dt>计费空间</dt>
                <dd>{formatSize(bill.bytes)}</dd>
              </div>
              <div>
                <dt>按当前占用估算 30 天</dt>
                <dd>{smallAmount((bill.bytes / 1024 ** 3) * bill.yuanPerGBMonth)} 元</dd>
              </div>
              <div>
                <dt>本月存储费</dt>
                <dd>{smallAmount(bill.monthYuan)} 元</dd>
              </div>
              <div>
                <dt>本月已扣</dt>
                <dd>{smallAmount(bill.deductedFood)} 猫粮</dd>
              </div>
              <div>
                <dt>待补扣</dt>
                <dd>{smallAmount(bill.unpaidFood)} 猫粮</dd>
              </div>
            </dl>
            <p>
              按阿里云 OSS 标准型本地冗余存储单价，每 GB 每 30 天 {bill.yuanPerGBMonth}{' '}
              元。每小时按实际占用结算，当前 1 元折合 {bill.foodPerYuan} 猫粮。
            </p>
            <p>
              上传或转存后开始占用空间，回收站内的文件仍计费，永久删除后释放空间。官方资源的浏览、试听和下载免费。
            </p>
            {bill.unpaidFood > 0 && (
              <p>余额不足时暂停新增上传与转存，已有文件可继续下载或删除。补充余额后自动补扣。</p>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
