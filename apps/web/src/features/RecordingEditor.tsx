import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import {
  recordingLimits as limits,
  type RecordedAction,
} from '../../../../packages/shared/skill-recording';
import { recordingTime } from './skill-capture';
import { joinSections, skillSections } from './recording-draft';

export function ActionReview({
  actions,
  change,
}: {
  actions: RecordedAction[];
  change: (actions: RecordedAction[]) => void;
}) {
  return (
    <div className="recording-actions">
      <strong>网页操作 · {actions.length} 步</strong>
      <p className="form-hint">
        逐条修改或删除无关操作。请检查控件名称中的私人信息，补充输入规则。
      </p>
      <ol aria-label="网页操作">
        {actions.map(({ atMs, note }, index) => (
          <li key={index}>
            <span>{recordingTime(atMs)}</span>
            <label>
              <input
                aria-label={'网页操作 ' + (index + 1)}
                maxLength={limits.noteChars}
                value={note}
                onChange={(e) =>
                  change(actions.map((a, i) => (i === index ? { atMs, note: e.target.value } : a)))
                }
              />
            </label>
            <button
              type="button"
              className="icon-button"
              aria-label={'删除操作 ' + (index + 1)}
              onClick={() => change(actions.filter((_, i) => i !== index))}
            >
              <Trash2 size={15} />
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function RecordingEditor({
  content,
  change,
}: {
  content: string;
  change: (value: string) => void;
}) {
  const [source, setSource] = useState(false);
  // Keep typed line breaks (and partial edits) inside their original field.
  const [edited, setEdited] = useState<ReturnType<typeof skillSections>>();
  const sections = edited && joinSections(edited) === content ? edited : skillSections(content);
  const grouped = !!sections.length && !source;
  return (
    <div className="recording-editor">
      <div className="recording-step-row">
        <span>技能内容</span>
        {!!sections.length && (
          <button type="button" className="text-button" onClick={() => setSource(!source)}>
            {grouped ? '编辑全文' : '分段编辑'}
          </button>
        )}
      </div>
      {grouped ? (
        sections.map(({ heading, body }, i) => (
          <label key={i}>
            {heading}
            <textarea
              rows={Math.min(
                7,
                Math.max(2, body.split('\n').length + Math.floor(body.length / 60)),
              )}
              value={body}
              maxLength={Math.max(0, 30000 - content.length + body.length)}
              onChange={(e) => {
                const next = sections.map((section, j) =>
                  j === i ? { ...section, body: e.target.value } : section,
                );
                setEdited(next);
                change(joinSections(next));
              }}
            />
          </label>
        ))
      ) : (
        <label>
          <textarea
            rows={9}
            required
            aria-label="技能内容"
            className="code-editor"
            maxLength={30000}
            value={content}
            onChange={(e) => change(e.target.value)}
          />
        </label>
      )}
      {content.length > 30000 && <p role="alert">技能内容最多 30000 字，请精简后保存。</p>}
    </div>
  );
}
