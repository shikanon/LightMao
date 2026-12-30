import { useEffect, useId, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  SlidersHorizontal,
  Zap,
} from 'lucide-react';
import type { AgentModelRouting, AgentReasoningEffort } from '../../../../packages/shared/types';
import { modelImageInput, nativeInputSummary } from '../../../../packages/shared/model-budget';
import { mainReasoning, smartAgentModels } from '../../../../packages/shared/agent-model-routing';
import { ApiError, patch } from '../api';
import { useWorkspace } from '../context';
import { hasDesktopActions } from '../desktop';
import './agent-model-select.css';

const effortLabels = { none: '关闭', low: '低', high: '高', max: '最高' };

function pickerHint(text: string, description = text) {
  return { 'aria-description': description, 'data-tooltip': text };
}

function ReasoningSlider({
  label,
  description,
  inputs,
  openModels,
  reasoning,
  saving,
  save,
}: {
  label: string;
  description: string;
  inputs: string;
  openModels: () => void;
  reasoning: NonNullable<AgentModelRouting['reasoning']>;
  saving: boolean;
  save: (value: AgentReasoningEffort) => Promise<void>;
}) {
  const { levels, effort } = reasoning;
  const dragging = useRef(false);
  const [draft, setDraft] = useState<AgentReasoningEffort>();
  const value = draft ?? effort;
  const index = levels.indexOf(value);
  const progress = index / Math.max(1, levels.length - 1);
  const initial = mainReasoning(reasoning.modelId)?.effort ?? effort;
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
      <div className="reasoning-header">
        <button
          type="button"
          className="reasoning-action"
          {...pickerHint('最低推理强度 · ' + effortLabels[levels[0]])}
          aria-label="使用最低推理强度"
          disabled={saving}
          onClick={() => void commit(levels[0])}
        >
          <Zap size={15} />
        </button>
        <button
          type="button"
          className="model-choice"
          onClick={openModels}
          aria-label={'更换模型，' + label}
          {...pickerHint(inputs, description)}
        >
          <strong aria-live="polite">{effortLabels[value]}</strong>
          <span>
            <span className="selection-label">{label}</span>
            <ChevronRight size={12} />
          </span>
        </button>
        <button
          type="button"
          className="reasoning-action"
          {...pickerHint('恢复默认 · ' + effortLabels[initial])}
          aria-label="恢复默认推理强度"
          disabled={saving}
          onClick={() => void commit(initial)}
        >
          <RotateCcw size={15} />
        </button>
      </div>
      <div className="reasoning-slider">
        <div className="reasoning-track" aria-hidden="true">
          <span
            style={{
              width: 'calc(' + progress * 100 + '% + var(--thumb) * ' + (0.5 - progress) + ')',
            }}
          />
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
    </>
  );
}

