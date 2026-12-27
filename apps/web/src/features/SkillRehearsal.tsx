import { useEffect, useRef, useState } from 'react';
import { Play } from 'lucide-react';
import {
  recordingLimits as limits,
  recordingTarget,
  type RecordedSkillDraft,
  type SkillRehearsal,
} from '../../../../packages/shared/skill-recording';
import { api, currentAuthUser } from '../api';
import { useWorkspace } from '../context';

type Props = {
  draft: RecordedSkillDraft;
  task: string;
  setTask: (text: string) => void;
  result?: SkillRehearsal;
  setResult: (result?: SkillRehearsal) => void;
  onApply: (content: string) => void;
  onBack: () => void;
};

export function Rehearsal({ draft, task, setTask, result, setResult, onBack, onApply }: Props) {
  const w = useWorkspace();
  const target = recordingTarget(w.cloud, w.local.personalModel);
  const owner = w.cloud.user.id;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  function cancel() {
    request.current?.abort();
    request.current = null;
    setBusy(false);
  }
  async function run() {
    if (!task.trim() || request.current || currentAuthUser() !== owner) return;
    const controller = (request.current = new AbortController());
    setBusy(true);
    setError('');
    setResult(undefined);
    try {
      const report = await api<SkillRehearsal>('/local/skills/rehearse', {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({ target, draft, task: task.trim() }),
      });
      if (!controller.signal.aborted && currentAuthUser() === owner) setResult(report);
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(reason instanceof Error ? reason.message : '模拟失败，请重新试用。');
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  }
  return (
    <div className="recording-trial">
      <strong>{draft.name}</strong>
      <p>换一个日期、文件或筛选条件，看看轻喵会怎样处理。模拟只读草稿，不会操作电脑或修改文件。</p>
      <label>
        试用任务
        <textarea
          rows={3}
          value={task}
          maxLength={limits.taskChars}
          placeholder="例如，这次只导出进行中的任务，并核对实际条数。"
          disabled={busy}
          onChange={(e) => {
            setError('');
            setTask(e.target.value);
          }}
        />
      </label>
      <p className="form-hint">
        仅将草稿和试用任务发给{target.personal ? '自定义模型' : '账号模型'} {target.modelId}
        ，可能消耗额度。
      </p>
      {busy && <p role="status">正在检查输入、操作顺序和验收方法…</p>}
      {error && (
        <p className="recording-alert" role="alert">
          {error}
        </p>
      )}
      {result && (
        <section className="recording-result" aria-label="模拟结果">
          <strong role="status">模拟结果 · 尚未执行</strong>
          <h3>预计步骤</h3>
          <ol>
            {result.plan.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ol>
          <h3>完成后核对</h3>
          <ul>
            {result.checks.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
          {result.issues.length > 0 ? (
            <div className="recording-issues">
              <h3>需要确认的地方</h3>
              <ul>
                {result.issues.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="form-hint">这次模拟未发现明显问题。实际执行仍需核对结果。</p>
          )}
          {result.revision && result.revision !== draft.content && (
            <details>
              <summary>对照修订建议</summary>
              <h3>当前正文</h3>
              <pre>{draft.content}</pre>
              <h3>建议正文</h3>
              <pre>{result.revision}</pre>
              <button
                type="button"
                className="button secondary"
                onClick={() => onApply(result.revision!)}
              >
                采用修订并返回编辑
              </button>
            </details>
          )}
        </section>
      )}
      <footer>
        <button type="button" className="text-button" onClick={onBack}>
          返回编辑
        </button>
        {busy ? (
          <button type="button" className="button secondary" onClick={cancel}>
            停止模拟
          </button>
        ) : (
          <button
            type="button"
            className="button primary"
            disabled={!task.trim()}
            onClick={() => void run()}
          >
            <Play size={14} />
            {result ? '重新模拟' : '开始模拟'}
          </button>
        )}
      </footer>
    </div>
  );
}
