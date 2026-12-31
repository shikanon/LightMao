import { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeftRight,
  CheckCircle2,
  Cloud,
  Monitor,
  Pencil,
  Plus,
  Server,
  Trash2,
  Wifi,
} from 'lucide-react';
import { Modal, Spinner } from '../components/UI';
import {
  desktopBackendStatus,
  editDesktopEnvironment,
  probeDesktopBackend,
  setDesktopBackend,
  type BackendConnectionStatus,
  type DesktopEnvironment,
} from '../desktop';

const icons = { official: Cloud, local: Monitor, custom: Server };
type Draft = { original?: DesktopEnvironment; name: string; url: string };

function caption(item: DesktopEnvironment) {
  const host = new URL(item.url).host;
  return item.name === host ? host : `${item.name} · ${host}`;
}

export function BackendConnection({ login, disabled }: { login?: boolean; disabled?: boolean }) {
  const [config, setConfig] = useState<BackendConnectionStatus>();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void desktopBackendStatus()
      .then((value) => {
        if (active) {
          setConfig(value);
          setError('');
        }
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [open]);
  const close = useCallback(() => setOpen(false), []);
  const current = config?.environments?.find((item) => item.url === config.url);
  const label = config?.readOnly ? '查看环境' : '切换环境';
  return (
    <>
      {login ? (
        <div className="login-environment">
          {current && current.kind !== 'official' && <span>{caption(current)}</span>}
          <button
            type="button"
            className="text-button"
            aria-haspopup="dialog"
            disabled={disabled}
            onClick={() => setOpen(true)}
          >
            <ArrowLeftRight size={15} aria-hidden="true" />
            {label}
          </button>
        </div>
      ) : (
        <section className="settings-section" aria-label="环境配置">
          <div className="setting-row">
            <Server aria-hidden="true" />
            <div>
              <strong>环境配置</strong>
              {current && <p>{caption(current)}</p>}
            </div>
            <button
              type="button"
              className="button secondary small-button"
              aria-haspopup="dialog"
              onClick={() => setOpen(true)}
            >
              {label}
            </button>
          </div>
        </section>
      )}
      {open &&
        (current && config ? (
          <EnvironmentDialog config={config} onUpdate={setConfig} onClose={close} />
        ) : (
          <Modal title="环境配置" onClose={close}>
            {error || config ? (
              <p role="alert">{error || '请更新桌面端后再管理环境。'}</p>
            ) : (
              <Spinner />
            )}
          </Modal>
        ))}
    </>
  );
}

function EnvironmentDialog({
  config,
  onUpdate,
  onClose,
}: {
  config: BackendConnectionStatus;
  onUpdate: (value: BackendConnectionStatus) => void;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState(config.url);
  const [draft, setDraft] = useState<Draft>();
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState<'' | 'probe' | 'switch' | 'save' | 'remove' | 'restarting'>('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const editing = !!draft;
  const original = draft?.original;
  const local = original?.kind === 'local';
  const active = original?.url === config.url;
  const address = draft ? draft.url.trim() : selected;
  const title = removing ? '移除环境' : !draft ? '环境配置' : original ? '编辑环境' : '添加环境';

  const clear = () => {
    setNotice('');
    setError('');
  };
  const back = useCallback(() => {
    setDraft(undefined);
    setRemoving(false);
    setNotice('');
    setError('');
  }, []);
  const dismiss = useCallback(() => {
    if (busy) return;
    if (removing) setRemoving(false);
    else if (editing) back();
    else onClose();
  }, [busy, removing, editing, back, onClose]);
  const edit = (item?: DesktopEnvironment) => {
    clear();
    const name = item && item.name !== new URL(item.url).host ? item.name : '';
    setDraft({ original: item, name, url: item?.url || '' });
  };
  async function run(action: 'probe' | 'switch' | 'save' | 'remove') {
    if (busy) return;
    setBusy(action);
    clear();
    try {
      if (action === 'probe') {
        const probe = await probeDesktopBackend(address, local);
        if (draft) setDraft({ ...draft, url: probe.url });
        setNotice(`连接可用 · ${probe.durationMs} ms`);
      } else if (action === 'switch') {
        const result = await setDesktopBackend(selected, config.revision);
        if (result.restart) {
          setBusy('restarting');
          return;
        }
      } else if (draft) {
        const result = await editDesktopEnvironment(
          action === 'remove' && original
            ? { action: 'remove', previousUrl: original.url, revision: config.revision }
            : {
                action: 'save',
                name: draft.name,
                url: address,
                previousUrl: original?.url,
                revision: config.revision,
              },
        );
        onUpdate(result.status);
        setSelected(result.selectedUrl);
        back();
        setNotice(
          action === 'remove'
            ? '已从列表移除'
            : result.selectedUrl === config.url
              ? '环境已保存'
              : '环境已保存，尚未切换',
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败，请重试。');
    }
    setBusy('');
  }

  const check = (
    <button
      type="button"
      className="text-button environment-check"
      disabled={!!busy || !address}
      onClick={() => void run('probe')}
    >
      {busy === 'probe' ? <Spinner /> : <Wifi size={16} aria-hidden="true" />}
      {busy === 'probe' ? '检查中…' : '检查连接'}
    </button>
  );
  const feedback = (
    <>
      {(error || config.error) && (
        <p className="environment-error" role="alert">
          {error || config.error}
        </p>
      )}
      {notice && (
        <p className="environment-success" role="status">
          <CheckCircle2 size={15} aria-hidden="true" />
          {notice}
        </p>
      )}
    </>
  );

  return (
    <Modal
      key={title}
      title={title}
      onClose={dismiss}
      description={!draft ? '不同环境的账号、项目和对话分别保存。' : undefined}
    >
      <div className="environment">
        {removing && original ? (
          <>
            <p>从这台设备移除「{original.name}」？账号、项目和对话都会保留。</p>
            {feedback}
            <footer>
              <button
                type="button"
                className="button secondary"
                disabled={!!busy}
                onClick={dismiss}
                data-initial-focus
              >
                取消
              </button>
              <button
                type="button"
                className="button danger"
                disabled={!!busy}
                onClick={() => void run('remove')}
              >
                确认移除
              </button>
            </footer>
          </>
        ) : draft ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void run('save');
            }}
          >
            {!local && (
              <label>
                环境名称
                <input
                  data-initial-focus
                  maxLength={40}
                  placeholder="选填，如「设计团队」"
                  autoComplete="off"
                  value={draft.name}
                  disabled={!!busy}
                  onChange={(e) => {
                    clear();
                    setDraft({ ...draft, name: e.target.value });
                  }}
                />
              </label>
            )}
            <label>
              {local ? '本地环境地址' : '环境地址'}
              <input
                name="backendUrl"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                data-initial-focus={local || undefined}
                required
                maxLength={2048}
                placeholder="https://example.com"
                value={draft.url}
                disabled={!!busy}
                readOnly={active}
                onChange={(e) => {
                  clear();
                  setDraft({ ...draft, url: e.target.value });
                }}
              />
            </label>
            <p className="form-hint">
              {active
                ? '切换到其他环境后即可修改此地址。'
                : local
                  ? '填写这台电脑上的服务地址。'
                  : '可直接填写域名，默认使用 HTTPS。本机地址支持 HTTP。'}
              {local && !active && draft.url !== config.defaultLocalUrl && (
                <button
                  type="button"
                  className="text-button"
                  disabled={!!busy}
                  onClick={() => {
                    clear();
                    setDraft({ ...draft, url: config.defaultLocalUrl });
                  }}
                >
                  恢复默认地址
                </button>
              )}
            </p>
            <div className="environment-tools">
              {check}
              {original && !active && !local && (
                <button
                  type="button"
                  className="text-button environment-remove"
                  disabled={!!busy}
                  onClick={() => {
                    clear();
                    setRemoving(true);
                  }}
                >
                  <Trash2 size={15} aria-hidden="true" />
                  移除环境
                </button>
              )}
            </div>
            {feedback}
            <footer>
              <button type="button" className="button secondary" disabled={!!busy} onClick={back}>
                取消
              </button>
              <button type="submit" className="button primary" disabled={!!busy || !address}>
                保存环境
              </button>
            </footer>
          </form>
        ) : (
          <>
            <div className="environment-list" role="radiogroup" aria-label="环境列表">
              {config.environments.map((item) => {
                const Icon = icons[item.kind];
                const current = item.url === config.url;
                const chosen = item.url === selected;
                return (
                  <div className="environment-row" key={item.url}>
                    <label>
                      <span className="environment-radio">
                        <input
                          type="radio"
                          name="environment"
                          value={item.url}
                          checked={chosen}
                          data-initial-focus={(chosen && !config.readOnly) || undefined}
                          disabled={!!busy || config.readOnly}
                          onChange={() => {
                            clear();
                            setSelected(item.url);
                          }}
                        />
                      </span>
                      <Icon size={20} strokeWidth={1.7} aria-hidden="true" />
                      <span className="environment-details">
                        <span>
                          {item.name}
                          {current && <small>使用中</small>}
                        </span>
                        <bdi>{item.url}</bdi>
                      </span>
                    </label>
                    {!config.readOnly &&
                      item.kind !== 'official' &&
                      !(current && item.kind === 'local') && (
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`编辑${item.name}`}
                          data-tooltip="编辑环境"
                          disabled={!!busy}
                          onClick={() => edit(item)}
                        >
                          <Pencil size={15} aria-hidden="true" />
                        </button>
                      )}
                  </div>
                );
              })}
            </div>
            {!config.readOnly && (
              <button
                type="button"
                className="text-button environment-add"
                disabled={!!busy}
                onClick={() => edit()}
              >
                <Plus size={17} aria-hidden="true" />
                添加环境
              </button>
            )}
            {config.readOnly && !config.error && (
              <p className="form-hint">
                {config.managed
                  ? '当前环境由启动配置指定，无法在此切换。'
                  : '本地服务尚未就绪，请稍后重试。'}
              </p>
            )}
            {feedback}
            <footer>
              {check}
              {config.readOnly ? (
                <button type="button" className="button secondary" onClick={dismiss}>
                  关闭
                </button>
              ) : (
                <button
                  type="button"
                  className="button primary"
                  disabled={!!busy || selected === config.url}
                  onClick={() => void run('switch')}
                >
                  {(busy === 'switch' || busy === 'restarting') && <Spinner />}
                  {busy === 'restarting'
                    ? '正在重新打开…'
                    : busy === 'switch'
                      ? '正在连接…'
                      : '切换并重新打开'}
                </button>
              )}
            </footer>
          </>
        )}
      </div>
    </Modal>
  );
}
