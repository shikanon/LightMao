import { useId, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { AgentModelRouting, AgentReasoningEffort } from '../../../../packages/shared/types';
import { ApiError, patch } from '../api';
import { useWorkspace } from '../context';
import { hasDesktopActions } from '../desktop';
import './agent-model-select.css';

const effortLabels = { none: '关闭', low: '低', high: '高', max: '最高' };

function ReasoningSlider({
  reasoning,
  saving,
  save,
}: {
  reasoning: NonNullable<AgentModelRouting['reasoning']>;
  saving: boolean;
  save: (value: AgentReasoningEffort) => Promise<void>;
}) {
  const { levels, effort } = reasoning;
  const dragging = useRef(false);
  const [draft, setDraft] = useState<AgentReasoningEffort>();
  const value = draft ?? effort;
  const index = levels.indexOf(value);
  async function commit(next: AgentReasoningEffort) {
    if (saving) return;
    setDraft(next);
    try {
      if (next !== effort) await save(next);
    } finally {
      setDraft(undefined);
    }
  }
  return (
    <>
      <div className="reasoning-slider">
        <div className="reasoning-track" aria-hidden="true">
          <span style={{ width: (index / (levels.length - 1)) * 100 + '%' }} />
          {levels.map((level, i) => (
            <i key={level} className={i < index ? 'filled' : ''} />
          ))}
        </div>
        <input
          type="range"
          aria-label="思考深度"
          aria-valuetext={effortLabels[value]}
          min={0}
          max={levels.length - 1}
          step={1}
          value={index}
          aria-disabled={saving}
          onPointerDown={(e) => {
            if (saving) return e.preventDefault();
            if (e.button !== 0) return;
            dragging.current = true;
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onChange={(e) => {
            if (saving) return;
            const next = levels[e.currentTarget.valueAsNumber];
            if (dragging.current) setDraft(next);
            else void commit(next);
          }}
          onPointerUp={(e) => {
            if (!dragging.current) return;
            dragging.current = false;
            void commit(levels[e.currentTarget.valueAsNumber]);
          }}
          onLostPointerCapture={() => {
            if (dragging.current) setDraft(undefined);
            dragging.current = false;
          }}
        />
      </div>
      <div className="reasoning-levels" role="group" aria-label="思考深度档位">
        {levels.map((level) => (
          <button
            type="button"
            key={level}
            aria-pressed={level === value}
            aria-disabled={saving}
            onClick={() => void commit(level)}
          >
            {effortLabels[level]}
          </button>
        ))}
      </div>
    </>
  );
}

export function AgentModelSelect({ running, visionHint }: { running: boolean; visionHint?: string }) {
  const w = useWorkspace();
  const picker = useId();
  const [saving, setSaving] = useState(false);
  if (w.local.personalModel?.enabled)
    return (
      <button
        className="model-select current-model"
        title="自定义 Responses API · 前往设置"
        onClick={() => w.setPage('settings')}
      >
        <span className="selection-label">{w.local.personalModel.modelId}</span>
        <ChevronDown size={14} />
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
  const title = !w.cloud.arkConfigured
    ? '模型服务尚未配置，请联系管理员。'
    : routing?.mode === 'smart'
      ? `智能选择 · 主控：${routing.roles.main.label}；编码：${routing.roles.coding.label}；素材统筹：${routing.roles.art.label}；审阅：${routing.roles.review.label}。图片、视频与感知使用各自后端模型。`
      : `当前模型路由：${w.cloud.model.modelId}${w.cloud.model.enabled ? '' : ' · 已停用'}`;
  function choose(next: string) {
    return update(
      next === 'smart'
        ? { mode: 'smart' }
        : next.startsWith('fixed:')
          ? { mode: 'fixed', modelId: next.slice(6) }
          : { mode: 'configured' },
    );
  }
  async function update(selection: object) {
    if (!routing || running || saving) return;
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
  const label =
    (value === 'smart' ? '智能选择' : current?.label || main.label || main.modelId) + suffix;
  const triggerLabel = value === 'ark' && !modelsOnly && routing ? '默认 · ' + label : label;
  const choice = (
    <label className="model-choice">
      <span className="selection-label">{label}</span>
      <ChevronDown size={14} aria-hidden="true" />
      <select
        aria-label="模型模式"
        value={value}
        onChange={(e) => void choose(e.target.value)}
        disabled={running || saving}
      >
        {includeConfigured && (
          <option value="ark">
            {!modelsOnly && routing ? '默认 · ' : ''}
            {configured.label || configured.modelId}
            {suffix}
          </option>
        )}
        {!modelsOnly && routing && <option value="smart">智能选择{suffix}</option>}
        {models.map((model) => (
          <option key={model.modelId} value={'fixed:' + model.modelId}>
            {model.label}
            {suffix}
          </option>
        ))}
      </select>
    </label>
  );
  const reasoning = routing?.reasoning;
  const depth = reasoning && effortLabels[reasoning.effort];
  return (
    <>
      <button
        type="button"
        className="model-select current-model model-trigger"
        title={[title, visionHint].filter(Boolean).join('\n')} aria-description={visionHint}
        aria-label={`选择模型，${triggerLabel}${depth ? '，思考深度' + depth : ''}`}
        aria-haspopup="dialog"
        popoverTarget={picker}
        disabled={running || !routing}
      >
        <span className="selection-label">{triggerLabel}</span>
        {depth && <span className="model-effort">{depth}</span>}
      </button>
      {!running && (
        <div
          id={picker}
          popover="auto"
          role="dialog"
          aria-label="模型与思考深度"
          className="model-picker"
        >
          {choice}
          {reasoning && (
            <ReasoningSlider
              key={reasoning.modelId}
              reasoning={reasoning}
              saving={saving}
              save={(reasoningEffort) => update({ modelId: main.modelId, reasoningEffort })}
            />
          )}
        </div>
      )}
    </>
  );
}
