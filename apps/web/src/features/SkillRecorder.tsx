import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  CircleDot,
  Flag,
  ImageOff,
  Mic,
  Pause,
  Play,
  ScreenShare,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import {
  recordingLimits as limits,
  recordingTarget,
  type RecordingStep,
  type RecordedAction,
  type SkillRehearsal,
  type RecordedSkillDraft,
} from '../../../../packages/shared/skill-recording';
import { skillCategories, type Skill } from '../../../../packages/shared/types';
import {
  expertTeamMatchesEngine,
  type CapabilityScope,
  type ExpertTeamId,
} from '../../../../packages/shared/expert-teams';
import { modelImageInput } from '../../../../packages/shared/model-budget';
import { api, currentAuthUser, post } from '../api';
import { Modal, Toggle } from '../components/UI';
import { useWorkspace } from '../context';
import type { BrowserProfile } from '../desktop';
import { CapabilityScopeFields, readCapabilityScope } from './CapabilityScopeFields';
import { expertScope, globalScope } from './CapabilityScopeDisplay';
import { SkillCapture, recordingTime, type RecordingState } from './skill-capture';
import { ActionReview, RecordingEditor } from './RecordingEditor';
import { Rehearsal } from './SkillRehearsal';
import { exampleTask, guidedGoal, textDraft } from './recording-draft';
import './skill-recorder.css';

type Phase =
  'setup' | 'choosing' | 'capture' | 'stopping' | 'review' | 'generating' | 'edit' | 'rehearse';
type Props = {
  initialActions?: RecordedAction[];
  browserProfile?: BrowserProfile;
  teamId?: ExpertTeamId;
  onClose: () => void;
  onSaved: (skill: Skill) => void;
};
const headings: Record<Phase, string> = {
  setup: '录制技能',
  choosing: '选择录制窗口',
  capture: '录制技能',
  stopping: '正在结束录制',
  review: '检查演示内容',
  generating: '正在生成技能草稿',
  edit: '确认技能草稿',
  rehearse: '模拟试用',
};

