import { nativeInputSummary } from '../../../../packages/shared/model-budget';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  FileText,
  GitBranch,
  Plus,
  Sparkles,
  X,
} from 'lucide-react';
import { resolveExpertTeam, skillAvailable } from '../../../../packages/shared/expert-teams';
import type {
  BoardLane,
  BoardTask,
  BoardTaskInput,
  TaskBoardData,
} from '../../../../packages/shared/task-board';
import type {
  Project,
  SessionPage,
  SessionSummary,
  WorkMode,
} from '../../../../packages/shared/types';
import { api } from '../api';
import { Modal, Spinner } from '../components/UI';
import { useWorkspace } from '../context';
import { slashSelection } from './slash-composer';

export const modeLabels: Record<WorkMode, string> = { act: '执行', plan: '计划', goal: '目标' };

function SessionPicker({
  board,
  value,
  select,
}: {
  board: TaskBoardData;
  value: string;
  select: (session?: SessionSummary) => void;
}) {
  const [items, setItems] = useState<SessionSummary[]>([]);
  const [cursor, setCursor] = useState('');
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    const params = new URLSearchParams({
      projectId: board.projectId,
      state: 'active',
      limit: '50',
    });
    if (cursor) params.set('cursor', cursor);
    setLoading(true);
    setError('');
    void api<SessionPage>('/local/sessions?' + params, { signal: request.signal })
      .then((page) => {
        if (request.signal.aborted) return;
        setItems((prev) => (cursor ? [...prev, ...page.items] : page.items));
        setNext(page.nextCursor);
      })
      .catch((e) => {
        if (!request.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!request.signal.aborted) setLoading(false);
      });
    return () => request.abort();
  }, [board.projectId, cursor, attempt]);
  const available = items.filter((s) => !board.lanes.some((l) => l.sessionId === s.id));
  return (
    <div className="tb-session-select">
      <select
        aria-label="选择已有会话"
        value={value}
        onChange={(e) => select(available.find((s) => s.id === e.target.value))}
      >
        <option value="">
          {loading ? '读取中…' : available.length ? '选择未绑定泳道的会话' : '暂无可绑定的会话'}
        </option>
        {available.map((s) => (
          <option key={s.id} value={s.id}>
            {s.title} · {new Date(s.updatedAt).toLocaleDateString('zh-CN')}
            {s.worktree && ' · ' + s.worktree.branch}
          </option>
        ))}
      </select>
      {error ? (
        <button className="tb-quiet" data-tooltip={error} onClick={() => setAttempt(attempt + 1)}>
          重试
        </button>
      ) : (
        next && (
          <button className="tb-quiet" disabled={loading} onClick={() => setCursor(next)}>
            加载更多
          </button>
        )
      )}
    </div>
  );
}

