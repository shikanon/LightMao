import { useState, useEffect } from 'react';
import {
  qqFileLimit,
  qqRowLimit,
  readQqFile,
  type QqStatus,
} from '../../../../../packages/shared/qq-history';
import { currentAuthUser, post } from '../../api';
import { base } from './usePersonalDraft';

export function QqHistory({ initial }: { initial?: QqStatus }) {
  const [status, show] = useState(initial);
  const [error, report] = useState('');
  const [busy, working] = useState(false);
  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => show(undefined), Math.max(0, status.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [status]);
  async function update(file?: File) {
    report('');
    working(true);
    const owner = currentAuthUser();
    try {
      if (!file) {
        await post(base + '/im/qq', { action: 'clear' });
        show(undefined);
        return;
      }
      if (file.size > qqFileLimit || !/\.jsonl?$/i.test(file.name))
        throw Error('请选择不超过 16 MB 的 JSON 或 JSONL 文件。');
      const data = readQqFile(await file.text(), /\.jsonl$/i.test(file.name));
      if (owner !== currentAuthUser()) return;
      show(await post<QqStatus>(base + '/im/qq', data));
    } catch (e) {
      report((e as Error).message);
    } finally {
      working(false);
    }
  }
  return (
    <details className="personal-sub">
      <summary>
        QQ <small>本机导入 · {status ? '已临时载入' : '未载入'}</small>
      </summary>
      <div className="personal-stack">
        <p>
          从一个 QQ 群聊或私聊的 ChatLab 文件查找文字。仅取最近 {qqRowLimit} 条可用记录，每条最多
          200 字。临时保存在本机内存 10 分钟，不登录
          QQ，不实时同步。仅在你明确回复要求发送时将选中摘录交给当前模型总结。
        </p>
        <div className="personal-inline">
          <label className="button">
            {busy ? '正在处理…' : status ? '更换文件' : '选择文件并载入'}
            <input
              type="file"
              hidden
              aria-label="载入 QQ 记录"
              disabled={busy}
              accept=".json,.jsonl"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = '';
                if (file) void update(file);
              }}
            />
          </label>
          {status && (
            <button className="button" disabled={busy} onClick={() => void update()}>
              清除临时记录
            </button>
          )}
          <small>ChatLab JSON / JSONL，最大 16 MB</small>
        </div>
        {status && (
          <p role="status">
            已载入{status.kind === 'private' ? '私聊' : '群聊'}的 {status.count} 条文字，
            {new Date(status.expires).toLocaleTimeString('zh-CN', { hour12: false })}{' '}
            自动清除。可回到个人助手问「查一下 QQ 聊天里的交付时间」。
          </p>
        )}
        {error && (
          <div role="alert" className="personal-error">
            {error}
          </div>
        )}
      </div>
    </details>
  );
}
