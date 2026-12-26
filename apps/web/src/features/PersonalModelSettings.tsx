import { useState } from 'react';
import {
  modelImageInput,
  nativeInputSummary,
  type ImageInputMode,
} from '../../../../packages/shared/model-budget';
import { Box, ImageIcon } from 'lucide-react';
import { useWorkspace } from '../context';
import { ApiError, patch } from '../api';
import { Modal, Status, Toggle } from '../components/UI';
import { SettingHelp } from './SettingHelp';

export function PersonalModelSettings() {
  const w = useWorkspace();
  const saved = w.local.personalModel;
  const [mode, setMode] = useState<'edit' | 'remove'>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!saved) return null;
  const open = (next?: 'edit' | 'remove') => {
    if (!busy) {
      setMode(next);
      setError('');
    }
  };
  async function save(settings: object | null) {
    if (busy || !saved) return;
    setBusy(true);
    setError('');
    try {
      await patch('/local/personal-model', { revision: saved.revision, settings });
      setMode(undefined);
      await w.refresh();
      w.notify(settings ? '模型设置已保存' : '已移除本机模型配置');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const routing = w.cloud.agentModelRouting;
  const active = saved.enabled ? saved : (routing?.roles.main ?? w.cloud.model);
  async function changeImageInput(imageInput: ImageInputMode) {
    if (!saved || busy) return;
    if (saved.enabled) {
      const { configured: _, revision: __, ...settings } = saved;
      return save({ ...settings, imageInput });
    }
    if (!routing) return;
    setBusy(true);
    setError('');
    try {
      await patch('/api/model-selection', {
        mode: 'image-input',
        modelId: active.modelId,
        imageInput,
        revision: routing.revision,
      });
      await w.refresh();
      w.notify('已保存当前模型的图片输入设置');
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && e.status === 409) await w.refresh();
    } finally {
      setBusy(false);
    }
  }
  const issue = error && (
    <p role="alert" className="form-error">
      {error}
    </p>
  );
  return (
    <section className="settings-section" aria-label="模型连接">
      <div className="setting-row setting-stack">
        <Box size={18} />
        <div>
          <strong>模型连接</strong>
          <p>{saved.enabled ? '自定义 · ' + saved.modelId : '官方 · ' + w.cloud.model.label}</p>
        </div>
        {!saved.enabled && !w.cloud.arkConfigured && <Status tone="neutral">官方服务未配置</Status>}
        <button
          type="button"
          className="button secondary small-button"
          onClick={() => open('edit')}
        >
          {saved.configured ? '编辑 Responses API' : '配置 Responses API'}
        </button>
      </div>
      {saved.configured && (
        <div className="setting-row">
          <div>
            <strong>使用个人模型</strong>
            <p>
              {saved.modelId} · {saved.baseUrl}
            </p>
          </div>
          <Toggle
            label="使用个人模型"
            disabled={busy}
            checked={saved.enabled}
            onChange={() => {
              const { configured: _, revision: __, ...current } = saved;
              void save({ ...current, enabled: !saved.enabled });
            }}
          />
        </div>
      )}
      {(saved.enabled || routing) && (
        <div className="setting-row">
          <ImageIcon size={18} />
          <div>
            <strong>原生图片输入</strong>
            <SettingHelp
              label="图片输入说明"
              text={[
                active.modelId +
                  ' · ' +
                  (saved.enabled ? '自定义接口能力以服务商为准' : nativeInputSummary(active.modelId)),
                '开启后会随对话发送所选图片的首帧预览，可能增加用量。',
                '自动模式仅对已识别的视觉模型开启。',
              ].join('\n')}
            />
            <p>图片输入{modelImageInput(active) ? '开启' : '关闭'}</p>
          </div>
          <select
            aria-label="原生图片输入"
            className="input"
            style={{ width: 'auto', flexShrink: 0 }}
            value={active.imageInput ?? 'auto'}
            disabled={busy}
            onChange={(e) => void changeImageInput(e.target.value as ImageInputMode)}
          >
            <option value="auto">自动</option>
            <option value="on">开启</option>
            <option value="off">关闭</option>
          </select>
        </div>
      )}
      {!mode && issue}
      {mode === 'edit' && (
        <Modal
          title="自定义 Responses API"
          description="仅对当前账号在这台设备上生效。首次保存后自动启用。"
          onClose={() => open()}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const data = new FormData(e.currentTarget);
              void save({
                enabled: saved.configured ? saved.enabled : true,
                baseUrl: data.get('baseUrl'),
                modelId: data.get('modelId'),
                imageInput:
                  data.get('modelId') === saved.modelId && data.get('baseUrl') === saved.baseUrl
                    ? saved.imageInput
                    : 'auto',
                apiKey: data.get('apiKey') || undefined,
                contextWindowTokens: Number(data.get('contextWindowTokens')),
                maxOutputTokens: Number(data.get('maxOutputTokens')),
              });
            }}
          >
            <label>
              API 地址
              <input
                className="input"
                name="baseUrl"
                required
                type="url"
                autoComplete="off"
                placeholder="https://api.openai.com/v1"
                defaultValue={saved.baseUrl}
              />
            </label>
            <label>
              模型 ID
              <input
                className="input"
                name="modelId"
                required
                autoComplete="off"
                placeholder="填写服务商提供的模型 ID"
                defaultValue={saved.modelId}
              />
            </label>
            <label>
              API Key
              <input
                className="input"
                name="apiKey"
                type="password"
                required={!saved.configured}
                autoComplete="new-password"
                placeholder={
                  saved.configured
                    ? '已加密保存，留空沿用。更换地址时须重新填写'
                    : '仅加密保存在本机'
                }
              />
            </label>
            <details>
              <summary>上下文与输出限制</summary>
              <label>
                上下文窗口（tokens）
                <input
                  className="input"
                  name="contextWindowTokens"
                  type="number"
                  required
                  min={16384}
                  max={2000000}
                  defaultValue={saved.contextWindowTokens}
                />
              </label>
              <label>
                最大输出（tokens）
                <input
                  className="input"
                  name="maxOutputTokens"
                  type="number"
                  required
                  min={1024}
                  max={128000}
                  defaultValue={saved.maxOutputTokens}
                />
              </label>
            </details>
            <p className="form-hint">
              请使用支持流式输出和工具调用的可信服务。启用后，新对话请求、历史上下文和工具结果会发送到此地址，费用由服务商收取。指定官方模型的任务和官方媒体技能仍使用官方服务。
            </p>
            {issue}
            <footer>
              {saved.configured && (
                <button
                  type="button"
                  disabled={busy}
                  className="text-button"
                  onClick={() => open('remove')}
                >
                  移除配置
                </button>
              )}
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => open()}
              >
                取消
              </button>
              <button type="submit" className="button primary" disabled={busy}>
                {saved.configured ? '保存设置' : '保存并启用'}
              </button>
            </footer>
          </form>
        </Modal>
      )}
      {mode === 'remove' && (
        <Modal
          title="移除个人模型？"
          description="将清除本机保存的地址和密钥，后续请求恢复使用官方模型。"
          onClose={() => open()}
        >
          {issue}
          <footer>
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => open()}
            >
              取消
            </button>
            <button
              type="button"
              className="button primary"
              disabled={busy}
              onClick={() => void save(null)}
            >
              确认移除
            </button>
          </footer>
        </Modal>
      )}
    </section>
  );
}
