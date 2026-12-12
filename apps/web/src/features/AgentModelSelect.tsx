import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { Mode } from '../../../../packages/shared/types';
import { ApiError, patch } from '../api';
import { useWorkspace } from '../context';
import { isWindowsDesktop } from '../desktop';
import './agent-model-select.css';

export function AgentModelSelect({
  mode,
  setMode,
  running,
}: {
  mode: Mode;
  setMode: (mode: Mode) => void;
  running: boolean;
}) {
  const w = useWorkspace();
  const [saving, setSaving] = useState(false);
  const routing = w.cloud.agentModelRouting;
  const modelsOnly = isWindowsDesktop();
  const configured = routing?.configuredModel ?? w.cloud.model;
  const models = routing?.availableModels ?? [];
  const includeConfigured = !modelsOnly || !models.some((model) => model.modelId === configured.modelId);
  const modeValue =
    mode === 'demo'
      ? 'demo'
      : routing?.mode === 'smart'
        ? 'smart'
        : routing?.mode === 'fixed'
          ? 'fixed:' + routing.modelId
          : 'ark';
  const main = routing?.roles.main ?? w.cloud.model;
  const current = models.find((model) => model.modelId === main.modelId);
  const modelValue = current ? 'fixed:' + current.modelId : 'ark';
  const value = modelsOnly ? modelValue : modeValue;
  const suffix = w.cloud.model.enabled ? '' : ' · 已停用';
  const title =
    mode === 'demo'
      ? '静态演示，不调用真实模型'
      : routing?.mode === 'smart'
        ? `智能选择 · 主控：${routing.roles.main.label}；编码：${routing.roles.coding.label}；素材统筹：${routing.roles.art.label}；审阅：${routing.roles.review.label}。图片、视频与感知使用各自后端模型。`
        : `当前模型路由：${w.cloud.model.modelId}${w.cloud.model.enabled ? '' : ' · 已停用'}`;
  async function choose(next: string) {
    if (next === 'demo') {
      setMode('demo');
      return;
    }
    if (!routing) {
      setMode('ark');
      return;
    }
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
          await patch('/api/model-selection', { ...selection, revision: routing!.revision });
        } catch (error) {
          if (error instanceof ApiError && error.status === 409) {
            await w.refresh();
            w.notify('其他窗口更新了模型选择，已刷新，请重新选择。');
            return;
          }
          throw error;
        }
        await w.refresh();
        if (!modelsOnly || w.cloud.arkConfigured) setMode('ark');
      });
    } finally {
      setSaving(false);
    }
  }
  return (
    <label className="model-select current-model" title={title}>
      {modelsOnly && (
        <span className="selection-label" aria-hidden="true">
          {current?.label || main.label || main.modelId}{suffix}
        </span>
      )}
      <select
        aria-label="模型模式"
        value={value}
        onChange={(e) => void choose(e.target.value)}
        disabled={running || saving}
      >
        {!modelsOnly && <option value="demo">演示模式</option>}
        {includeConfigured && (
          <option value="ark">
            {!modelsOnly && routing ? '默认 · ' : ''}{configured.label || configured.modelId}{suffix}
          </option>
        )}
        {!modelsOnly && routing && <option value="smart">智能选择{suffix}</option>}
        {models.map((model) => (
          <option key={model.modelId} value={'fixed:' + model.modelId}>
            {model.label}{suffix}
          </option>
        ))}
      </select>
      <ChevronDown size={12} aria-hidden="true" />
    </label>
  );
}
