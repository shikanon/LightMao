import { useEffect, useState } from 'react';
import { KeyRound } from 'lucide-react';
import {
  credentialLabels,
  type CredentialStatus,
} from '../../../../packages/shared/official-credentials';
import { api } from '../../../../packages/ui/api';
import { useAdmin } from '../context';
import { Modal, Spinner, Status } from '../../../../packages/ui/UI';

const endpoint = '/api/admin/credentials';
const sources = {
  none: '未配置',
  website: '独立密钥',
  environment: '环境变量',
  ark: '沿用方舟通用密钥',
};
export function Credentials({ version }: { version: number }) {
  const { refresh, notify } = useAdmin();
  const [rows, setRows] = useState<CredentialStatus[]>();
  const [editing, setEditing] = useState<{ item: CredentialStatus; remove: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const c = new AbortController();
    setError('');
    void api<CredentialStatus[]>(endpoint, { signal: c.signal })
      .then((result) => {
        if (!c.signal.aborted) setRows(result);
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(e.message);
      });
    return () => c.abort();
  }, [version]);
  const issue = error && (
    <p role="alert" className="admin-error">
      {error}
    </p>
  );
  return (
    <div className="credential-list">
      <p>
        密钥只供官方服务调用。保存后无法查看原文，轮换时请直接输入新密钥。用户自有模型在客户端单独设置。
      </p>
      {!editing && issue}
      {!rows && !error && <Spinner />}
      {rows?.map((item) => (
        <div className="credential-row" key={item.kind}>
          <KeyRound size={18} />
          <div>
            <strong>{credentialLabels[item.kind]}</strong>
            <small>
              {item.updatedAt
                ? '更新于 ' + new Date(item.updatedAt).toLocaleString('zh-CN')
                : item.kind === 'bailian'
                  ? '北京地域 · 语音聊天与操作电脑'
                  : item.kind === 'voice'
                    ? 'Doubao Voice API'
                    : 'Volcengine Ark'}
            </small>
          </div>
          <Status tone={item.source === 'none' ? 'neutral' : 'green'}>
            {sources[item.source]}
          </Status>
          {item.source === 'website' && (
            <button
              className="text-button"
              onClick={() => {
                setError('');
                setEditing({ item, remove: true });
              }}
            >
              移除
            </button>
          )}
          <button
            className="button secondary"
            onClick={() => {
              setError('');
              setEditing({ item, remove: false });
            }}
          >
            {item.source === 'website' ? '更换密钥' : '设置密钥'}
          </button>
        </div>
      ))}
      {editing && (
        <Modal
          title={credentialLabels[editing.item.kind]}
          onClose={() => {
            if (!busy) setEditing(undefined);
          }}
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (busy) return;
              const item = editing.item;
              const secret = editing.remove ? null : new FormData(e.currentTarget).get('secret');
              setBusy(true);
              setError('');
              try {
                const result = await api<CredentialStatus[]>(endpoint + '/' + item.kind, {
                  method: 'PUT',
                  body: JSON.stringify({ secret, revision: item.revision }),
                });
                setRows(result);
                setEditing(undefined);
                notify('官方服务密钥已更新');
                await refresh();
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {editing.item.kind === 'bailian' && !editing.remove && (
              <p>
                请使用阿里云百炼北京地域的 API
                Key，并开通实时对话和语音识别模型。保存后，已登录用户即可直接使用桌宠语音。
              </p>
            )}
            {editing.remove && editing.item.kind === 'bailian' ? (
              <p>移除后，所有用户将无法使用桌宠语音聊天和语音操作。确认移除？</p>
            ) : editing.remove ? (
              <p>确认移除独立密钥？服务将回到默认配置。如果没有可用的默认密钥，相关调用会停止。</p>
            ) : (
              <label>
                API Key
                <input
                  autoFocus
                  className="secret-input"
                  name="secret"
                  type="password"
                  autoComplete="new-password"
                  required
                  maxLength={4096}
                />
              </label>
            )}
            {issue}
            <footer>
              <button
                type="button"
                disabled={busy}
                className="button secondary"
                onClick={() => {
                  setError('');
                  setEditing(undefined);
                }}
              >
                取消
              </button>
              <button className="button primary" disabled={busy}>
                {editing.remove ? '确认移除' : '保存密钥'}
              </button>
            </footer>
          </form>
        </Modal>
      )}
    </div>
  );
}
