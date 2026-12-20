import { useEffect, useState } from 'react';
import { ApiError, patch } from '../api';
import { useWorkspace } from '../context';
import { hasDesktopActions } from '../desktop';
import './agent-model-select.css';

export function AgentModelSelect({ running, visionHint }: { running: boolean; visionHint?: string }) {
  const w = useWorkspace();
  const [saving, setSaving] = useState(false);
  const [hovering, setHovering] = useState(false);
  const disabled = running || saving;
  const personal = w.local.personalModel?.enabled;
  useEffect(() => {
    if (!hovering) return;
    if (disabled || personal) {
      setHovering(false);
      return;
    }
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) setHovering(false);
    };
    window.addEventListener('keydown', dismiss);
    return () => window.removeEventListener('keydown', dismiss);
  }, [hovering, disabled, personal]);
  if (w.local.personalModel?.enabled)
    return (
      <button
        className="model-select current-model"
        title={['自定义 Responses API · 前往设置', visionHint].filter(Boolean).join('\n')}
        onClick={() => w.setPage('settings')}
      >
        <span className="selection-label">{w.local.personalModel.modelId}</span>
      </button>
    );
  const routing = w.cloud.agentModelRouting;
  const modelsOnly = hasDesktopActions();
  const configured = routing?.configuredModel ?? w.cloud.model;
  const models = routing?.availableModels ?? [];
  const includeConfigured =
    !modelsOnly || !models.some((model) => model.modelId === configured.modelId);
  const modeValue =
    routing?.mode === 'smart'
      ? 'smart'
      : routing?.mode === 'fixed'
        ? 'fixed:' + routing.modelId
        : 'ark';
  const main = routing?.roles.main ?? w.cloud.model;
  const current = models.find((model) => model.modelId === main.modelId);
  const modelValue = current ? 'fixed:' + current.modelId : 'ark';
  const value = modelsOnly ? modelValue : modeValue;
  const suffix = w.cloud.model.enabled ? '' : ' · 已停用';
  const options = models.map((model) => ({ value: 'fixed:' + model.modelId, label: model.label }));
  if (!modelsOnly && routing) options.unshift({ value: 'smart', label: '智能选择' });
  if (includeConfigured)
    options.unshift({
      value: 'ark',
      label: (!modelsOnly && routing ? '默认 · ' : '') + (configured.label || configured.modelId),
    });
  const title = !w.cloud.arkConfigured
    ? '模型服务尚未配置，请联系管理员。'
    : routing?.mode === 'smart'
      ? `智能选择 · 主控：${routing.roles.main.label}；编码：${routing.roles.coding.label}；素材统筹：${routing.roles.art.label}；审阅：${routing.roles.review.label}。图片、视频与感知使用各自后端模型。`
      : `当前模型路由：${w.cloud.model.modelId}${w.cloud.model.enabled ? '' : ' · 已停用'}`;
  async function choose(next: string) {
    if (!routing) return;
    const selection =
      next === 'smart'
        ? { mode: 'smart' }
        : next.startsWith('fixed:')
          ? { mode: 'fixed', modelId: next.slice(6) }
          : { mode: 'configured' };
    setSaving(true);
    try {
      await w.perform(async () => {
        try {
          await patch('/api/model-selection', { ...selection, revision: routing.revision });
        } catch (error) {
          if (error instanceof ApiError && error.status === 409) {
            await w.refresh();
            w.notify('其他窗口更新了模型选择，已刷新，请重新选择。');
            return;
          }
          throw error;
        }
        await w.refresh();
      });
    } finally {
      setSaving(false);
    }
  }
  return (
    <div
      className="model-select current-model"
      onPointerEnter={(event) => {
        if (
          event.pointerType === 'mouse' &&
          !disabled &&
          CSS.supports('appearance: base-select') &&
          !event.currentTarget.querySelector('select:open')
        )
          setHovering(true);
      }}
      onPointerLeave={() => setHovering(false)}
    >
      {modelsOnly && (
        <span className="selection-label" aria-hidden="true">
          {current?.label || main.label || main.modelId}
          {suffix}
        </span>
      )}
      <select
        aria-label="模型模式"
        aria-description={[title, visionHint].filter(Boolean).join('\n')}
        title={hovering ? undefined : visionHint}
        value={value}
        onPointerDown={() => setHovering(false)}
        onKeyDown={() => setHovering(false)}
        onChange={(e) => void choose(e.target.value)}
        disabled={disabled}
      >
        {options.map((item) => (
          <option key={item.value} value={item.value}>
            {item.label}
            {suffix}
          </option>
        ))}
      </select>
      {hovering && !disabled && (
        <div
          className="model-hover-menu"
          role="listbox"
          aria-label="选择模型"
          onMouseDown={(e) => e.preventDefault()}
        >
          {options.map((item) => (
            <button
              key={item.value}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={item.value === value}
              onClick={() => {
                setHovering(false);
                if (item.value !== value) void choose(item.value);
              }}
            >
              {item.label}
              {suffix}
            </button>
          ))}
          {visionHint && <p className="model-vision-hint" aria-hidden="true">{visionHint}</p>}
        </div>
      )}
    </div>
  );
}
