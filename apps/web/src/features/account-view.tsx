import { useEffect, useState } from 'react';
import { api } from '../api';
import { formatTime, Spinner } from '../components/UI';
import { useWorkspace } from '../context';

export const number = (value: number) => value.toLocaleString('zh-CN');
const yuan = new Intl.NumberFormat('zh-CN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
export const money = (fen: number) => `¥${yuan.format(fen / 100)}`;
export const discountRate = (payPercent: number) => `${payPercent / 10} 折`;
export const orderStatus = { pending: '待确认', paid: '已到账', closed: '已关闭' } as const;

export function useAccountResource<T>(path: string, version: number) {
  const owner = useWorkspace().cloud.user.id;
  const key = `${owner}:${path}`;
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    void api<T>(path, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
    }).then(
      (data) => !controller.signal.aborted && setResult({ key, data }),
      (error) => !controller.signal.aborted && setResult({ key, error: error.message }),
    );
    return () => controller.abort();
  }, [key, path, version]);
  return result?.key === key ? result : undefined;
}

export function AccountLoad({ error }: { error?: string }) {
  return error ? (
    <div className="account-message" role="alert">
      {error}。请刷新重试。
    </div>
  ) : (
    <div className="account-message" role="status">
      <Spinner /> 正在读取…
    </div>
  );
}

export function PlanBalance({
  remaining,
  total,
  end,
}: {
  remaining: number | null;
  total: number | null;
  end?: string;
}) {
  if (total === 0 && !end)
    return <p>当前没有生效的周期套餐，可使用赠送或充值余额。</p>;
  return (
    <>
      <p className="account-balance">
        {remaining === null ? '不限量' : number(remaining)}
        {total !== null && <small> / {number(total)} 猫粮</small>}
      </p>
      {total !== null && total > 0 && remaining !== null && (
        <progress aria-label="套餐剩余额度" value={remaining} max={total} />
      )}
      <p>{end ? `本期截止 ${formatTime(end)}（北京时间）` : '当前服务未设置套餐上限'}</p>
    </>
  );
}
