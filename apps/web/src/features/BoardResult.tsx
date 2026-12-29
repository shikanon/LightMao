import { useEffect, useState } from 'react';
import { ArrowUpRight, ChevronRight, FileText, MessageSquareText } from 'lucide-react';
import type { BoardLane, BoardResult, BoardTask } from '../../../../packages/shared/task-board';
import { api } from '../api';
import { MarkdownContent } from '../components/MarkdownContent';
import { Modal, Spinner } from '../components/UI';
import { useWorkspace } from '../context';
import { ArtifactViewer } from './ArtifactViewer';
import { visibleAnswer } from './ExecutionTrace';
import './board-result.css';

export function BoardResultButton({ task, open }: { task: BoardTask; open: () => void }) {
  const result = task.result;
  const file = result?.firstFile;
  const label = !result ? '查看结果' : !file ? '查看回答' :
    result.fileCount > 1 ? `查看 ${result.fileCount} 个文件` : file.split('/').at(-1);
  const Icon = file ? FileText : MessageSquareText;
  return (
    <button type="button" className="tb-result-link" aria-haspopup="dialog" onClick={open}
      data-tooltip={result?.fileCount === 1 ? file : undefined}>
      <Icon size={14} aria-hidden="true" />
      <span>{label}</span>
      <ChevronRight size={13} aria-hidden="true" />
    </button>
  );
}

export function BoardResultPanel({ task, lane, close }: {
  task: Pick<BoardTask,'id'|'prompt'>;
  lane: Pick<BoardLane,'projectId'|'sessionId'|'worktree'>;
  close: () => void;
}) {
  const w = useWorkspace();
  const [result, setResult] = useState<BoardResult>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState('');
  useEffect(() => {
    const request = new AbortController();
    setError('');
    void api<BoardResult>('/local/board/tasks/' + encodeURIComponent(task.id) + '/result', {
      signal: request.signal,
    }).then(value => {
      if (request.signal.aborted) return;
      setResult(value);
      setSelected(value.files[0] ?? '');
    }).catch(e => {
      if (!request.signal.aborted) setError(e instanceof Error ? e.message : '暂时无法打开结果');
    });
    return () => request.abort();
  }, [task.id, attempt]);

  const open = (draft?: string) => w.openSession(lane.sessionId, result?.messageId, draft);
  const resume = () => {
    const title = task.prompt.replace(/\s+/g, ' ').slice(0, 100);
    open(selected ? '继续处理「' + selected + '」，' : '接着「' + title + '」这次的回答，');
  };
  return (
    <Modal title="任务结果" onClose={close}>
      <div className="tb-result">
        <p className="tb-result-task" data-tooltip={task.prompt}>{task.prompt}</p>
        {result && result.files.length > 0 && (
          <div className="tb-result-choices" role="group" aria-label="查看结果">
            <button aria-pressed={!selected} onClick={() => setSelected('')}>回答</button>
            {result.files.map(path => (
              <button key={path} aria-label={path} aria-pressed={selected === path}
                data-tooltip={path} onClick={() => setSelected(path)}>
                <FileText size={14} aria-hidden="true" /><span>{path}</span>
              </button>
            ))}
          </div>
        )}
        <div className="tb-result-body" key={selected} tabIndex={0} aria-label={selected || '任务回答'}>
          {error ? (
            <div role="alert" className="tb-result-error">
              {error}
              <button className="button secondary" onClick={() => setAttempt(n => n + 1)}>重试</button>
            </div>
          ) : !result ? <Spinner /> : selected ? (
            <ArtifactViewer projectId={lane.projectId} sessionId={lane.sessionId} path={selected}
              resultRunId={result.runId} worktree={!!lane.worktree} readOnly onShowAnswer={() => setSelected('')} />
          ) : (
            <MarkdownContent>{visibleAnswer(result.text, result.mode) || '本次没有文字回答。'}</MarkdownContent>
          )}
        </div>
      </div>
      <footer>
        <button className="text-button" onClick={() => open()}>打开会话 <ArrowUpRight size={14}/></button>
        {result && <button className="button primary" onClick={resume}>继续处理</button>}
      </footer>
    </Modal>
  );
}