function StepReview({
  steps,
  change,
}: {
  steps: RecordingStep[];
  change: (next: RecordingStep[]) => void;
}) {
  const [index, select] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const current = steps[index];
  if (!current) return null;
  const update = (patch: Partial<RecordingStep>) =>
    change(steps.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  return (
    <div className="recording-steps">
      <div className="recording-strip" role="group" aria-label="演示步骤">
        {steps.map((step, i) => (
          <button
            type="button"
            key={i}
            aria-pressed={i === index}
            onClick={() => {
              select(i);
              setExpanded(false);
            }}
            aria-label={'查看步骤 ' + (i + 1)}
          >
            {step.image ? (
              <img src={step.image} alt="" />
            ) : (
              <ImageOff size={16} aria-hidden="true" />
            )}
            {step.marked && <Flag size={12} aria-hidden="true" />}
            {recordingTime(step.atMs)}
          </button>
        ))}
      </div>
      {current.image && (
        <div className="recording-preview">
          <button
            type="button"
            aria-label={expanded ? '缩小画面' : '放大画面'}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <img src={current.image} alt={'步骤 ' + (index + 1) + ' 的画面'} />
          </button>
        </div>
      )}
      <div className="recording-step-row">
        <span>
          步骤 {index + 1} / {steps.length}
          {current.marked && ' · 已标记'}
        </span>
        {current.image && (
          <button
            type="button"
            className="text-button"
            onClick={() => update({ image: undefined })}
          >
            <ImageOff size={14} />
            移除画面
          </button>
        )}
        <button
          type="button"
          className="text-button"
          onClick={() => {
            change(steps.filter((_, i) => i !== index));
            select(Math.max(0, Math.min(index, steps.length - 2)));
          }}
        >
          <Trash2 size={14} />
          删除步骤
        </button>
      </div>
      <label>
        <span className="sr-only">步骤说明</span>
        <input
          value={current.note || ''}
          maxLength={limits.noteChars}
          onChange={(event) => update({ note: event.target.value })}
          placeholder="补充这一步的规则，例如只选择已完成的任务"
        />
      </label>
    </div>
  );
}

export function SkillRecorder({ initialActions, browserProfile, teamId, onClose, onSaved }: Props) {
  const w = useWorkspace();
  const owner = w.cloud.user.id;
  const bridge = window.lightmaoDesktop?.skillRecording;
  const supported =
    !!navigator.mediaDevices?.getDisplayMedia && (!window.lightmaoDesktop || !!bridge);
  const [phase, setPhase] = useState<Phase>(initialActions ? 'review' : 'setup');
  const [actions, setActions] = useState(initialActions);
  const [guidance, setGuidance] = useState({ variables: '', check: '' });
  const [task, setTask] = useState('');
  const [rehearsal, setRehearsal] = useState<SkillRehearsal>();
  const [beforeRevision, setBeforeRevision] = useState<string>();
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    body.current?.closest('.modal')?.scrollTo(0, 0);
  }, [phase]);
  const [state, setState] = useState<RecordingState>();
  const [voice, setVoice] = useState(false);
  const [goal, setGoal] = useState('');
  const [transcript, setTranscript] = useState<string>();
  const [steps, setSteps] = useState<RecordingStep[]>([]);
  const [draft, setDraft] = useState<RecordedSkillDraft>();
  const [scope, setScope] = useState<CapabilityScope>(teamId ? expertScope(teamId) : globalScope);
  const [category, setCategory] = useState('自定义');
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [textOnly, setTextOnly] = useState(false);
  const changeDraft = (value?: RecordedSkillDraft) => {
    setRehearsal(undefined);
    if (value?.content !== draft?.content) setBeforeRevision(undefined);
    setDraft(value);
  };
  const freshDraft = (value?: RecordedSkillDraft) => {
    changeDraft(value);
    setBeforeRevision(undefined);
    setTask('');
    setError('');
    if (value) setPhase('edit');
  };
  const previousDemo = steps.length > 0 || transcript !== undefined || !!draft;
  const capture = useRef<SkillCapture | null>(null);
  const request = useRef<AbortController | null>(null);
  const closing = useRef(false);
  const closeAction = useRef(onClose);
  closeAction.current = onClose;
  const dispose = useCallback(() => {
    const current = capture.current;
    capture.current = null;
    current?.discard();
    request.current?.abort();
    request.current = null;
  }, []);
  const close = useCallback(() => {
    if (closing.current) return;
    dispose();
    closeAction.current();
  }, [dispose]);
  useEffect(() => {
    window.addEventListener('lightmao:auth-cleared', close);
    window.addEventListener('pagehide', close);
    return () => {
      window.removeEventListener('lightmao:auth-cleared', close);
      window.removeEventListener('pagehide', close);
      dispose();
    };
  }, [close, dispose]);
  const begin = async () => {
    if (capture.current || currentAuthUser() !== owner) return;
    setNotice('');
    setError('');
    setState(undefined);
    setPhase('choosing');
    let started = false;
    const session = new SkillCapture({
      voiceTicket: async (signal) => {
        const { ticket } = await api<{ ticket: string }>('/api/voice/session', {
          method: 'POST',
          body: JSON.stringify({ mode: 'control' }),
          signal,
        });
        return ticket;
      },
      update: (value) => {
        if (!started) {
          started = true;
          setTranscript(undefined);
          setSteps([]);
          setTextOnly(false);
          freshDraft();
        }
        setState(value);
        setPhase('capture');
      },
      notice: setNotice,
      narration: (text) => setTranscript((previous) => (previous ? previous + '\n' + text : text)),
      stopping: () => setPhase('stopping'),
      review: (frames, reason) => {
        if (capture.current !== session) return;
        capture.current = null;
        setNotice(reason || '');
        setSteps(frames);
        setPhase('review');
        if (!frames.length) setError('没有读到有效画面，可重新录制或填写步骤。');
      },
    });
    capture.current = session;
    try {
      await session.start(voice);
    } catch (reason) {
      if (capture.current !== session) return;
      session.discard();
      capture.current = null;
      setPhase(previousDemo ? 'review' : 'setup');
      setError(
        reason instanceof DOMException
          ? '未开始共享。请重新选择窗口，或检查系统录屏权限。'
          : '无法启动录制，请检查录屏权限或改用文字描述。',
      );
    }
  };
  const personal = w.local.personalModel;
  const target = recordingTarget(w.cloud, personal);
  const canSee = modelImageInput(
    personal?.enabled ? personal : (w.cloud.agentModelRouting?.roles.review ?? w.cloud.model),
  );
  const submitSteps = steps
    .map((step) => ({ ...step, image: textOnly || !canSee ? undefined : step.image }))
    .filter((step) => step.image || step.note?.trim());
  const imageCount = submitSteps.filter((s) => s.image).length;
  const rawNotes = [goal.trim(), transcript?.trim()].filter(Boolean).join('\n');
  const notes = guidedGoal(rawNotes, guidance);
  const submitActions = actions?.filter((item) => item.note.trim());
  const hasText = !!rawNotes || !!submitActions?.length || steps.some((s) => s.note?.trim());
  const generate = async () => {
    if (request.current || currentAuthUser() !== owner) return;
    const controller = (request.current = new AbortController());
    setError('');
    setPhase('generating');
    try {
      const result = await api<RecordedSkillDraft>('/local/skills/draft', {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({
          goal: notes,
          ...(actions ? { actions: submitActions } : { steps: submitSteps }),
          target,
        }),
      });
      if (controller.signal.aborted || currentAuthUser() !== owner) return;
      freshDraft(result);
    } catch (reason) {
      if (controller.signal.aborted) return;
      setError(reason instanceof Error ? reason.message : '生成失败，请检查模型设置。');
      setPhase('review');
    } finally {
      if (request.current === controller) request.current = null;
    }
  };
  const projectId = scope.kind === 'project' ? scope.projectId : w.session?.projectId;
  const browserMode = browserProfile
    ? browserProfile.id === 'isolated' || w.session?.browserMode === 'isolated'
      ? 'isolated'
      : 'shared'
    : w.session?.browserMode;
  const trialTeam =
    scope.kind === 'expert-team'
      ? scope.expertTeamId
      : projectId === w.session?.projectId
        ? w.session?.expertTeamChoice
        : undefined;
  const trialProject = w.local.projects.find(
    (p) =>
      p.id === projectId &&
      p.status !== 'archived' &&
      p.access !== 'revoked' &&
      (scope.kind !== 'expert-team' || expertTeamMatchesEngine(scope.expertTeamId, p.engine)),
  );
  const canUse = enabled && !!trialProject && !w.creatingSession && w.local.runtime.online;
  const canSave =
    !busy &&
    !!draft?.name.trim() &&
    !!draft.description.trim() &&
    !!draft.content.trim() &&
    draft.content.length <= 30000;
  const save = async (form: FormData, useNow: boolean) => {
    if (!draft || !canSave || closing.current || currentAuthUser() !== owner) return;
    closing.current = true;
    setBusy(true);
    setError('');
    try {
      const skill = await post<Skill>('/api/skills', {
        name: draft.name.trim(),
        description: draft.description.trim(),
        content: draft.content.trim(),
        category: form.get('category'),
        enabled,
        scope: readCapabilityScope(form),
      });
      if (currentAuthUser() !== owner) return;
      // Once create is acknowledged, a failed refresh must not offer another create.
      const refreshed = await w.refresh().then(
        () => true,
        () => false,
      );
      if (currentAuthUser() !== owner) return;
      if (useNow && canUse && trialProject && refreshed) {
        const opened = await w
          .newSession(trialProject.id, trialTeam, browserMode, {
            skillId: skill.id,
            task: task.trim() || undefined,
            sharedProfileId: browserMode === 'shared' ? browserProfile?.id : undefined,
          })
          .catch(() => false);
        if (currentAuthUser() !== owner) return;
        w.notify(
          opened ? '技能已保存，确认新会话中的任务后再发送。' : '技能已保存，未能打开新会话。',
        );
      } else
        w.notify(
          !refreshed
            ? '技能已保存，请刷新技能列表。'
            : enabled
              ? '技能已保存。在适用会话中点「＋」即可选用。'
              : '技能已保存，可在「我的技能」中启用。',
        );
      onSaved(skill);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '请检查我的技能，确认保存结果。');
    } finally {
      closing.current = false;
      setBusy(false);
    }
  };
  return (
    <Modal
      title={headings[phase]}
      onClose={close}
      wide={phase === 'review' || phase === 'edit' || phase === 'rehearse'}
    >
      <div ref={body} className="skill-recorder" data-phase={phase}>
        {error && (
          <p className="recording-alert" role="alert">
            {error}
          </p>
        )}
        {phase === 'setup' && (
          <>
            <div className="recording-intro">
              <ScreenShare size={28} aria-hidden="true" />
              <div>
                <strong>像平时一样，做一遍给轻喵看</strong>
                <p>
                  选一个窗口，跨应用操作可选整个屏幕。演示后检查关键画面，轻喵会把做法整理成可以反复使用的技能。
                </p>
                {window.lightmaoDesktop?.browserPanel?.skillRecording && (
                  <p>
                    只需演示网页操作？在轻喵内置浏览器中手动打开网页，点工具栏的「录制技能」即可记录控件操作，无需共享屏幕。
                  </p>
                )}
              </div>
            </div>
            <label>
              想让轻喵学会什么？（选填）
              <input
                data-initial-focus
                value={goal}
                maxLength={limits.goalChars}
                onChange={(e) => setGoal(e.target.value)}
                placeholder="例如，每周从看板导出已完成的任务"
              />
            </label>
            {bridge && (
              <div className="recording-voice">
                <Mic size={17} />
                <span>边操作边讲解</span>
                <Toggle checked={voice} onChange={() => setVoice(!voice)} label="边操作边讲解" />
              </div>
            )}
            {voice && (
              <p className="form-hint">麦克风声音会实时发送到语音服务转写，结束后可修改讲解。</p>
            )}
            <p className="form-hint">
              最长 30 分钟，自动选取最多 {limits.frames}{' '}
              张画面。画面仅在你点击生成后发给模型。请避开密码和私人信息。
            </p>
            {!supported && (
              <p className="form-hint">
                当前环境不支持屏幕共享，请使用新版桌面端，或直接描述步骤。
              </p>
            )}
            <footer>
              {previousDemo && (
                <button type="button" className="text-button" onClick={() => setPhase('review')}>
                  返回检查
                </button>
              )}
              <button
                type="button"
                className="button secondary"
                onClick={() => {
                  setError('');
                  setNotice('');
                  setTranscript(undefined);
                  setGuidance({ variables: '', check: '' });
                  setSteps([]);
                  freshDraft();
                  setVoice(false);
                  setPhase('review');
                }}
              >
                {previousDemo ? '清空演示，用文字描述' : '用文字描述'}
              </button>
              {supported && (
                <button type="button" className="button primary" onClick={() => void begin()}>
                  <CircleDot size={16} />
                  选择录制窗口
                </button>
              )}
            </footer>
          </>
        )}
        {(phase === 'choosing' || phase === 'stopping' || phase === 'generating') && (
          <>
            <p role="status">
              {phase === 'choosing'
                ? '请在共享面板中选择要演示的窗口。'
                : phase === 'stopping'
                  ? '正在整理本次演示…'
                  : '正在提取操作步骤、可变参数和检查方法…'}
            </p>
            <footer>
              {phase === 'generating' ? (
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => {
                    request.current?.abort();
                    request.current = null;
                    setPhase('review');
                  }}
                >
                  停止生成
                </button>
              ) : (
                <button type="button" className="button secondary" onClick={close}>
                  取消
                </button>
              )}
            </footer>
          </>
        )}
        {phase === 'capture' && state && (
          <>
            <div className="recording-indicator" role="status" data-paused={state.paused}>
              <CircleDot size={19} /> {state.paused ? '已暂停' : '录制中'}{' '}
              <strong>{recordingTime(state.atMs)}</strong>
              <span>
                {state.count} 张画面 · 标记 {state.marks} 步
              </span>
            </div>
            <p>
              切到共享窗口演示，在重要步骤稍作停留。
              {bridge ? '可用悬浮条标记关键步骤。' : '演示完回到这里结束录制。'}
            </p>
            {state.paused && voice ? (
              <p className="form-hint">已暂停采集画面和讲解。</p>
            ) : (
              notice && <p className="form-hint">{notice}</p>
            )}
            <div className="recording-controls">
              <button
                type="button"
                className="button secondary"
                disabled={state.paused}
                onClick={() => capture.current?.action('mark')}
              >
                <Flag size={15} />
                标记步骤
              </button>
              <button
                type="button"
                className="button secondary"
                onClick={() => capture.current?.action(state.paused ? 'resume' : 'pause')}
              >
                {state.paused ? <Play size={15} /> : <Pause size={15} />}
                {state.paused ? '继续' : '暂停'}
              </button>
            </div>
            <footer>
              <button type="button" className="button danger-quiet" onClick={close}>
                丢弃录制
              </button>
              <button
                type="button"
                className="button primary"
                onClick={() => capture.current?.action('stop')}
              >
                <Square size={14} />
                结束录制
              </button>
            </footer>
          </>
        )}
        {phase === 'review' && (
          <>
            {notice && <p role="status">{notice}</p>}
            {actions ? (
              <ActionReview actions={actions} change={setActions} />
            ) : (
              <StepReview steps={steps} change={setSteps} />
            )}
            {transcript !== undefined && (
              <label>
                语音讲解
                <textarea
                  rows={3}
                  value={transcript}
                  onChange={(e) => setTranscript(e.target.value)}
                />
              </label>
            )}
            <label>
              补充说明
              <textarea
                value={goal}
                rows={steps.length || actions ? 2 : 5}
                maxLength={limits.goalChars}
                placeholder={
                  actions
                    ? '补充网站名称、起始页面和目标。录制中没有保存网址或输入值。'
                    : '描述要完成的任务和固定规则。例如，每周整理看板进度，排除已归档的任务。'
                }
                onChange={(e) => setGoal(e.target.value)}
              />
            </label>
            <div className="form-grid recording-guidance">
              <label>
                每次会变的内容（选填）
                <input
                  value={guidance.variables}
                  maxLength={limits.noteChars}
                  placeholder="如日期、目标状态、保存位置"
                  onChange={(e) => setGuidance({ ...guidance, variables: e.target.value })}
                />
              </label>
              <label>
                怎样才算完成（选填）
                <input
                  value={guidance.check}
                  maxLength={limits.noteChars}
                  placeholder="如文件行数与筛选结果一致"
                  onChange={(e) => setGuidance({ ...guidance, check: e.target.value })}
                />
              </label>
            </div>
            {steps.some((s) => s.image) &&
              (canSee ? (
                <label className="recording-text-only">
                  <input
                    type="checkbox"
                    checked={textOnly}
                    onChange={(e) => setTextOnly(e.target.checked)}
                  />{' '}
                  仅发送文字
                </label>
              ) : (
                <p className="form-hint">当前模型未开启图片输入。请用文字补充关键步骤。</p>
              ))}
            <p className="form-hint">
              生成时会把 {actions ? submitActions?.length + ' 条网页操作' : imageCount + ' 张画面'}
              和填写的文字发给
              {target.personal ? '自定义模型' : '账号模型'} {target.modelId}
              ，可能消耗额度。请移除敏感内容。
            </p>
            {notes.length > limits.goalChars && (
              <p role="alert">讲解和说明合计最多 {limits.goalChars} 字，请精简。</p>
            )}
            <footer>
              {draft && (
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => {
                    setError('');
                    setPhase('edit');
                  }}
                >
                  继续编辑草稿
                </button>
              )}
              {supported && !actions && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    setError('');
                    setPhase('setup');
                  }}
                >
                  {steps.length ? '重新录制' : '选择录制方式'}
                </button>
              )}
              <button
                type="button"
                className="button secondary"
                disabled={!hasText}
                title="仅整理文字步骤和说明，不调用模型"
                onClick={() => {
                  freshDraft(textDraft(rawNotes, submitActions ?? steps, guidance, !!actions));
                }}
              >
                按文字整理
              </button>
              <button
                type="button"
                className="button primary"
                disabled={(!hasText && !imageCount) || notes.length > limits.goalChars}
                onClick={() => void generate()}
              >
                <Sparkles size={15} />
                生成技能草稿
              </button>
            </footer>
          </>
        )}
        {phase === 'rehearse' && draft && (
          <Rehearsal
            draft={draft}
            task={task}
            setTask={(value) => {
              setTask(value);
              setRehearsal(undefined);
            }}
            result={rehearsal}
            setResult={setRehearsal}
            onBack={() => setPhase('edit')}
            onApply={(content) => {
              setBeforeRevision(draft.content);
              setDraft({ ...draft, content });
              setRehearsal(undefined);
              setPhase('edit');
            }}
          />
        )}
        {phase === 'edit' && draft && (
          <form
            inert={busy}
            onSubmit={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const submitter = (e.nativeEvent as SubmitEvent).submitter;
              void save(new FormData(e.currentTarget), submitter?.getAttribute('value') === 'use');
            }}
          >
            {beforeRevision && (
              <div className="recording-step-row" role="status">
                <span>已采用建议，保存前请核对修改后的步骤。</span>
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => changeDraft({ ...draft, content: beforeRevision })}
                >
                  撤销修订
                </button>
              </div>
            )}
            <div className="form-grid">
              <label>
                技能名称
                <input
                  required
                  maxLength={80}
                  value={draft.name}
                  onChange={(e) => changeDraft({ ...draft, name: e.target.value })}
                />
              </label>
              <label>
                分类
                <select
                  aria-label="分类"
                  name="category"
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                >
                  {skillCategories.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
            </div>
            <label>
              一句话描述
              <input
                required
                maxLength={300}
                value={draft.description}
                onChange={(e) => changeDraft({ ...draft, description: e.target.value })}
              />
            </label>
            <RecordingEditor
              content={draft.content}
              change={(content) => changeDraft({ ...draft, content })}
            />
            <CapabilityScopeFields
              scope={scope}
              onChange={setScope}
              projects={w.local.projects.filter(
                (p) => p.status !== 'archived' && p.access !== 'revoked',
              )}
              defaultProjectId={w.session?.projectId}
            />
            <div className="recording-voice">
              <span>保存后启用</span>
              <Toggle label="保存后启用" checked={enabled} onChange={() => setEnabled(!enabled)} />
            </div>
            <p className="form-hint">
              保存前可模拟一次，检查轻喵能否按新要求操作。保存时仅上传技能和设置。
              {canUse && (
                <>
                  「保存并使用」将在「{trialProject?.name}」新建会话并选中技能
                  {task.trim() && '，预填试用任务'}，由你确认发送。
                  {browserProfile &&
                    (browserMode === 'isolated'
                      ? '新会话使用独立的隔离档案，需要重新登录网站。'
                      : '内置浏览器将使用「' +
                        browserProfile.name +
                        '」档案，发送前请核对网站账号。')}
                </>
              )}
            </p>
            <footer>
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => {
                  setError('');
                  setPhase('review');
                }}
              >
                返回检查
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={!canSave}
                onClick={() => {
                  setError('');
                  if (!task) setTask(exampleTask(draft.content));
                  setPhase('rehearse');
                }}
              >
                模拟试用
              </button>
              <button
                type="submit"
                className={canUse ? 'button secondary' : 'button primary'}
                disabled={!canSave}
              >
                {busy ? '保存中…' : '保存技能'}
              </button>
              {canUse && (
                <button type="submit" value="use" className="button primary" disabled={!canSave}>
                  保存并使用
                </button>
              )}
            </footer>
          </form>
        )}
      </div>
    </Modal>
  );
}