export function AgentModelSelect({
  running,
  visionHint,
  compact = false,
}: {
  running: boolean;
  visionHint?: string;
  compact?: boolean;
}) {
  const w = useWorkspace();
  const picker = useId();
  const [saving, setSaving] = useState(false);
  const [showModels, setShowModels] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const routing = w.cloud.agentModelRouting;
  const reasoning = routing?.reasoning;
  const listOpen = showModels || !reasoning;
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      const button = trigger.current;
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        !(mac ? event.metaKey : event.ctrlKey) ||
        !event.shiftKey ||
        event.code !== 'KeyM' ||
        !button?.getClientRects().length ||
        button.disabled ||
        document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')
      )
        return;
      event.preventDefault();
      button.focus();
      button.click();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [mac]);
  function focusSelection() {
    const root = panel.current;
    if (!root?.matches(':popover-open')) return;
    const control = root.querySelector<HTMLElement>('[aria-selected="true"], input[type="range"]');
    control?.focus({ preventScroll: true });
    control?.scrollIntoView({ block: 'nearest' });
  }
  useEffect(focusSelection, [listOpen]);
  if (w.local.personalModel?.enabled)
    return (
      <button
        className={compact ? 'icon-button' : 'model-select current-model'}
        aria-label={compact ? '自定义模型设置，' + w.local.personalModel.modelId : undefined}
        data-tooltip={
          '自定义 Responses API · 图片输入已' +
          (modelImageInput(w.local.personalModel) ? '开启' : '关闭') +
          ' · 前往设置'
        }
        onClick={() => w.setPage('settings')}
      >
        {compact ? (
          <SlidersHorizontal size={16} />
        ) : (
          <>
            <span className="selection-label">{w.local.personalModel.modelId}</span>
            <ChevronDown size={14} />
          </>
        )}
      </button>
    );
  const desktop = hasDesktopActions();
  const configured = routing?.configuredModel ?? w.cloud.model;
  const models = routing?.availableModels ?? [];
  const value =
    routing?.mode === 'smart'
      ? 'smart'
      : routing?.mode === 'fixed'
        ? 'fixed:' + routing.modelId
        : 'ark';
  const main = routing?.roles.main ?? w.cloud.model;
  const current = models.find((model) => model.modelId === main.modelId);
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
  const triggerLabel = value === 'ark' && !desktop && routing ? '默认 · ' + label : label;
  const depth = reasoning && effortLabels[reasoning.effort];
  const modelLabel = `选择模型，${triggerLabel}${depth ? '，推理强度' + depth : ''}`;
  const description = [
    title,
    nativeInputSummary(main.modelId),
    '图片随对话发送已' + (modelImageInput(main) ? '开启' : '关闭'),
    visionHint,
  ]
    .filter(Boolean)
    .join('\n');
  function inputHint(modelId: string) {
    const mode =
      routing?.imageInputs?.[modelId] ?? (modelId === main.modelId ? main.imageInput : undefined);
    return nativeInputSummary(modelId) + (mode === 'off' ? '\n图片输入已关闭' : '');
  }
  function option(id: string, name: string, hint: string, detail?: string) {
    const selected = value === id;
    return (
      <button
        key={id}
        type="button"
        role="option"
        value={id}
        aria-selected={selected}
        tabIndex={selected ? 0 : -1}
        aria-disabled={saving}
        {...pickerHint(hint)}
        data-tooltip-side="right"
        onClick={async () => {
          if (saving) return;
          if (!selected) await choose(id);
          if (reasoning) setShowModels(false);
          else panel.current?.hidePopover();
        }}
      >
        <span>
          {name}
          {detail && <small>{detail}</small>}
        </span>
        {selected && <Check size={16} aria-hidden="true" />}
      </button>
    );
  }
  return (
    <>
      <button
        type="button"
        ref={trigger}
        className={
          compact ? 'icon-button model-trigger' : 'model-select current-model model-trigger'
        }
        aria-description={description}
        aria-label={modelLabel}
        aria-keyshortcuts={mac ? 'Meta+Shift+M' : 'Control+Shift+M'}
        data-tooltip={
          compact
            ? modelLabel
            : running || !routing
              ? undefined
              : reasoning
                ? '选择推理强度'
                : '选择模型'
        }
        data-tooltip-key={mac ? '⌘⇧M' : 'Ctrl+Shift+M'}
        aria-haspopup="dialog"
        popoverTarget={picker}
        disabled={running || !routing}
      >
        {compact ? (
          <SlidersHorizontal size={16} />
        ) : (
          <>
            <span className="selection-label">{triggerLabel}</span>
            {depth && <span className="model-effort">{depth}</span>}
          </>
        )}
      </button>
      {!running && (
        <div
          ref={panel}
          id={picker}
          popover="auto"
          role="dialog"
          aria-label="模型与思考深度"
          className="model-picker"
          onToggle={(event) => {
            if (event.currentTarget.matches(':popover-open')) focusSelection();
            else setShowModels(false);
          }}
        >
          {listOpen ? (
            <>
              {reasoning ? (
                <button
                  type="button"
                  className="model-heading"
                  aria-label="返回推理强度"
                  onClick={() => setShowModels(false)}
                >
                  <ChevronLeft size={13} />
                  选择模型
                </button>
              ) : (
                <div className="model-heading">选择模型</div>
              )}
              <div
                className="model-options"
                role="listbox"
                aria-label="选择模型"
                onKeyDown={(event) => {
                  const options = Array.from(event.currentTarget.querySelectorAll('button'));
                  const index = options.indexOf(document.activeElement as HTMLButtonElement);
                  const last = options.length - 1;
                  const next: Record<string, number> = {
                    ArrowDown: Math.min(last, index + 1),
                    ArrowUp: Math.max(0, index - 1),
                    Home: 0,
                    End: last,
                  };
                  if (Object.hasOwn(next, event.key)) {
                    event.preventDefault();
                    options[next[event.key]].focus();
                  }
                }}
              >
                {option(
                  'ark',
                  '默认',
                  (configured.label || configured.modelId) + '\n' + inputHint(configured.modelId),
                  '跟随服务端配置',
                )}
                {(!desktop || value === 'smart') &&
                  option(
                    'smart',
                    '智能选择',
                    '主控模型 · ' +
                      inputHint(value === 'smart' ? main.modelId : smartAgentModels.main),
                    '按角色分配',
                  )}
                {models.map((model) =>
                  option('fixed:' + model.modelId, model.label + suffix, inputHint(model.modelId)),
                )}
              </div>
            </>
          ) : (
            <ReasoningSlider
              key={reasoning.modelId}
              label={label}
              description={description}
              inputs={inputHint(main.modelId)}
              openModels={() => setShowModels(true)}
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
