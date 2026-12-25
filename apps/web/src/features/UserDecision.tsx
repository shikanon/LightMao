import { useState } from 'react';
import type { RunEvent } from '../../../../packages/shared/types';
import { post } from '../api';
import './user-decision.css';

export function pendingDecision(events: RunEvent[], runId?: string) {
  const last = events.findLast(
    (e) => e.runId === runId && (e.type === 'decision.requested' || e.type === 'decision.answered'),
  );
  if (last?.type !== 'decision.requested') return;
  const { id, question, options } = last.data;
  if (
    typeof id === 'string' &&
    typeof question === 'string' &&
    Array.isArray(options) &&
    options.every((x) => typeof x === 'string')
  )
    return { runId: last.runId, id, question, options };
}

// Keep the model's original indices when it already supplied a generic fallback.
const otherLabel =
  /^(?:其他|其它|other)\s*(?:[（(](?:请说明|请填写|自定义|请补充|请指定|please specify)[)）])?[:：…]*$/i;

export function UserDecision({ item }: { item: NonNullable<ReturnType<typeof pendingDecision>> }) {
  const [choice, choose] = useState<number | 'other'>();
  const [customText, setCustomText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, showError] = useState('');
  const canSubmit = !sending && choice !== undefined && (choice !== 'other' || !!customText.trim());
  const submit = async () => {
    if (!canSubmit) return;
    showError('');
    setSending(true);
    try {
      await post('/local/runs/' + encodeURIComponent(item.runId) + '/decision', {
        id: item.id,
        ...(choice === 'other' ? { customText: customText.trim() } : { index: choice }),
      });
    } catch {
      setSending(false);
      showError('提交未确认，请检查连接和当前任务状态。');
    }
  };
  return (
    <section className="agent-choice" aria-label="等待你选择" role="region">
      <fieldset disabled={sending}>
        <legend>{item.question}</legend>
        {item.options.map((text, i) => otherLabel.test(text.trim()) ? null : (
          <label key={i}>
            <input
              type="radio"
              name={item.id}
              value={i}
              checked={choice === i}
              onChange={() => choose(i)}
            />
            {text}
          </label>
        ))}
        <div className="agent-choice-other">
          <label>
            <input
              type="radio"
              name={item.id}
              value="other"
              checked={choice === 'other'}
              onChange={() => choose('other')}
            />
            其他
          </label>
          {choice === 'other' && (
            <textarea
              autoFocus
              aria-label="其他回答"
              placeholder="输入你的想法或具体要求…"
              rows={1}
              maxLength={4000}
              value={customText}
              onChange={(event) => setCustomText(event.target.value)}
            />
          )}
        </div>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <footer>
        <span>仅用于本次取舍，不更改权限。</span>
        <button
          className="button primary"
          type="button"
          disabled={!canSubmit}
          onClick={() => void submit()}
        >
          {sending ? '提交中…' : '确认并继续'}
        </button>
      </footer>
    </section>
  );
}