type Draft = BoardTaskInput & { key: number };
type Choice = { id: string; name: string; description?: string };
function TaskEditor({
  draft,
  index,
  count,
  initialFocus,
  skills,
  change,
  remove,
  move,
}: {
  draft: Draft;
  index: number;
  count: number;
  initialFocus: boolean;
  skills: Choice[];
  change: (value: Partial<BoardTaskInput>) => void;
  remove: () => void;
  move: (step: number) => void;
}) {
  const w = useWorkspace();
  const [picker, setPicker] = useState<'skillIds' | 'assetIds'>();
  const [query, setQuery] = useState('');
  const options = { skillIds: skills, assetIds: w.cloud.assets };
  const matches = picker
    ? options[picker].filter((item) =>
        item.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
      )
    : [];
  const selected = picker ? (draft[picker] ?? []) : [];
  const label = '任务 ' + (index + 1);
  const routing = w.cloud.agentModelRouting;
  const main = routing?.roles.main ?? w.cloud.model;
  const models = routing?.availableModels ?? [];
  return (
    <div className="tb-editor">
      {count > 1 && (
        <div className="tb-editor-title">
          <strong>{label}</strong>
          <div className="tb-actions">
            <button
              className="icon-button"
              aria-label={'上移' + label}
              data-tooltip="上移"
              disabled={index === 0}
              onClick={() => move(-1)}
            >
              <ArrowUp size={14} />
            </button>
            <button
              className="icon-button"
              aria-label={'下移' + label}
              data-tooltip="下移"
              disabled={index === count - 1}
              onClick={() => move(1)}
            >
              <ArrowDown size={14} />
            </button>
            <button
              className="icon-button"
              aria-label={'移除' + label}
              data-tooltip="移除"
              onClick={remove}
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}
      <textarea
        data-initial-focus={initialFocus || undefined}
        aria-label={label}
        rows={2}
        value={draft.prompt}
        maxLength={16000}
        placeholder="要完成什么任务？"
        onChange={(e) => {
          const text = e.target.value;
          const slash =
            w.local.runtime.workflowModes &&
            !(e.nativeEvent as InputEvent).isComposing &&
            slashSelection(text);
          change(slash ? { prompt: slash.body, workMode: slash.mode } : { prompt: text });
        }}
      />
      <div className="tb-options">
        <select
          aria-label={label + ' 模式'}
          value={draft.workMode ?? 'act'}
          onChange={(e) => change({ workMode: e.target.value as WorkMode })}
        >
          <option value="act">执行</option>
          {w.local.runtime.workflowModes && (
            <>
              <option value="plan">计划</option>
              <option value="goal">目标</option>
            </>
          )}
        </select>
        <select
          aria-label={label + ' 模型'}
          value={draft.modelId ?? ''}
          onChange={(e) => change({ modelId: e.target.value || undefined })}
        >
          <option value="">
            跟随账号 ·{' '}
            {w.local.personalModel?.enabled
              ? w.local.personalModel.modelId
              : routing?.mode === 'smart'
                ? '智能选择'
                : main.label || main.modelId}
          </option>
          {draft.modelId && !models.some((m) => m.modelId === draft.modelId) && (
            <option value={draft.modelId}>{draft.modelId} · 不可用</option>
          )}
          {models.map((m) => (
            <option key={m.modelId} value={m.modelId}>
              {m.label} · {nativeInputSummary(m.modelId)}
            </option>
          ))}
        </select>
        {(['skillIds', 'assetIds'] as const).map((field) => (
          <button
            key={field}
            className="tb-quiet"
            aria-expanded={picker === field}
            onClick={() => {
              setPicker(picker === field ? undefined : field);
              setQuery('');
            }}
          >
            {field === 'skillIds' ? (
              <>
                <Sparkles size={13} />
                技能
              </>
            ) : (
              <>
                <FileText size={13} />
                资料
              </>
            )}
            {draft[field]?.length || null}
          </button>
        ))}
      </div>
      {draft.workMode === 'plan' && (
        <p className="tb-note">计划模式会先生成方案，请在会话中查看计划。</p>
      )}
      {picker && (
        <div className="tb-picker">
          <input
            placeholder="搜索名称"
            aria-label="搜索名称"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div>
            {!options[picker].length && (
              <span className="tb-note">
                {picker === 'skillIds' ? '当前项目暂无可用技能' : '暂无可用资料'}
              </span>
            )}
            {!!options[picker].length && !matches.length && (
              <span className="tb-note" role="status">
                没有匹配项 <button onClick={() => setQuery('')}>清空搜索</button>
              </span>
            )}
            {matches.map((item) => {
              const checked = selected.includes(item.id);
              return (
                <button
                  key={item.id}
                  role="checkbox"
                  aria-checked={checked}
                  data-tooltip={'description' in item ? item.description : item.name}
                  disabled={!checked && selected.length >= 8}
                  onClick={() =>
                    change({
                      [picker]: checked
                        ? selected.filter((id) => id !== item.id)
                        : [...selected, item.id],
                    })
                  }
                >
                  {checked && <Check size={13} />}
                  {item.name}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {(['skillIds', 'assetIds'] as const).map((field) =>
        draft[field]?.length ? (
          <div className="tb-tags" key={field}>
            {draft[field].map((id) => (
              <button
                key={id}
                onClick={() => change({ [field]: draft[field]?.filter((x) => x !== id) })}
              >
                {options[field].find((i) => i.id === id)?.name ?? id}
                <X size={12} />
              </button>
            ))}
          </div>
        ) : null,
      )}
    </div>
  );
}

export function BoardComposer({
  project,
  board,
  lane,
  newLane = false,
  task,
  busy,
  error,
  close,
  save,
}: {
  project: Project;
  board: TaskBoardData;
  lane?: BoardLane;
  newLane?: boolean;
  task?: BoardTask;
  busy: boolean;
  error: string;
  close: () => void;
  save: (method: 'PATCH' | 'POST', path: string, data: unknown) => Promise<void>;
}) {
  const w = useWorkspace();
  const [laneId, setLaneId] = useState(lane?.id ?? '');
  const [name, setName] = useState('');
  const [existing, setExisting] = useState(false);
  const [chosen, setChosen] = useState<SessionSummary>();
  const sessionId = chosen?.id ?? '';
  const [worktree, setWorktree] = useState(false);
  const [paused, setPaused] = useState(false);
  const [drafts, setDrafts] = useState<Draft[]>(() => [
    {
      key: 1,
      prompt: task?.prompt ?? '',
      workMode: task?.workMode ?? 'act',
      modelId: task?.modelId,
      skillIds: task?.skillIds,
      assetIds: task?.assetIds,
      referenceIds: task?.referenceIds,
    },
  ]);
  const nextKey = useRef(2);
  const panel = useRef<HTMLDivElement>(null);
  const manualLanes = board.lanes.filter((item) => !item.personalWorkId && !item.unavailable);
  const selected = manualLanes.find((l) => l.id === laneId);
  const creating = !laneId;
  const emptyLane = newLane && drafts.length === 1 && !drafts[0].prompt.trim();
  const suggestedName = Array.from(drafts[0].prompt.trim().replace(/\s+/g, ' '))
    .slice(0, 28)
    .join('');
  const laneName = name.trim() || suggestedName;
  const targetSession = selected
    ? w.local.sessions.find((s) => s.id === selected.sessionId)
    : chosen;
  const team = resolveExpertTeam(
    targetSession?.expertTeamChoice ?? 'project',
    project.expertTeamId,
  );
  const skills = w.skills.filter((skill) =>
    skillAvailable(skill, project.id, team, project.capabilityPauses),
  );
  const tasks = emptyLane
    ? []
    : drafts.map(({ key, ...input }) => ({ ...input, prompt: input.prompt.trim() }));
  const editable = !task || task.status === 'pending' || task.status === 'blocked';
  const valid =
    editable &&
    (creating ? !!laneName && (!existing || !!sessionId) : !!selected) &&
    tasks.every((t) => t.prompt);
  function submit() {
    if (!valid || busy) return;
    if (task) void save('PATCH', '/tasks/' + task.id, { action: 'edit', task: tasks[0] });
    else if (creating)
      void save('POST', '/lanes', {
        projectId: project.id,
        name: laneName,
        ...(existing ? { sessionId } : { worktree }),
        paused,
        tasks,
      });
    else void save('POST', '/lanes/' + laneId + '/tasks', { tasks });
  }
  function append() {
    const last = drafts[drafts.length - 1];
    setDrafts([
      ...drafts,
      {
        key: nextKey.current++,
        prompt: '',
        workMode: last.workMode,
        modelId: last.modelId,
        skillIds: last.skillIds,
      },
    ]);
    requestAnimationFrame(() => {
      const next = panel.current?.querySelector<HTMLTextAreaElement>(
        '.tb-editor:last-child textarea',
      );
      next?.focus({ preventScroll: true });
      next?.scrollIntoView({ block: 'center' });
    });
  }
  const submitLabel = task
    ? '保存修改'
    : emptyLane
      ? '创建泳道'
      : (creating ? paused : selected?.paused)
        ? '加入队列'
        : newLane
          ? '创建并分发'
          : creating
            ? '开始执行'
            : '分发任务';
  const laneOptions = creating && (
    <>
      <div className="tb-new-lane">
        <label>
          泳道名称
          <input
            data-initial-focus={newLane || undefined}
            value={name}
            maxLength={100}
            placeholder={suggestedName || (newLane ? '例如，登录流程' : '自动使用首项任务名称')}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <div className="tb-tabs">
          <button
            aria-pressed={!existing}
            onClick={() => {
              setExisting(false);
              setChosen(undefined);
            }}
          >
            新建会话
          </button>
          <button aria-pressed={existing} onClick={() => setExisting(true)}>
            已有会话
          </button>
        </div>
      </div>
      {existing ? (
        <SessionPicker board={board} value={sessionId} select={setChosen} />
      ) : (
        <label className="tb-check">
          <input
            type="checkbox"
            checked={worktree}
            onChange={(e) => setWorktree(e.target.checked)}
          />
          <GitBranch size={14} />
          独立 Git Worktree
          <span>从当前提交创建分支，隔离并行改动</span>
        </label>
      )}
      <label className="tb-check">
        <input type="checkbox" checked={paused} onChange={(e) => setPaused(e.target.checked)} />
        暂停分发
        <span>只排队，手动恢复后再执行</span>
      </label>
    </>
  );
  return (
    <Modal
      wide
      title={task ? '编辑任务' : newLane ? '新建泳道' : '新建任务'}
      description={newLane ? project.name + ' · 不同泳道可并行执行' : project.name}
      onClose={close}
    >
      <div className="tb-form">
        <fieldset disabled={busy || !editable}>
          {!task && !newLane && (manualLanes.length > 0 || laneId) && (
            <label>
              目标泳道
              <select value={laneId} onChange={(e) => setLaneId(e.target.value)}>
                <option value="">＋ 新建泳道</option>
                {laneId && !selected && <option value={laneId} disabled>原泳道不可用，请重新选择</option>}
                {manualLanes.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                    {l.paused ? ' · 已暂停' : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
          {newLane && laneOptions}
          {selected && (task || selected.worktree || selected.paused) && (
            <p className="tb-note">
              {selected.name}
              {selected.worktree ? ' · ' + selected.worktree.branch : ''}
              {selected.paused && ' · 恢复后开始执行'}
            </p>
          )}
          <div className="tb-editors" ref={panel}>
            {drafts.map((draft, i) => (
              <TaskEditor
                key={draft.key}
                draft={draft}
                index={i}
                count={drafts.length}
                initialFocus={i === 0 && !newLane}
                skills={skills}
                change={(value) =>
                  setDrafts(drafts.map((d) => (d === draft ? { ...d, ...value } : d)))
                }
                remove={() => setDrafts(drafts.filter((d) => d !== draft))}
                move={(step) => {
                  const next = [...drafts];
                  next.splice(i, 1);
                  next.splice(i + step, 0, draft);
                  setDrafts(next);
                }}
              />
            ))}
          </div>
          {!task && (
            <div className="tb-compose-more">
              <button className="tb-quiet" disabled={drafts.length >= 50} onClick={append}>
                <Plus size={15} />
                再加一项
              </button>
              <span role="status">
                {emptyLane
                  ? '可先创建空泳道'
                  : drafts.length > 1
                    ? drafts.length + ' 项按顺序执行'
                    : '按顺序执行'}
              </span>
            </div>
          )}
          {creating && !newLane && (
            <details
              className="tb-lane-options"
              onToggle={(e) => {
                if (e.currentTarget.open) e.currentTarget.scrollIntoView({ block: 'nearest' });
              }}
            >
              <summary>
                <ChevronRight size={14} />
                <span>
                  {existing ? chosen?.title || '请选择已有会话' : '新会话'}
                  {!existing && worktree && ' · 独立 Git Worktree'}
                  {paused && ' · 暂停分发'} · 更多设置
                </span>
              </summary>
              {laneOptions}
            </details>
          )}
        </fieldset>
      </div>
      {!editable && (
        <p className="tb-failure" role="alert">
          任务已经开始，无法继续编辑。
        </p>
      )}
      {error && (
        <p className="tb-failure" role="alert">
          {error}
        </p>
      )}
      <footer className="tb-submit">
        <button className="button secondary" disabled={busy} onClick={close}>
          取消
        </button>
        <button className="button primary" disabled={!valid || busy} onClick={submit}>
          {busy ? <Spinner /> : submitLabel}
        </button>
      </footer>
    </Modal>
  );
}
