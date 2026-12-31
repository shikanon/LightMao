import { createContext, useContext, useState, useEffect, useRef, useCallback, useMemo, Component, type ReactNode } from 'react';
import { copyProjectPath, hasDesktopActions, revealProjectPath, signalDesktopPet, signalDesktopPetOnce } from '../desktop';
import {
  GitBranch,
  CircleAlert,
  PanelRight,
  ChevronRight,
  Plus,
  FileText,
  Files,
  Lightbulb,
  Folder,
  ArrowUpRight,
  X,
  Image,
  Code2,
  Sparkles,
  ChevronDown,
  Paperclip,
  MoreHorizontal,
  ArchiveRestore,
  Copy,
  Check,
  Search,
  Film,
  Slash,
  Target,
  Aperture,
  Maximize2,
  Minimize2,
  SlidersHorizontal,
} from 'lucide-react';
import { defaultUrlTransform } from 'react-markdown';
import { Markdown } from '../components/MarkdownContent';
import { UserBubble, AgentHeading, ComposerFrame, SendButton } from './ConversationParts';
import { useWorkspace } from '../context';
import { RenderedVersion } from './session-workspace-client';
import { api, post, watchRun } from '../api';
import { copyText } from '../clipboard';
import { ComposerAddMenu, SlashCommandMenu } from './ComposerAddMenu';
import { LogoMark, Spinner, formatTime } from '../components/UI';
import { isCanvasDocument, isWebDocument } from '../../../../packages/shared/artifacts';
import { liveRunResults } from '../../../../packages/shared/run-results';
import { canInspectDrafts } from '../../../../packages/shared/types';
import { ProjectFileLink, ResultProse, reviewIncomplete, copyResults, type ProjectFileAction } from './RunResults';
import type {
  GamePreview,
  Run,
  RunEvent,
  Session,
  WorkMode,
  RunActivity,
  AgentPlan,
} from '../../../../packages/shared/types';
import { terminalRequest, TerminalHandoff } from './TerminalHandoff';
import { pendingDecision, UserDecision } from './UserDecision';
import { useVisualReviews } from './useVisualReviews';
import { PermissionDialog, taskPermissionIssue, type PermissionIssue } from './SystemPermissions';
import { WorkflowPanel } from './WorkflowPanel';
import { SubagentsPanel } from './SubagentsPanel';
import { MediaJobs } from './MediaJobs';
// Keep the pinned canvas available when a desktop rebuild replaces the old assets.
import { MediaCanvas } from './MediaCanvas';
import { ArtifactTabs, ArtifactTabStrip, useArtifactTabs } from './ArtifactTabs';
import { addCanvasItems, itemKey, MAX_CANVAS_ITEMS, projectMedia, type CanvasInput, type CanvasItem, type CanvasState } from './media-canvas-state';
import { ConversationMedia, assetCanvasInput, linkedProjectMedia, useConversationMedia } from './ConversationMedia';
import { conversationPaths, restorePreviewPaths, verifiedAliases } from './conversation-paths';
import { linkedProjectFile } from './project-preview-paths';
import type { SessionVersion } from './message-files';
import { canvasItemFile, forestImage, forestImageUrl, hasImageEdit, hasVideoEdit } from './media-canvas-io';
import './media-canvas.css';
import { useBrowserProfiles } from './BrowserProfiles';
import { BrowserProfileBadge, BrowserPage, BrowserLinks, useBrowserTabs, useBrowserChoice, useBrowserOptions, type PageLink } from './BrowserPanel';
import { deliveredPage, projectPreviewRequest, webTarget } from './browser-routing';
import { closeArtifact, MAX_ARTIFACT_TABS, mediaTabKey, openArtifact, openMediaArtifact, type ArtifactTabState, type WorkspaceSection } from './workspace-tabs';
import { useDesktopComposer } from './useDesktopComposer';
import { useConversationViewport } from './useConversationViewport';
import { ConversationAttachments, ComposerShortcutHint } from './ConversationAttachments';
import { ComputerPreview } from './ComputerPreview';
import { desktopShortcutLabels } from './useDesktopShortcuts';
import { modelImageInput } from '../../../../packages/shared/model-budget';
import { MAX_ATTACHMENTS, MAX_DRAFT_LENGTH, conversationStateKey } from './desktop-session-state';
import { useComposerSelection, useSlashComposer, SlashModePill } from './useSlashComposer';
import { ReferencePanel } from './ReferencePanel';
import { WorkspaceStart } from './WorkspaceStart';
import { SessionWorkspace } from './SessionWorkspace';
import type { WorkspaceRef } from '../../../../packages/shared/session-workspace';
import { TracePanel } from './TracePanel';
import { promptCacheLabel } from './prompt-cache-label';
import {
  ExecutionTrace,
  UnverifiedDrafts,
  isQuotaError,
  SampleExecution,
  visibleAnswer,
} from './ExecutionTrace';
import { toolLabels as labels } from './trace-timeline';
import { archiveNotice, ForkSessionDialog, ManageSessionDialog } from './SessionActions';
import { SessionProjectPicker } from './SessionProjectPicker';
import { AgentModelSelect } from './AgentModelSelect';
import { ProjectSettings } from './ProjectSettings';
import { agentRequestMode } from '../../../../packages/shared/agent-request-mode';
import {
  isGameExpertTeam, expertTeamById, resolveExpertTeam,
} from '../../../../packages/shared/expert-teams';
import { composerSkills } from './slash-composer';
import { teamIcon } from './workbench-labels';

const generalTasks = [
  { icon: Files, label: '梳理项目结构', text: '阅读项目说明和目录，概括项目目标、结构和下一步。' },
  { icon: FileText, label: '按主题整理资料', text: '按主题整理现有资料，列出要点和对应的来源文件。' },
  { icon: Lightbulb, label: '制定工作计划', text: '根据项目现状，拟一份包含步骤和验收标准的工作计划。' },
];
const contentTasks = [
  { icon: Code2, label: '制作知识动画', text: '用代码制作一段 30 秒动画，讲清浏览器如何加载网页，配中文旁白和字幕。' },
  { icon: Film, label: '搜索视频素材', text: '用中英文搜索数据中心机柜走廊和 GPU 装机的真实视频，核对出处和使用条件。预览可用原片，推荐适合竖屏的 3 个片段，标明起止时间和理由。只做选材。' },
  { icon: Image, label: '制作观点视频', text: '把项目里的口播稿做成一条竖屏知识观点视频。保留我的原文，按论点拆分镜，搜索真实演示画面，搭配数据动画和逐句字幕，交付成片、来源清单和审片页。' },
];
const gameTasks = [
  { icon: Code2, label: '检查引擎配置', text: '检查当前项目的目录和引擎配置' },
  { icon: Lightbulb, label: '设计新手关卡', text: '帮我设计一个循序渐进的新手关卡' },
  { icon: Image, label: '统一素材命名', text: '整理这个项目的素材命名规范，列出重命名前后的对照表。' },
];
class CanvasBoundary extends Component<{ active: boolean; children: ReactNode }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (!this.props.active) return null;
    return (
      <div className="preview-empty" role="alert">
        <h3>画布打开失败</h3>
        <button className="button secondary" onClick={() => this.setState({ failed: false })}>
          重试
        </button>
      </div>
    );
  }
}

const isGoalSupervisorMessage = (message: { role: string; origin?: unknown }) =>
  message.role === 'user' && message.origin === 'goal-supervisor';

// Replace only host placeholders. Keep partial answers and diagnostics intact.
function runNotice(status: Session['status'], answer: string) {
  const text = answer.trim();
  if (status === 'cancelled') {
    if (text === '运行已停止，进度已保留。') return;
    return { line: '运行已停止，进度已保留。', replace: !text || text === '运行已停止。' };
  }
  if (status === 'interrupted') {
    if (/(?:可从已保存上下文|可指定新的方向|发送消息即可)继续。$/.test(text)) return;
    const restart = text === '宿主退出导致本轮中断；原目标与已保存进度保留，重启后核对并重新推理。';
    return {
      line: restart ? '运行已中断，进度已保留。发送消息即可继续。' : '运行已中断，发送消息即可继续。',
      replace: !text || restart || text === '运行已中断。',
    };
  }
  if (status === 'failed') {
    if (text.endsWith('请重试。')) return;
    return { line: '执行失败，可以重试。', replace: !text || /^(运行|执行)失败。?$/.test(text) };
  }
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(''), 1600);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  return (
    <button
      type="button"
      aria-label={label}
      data-tooltip={label}
      onClick={() => void copyText(text).then(
        () => setFeedback('已复制'),
        () => setFeedback('复制失败'),
      )}
    >
      {feedback === '已复制' ? <Check size={13} /> : <Copy size={13} />}
      <span aria-live="polite">{feedback || '复制'}</span>
    </button>
  );
}

function fileIcon(name: string, type: string) {
  if (type === 'directory') return <Folder size={16} />;
  if (isCanvasDocument(name)) return <Aperture size={16} />;
  if (/\.(pdf|docx)$/i.test(name)) return <Files size={16} />;
  if (/\.(png|jpe?g|gif|webp|svg|ico)$/i.test(name)) return <Image size={16} />;
  if (/\.(mp4|webm|mov|qt|mp3|wav|ogg)$/i.test(name)) return <Film size={16} />;
  if (/\.(ts|tsx|js|jsx|gd|cs|py|rs|go|html|css|json|yaml|yml|toml)$/i.test(name))
    return <Code2 size={16} />;
  return <FileText size={16} />;
}

const PREVIEW_WIDTH_KEY = 'lightmao.preview.width';
const readSavedPreviewWidth = () => {
  try {
    const raw = Number(localStorage.getItem(PREVIEW_WIDTH_KEY));
    return Number.isFinite(raw) && raw >= 340 && raw <= 920 ? raw : undefined;
  } catch {
    return undefined;
  }
};
// A stable component identity keeps the link mounted between pointer-down
// and click when the composer loses focus or a run refreshes the workbench.
const ProjectLinkContext = createContext<{
  root: string;
  open: (path: string, version?: SessionVersion) => void;
  fileAction?: ProjectFileAction;
} | null>(null);
function MessageLink({ href, children, 'data-session-file': file }: {
  href?: string; children?: ReactNode; 'data-session-file'?: string;
}) {
  const project = useContext(ProjectLinkContext);
  const path = href && project && linkedProjectFile(href, project.root);
  const version = file === 'current' || file === undefined ? file : Number(file);
  return path
    ? <ProjectFileLink path={path} title={(file ? '预览会话文件：' : '打开项目文件：') + path}
        onOpen={() => project.open(path, version)}
        onFileAction={file ? undefined : project.fileAction} />
    : <a href={href}>{children}</a>;
}

export function Workbench({
  openPreviews,
  onPreviewChange,
}: {
  openPreviews?: ReadonlySet<string>;
  onPreviewChange: (key: string, open: boolean) => void;
}) {
  const w = useWorkspace(),
    s = w.session,
    parentProject = w.local.projects.find((p) => p.id === s?.projectId);
  const project = useMemo(
    () => parentProject && s?.worktree ? { ...parentProject, root: s.worktree.path } : parentProject,
    [parentProject, s?.worktree?.path],
  );
  const workflowSupported = w.local.runtime.workflowModes === true;
  const mode = 'ark';
  const [visualMinScore, setVisualMinScore] = useState(70),
    [evidencePolicy, setEvidencePolicy] = useState<'artifact' | 'runtime' | 'playtest'>('runtime'),
    [busy, setBusy] = useState(false),
    [runEvents, setRunEvents] = useState<RunEvent[]>([]),
    [streamText, setStreamText] = useState(''),
    [files, setFiles] = useState<{ name: string; type: string }[]>([]);
  const [activities, setActivities] = useState<Record<string, RunActivity>>({});
  const [permissionIssue, setPermissionIssue] = useState<PermissionIssue>();
  const [undoRevision, setUndoRevision] = useState(0);
  useEffect(() => {
    const refresh = () => setUndoRevision((n) => n + 1);
    window.addEventListener('lightmao:file-change-undone', refresh);
    return () => window.removeEventListener('lightmao:file-change-undone', refresh);
  }, []);
  const liveResults = useMemo(() => liveRunResults(runEvents, s?.activeRunId), [s?.activeRunId, runEvents]);
  const liveDraft = useMemo(() => {
    const event = runEvents.findLast((e) => e.runId === s?.activeRunId && e.type === 'workspace.draft');
    if (!event) return;
    const { id, version, outcome, count } = event.data;
    if (typeof id !== 'string' || typeof version !== 'number') return;
    return { file: { id, version }, seq: event.seq,
      status: outcome === 'retry' ? (count ? `${count} 项待复核` : '待复核') : '正在核验' };
  }, [s?.activeRunId, runEvents]);
  const fileScope = s?.worktree ? s.id : (project?.id ?? '');
  const [location, setLocation] = useState({ fileScope: '', path: '.' });
  const directory = location.fileScope === fileScope ? location.path : '.';
  const [fileError, setFileError] = useState(''),
    [fileQuery, setFileQuery] = useState('');
  const [previewWidth, setPreviewWidth] = useState<number | undefined>(readSavedPreviewWidth);
  const [resizing, setResizing] = useState(false);
  const workbenchRef = useRef<HTMLDivElement>(null);
  const persistentUi =
    !!project && project.status !== 'archived' && project.access !== 'revoked' &&
    (w.local.runtime as typeof w.local.runtime & { uiState?: boolean }).uiState === true;
  const backendId = w.local.runtime.deviceId
    ? `device:${w.local.runtime.deviceId}`
    : window.location.origin;
  const artifactTabs = useArtifactTabs(
    {
      backend: backendId,
      owner: w.cloud.user.id,
      project: project?.id || '',
      session: s?.id || w.activeSessionId,
    },
    persistentUi,
  );
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 1020px)').matches);
  const [overlaySession, setOverlaySession] = useState('');
  // A narrow preview covers the chat, so open it only on request in this window.
  const preview = narrow
    ? overlaySession === artifactTabs.key
    : (openPreviews?.has(artifactTabs.key) ?? artifactTabs.value.panelOpen),
    storedTab = artifactTabs.value.section;
  const groups = ([
    {
      label: '素材',
      items: [
        { id: 'reference', label: '参考分析', enabled: !!project && w.local.runtime.referenceMedia },
        { id: 'media', label: '生成素材', enabled: true },
      ],
    },
    {
      label: '运行',
      items: [
        { id: 'activity', label: '活动记录', enabled: true },
        { id: 'trace', label: '运行轨迹', enabled: w.local.runtime.traces },
        { id: 'collaboration', label: '协作任务', enabled: !!project && w.local.runtime.subAgents },
      ],
    },
  ] as const).map(({ label, items }) => ({
    label,
    active: items.some((item) => item.id === storedTab),
    items: items.filter((item) => item.enabled),
  }));
  const activeGroup = groups.find((group) => group.active);
  // A restored section may be unavailable on the current runtime.
  const tab = activeGroup && !activeGroup.items.some((item) => item.id === storedTab)
    ? activeGroup.items[0].id
    : storedTab;
  const compact = hasDesktopActions();
  const [startKey, setStartKey] = useState('');
  const [workspaceTarget, setWorkspaceTarget] = useState<{ key: string; file: WorkspaceRef }>();
  const [expandedStart, setExpandedStart] = useState(false);
  const startOpen = compact && preview && startKey === artifactTabs.key;
  const browsingFiles = preview && (startOpen ? w.local.runtime.isolation?.available !== false : tab === 'files');
  const showStart = () => {
    setExpandedStart(false);
    setStartKey(artifactTabs.key);
  };
  const [expandedCanvas, setExpandedCanvas] = useState('');
  const [visitedCanvas, setVisitedCanvas] = useState('');
  useEffect(() => {
    if (tab === 'canvas' && preview) setVisitedCanvas(artifactTabs.key);
  }, [tab, preview, artifactTabs.key]);
  const showingCanvasFile = tab === 'preview' && isCanvasDocument(artifactTabs.value.active);
  const showingCanvas = tab === 'canvas' || showingCanvasFile;
  const canvasViewKey = showingCanvasFile ? `${artifactTabs.key}:${artifactTabs.value.active}` : artifactTabs.key;
  const embedded = !!window.lightmaoDesktop?.browserPanel;
  const profiles = useBrowserProfiles(w.cloud.user.id,s?.projectId,s?.id);
  const choice = useBrowserChoice(w.cloud.user.id,
    profiles.selected.id === 'isolated' ? s?.id : undefined);
  const [expandedWeb, expandWeb] = useState('');
  const updateCanvas = useCallback(
    (update: (board: CanvasState) => CanvasState) =>
      artifactTabs.update((value) => ({ ...value, canvas: update(value.canvas) })),
    [artifactTabs.update],
  );
  const setPreview = useCallback(
    (open: boolean, change?: (previous: ArtifactTabState) => ArtifactTabState) => {
      setStartKey('');
      if (!open) expandWeb('');
      if (narrow) setOverlaySession(open ? artifactTabs.key : '');
      else if (openPreviews) onPreviewChange(artifactTabs.key, open);
      if (change || (!narrow && !openPreviews))
        artifactTabs.update((previous) => {
          const next = change ? change(previous) : previous;
          return narrow || openPreviews ? next : { ...next, panelOpen: open };
        });
    },
    [artifactTabs.key, artifactTabs.update, narrow, openPreviews, onPreviewChange],
  );
  const unavailable =
    project?.status === 'archived' ||
    project?.access === 'revoked' ||
    !!s?.archivedAt ||
    !!w.sessionError;
  const pages = useBrowserTabs(artifactTabs.key, embedded && !unavailable && !!s, () => setPreview(true),
    () => { if (!artifactTabs.value.tabs.length) setPreview(false); });
  const webPage = !!pages.selected || (tab === 'preview' && isWebDocument(artifactTabs.value.active));
  const webVisible = embedded && !startOpen && webPage && preview;
  const browserOptions = useBrowserOptions(
    embedded && preview && !unavailable && (startOpen || webVisible || !compact),
    artifactTabs.key, profiles, choice,
  );
  const webExpanded = webVisible && expandedWeb === artifactTabs.key;
  const canvasExpanded = startOpen ? expandedStart : webVisible ? webExpanded :
    showingCanvas && preview && expandedCanvas === canvasViewKey;
  const togglePreview = useCallback(() => {
    setPreview(!preview);
    if (compact && !preview && !webPage) {
      setExpandedStart(false);
      setStartKey(artifactTabs.key);
    }
  }, [compact, preview, webPage, setPreview, artifactTabs.key]);
  const setTab = (value: WorkspaceSection) => {
    pages.select('');
    setWorkspaceTarget(undefined);
    setStartKey('');
    artifactTabs.update((previous) => ({ ...previous, section: value }));
  };
  const openSessionFile = (file: WorkspaceRef) => {
    pages.select('');
    setWorkspaceTarget({ key: artifactTabs.key, file: { ...file } });
    setPreview(true, (state) => ({ ...state, section: 'session-files' }));
  };
  useEffect(() => {
    window.addEventListener('lightmao:toggle-preview', togglePreview);
    return () => window.removeEventListener('lightmao:toggle-preview', togglePreview);
  }, [togglePreview]);
  const visual = useVisualReviews(runEvents, unavailable);
  const decision = pendingDecision(runEvents,s?.activeRunId);
  const terminal = terminalRequest(runEvents, s?.activeRunId);
  const [fork, setFork] = useState<{ messageId?: string }>(),
    [manage, setManage] = useState(false),
    [showProjectSettings, setShowProjectSettings] = useState(false);
  const closeFork = useCallback(() => setFork(undefined), []),
    closeProjectSettings = useCallback(() => setShowProjectSettings(false), []),
    closeManage = useCallback(() => setManage(false), []);
  const expandedRuns = useMemo(
    () => new Set(artifactTabs.value.expandedRuns),
    [artifactTabs.value.expandedRuns],
  );
  const toggleRun = (id: string) =>
    artifactTabs.update((previous) => {
      const next = new Set(previous.expandedRuns);
      next.has(id) ? next.delete(id) : next.add(id);
      return { ...previous, expandedRuns: [...next].slice(-100) };
    });
  const showTrace = (runId: string) => {
    const toggle = document.getElementById(`trace-toggle-${runId}`);
    toggle?.focus({ preventScroll: true });
    if (!expandedRuns.has(runId)) toggleRun(runId);
    requestAnimationFrame(() => toggle?.scrollIntoView({ block: 'start' }));
  };
  const composer = useRef<HTMLTextAreaElement>(null),
    instruction = useRef<{
      runId: string;
      text: string;
      assets: string;
      requestId: string;
      sending: boolean;
    } | undefined>(undefined),
    escapeSlash = useRef<() => void>(() => {}),
    planHandoff = useRef<Promise<void> | undefined>(undefined);
  const typing = useRef({ first: 0, last: 0, signalled: 0 });
  useEffect(() => () => signalDesktopPet('typing-stop'), []);

  function noteTyping(event: Event) {
    if (!(event instanceof InputEvent) || !['insertText', 'insertCompositionText', 'deleteContentBackward'].includes(event.inputType)) return;
    const now = performance.now();
    const previous = typing.current;
    const gap = now - previous.last;
    const first = gap > 550 || !previous.last ? now : previous.first;
    typing.current = { ...previous, first, last: now };
    if (now - first >= 320 && now - previous.signalled >= 220) {
      signalDesktopPet(gap <= 150 ? 'typing-fast' : 'typing');
      typing.current.signalled = now;
    }
  }
  const conversationScope = {
    backendId,
    ownerId: w.cloud.user.id,
    projectId: project?.id || '',
    sessionId: s?.id || w.activeSessionId,
  };
  const scopeKey = conversationStateKey(conversationScope);
  // The unsent mode and account-wide selections follow the draft. Project
  // skills are rechecked against the destination, local files stay scoped.
  const selectionKey = JSON.stringify([backendId, conversationScope.ownerId, conversationScope.sessionId]);
  const [skillIds, setSkillIds] = useComposerSelection(selectionKey);
  const [selectedAssetIds, setAssetIds] = useComposerSelection(selectionKey);
  const assetIds = selectedAssetIds.filter((id) => w.cloud.assets.some((asset) => asset.id === id));
  const input = useDesktopComposer({
    scope: conversationScope,
    composerRef: composer,
    onNewSession: async () => { await w.newSession(); },
    onEscape: () => escapeSlash.current(),
    disabled: unavailable || w.creatingSession || !s,
    notify: w.notify,
    persistent: persistentUi,
  });
  const { prompt, setPrompt } = input;
  const openFiles = () => {
    composer.current?.focus({ preventScroll: true });
    input.openFiles();
  };
  const filePaths = useMemo(() => conversationPaths(project?.root || '',
    !project || unavailable ? [] : (s?.messages ?? [])
      .filter(m => m.role === 'assistant' && m.origin !== 'goal-supervisor')
      .map(m => ({ id: m.id, text: visibleAnswer(m.text, m.mode),
        files: m.runId ? activities[m.runId]?.results?.files : undefined }))),
    [project?.root, unavailable, s?.messages, activities]);
  const conversationMedia = useConversationMedia({
    projectId: project?.id || '', projectMediaPaths: filePaths.media, sessionId: s?.id || '',
    active: !unavailable && !!project, runId: s?.activeRunId, messages: s?.messages,
    assets: w.cloud.assets, references: !!w.local.runtime.referenceMedia, generations: !!w.cloud.features?.generations,
    generationHistory: !!w.cloud.features?.generationHistory,
  });
  useEffect(() => {
    if (artifactTabs.restoring || !project || !s || unavailable ||
      (!conversationMedia.size && !filePaths.aliases.size)) return;
    const controller = new AbortController();
    const inputs = [...conversationMedia.values()].flat();
    const apply = (aliases: Map<string, string>) => {
      if (controller.signal.aborted || (!aliases.size && !inputs.length)) return;
      artifactTabs.update((previous) => {
        const restored = restorePreviewPaths(previous, aliases);
        const canvas = addCanvasItems(restored.canvas, inputs, false, true);
        return canvas === restored.canvas ? restored : { ...restored, canvas };
      });
    };
    void verifiedAliases(artifactTabs.value, filePaths.aliases, path =>
      api(`/local/projects/${project.id}/files?${new URLSearchParams({ path, sessionId: s.id })}`,
        { signal: controller.signal })).then(apply, () => apply(new Map()));
    return () => controller.abort();
  }, [artifactTabs.restoring, artifactTabs.update, conversationMedia, filePaths, project?.id, s?.id, unavailable]);
  const isSample = s?.messages.some((m) => m.sample);
  const board = artifactTabs.value.canvas;
  const showForest = isSample && !!project && !unavailable && preview && !startOpen &&
    tab === 'canvas' && !artifactTabs.restoring && !board.items.length && !board.marks?.length &&
    !board.hidden?.includes(itemKey(forestImage.source));
  useEffect(() => {
    if (!showForest) return;
    updateCanvas((current) => current.items.length || current.marks?.length ? current :
      { ...addCanvasItems(current, [forestImage], false, true), camera: undefined });
  }, [showForest, updateCanvas]);
  const inputHint = s?.activeRunId
    ? 'Enter 补充指令 · Shift+Enter 换行 · 清空输入框可停止运行'
    : compact
    ? `${desktopShortcutLabels().focus} 聚焦 · / 或 @ 选择命令 · Enter 发送 · Alt+Enter 或 Shift+Enter 换行\n可拖入文件或粘贴截图`
    : undefined;
  const sessionTeamChoice = s?.expertTeamChoice ?? 'project';
  const [runningTeam, setRunningTeam] = useState<Pick<Run, 'id' | 'expertTeamId'>>();
  const activeTeam = s?.activeRunId && runningTeam?.id === s.activeRunId
    ? runningTeam.expertTeamId ?? null
    : resolveExpertTeam(sessionTeamChoice, project?.expertTeamId);
  const gameTeamActive = isGameExpertTeam(activeTeam);
  const pinnedTeam = sessionTeamChoice !== 'project' && sessionTeamChoice !== 'none'
    ? expertTeamById(sessionTeamChoice)
    : undefined;
  const exitChoice = activeTeam === project?.expertTeamId ? 'none' : 'project';
  const unpinTeam = async () => {
    if (!s || s.activeRunId || unavailable) return;
    await w.perform(async () => {
      await api(`/local/sessions/${s.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ expertTeamChoice: exitChoice }),
      });
      await w.refresh();
    }, exitChoice === 'project' && project?.expertTeamId ? '已恢复项目默认工作台' : '已退出工作台');
  };
  const contentActive = activeTeam === 'content-creation';
  const examples = contentActive ? contentTasks : gameTeamActive ? gameTasks : generalTasks;
  const emptySession = !!s && !s.messages.length && !s.activeRunId && !unavailable;
  const recentScope = emptySession && !s.worktree ? JSON.stringify([scopeKey, activeTeam]) : '';
  const [recent, setRecent] = useState<{ scope: string; path: string }>();
  useEffect(() => {
    if (!recentScope || !s) return;
    const request = new AbortController();
    void api<{ path?: string }>(`/local/sessions/${s.id}/recent-result`, { signal: request.signal })
      .then(({ path }) => {
        if (!request.signal.aborted) setRecent(path ? { scope: recentScope, path } : undefined);
      })
      .catch(() => { /* Optional on older local agents. */ });
    return () => request.abort();
  }, [recentScope, s?.id]);
  const quickTasks = recent?.scope === recentScope ? [
    ...examples.slice(0, 2),
    { icon: FileText, label: '继续编辑 ' + recent.path.split('/').at(-1), text: '继续编辑「' + recent.path + '」，' },
  ] : examples;
  const [dismissedTask, setDismissedTask] = useState('');
  const skills = useMemo(
    () => composerSkills(w.skills, project, activeTeam),
    [w.skills, project, activeTeam],
  );
  const availableSkillIds = skillIds.filter((id) =>
    skills.some((skill) => skill.id === id));
  // Wait for draft restoration, then check the destination session's actual skill scope.
  useEffect(() => {
    const id = w.pendingSkillId;
    if (!s || (!w.pendingDraft && !id) || input.restoring || unavailable || w.sessionLoading) return;
    if (id && !skills.some((skill) => skill.id === id)) {
      w.notify('技能已保存，但当前会话不可用。请检查安装范围和启用状态。');
      w.consumeDraft();
      return;
    }
    if (id) setSkillIds((ids) => ids.includes(id) ? ids : [...ids, id]);
    if (w.pendingDraft && (!id || !prompt)) {
      const text = prompt ? prompt + '\n' + w.pendingDraft : w.pendingDraft;
      if (text.length > MAX_DRAFT_LENGTH) w.notify('草稿已满，已保留原文');
      else if (!prompt.endsWith(w.pendingDraft)) setPrompt(text);
    }
    w.consumeDraft();
    composer.current?.focus({ preventScroll: true });
  }, [s?.id, w.pendingSkillId, w.pendingDraft, w.sessionLoading, input.restoring, unavailable,
    skills, prompt, setPrompt, w.consumeDraft, w.notify, setSkillIds]);
  const slash = useSlashComposer({
    openFiles,
    skills,
    assets: w.cloud.assets,
    skillIds: availableSkillIds,
    assetIds,
    onSkills: setSkillIds,
    onAssets: setAssetIds,
    scopeKey: selectionKey,
    prompt,
    setPrompt,
    composerRef: composer,
    supported: workflowSupported,
    disabled: unavailable || w.creatingSession || input.restoring || !s,
    notify: w.notify,
  });
  escapeSlash.current = slash.close;
  const draftMode = slash.resolve();
  const chooseWorkMode = (options: {prompt: string; workMode?: WorkMode; access: 'read' | 'write'}) =>
    agentRequestMode({
      ...options, team: activeTeam,
      generalAutomatic: !!w.local.runtime.automaticGeneralGoals,
    });
  const {mode: predictedMode} = chooseWorkMode({
    prompt: draftMode.text,
    workMode: draftMode.explicitMode,
    access: project?.access === 'write' ? 'write' : 'read',
  });
  const workMode = slash.mode;
  // A blank image turn requests observation only. Never turn an empty draft
  // into steering, a plan, or an autonomous goal.
  const imageOnly = !prompt.trim() && !s?.activeRunId && workMode === 'act' &&
    !availableSkillIds.length && !assetIds.length && input.attachments.length > 0 &&
    input.attachments.every(a => a.status === 'ready' && a.assetId && a.mime.startsWith('image/')) &&
    modelImageInput(w.local.personalModel?.enabled ? w.local.personalModel :
      (w.cloud.agentModelRouting?.roles.main ?? w.cloud.model));
  const showTaskHint =
    s && s.messages.length === 0 && !s.activeRunId && !unavailable &&
    !w.creatingSession && !input.restoring && !prompt && !slash.composing && workMode === 'act' &&
    !input.attachments.length && !availableSkillIds.length && !assetIds.length &&
    dismissedTask !== s.id;
  const taskHint = showTaskHint ? quickTasks[0].text : '';
  const fillExample = (text: string) => {
    const editor = composer.current;
    if (!showTaskHint || !editor || editor.disabled || editor.value) return;
    editor.focus({ preventScroll: true });
    setPrompt(text);
  };
  const taskSuggestions = showTaskHint && (
    <div className="composer-examples" role="group" aria-label="快捷任务">
      {quickTasks.map(({ icon: Icon, label, text }, index) => (
        <button type="button" key={text} data-tooltip={text} onClick={() => fillExample(text)}>
          <Icon size={14} aria-hidden="true" />
          <span>{label}</span>
          {index === 0 && <kbd aria-hidden="true">Tab</kbd>}
        </button>
      ))}
    </div>
  );
  useEffect(() => {
    const el = composer.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(200, Math.max(compact ? 24 : 46, el.scrollHeight))}px`;
  }, [prompt, s?.id, compact]);
  const viewport = useConversationViewport({
    scope: conversationScope,
    composerRef: composer,
    persistent: persistentUi,
    notify: w.notify,
  });
  useEffect(() => {
    const viewport = window.matchMedia('(max-width: 1020px)');
    const adapt = (event: MediaQueryListEvent) => {
      setNarrow(event.matches);
      setOverlaySession('');
    };
    viewport.addEventListener('change', adapt);
    return () => viewport.removeEventListener('change', adapt);
  }, []);
  useEffect(() => setOverlaySession(''), [artifactTabs.key]);
  useEffect(() => {
    setRunEvents([]);
    setPermissionIssue(undefined);
    setStreamText('');
    setActivities({});
    setFork(undefined);
    setManage(false);
    setShowProjectSettings(false);
  }, [s?.id]);
  useEffect(() => {
    if (s?.id && w.focusMessageId)
      document.getElementById(`message-${w.focusMessageId}`)?.scrollIntoView({ block: 'center' });
  }, [s?.id, w.focusMessageId, s?.messages.length]);
  useEffect(() => {
    if (!s) return;
    const abort = new AbortController();
    void api<RunActivity[]>(`/local/sessions/${s.id}/activity`, { signal: abort.signal })
      .then((runs) => {
        if (!abort.signal.aborted)
          setActivities(Object.fromEntries(runs.map((run) => [run.id, run])));
      })
      .catch(() => {});
    return () => abort.abort();
  }, [s?.id, s?.activeRunId, s?.messages.length, undoRevision]);
  useEffect(() => {
    if (!project || !s || !browsingFiles) return;
    if (project.status === 'archived' || project.access === 'revoked') {
      setFiles([]);
      setFileError('项目已归档或目录已断开，请在项目管理中恢复。');
      return;
    }
    const abort = new AbortController();
    setFiles([]);
    setFileError('');
    void api<{ name: string; type: string }[]>(
      `/local/projects/${project.id}/files?${new URLSearchParams({ path: directory, sessionId: s.id })}`,
      { signal: abort.signal },
    )
      .then((result) => {
        if (!abort.signal.aborted) setFiles(result);
      })
      .catch((error) => {
        if (!abort.signal.aborted) {
          setFiles([]);
          setFileError(error.message);
        }
      });
    return () => abort.abort();
  }, [project?.id, project?.revision, unavailable, directory, s?.id, s?.status, browsingFiles]);
  useEffect(() => {
    if (!s?.activeRunId) {
      setStreamText('');
      return;
    }
    const abort = new AbortController();
    setRunEvents([]);
    setStreamText('');
    void watchRun(
      s.activeRunId,
      (e) => {
        if (abort.signal.aborted) return;
        if (e.type === 'tool.finished' || e.type === 'run.finished') {
          const issue = taskPermissionIssue(e);
          if (issue) setPermissionIssue(issue);
        }
        if (e.type !== 'text.delta')
          setRunEvents((old) => (old.some((x) => x.id === e.id) ? old : [...old, e]));
        if (e.type === 'text.started' || e.type === 'progress.message') setStreamText('');
        if (e.type === 'text.delta') setStreamText((old) => old + String(e.data.delta));
        if (e.type === 'run.finished') {
          if (e.data.status === 'completed' && s.workMode !== 'plan' && s.workMode !== 'goal')
            signalDesktopPetOnce('complete', e.runId);
          void w.refresh().catch(() => {});
        }
      },
      abort.signal,
      () => w.notify('运行连接中断，正在恢复执行记录'),
    ).catch((e) => {
      if (!abort.signal.aborted) {
        w.notify('连接已断开，正在恢复运行状态');
        void w.refresh().catch(() => {});
      }
    });
    return () => abort.abort();
  }, [s?.activeRunId, s?.workMode, w.refresh, w.notify]);
  useEffect(() => {
    if (!s?.activeRunId) return;
    const abort = new AbortController();
    void api<Run>(`/local/runs/${s.activeRunId}`, { signal: abort.signal })
      .then(({ id, expertTeamId }) => { if (!abort.signal.aborted) setRunningTeam({ id, expertTeamId }); })
      .catch(() => {});
    const timer = setInterval(() => {
      void api<Run>(`/local/runs/${s.activeRunId}`)
        .then((run) => (run.status !== 'running' ? w.refresh() : undefined))
        .catch(() => {});
    }, 5000);
    return () => { abort.abort(); clearInterval(timer); };
  }, [s?.activeRunId, w.refresh]);
  useEffect(() => {
    if (!s?.activeRunId && tab === 'activity') {
      const id = s?.messages.at(-1)?.runId;
      if (!id) return;
      const abort = new AbortController();
      void api<RunEvent[]>(`/local/runs/${id}/events`, { signal: abort.signal })
        .then((events) => {
          if (!abort.signal.aborted) setRunEvents(events);
        })
        .catch(() => {});
      return () => abort.abort();
    }
  }, [s?.id, s?.activeRunId, s?.messages.length, tab]);
  const sendPrompt = async (text: string, explicitMode?: WorkMode, clear = false) => {
    if ((!text.trim() && !imageOnly) || !s || busy || unavailable || w.creatingSession || input.restoring) return;
    if (!input.canSend) {
      w.notify('请等待附件处理完成，或移除未完成的附件后发送。');
      return;
    }
    const selectedAssets = [...new Set([...assetIds, ...input.assetIds])];
    if (selectedAssets.length > 8) {
      w.notify('一条消息最多引用8份资料，请减少已选资料后发送。');
      return;
    }
    if (s.activeRunId) {
      if (input.referenceIds.length) {
        w.notify('运行中暂不支持追加音视频参考资料，请在本轮结束后一起发送。草稿已保留。');
        return;
      }
      const runId = s.activeRunId;
      if (instruction.current?.sending) return;
      const prior = instruction.current;
      const assets = JSON.stringify(selectedAssets);
      const requestId = prior?.runId === runId && prior.text === text && prior.assets === assets
        ? prior.requestId : crypto.randomUUID();
      instruction.current = { runId, text, assets, requestId, sending: true };
      const clearSent = input.prepareSend();
      const clearMode = slash.prepareSend();
      setBusy(true);
      try {
        await w.perform(async () => {
          await post(`/local/runs/${runId}/steer`, {
            sessionId: s.id, requestId, prompt: text,
            ...(selectedAssets.length ? { assetIds: selectedAssets } : {}),
          });
          instruction.current = undefined;
          if (clear) {
            clearSent();
            if (assetIds.length) setAssetIds(current => current.filter(id => !assetIds.includes(id)));
            clearMode();
          }
          signalDesktopPet('send');
          await w.refresh();
        });
      } finally {
        if (instruction.current?.requestId === requestId) instruction.current.sending = false;
        setBusy(false);
      }
      return;
    }
    if (!w.cloud.arkConfigured && !w.local.personalModel?.enabled) {
      w.notify('模型服务尚未配置，请联系管理员配置方舟模型后再发送。');
      return;
    }
    const {mode: selectedMode, automaticGoal} = chooseWorkMode({
      prompt: text,
      workMode: explicitMode,
      access: project?.access === 'write' ? 'write' : 'read',
    });
    if (selectedMode !== 'act' && !workflowSupported) {
      w.notify('当前本地 Agent 不支持 Plan / Goal，请先升级后再发送；此次指令未执行。');
      return;
    }
    setBusy(true);
    const clearSent = input.prepareSend();
    const clearModeIntent = slash.prepareSend();
    await w.perform(async () => {
      const run = await post<Run>(`/local/sessions/${s.id}/runs`, {
        prompt: text,
        expectedProjectId: s.projectId,
        browserPreference: choice.mode,
        mode,
        ...(explicitMode !== undefined
          ? { workMode: explicitMode }
          : (gameTeamActive ? w.local.runtime.automaticGameGoals : w.local.runtime.automaticGeneralGoals)
            ? {}
            : { workMode: selectedMode }),
        expertTeamChoice: sessionTeamChoice,
        expertTeamScope: 'turn',
        skillIds: availableSkillIds,
        assetIds: selectedAssets,
        ...(input.referenceIds.length ? { referenceIds: input.referenceIds } : {}),
        ...(explicitMode === 'goal'
          ? {
              goalOptions: {
                evidencePolicy: gameTeamActive ? evidencePolicy : 'artifact',
                ...(gameTeamActive && w.local.runtime.referenceMedia ? { visualMinScore } : {}),
              },
            }
          : gameTeamActive && automaticGoal && !w.local.runtime.automaticGameGoals
            ? { goalOptions: automaticGoal }
            : {}),
      });
      setRunningTeam({ id: run.id, expertTeamId: run.expertTeamId });
      signalDesktopPet('send');
      if (run.status === 'completed' && run.workMode !== 'plan' && run.workMode !== 'goal')
        signalDesktopPetOnce('complete', run.id);
      if (clear) {
        clearSent();
        clearModeIntent();
      }
      await w.refresh();
      if (window.lightmaoDesktop?.signalDesktopPet && run.status === 'running' &&
          run.workMode !== 'plan' && run.workMode !== 'goal') {
        void api<Run>(`/local/runs/${encodeURIComponent(run.id)}`)
          .then((final) => { if (final.status === 'completed') signalDesktopPetOnce('complete', run.id); })
          .catch(() => {});
      }
    });
    setBusy(false);
  };
  const send = () => {
    const value = slash.resolve();
    if (imageOnly && !value.text.trim())
      return sendPrompt('', 'act', true);
    return sendPrompt(value.text, value.explicitMode, true);
  };
  const executePlan = async (plan: AgentPlan) => {
    if (planHandoff.current) return planHandoff.current;
    if (!s || s.activeRunId || unavailable) throw Error('当前会话暂不能开始计划，请重新核对状态。');
    if (!w.cloud.arkConfigured && !w.local.personalModel?.enabled) throw Error('模型服务尚未配置，暂时无法执行计划。');
    const sessionId = s.id;
    setBusy(true);
    const pending = (async () => {
      if (
        (w.local.runtime as typeof w.local.runtime & { planExecutionHandoff?: boolean })
          .planExecutionHandoff
      ) {
        const result = await post<{ plan: AgentPlan; run: Run }>(
          `/local/sessions/${sessionId}/plan/approve`,
          { revision: plan.revision, execute: true, mode },
        );
        if (!result.run?.id)
          throw Error('计划确认请求未返回运行回执，请刷新会话核对；未重复提交。');
      } else {
        await post(`/local/sessions/${sessionId}/plan/approve`, { revision: plan.revision });
        await post<Run>(`/local/sessions/${sessionId}/runs`, {
          prompt:
            '按刚才已确认的实施计划开始实现，自动选择需要的技能和能力，实际运行验证并修复未通过项。',
          mode,
          browserPreference: choice.mode,
          workMode: 'act',
        });
      }
      await w.refresh();
    })();
    planHandoff.current = pending;
    try {
      await pending;
    } finally {
      if (planHandoff.current === pending) planHandoff.current = undefined;
      setBusy(false);
    }
  };
  const external = async (url: string) => {
    if (!window.lightmaoDesktop?.openWebUrl) throw Error('无法打开系统浏览器');
    await window.lightmaoDesktop.openWebUrl(url);
  };
  const openUrl = (value: string, forceExternal = false, profile?: PageLink['profile']) => {
    const url = webTarget(value);
    if (!url) return w.notify('网址无效或包含登录凭据。');
    if (forceExternal || choice.mode === 'system') void w.perform(() => external(url));
    else pages.openUrl(url,profile ?? profiles.selected);
  };
  const openFile = (name: string, refresh = false, resultRunId?: string | null,
    intent: 'click' | 'delivery' | 'external' = 'click', suffix = '') => {
    if (!project || unavailable) return;
    if (embedded && isWebDocument(name) && s) {
      if (intent === 'external' || (intent === 'click' && choice.mode === 'system')) {
        void w.perform(async () => {
          const current = await post<GamePreview>(`/local/projects/${project.id}/preview`,
            { ...projectPreviewRequest(name, s.id, !!s.worktree, resultRunId), browser: 'external' });
          await external(current.url + suffix);
        });
        return;
      }
      const live = pages.tabs.find(t => t.target?.entry === name && (!resultRunId || t.target.run === resultRunId));
      if (live) return pages.select(live.token);
    }
    showFilePreview(name, { refresh, resultRunId: isWebDocument(name) ? resultRunId : null });
  };
  const showFilePreview = (name: string, { refresh, resultRunId, sessionVersion }: {
    refresh?: boolean; resultRunId?: string | null; sessionVersion?: SessionVersion;
  }) => {
    if (!project || unavailable) return;
    if (artifactTabs.restoring) {
      w.notify('正在恢复这个会话的工作区，请稍后打开文件。');
      return;
    }
    if (
      artifactTabs.value.tabs.length >= MAX_ARTIFACT_TABS &&
      !artifactTabs.value.tabs.some((item) => item.path === name)
    ) {
      w.notify('最多同时打开8个产物，请先关闭一个标签。');
      return;
    }
    pages.select('');
    setPreview(true, (previous) => ({
      ...openArtifact(previous, name, refresh, resultRunId, sessionVersion),
      section: 'preview',
    }));
  };
  const browse = (link: PageLink, outside: boolean, entry?: string, runId?: string | null) => {
    if (link.address) return openUrl(link.address, outside,link.profile);
    if (!entry || !project) return;
    const raw = link.local ?? entry.split('/').map(encodeURIComponent).join('/');
    const path = linkedProjectFile(raw.split(/[?#]/)[0], project.root);
    if (!path || !isWebDocument(path)) return w.notify('只能打开当前项目中的 HTML 页面。');
    const suffix = raw.slice(raw.split(/[?#]/)[0].length);
    openFile(path, false, path === entry ? runId : null, outside ? 'external' : 'click', suffix);
  };
  const openInCanvas = (media: CanvasInput | CanvasInput[] | undefined, previewOnly = false) => {
    if (!media || unavailable || !project) return;
    const items = Array.isArray(media) ? media : [media];
    if (artifactTabs.restoring) {
      w.notify('正在恢复这个会话的工作区，请稍后再试。');
      return;
    }
    if (items.filter((entry) => !artifactTabs.value.canvas.items.some((item) => itemKey(item.source) === itemKey(entry.source))).length
        + artifactTabs.value.canvas.items.length > MAX_CANVAS_ITEMS) {
      w.notify(`画布最多可放 ${MAX_CANVAS_ITEMS} 个素材。`);
      if (previewOnly) return;
    }
    pages.select('');
    setPreview(true, (previous) => {
      const canvas = addCanvasItems(previous.canvas, items, items.length === 1);
      return {
        ...previous, section: 'canvas',
        canvas: { ...canvas, selected: previewOnly && canvas.items.length === 1 ? undefined : canvas.selected, camera: undefined },
      };
    });
  };
  const openMediaPreview = (media: CanvasInput) => {
    if (media.source.type === 'project') return openFile(media.source.path);
    if (unavailable || artifactTabs.restoring) return;
    if (artifactTabs.value.tabs.length >= MAX_ARTIFACT_TABS &&
      !artifactTabs.value.tabs.some((item) => item.path === mediaTabKey(media))) {
      w.notify('最多同时打开8个产物，请先关闭一个标签。');
      return;
    }
    pages.select('');
    setPreview(true, (previous) => ({ ...openMediaArtifact(previous, media), section: 'preview' }));
  };
  const referenceCanvasItems = async (items: CanvasItem[], signal: AbortSignal) => {
    if (!project || !s || unavailable) throw Error('当前对话不可引用素材。');
    if (input.restoring) throw Error('正在恢复本会话草稿，请稍后添加附件。');
    const remaining = MAX_ATTACHMENTS - input.attachments.length;
    if (remaining <= 0) throw Error('一条消息最多添加8个附件。');
    const files: File[] = [];
    for (const item of items.slice(0, remaining)) {
      signal.throwIfAborted();
      const edited = hasImageEdit(item.image) || hasVideoEdit(item.video);
      if (item.source.type === 'reference' && !edited)
        await input.attachReference(item.source.id, signal);
      else if (item.source.type === 'asset' && !item.source.localAttachment && !edited)
        await input.attachAsset(item.source.id, signal);
      else files.push(await canvasItemFile(item, s.id, project.id, signal));
    }
    signal.throwIfAborted();
    if (files.length) input.addFiles(files);
    if (items.length > remaining) w.notify('一条消息最多添加8个附件，超出的素材未引用。');
    composer.current?.focus({ preventScroll: true });
  };
  const lastMessage = s?.messages.at(-1);
  const quotaRun = !s?.activeRunId && s?.status === 'failed' && lastMessage &&
    (isQuotaError(activities[lastMessage.runId ?? '']?.error) ||
      (lastMessage.role === 'assistant' && isQuotaError(lastMessage.text)))
    ? lastMessage.runId || lastMessage.id : '';
  // A positive balance from before the failed run cannot dismiss its warning.
  const quotaBlocked = !!quotaRun &&
    (w.catFood?.checkedFor !== quotaRun || w.catFood.remaining === 0);
  const lastReply = lastMessage?.role === 'assistant' ? lastMessage : undefined;
  const lastActivity = lastReply?.runId ? activities[lastReply.runId] : undefined;
  // A personal delivery belongs to its original chat. Wait for the scoped
  // layout to hydrate before opening it so restoration cannot replace the tab.
  const handledPreview = useRef<typeof w.pendingPreview>(undefined);
  useEffect(() => {
    const target = w.pendingPreview;
    if (!target || handledPreview.current === target || w.sessionLoading ||
        !s || s.id !== w.activeSessionId || artifactTabs.restoring) return;
    handledPreview.current = target;
    w.consumePreview();
    if (unavailable || !project || project.id !== target.projectId || s.projectId !== target.projectId) {
      w.notify('原项目或会话已不可用，无法预览。');
      return;
    }
    if ('url' in target) return openUrl(target.url);
    if (target.sessionVersion !== undefined)
      return showFilePreview(target.path, { sessionVersion: target.sessionVersion });
    const source = s.messages.find(m => m.id === w.focusMessageId && m.role === 'assistant');
    openFile(target.path, true, source?.runId);
  });
  // Baseline the latest turn when entering a session. Delayed activity fetches,
  // history hydration and subsequent rerenders must not reopen a dismissed page.
  const delivered = useRef<{ scope: string; run?: string } | null>(null);
  useEffect(() => {
    if (!s || !embedded) return;
    const run = lastReply?.runId;
    if (delivered.current?.scope !== artifactTabs.key) {
      delivered.current = { scope: artifactTabs.key, run: s.activeRunId ? undefined : run };
      return;
    }
    if (s.activeRunId || !run || delivered.current.run === run || unavailable ||
        !lastActivity || lastActivity.status === 'running' || artifactTabs.restoring) return;
    delivered.current.run = run;
    const path = deliveredPage(lastActivity);
    if (path && !pages.tabs.some(t => t.target?.run === run && t.target.entry === path))
      openFile(path, true, run, 'delivery');
  });
  const notice = s && !s.activeRunId && !quotaRun && !(s.status === 'failed' && lastActivity?.results)
    ? runNotice(s.status, lastReply?.text ?? '') : undefined;
  const previewResult = (runId?: string) => project && !unavailable
    ? (path: string) => openFile(path, true, runId) : undefined;
  const fileAction: ProjectFileAction | undefined = hasDesktopActions() && project && s && !unavailable
    ? (action, path) => {
        if (action === 'copy')
          void w.perform(() => copyProjectPath(project.id, path, s.id), '已复制文件地址');
        else void w.perform(() => revealProjectPath(project.id, path, s.id));
      }
    : undefined;
  const reviewOnly = (message: Session['messages'][number]) => {
    const activity = message.runId ? activities[message.runId] : undefined;
    return reviewIncomplete(activity) && message.text === activity?.error;
  };
  const answerText = (message: Session['messages'][number]) =>
    message === lastReply && notice?.replace ? notice.line : visibleAnswer(message.text, message.mode);
  const copyAnswer = (message: Session['messages'][number]) => {
    const activity = message.runId ? activities[message.runId] : undefined;
    if (!activity?.results) return answerText(message);
    const text = copyResults(activity.results, reviewIncomplete(activity), !!project && !unavailable);
    return reviewOnly(message) ? text : [text, answerText(message)].filter(Boolean).join('\n\n');
  };
  const roundNumbers = new Map(
    (s?.messages || [])
      .filter((message) => message.role === 'assistant')
      .map((message, index) => [message.id, index + 1]),
  );
  if (!s)
    return (
      <div className="loading-screen workbench-empty">
        {w.sessionLoading ? <Spinner /> : <Folder size={32} />}
        <h2>
          {w.sessionLoading
            ? '正在恢复会话…'
            : w.sessionError
              ? '会话暂时无法载入'
              : '选择项目'}
        </h2>
        {w.sessionError && <p>{w.sessionError}</p>}
        {w.sessionError && (
          <button className="button secondary" onClick={() => void w.perform(w.refresh)}>
            重新加载
          </button>
        )}
        <button className="button secondary" onClick={() => w.setPage('projects')}>
          选择或创建项目
        </button>
      </div>
    );
  const conceptImage = isSample && project && !unavailable ? (
    <button className="concept-image" aria-label="在画布中打开森林入口概念图"
      onClick={() => openInCanvas(forestImage, true)}>
      <img src={forestImageUrl} alt="森林关卡概念图：微光、林间小径和一位小旅人" />
      <span><Aperture size={14} /> 在画布中打开</span>
    </button>
  ) : null;
  return (
    <div
      ref={workbenchRef}
      onClickCapture={event => {
        if (!embedded || !(event.target instanceof Element)) return;
        const href = event.target.closest('a[href]')?.getAttribute('href');
        if (href && /^https?:\/\//i.test(href)) {
          event.preventDefault();
          openUrl(href);
        }
      }}
      className={`workbench ${preview ? 'with-preview' : ''}${canvasExpanded ? ' canvas-expanded' : ''}`}
      data-skin-view={s.messages.length > 0 || s.activeRunId ? 'conversation' : 'welcome'}
      {...input.dropProps}
    >
      <section className={emptySession && !preview && !s.parentId ? 'conversation is-start' : 'conversation'}>
        <header className="conversation-header">
          <div className="breadcrumb">
            {compact && <span className="breadcrumb-project-name" data-tooltip={project?.name}>{project?.name || '项目'}</span>}
            <button
              className="breadcrumb-project"
              data-tooltip={`配置「${project?.name}」`}
              aria-label="项目配置"
              aria-haspopup="dialog"
              disabled={!project}
              onClick={() => setShowProjectSettings(true)}
            >
              <SlidersHorizontal size={15} />
              <span>{project?.name || '项目'}</span>
            </button>
            <ChevronRight size={13} />
            <strong>{s.title}</strong>
            {s.worktree && (
              <button
                className="tb-branch"
                data-tooltip={s.worktree.branch + '\n' + s.worktree.path + '\n打开批量任务'}
                onClick={() => w.setPage('task-board')}
              >
                <GitBranch size={13} /><span>{s.worktree.branch}</span>
              </button>
            )}
            {activeTeam && (() => {
              const team = expertTeamById(activeTeam);
              const Icon = teamIcon(activeTeam);
              const short = team?.name.includes('·')
                ? `${team.name.split('·').pop()?.trim()} 工作台`
                : (team?.name ?? '工作台');
              return (
                <span
                  className={`active-team-chip${pinnedTeam ? ' pinned' : ''}`}
                  data-tooltip={team?.name}
                >
                  <Icon size={13} aria-hidden="true" />
                  <span className="active-team-chip-label">{short}</span>
                  {!s.activeRunId && !unavailable && (
                    <button
                      type="button"
                      className="active-team-chip-clear"
                      aria-label={exitChoice === 'project' ? '退出当前工作台，恢复项目默认' : '退出当前工作台'}
                      data-tooltip="退出工作台"
                      onClick={() => void unpinTeam()}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  )}
                </span>
              );
            })()}
          </div>
          <div>
            {embedded && <BrowserProfileBadge profiles={profiles} />}
            {profiles.dialog(pages.tabs)}
            {visual.entry}
            {project?.access === 'read' && <span className="mode-label">只读项目</span>}
            <button
              className="icon-button session-actions-fallback"
              aria-label="会话操作"
              data-tooltip="会话操作"
              aria-haspopup="dialog"
              onClick={() => setManage(true)}
            >
              <MoreHorizontal size={18} />
            </button>
            {!preview && (
              <button
                className="icon-button"
                data-tooltip="展开预览"
                aria-expanded={false}
                aria-label="切换预览面板"
                onClick={togglePreview}
              >
                <PanelRight size={18} />
              </button>
            )}
          </div>
        </header>
        <div className="messages" key={s.id} ref={viewport.scrollRef} onScroll={viewport.onScroll}>
          {w.sessionError && (
            <div className="session-history-error" role="alert">
              <p>{w.sessionError}</p>
              <button
                className="button secondary small-button"
                onClick={() => void w.perform(w.refresh)}
              >
                重新加载会话
              </button>
            </div>
          )}
          {s.parentId && (
            <div className="branch-note">
              <GitBranch size={14} />
              <span>
                从「{s.forkSourceTitle || '已有会话'}」分叉 · 对话独立，项目文件共享
                {s.forkContext === 'reconstructed' ? ' · 旧版上下文已恢复' : ''}
              </span>
              <button
                className="text-button"
                onClick={() => w.openSession(s.parentId!, s.forkPoint)}
              >
                查看来源轮次
              </button>
            </div>
          )}
          {s.archivedAt && (
            <div className="session-archive-note">
              <span>已归档 · 仅查看 · {archiveNotice(s, w.local.archivedSessionHours)}</span>
              <button
                className="button secondary small-button"
                onClick={() =>
                  void w.perform(async () => {
                    await api(`/local/sessions/${s.id}`, {
                      method: 'PATCH',
                      body: JSON.stringify({ archived: false }),
                    });
                    await w.refresh();
                  }, '会话已恢复')
                }
              >
                <ArchiveRestore size={14} />
                恢复会话
              </button>
            </div>
          )}
          {s.messages.length > 0 && (
            s.messages.map((m) => (
              <div
                key={m.id}
                id={`message-${m.id}`}
                className={`message ${isGoalSupervisorMessage(m) ? 'goal-supervisor-message' : m.role}${w.focusMessageId === m.id ? ' focused-message' : ''}`}
              >
                {isGoalSupervisorMessage(m) ? (
                  <details className="goal-supervisor-process">
                    <summary>
                      <ChevronRight size={13} className="goal-supervisor-chevron" />
                      <Sparkles size={13} />
                      <strong>Goal 监护建议</strong>
                      <span>查看下一步尝试</span>
                    </summary>
                    <div className="goal-supervisor-plan">
                      <Markdown>{m.text}</Markdown>
                    </div>
                  </details>
                ) : m.role === 'user' ? (
                  <>
                    {m.text && <UserBubble>{m.text}</UserBubble>}
                    {m.origin === 'personal-delegation' && (
                      <button className="message-meta text-button" onClick={() => w.openPersonalMessage?.({ sessionId: s.id })}>
                        个人助手委托 · 返回对话
                      </button>
                    )}
                    {m.origin === 'browser-delegation' && s.browserParentId && (
                      <button className="message-meta text-button" onClick={() => w.openSession(s.browserParentId!)}>
                        主 Agent 分配 · 返回主会话
                      </button>
                    )}
                    {m.steering && !m.steering.applied && (
                      s.activeRunId !== (m.steering.resumedBy ?? m.runId)
                        ? <span className="message-meta">未确认送达
                            <button className="text-button" disabled={!!s.activeRunId || !!prompt || input.restoring || input.attachments.length > 0 || assetIds.length > 0}
                              onClick={() => {
                                input.restoreInstruction(m.text,m.assetIds ?? [],w.cloud.assets.map(a=>a.id));
                              }}>恢复到输入框</button>
                          </span>
                        : !runEvents.some((event) => event.type === 'instruction.applied' && event.data.messageId === m.id)
                          && <span className="message-meta">{m.steering.includedAt ? '已加入上下文，等待模型响应' : '等待加入上下文'}</span>
                    )}
                    {m.assetIds?.length ? (
                      <span className="message-meta">
                        <Paperclip size={12} />
                        {m.assetIds.length} 份引用资料
                      </span>
                    ) : null}
                    {m.referenceIds?.length ? (
                      <button
                        className="message-meta text-button"
                        onClick={() => {
                          setTab('reference');
                          setPreview(true);
                        }}
                      >
                        <Paperclip size={12} />
                        {m.referenceIds.length} 份参考资料
                      </button>
                    ) : null}
                    {project && <ConversationMedia items={conversationMedia.get(m.id)} projectId={project.id}
                      sessionId={s.id} openCanvas={openInCanvas} open={openMediaPreview} />}
                  </>
                ) : (
                  <>
                    <AgentHeading>
                      <span className="mode-label">
                        {m.sample ? '示例会话' : m.mode === 'demo' ? '静态示例' : 'Agent'}
                      </span>
                      {m.runId &&
                        activities[m.runId]?.workMode &&
                        activities[m.runId].workMode !== 'act' && (
                          <span className="mode-label">
                            {activities[m.runId].workMode === 'plan' ? 'Plan' : 'Goal'}
                          </span>
                        )}
                    </AgentHeading>
                    <div className="assistant-body">
                      {m.sample ? (
                        <SampleExecution
                          open={expandedRuns.has(m.id)}
                          onToggle={() => toggleRun(m.id)}
                        />
                      ) : (
                        m.runId && (
                          <ExecutionTrace
                            runId={m.runId}
                            activity={activities[m.runId]}
                            errorShown={!reviewOnly(m) && answerText(m) === activities[m.runId]?.error}
                            open={expandedRuns.has(m.runId)}
                            onToggle={() => toggleRun(m.runId!)}
                          />
                        )
                      )}
                      {m.runId && activities[m.runId]?.results && (
                        <ResultProse results={activities[m.runId].results!} onOpen={previewResult(m.runId)}
                          onFileAction={fileAction}
                          activity={activities[m.runId]}
                          onTrace={activities[m.runId].status === 'failed' || activities[m.runId].results!.issues.length
                            ? () => showTrace(m.runId!) : undefined} />
                      )}
                      {!reviewOnly(m) && <ProjectLinkContext.Provider value={project && !unavailable ? {
                        root: project.root,
                        fileAction,
                        open: (path, sessionVersion) => sessionVersion !== undefined
                          ? showFilePreview(path, { sessionVersion })
                          : openFile(path, false,
                            m.runId && activities[m.runId]?.results?.files.some(file => file.path === path)
                              ? m.runId : undefined),
                      } : null}>
                      <Markdown projectFiles={project && !unavailable
                        ? filePaths.contexts.get(m.id) ?? { root: project.root }
                        : undefined}
                      urlTransform={(target, key) =>
                        project && !unavailable && (key === 'src' ? linkedProjectMedia(target, project.root) :
                          key === 'href' && linkedProjectFile(target, project.root))
                          ? target : defaultUrlTransform(target)
                      } components={{
                        img: ({ src, alt }) => {
                          const media = src && project && !unavailable && linkedProjectMedia(src, project.root);
                          return media ? null : <img src={src} alt={alt ?? ''} />;
                        },
                        a: MessageLink,
                      }}>{answerText(m)}</Markdown></ProjectLinkContext.Provider>}
                      {m.runId && !s.archivedAt && activities[m.runId]?.workspaceDelivery && !reviewOnly(m) &&
                        activities[m.runId].sessionId === s.id && answerText(m) === m.text &&
                        <RenderedVersion sessionId={s.id} file={activities[m.runId].workspaceDelivery!} />}
                      {m === lastReply && notice && !notice.replace && <p>{notice.line}</p>}
                      {m.runId && canInspectDrafts(activities[m.runId]) &&
                        <UnverifiedDrafts key={m.runId} runId={m.runId} openFile={openSessionFile} />}
                      {project && <ConversationMedia items={conversationMedia.get(m.id)} projectId={project.id}
                        sessionId={s.id} openCanvas={openInCanvas} open={openMediaPreview} />}
                      {m.sample && (
                        <>
                          <button className="document-link" onClick={() => openFile('关卡设计.md')}>
                            <span>
                              <FileText size={23} />
                            </span>
                            <div>
                              <strong>森林入口 · 关卡设计.md</strong>
                              <small>Markdown · 设计草案</small>
                            </div>
                            <ArrowUpRight size={17} />
                          </button>
                          <p className="sample-intro">第一关「森林入口」的核心思路：</p>
                          <div className="numbered-ideas">
                            {[
                              [
                                '用萤火引导移动',
                                '通过发光的萤虫和柔和的光线，让玩家在自然的节奏中前进。',
                              ],
                              [
                                '在岔路发现第一枚星露',
                                '在小径的岔口留下一个被植物环绕的清晰目标，鼓励第一次探索。',
                              ],
                              [
                                '与树下的守林人交互',
                                '一段简短的对话，介绍这个世界，也为下一次发现留下线索。',
                              ],
                            ].map(([a, b], i) => (
                              <div key={a}>
                                <span>{i + 1}</span>
                                <div>
                                  <strong>{a}</strong>
                                  <p>{b}</p>
                                </div>
                              </div>
                            ))}
                          </div>
                        </>
                      )}
                    </div>
                  </>
                )}
                <div className="message-actions">
                  <time className="message-time" dateTime={m.at}>{formatTime(m.at)}</time>
                  {!isGoalSupervisorMessage(m) && m.text && (
                    <CopyButton
                      text={m.role === 'assistant' ? copyAnswer(m) : m.text}
                      label={m.role === 'assistant' ? '复制回答' : '复制用户消息'}
                    />
                  )}
                  {m.role === 'assistant' && (
                    <button
                      type="button"
                      data-tooltip="从此处创建分支"
                      aria-label={`从第 ${roundNumbers.get(m.id)} 轮回答分叉`}
                      onClick={() => setFork({ messageId: m.id })}
                    >
                      <GitBranch size={13} />
                      分支
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
          {s.activeRunId && (
            <div className="message assistant current-run">
              <div className="agent-heading">
                <span className="agent-avatar">
                  <LogoMark size={28} />
                </span>
                <strong>LightMao</strong>
                <span className="mode-label">{visual.request || decision || terminal ? '等待确认' : '执行中'}</span>
              </div>
              <div className="assistant-body">
                <ExecutionTrace
                  runId={s.activeRunId}
                  activity={activities[s.activeRunId]}
                  open={expandedRuns.has(s.activeRunId)}
                  onToggle={() => toggleRun(s.activeRunId!)}
                  liveEvents={runEvents}
                  liveResults={liveResults}
                  liveText={streamText}
                  waitingForPreference={!!visual.request || !!decision}
                />
                {liveDraft && (
                  <button type="button" className="text-button session-live-draft"
                    onClick={() => openSessionFile(liveDraft.file)}>
                    <FileText size={14} />
                    <span aria-live="polite">草稿第 {liveDraft.file.version} 版已保存 · {liveDraft.status}</span>
                    <ChevronRight size={14} />
                  </button>
                )}
                {liveResults && <ResultProse results={liveResults} onOpen={previewResult(s.activeRunId)} onFileAction={fileAction} />}
                {project && <ConversationMedia items={conversationMedia.get(`active:${s.activeRunId}`)}
                  projectId={project.id} sessionId={s.id} openCanvas={openInCanvas} open={openMediaPreview} />}
              </div>
            </div>
          )}
          {!lastReply && notice && (
            <div className="assistant-body"><p>{notice.line}</p></div>
          )}
          <div />
        </div>
        {s.activeRunId && !unavailable && !canvasExpanded && !(narrow && preview) && (
          <ComputerPreview key={s.activeRunId} run={s.activeRunId} />
        )}
        {!viewport.following && (
          <button className="jump-latest text-button" onClick={viewport.scrollToLatest}>
            <ChevronDown size={13} />
            回到最新消息
          </button>
        )}
        <div className="composer-region">
          {visual.request}
          {terminal && <TerminalHandoff key={terminal.id} item={terminal} />}
          {decision && <UserDecision key={decision.id} item={decision} />}
          {w.local.runtime.subAgents && !(preview && tab === 'collaboration') && (
            <SubagentsPanel
              key={`subagents-${s.id}`}
              sessionId={s.id}
              projectId={s.projectId}
              activeRunId={s.activeRunId}
              messageCount={s.messages.length}
              compact
              onOpen={() => {
                setTab('collaboration');
                setPreview(true);
              }}
            />
          )}
          {workflowSupported && (
            <WorkflowPanel
              key={s.id}
              sessionId={s.id}
              activities={activities}
              activeRunId={s.activeRunId}
              quotaBlocked={quotaBlocked}
              messageCount={s.messages.length}
              onExecute={executePlan}
            />
          )}
          {quotaBlocked && (
            <div className="quota-stop" role="alert">
              <CircleAlert size={19} aria-hidden="true" />
              <div>
                <strong>猫粮已用完，任务已停止</strong>
                <span>补充猫粮后，发送「继续」即可恢复任务。</span>
              </div>
              <button type="button" onClick={w.openBilling}>查看套餐</button>
            </div>
          )}
          {quotaRun && !quotaBlocked && (
            <div className="quota-restored" role="status">猫粮已补充，发送「继续」即可恢复任务。</div>
          )}
          {draftMode.explicitMode === undefined && predictedMode === 'goal' && (
            <p className="composer-shortcut-hint">
              {gameTeamActive ? '完整游戏请求默认持续执行并自动试玩，可随时暂停。' :
                <>将用目标模式持续执行与复验，可能增加模型用量。<button type="button" onClick={slash.remove}>改为单次执行</button></>}
            </p>
          )}
          {workMode === 'goal' && (
            <details className="goal-options-panel">
              <summary>
                目标设置 · 持续执行
              </summary>
              <div className="goal-options">
                <label>
                  完成依据{' '}
                  <select
                    aria-label="目标验收方式"
                    value={gameTeamActive ? evidencePolicy : 'artifact'}
                    onChange={(e) => setEvidencePolicy(e.target.value as typeof evidencePolicy)}
                    disabled={!!s.activeRunId}
                  >
                    <option value="artifact">文件产物</option>
                    {gameTeamActive && <option value="runtime">实际运行</option>}
                    {gameTeamActive && <option value="playtest">自动试玩</option>}
                  </select>
                </label>
                <span>按目标持续推进，定期检查实际进展；可随时暂停。</span>
                {gameTeamActive && w.local.runtime.referenceMedia && evidencePolicy === 'playtest' && (
                  <label>
                    参考作品视觉门槛{' '}
                    <input
                      aria-label="参考作品视觉最低分"
                      type="number"
                      min="0"
                      max="100"
                      value={visualMinScore}
                      onChange={(e) =>
                        setVisualMinScore(Math.max(0, Math.min(100, Number(e.target.value) || 0)))
                      }
                      disabled={!!s.activeRunId}
                    />
                  </label>
                )}
              </div>
            </details>
          )}
          {(availableSkillIds.length > 0 || assetIds.length > 0) && (
            <div className="context-chips">
              {availableSkillIds.map((id) => (
                <button key={id} onClick={() => setSkillIds((old) => old.filter((x) => x !== id))}>
                  <Lightbulb size={12} />
                  {w.skills.find((s) => s.id === id)?.name}
                  <X size={12} />
                </button>
              ))}
              {assetIds.map((id) => (
                <button key={id} onClick={() => setAssetIds((old) => old.filter((x) => x !== id))}>
                  <Paperclip size={12} />
                  {w.cloud.assets.find((a) => a.id === id)?.name}
                  <X size={12} />
                </button>
              ))}
            </div>
          )}
          {emptySession && (
            <div className="composer-starters">
              {taskSuggestions}
              {s.canSwitchProject && project && !s.boardPending && !busy && (
                <SessionProjectPicker
                  key={scopeKey}
                  current={project}
                  disabled={w.creatingSession || input.restoring || !w.local.runtime.online}
                  hasAttachments={input.attachments.length > 0}
                  onSelect={async id => {
                    if (await w.switchSessionProject(s, id, prompt))
                      requestAnimationFrame(() => composer.current?.focus({ preventScroll: true }));
                  }}
                />
              )}
            </div>
          )}
          <ComposerFrame openFiles={openFiles}>
            <ConversationAttachments composer={input} />
            <div className="slash-composer-input">
              <SlashCommandMenu composer={slash} />
              <textarea
                {...input.pasteProps}
                {...slash.textareaProps}
                maxLength={MAX_DRAFT_LENGTH}
                ref={composer}
                aria-label="发送消息"
                data-tooltip={inputHint}
                aria-description={taskHint ? `按 Tab 填入「${quickTasks[0].label}」，按 Esc 跳过。\n${inputHint ?? ''}` : inputHint}
                aria-keyshortcuts={taskHint ? 'Tab' : undefined}
                placeholder={
                  w.creatingSession
                    ? '正在创建会话…'
                    : unavailable
                      ? w.sessionError
                        ? '请先重新载入会话'
                        : s.archivedAt
                          ? '此会话已归档，恢复后可继续'
                          : '请先在项目管理中恢复目录授权'
                      : s.activeRunId
                        ? '补充指令，按 Enter 发送…'
                      : imageOnly
                        ? '直接发送可描述图片，也可以输入问题…'
                      : workMode === 'plan'
                        ? '描述目标，先制定计划…'
                        : workMode === 'goal'
                          ? '输入持续执行的目标…'
                          : compact ? '输入任务…' : '输入任务，按 / 或 @ 选择命令…'
                }
                disabled={unavailable || w.creatingSession || input.restoring}
                value={prompt}
                onInput={(event) => noteTyping(event.nativeEvent)}
                onBlur={() => {
                  slash.textareaProps.onBlur();
                  setDismissedTask('');
                  typing.current = { first: 0, last: 0, signalled: 0 };
                  signalDesktopPet('typing-stop');
                }}
                onKeyDown={(e) => {
                  if (slash.onKeyDown(e)) return;
                  if (taskHint && e.key === 'Escape') setDismissedTask(s.id);
                  if (
                    taskHint && e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey &&
                    !e.altKey && !e.repeat && !e.currentTarget.value
                  ) {
                    e.preventDefault();
                    fillExample(taskHint);
                    return;
                  }
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (!e.repeat) void send();
                  }
                }}
                rows={compact ? 1 : 2}
              />
            </div>
            <div className="composer-toolbar">
              <ComposerAddMenu key={s.id} slash={slash} />
              <SlashModePill composer={slash} />
              <AgentModelSelect running={!!s.activeRunId} visionHint={visual.visionHint} />
              <SendButton
                busy={busy}
                disabled={!!((!prompt.trim() && !imageOnly) || unavailable || w.creatingSession || !input.canSend || input.restoring)}
                hint={s.activeRunId ? '补充指令到当前运行' : imageOnly ? '发送并描述图片' : '发送消息'}
                stop={s.activeRunId && !prompt.trim()
                  ? () => void w.perform(() => post(`/local/runs/${s.activeRunId}/stop`), '正在停止运行')
                  : undefined}
                send={() => void send()}
              />
            </div>
          </ComposerFrame>
          {(!compact || workMode === 'plan') && (
            <div className="composer-caption">
              <span>
                {workMode === 'plan' ? '先制定计划，确认后开始' : 'Enter 发送 · Alt+Enter 或 Shift+Enter 换行'}
              </span>
              {!compact && <ComposerShortcutHint />}
            </div>
          )}
        </div>
      </section>
      {webVisible && !narrow && !webExpanded && <div className="browser-divider"
        role="separator" aria-label="调整网页宽度" aria-orientation="vertical" tabIndex={0}
        onDoubleClick={() => { setPreviewWidth(undefined); try {localStorage.removeItem(PREVIEW_WIDTH_KEY)} catch {} }}
        onPointerDown={event => {event.currentTarget.setPointerCapture(event.pointerId); setResizing(true)}}
        onLostPointerCapture={() => {setResizing(false); if (previewWidth) try {localStorage.setItem(PREVIEW_WIDTH_KEY, String(previewWidth))} catch {}}}
        onPointerMove={event => {
          const rect = workbenchRef.current?.getBoundingClientRect();
          if (rect && resizing) setPreviewWidth(Math.max(340, Math.min(920, rect.width - 388, Math.round(rect.right - event.clientX))));
        }}
        onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
          const width = event.currentTarget.nextElementSibling?.clientWidth ?? 540;
          setPreviewWidth(Math.max(340, Math.min(920, width + (event.key === 'ArrowLeft' ? 24 : -24))));
        }} />}
      <BrowserLinks.Provider value={embedded ? {browse, close: path => {
        artifactTabs.update(value => closeArtifact(value,path));
        if (artifactTabs.value.tabs.length === 1 && !pages.tabs.length) setPreview(false);
      }} : null}>
      <aside style={webVisible && !webExpanded && !narrow && previewWidth ? {width: previewWidth} : undefined}
       className={`preview-panel${webVisible ? ' browser-panel' : ''}${startOpen ? ' start-panel' : showingCanvas ? ' canvas-panel' : ''}${!startOpen && artifactTabs.value.tabs.length ? ' media-workspace-panel' : ''}`} hidden={!preview}>
        {startOpen ? (
          <>
            <header className="preview-tabs workspace-start-header">
              <div className="workspace-start-tab">
                <Plus size={16} />
                <span>新标签页</span>
                <button aria-label="关闭新标签页" data-tooltip="返回工作区" onClick={() => setStartKey('')}><X size={13} /></button>
              </div>
              {browserOptions.trigger}
              <button aria-label={expandedStart ? '恢复分栏' : '展开新标签页'}
                data-tooltip={expandedStart ? '恢复分栏' : '展开新标签页'} onClick={() => setExpandedStart(!expandedStart)}>
                {expandedStart ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </button>
              <button aria-label="关闭预览面板" data-tooltip="收起面板" onClick={() => setPreview(false)}><PanelRight size={15} /></button>
            </header>
            {browserOptions.actions}
            <WorkspaceStart
              key={artifactTabs.key}
              session={s}
              sessionFiles={filePaths.sessionFiles}
              project={unavailable ? undefined : project}
              state={artifactTabs.value}
              directory={directory}
              files={browsingFiles ? files : []}
              sections={groups.flatMap((group) => group.items)}
              select={setTab}
              openUrl={embedded ? openUrl : undefined}
              systemBrowser={choice.mode === 'system'}
              openFile={(path, sessionVersion) => sessionVersion !== undefined
                ? showFilePreview(path, { sessionVersion }) : openFile(path, false, null)}
              openFolder={(path) => {
                if (project) setLocation({ fileScope, path });
                setTab('files');
              }}
              openTab={(path) => {
                if (isWebDocument(path)) return openFile(path, false, artifactTabs.value.tabs.find(t => t.path === path)?.resultRunId);
                pages.select('');
                setPreview(true, (previous) => ({ ...previous, active: path, section: 'preview' }));
              }}
            />
          </>
        ) : (
        <header className="preview-tabs">
          <ArtifactTabStrip pages={pages} onSelect={() => pages.select('')}
            onLastClose={() => setPreview(false)} state={artifactTabs.value} update={artifactTabs.update} visible={preview} />
          {!artifactTabs.value.tabs.length && !pages.tabs.length && (
            <button className={tab === 'preview' ? 'active' : ''} aria-pressed={tab === 'preview'}
              onClick={() => setTab('preview')}>预览</button>
          )}
          <button className={tab === 'files' || tab === 'session-files' ? 'active' : ''}
            aria-pressed={tab === 'files' || tab === 'session-files'} data-tooltip="项目文件、会话文件"
            onClick={() => setTab('files')}>
            文件
            {browsingFiles && files.length > 0 && <small>{files.length}</small>}
          </button>
          {groups.map((group) => (
            <button
              key={group.label}
              className={activeGroup === group ? 'active' : ''}
              aria-pressed={activeGroup === group}
              data-tooltip={group.items.map((item) => item.label).join('、')}
              onClick={() => setTab(activeGroup === group ? tab : group.items[0].id)}
            >
              {group.label}
            </button>
          ))}
          {compact && (
            <button className="icon-button workspace-new-tab" aria-label="新标签页" data-tooltip="新标签页" onClick={showStart}>
              <Plus size={16} />
            </button>
          )}
          {browserOptions.trigger}
          {webVisible && !narrow && <button className="icon-button canvas-panel-expand"
            aria-label={webExpanded ? '恢复分栏' : '展开网页'} data-tooltip={webExpanded ? '恢复分栏' : '展开网页'}
            onClick={() => expandWeb(webExpanded ? '' : artifactTabs.key)}>
            {webExpanded ? <Minimize2 size={15}/> : <Maximize2 size={15}/>}
          </button>}
          {showingCanvas && !webVisible && (
            <button className="icon-button canvas-panel-expand"
              aria-label={canvasExpanded ? '恢复分栏' : '展开画布'}
              data-tooltip={canvasExpanded ? '恢复分栏' : '展开画布'}
              onClick={() => setExpandedCanvas(canvasExpanded ? '' : canvasViewKey)}>
              {canvasExpanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </button>
          )}
          <button
            className="icon-button close-preview"
            aria-label="关闭预览面板"
            data-tooltip="收起面板"
            onClick={() => setPreview(false)}
          >
            <PanelRight size={15} />
          </button>
        </header>
        )}
        {!startOpen && browserOptions.actions}
        {!pages.selected && !startOpen && (tab === 'files' || tab === 'session-files') && (
          <div className="workspace-sections" role="group" aria-label="文件位置">
            <button aria-pressed={tab === 'files'} onClick={() => setTab('files')}>项目文件</button>
            <button aria-pressed={tab === 'session-files'} onClick={() => setTab('session-files')}>会话文件</button>
          </div>
        )}
        {!pages.selected && !startOpen && activeGroup && activeGroup.items.length > 1 && (
          <div className="workspace-sections" role="group" aria-label={activeGroup.label}>
            {activeGroup.items.map((item) => (
              <button key={item.id} aria-pressed={item.id === tab} onClick={() => setTab(item.id)}>
                {item.label}
              </button>
            ))}
          </div>
        )}
        {artifactTabs.notice && (
          <div className="layout-sync-notice" role="status">
            <span>{artifactTabs.notice}</span>
            <button className="text-button" onClick={() => void artifactTabs.resync()}>
              保存当前窗口布局
            </button>
          </div>
        )}
        {pages.tabs.map(page => <BrowserPage key={page.token}
          profile={page.profile} manage={() => profiles.manage(page.profile, profile => pages.openUrl(page.url!,profile))}
          url={page.url} entry={page.target?.entry} agent={page.target ? page.token : undefined}
          active={preview && !startOpen && pages.selected === page.token}
          onClose={() => pages.close(page.token)}
          onBrowse={(link, outside) => browse(link, outside, page.target?.entry, page.target?.entry ? null : undefined)} />)}
        <div
          hidden={startOpen || !!pages.selected}
          className={`preview-scroll ${tab === 'preview' && artifactTabs.value.tabs.length ? 'artifact-host' : ''}${tab === 'canvas' ? ' canvas-host' : ''}`}
        >
          {!unavailable && project && ((preview && tab === 'canvas') || visitedCanvas === artifactTabs.key) && (
            <CanvasBoundary key={artifactTabs.key} active={preview && tab === 'canvas'}>
              <MediaCanvas
                contentCreation={contentActive}
                state={artifactTabs.value.canvas}
                projectId={project.id}
                sessionId={s.id}
                active={!pages.selected && !startOpen && preview && tab === 'canvas'}
                disabled={artifactTabs.restoring}
                change={updateCanvas}
                openOriginal={openMediaPreview}
                reference={referenceCanvasItems}
              />
            </CanvasBoundary>
          )}
          {!unavailable && project && artifactTabs.value.tabs.length > 0 && (
            <div className="artifact-keepalive" hidden={tab !== 'preview'}>
              <ArtifactTabs
                key={artifactTabs.key}
                sessionFiles={filePaths.sessionFiles}
                openSessionFile={openSessionFile}
                projectId={project.id}
                sessionId={s.id}
                state={artifactTabs.value}
                update={artifactTabs.update}
                perform={w.perform}
                visible={!pages.selected && !startOpen && preview && tab === 'preview'}
                openCanvas={(path) => openInCanvas(projectMedia(path))}
                openMediaCanvas={openInCanvas}
                cover={conceptImage ? { path: '关卡设计.md', content: conceptImage } : undefined}
                openOriginal={openMediaPreview}
                reference={referenceCanvasItems}
              />
            </div>
          )}
          {tab === 'collaboration' && project ? (
            <SubagentsPanel
              key={`collaboration-${s.id}`}
              projectId={project.id}
              sessionId={s.id}
              activeRunId={s.activeRunId}
              messageCount={s.messages.length}
              revealEmpty
            />
          ) : tab === 'reference' && project ? (
            <ReferencePanel
              key={s.id}
              allowPlaytestScoring={gameTeamActive}
              projectId={project.id}
              sessionId={s.id}
              attachedIds={input.attachments.flatMap((item) =>
                item.referenceId && item.status !== 'uploading' ? [item.referenceId] : [],
              )}
              onAttach={(id) => input.attachReference(id)}
            />
          ) : tab === 'trace' ? (
            <TracePanel key={s.id} sessionId={s.id} active={!!s.activeRunId} />
          ) : tab === 'media' ? (
            <MediaJobs key={s.id} sessionId={s.id} active={!!s.activeRunId}
              openCanvas={unavailable || !project ? undefined : (asset) => openInCanvas(assetCanvasInput(asset))} />
          ) : tab === 'canvas' ? (
            unavailable || !project ? (
              <div className="preview-empty">
                <Aperture size={28} />
                <h3>画布暂不可用</h3>
                <p>请恢复项目授权</p>
              </div>
            ) : null
          ) : tab === 'preview' ? (
            unavailable ? (
              <div className="preview-empty">
                <Folder size={28} />
                <h3>项目预览暂不可用</h3>
                <p>请恢复项目授权</p>
              </div>
            ) : artifactTabs.value.tabs.length && project ? null : isSample ? (
              <ConceptPreview image={conceptImage} />
            ) : (
              <div className="preview-empty">
                <FileText size={32} />
                <h3>在「文件」中选择预览内容</h3>
              </div>
            )
          ) : tab === 'session-files' ? (
            <SessionWorkspace
              key={artifactTabs.key}
              sessionId={s.id}
              active={preview && !startOpen && !pages.selected}
              target={workspaceTarget?.key === artifactTabs.key ? workspaceTarget.file : undefined}
              readOnly={!!s.archivedAt || !!w.sessionError}
              canExport={project?.access === 'write' && project.status !== 'archived' && !w.sessionError}
              revision={s.revision}
              draftSeq={liveDraft?.seq}
              running={!!s.activeRunId}
            />
          ) : tab === 'files' ? (
            <div className="file-browser">
              <div className="file-browser-heading">
                <Folder size={16} />
                <button
                  onClick={() => project && setLocation({ fileScope, path: '.' })}
                >
                  {project?.name}
                </button>
              </div>
              <div className="project-file-path">
                <span>{directory === '.' ? (s.worktree?.branch || '项目根目录') : directory}</span>
                <button
                  className="text-button"
                  disabled={directory === '.'}
                  onClick={() =>
                    project &&
                    setLocation({
                      fileScope,
                      path: directory.includes('/')
                        ? directory.slice(0, directory.lastIndexOf('/'))
                        : '.',
                    })
                  }
                >
                  返回上级目录
                </button>
              </div>
              {fileError && (
                <p className="inline-error" role="alert">
                  {fileError}
                </p>
              )}
              {files.map((f) => (
                <button
                  key={f.name}
                  disabled={artifactTabs.restoring}
                  onClick={() => {
                    const path = directory === '.' ? f.name : `${directory}/${f.name}`;
                    if (f.type === 'directory' && project)
                      setLocation({ fileScope, path });
                    else openFile(path, false, null);
                  }}
                >
                  {fileIcon(f.name, f.type)}
                  <span>{f.name}</span>
                  {f.type === 'file' && <ArrowUpRight size={14} />}
                </button>
              ))}
              <p className="form-hint">可浏览已授权项目的子目录。符号链接与敏感文件不显示。</p>
            </div>
          ) : (
            <div className="activity-panel">
              {runEvents.length ? (
                <>
                  {runEvents
                    .filter((e) => e.type !== 'text.delta')
                    .map((e) => (
                      <div className="activity-row" key={e.id}>
                        <i />
                        <div>
                          <strong>
                            {e.type === 'instruction.queued' ? '已收到补充指令'
                              : e.type === 'instruction.applied' ? '补充指令已加入上下文'
                              : e.type === 'run.started'
                              ? '运行开始'
                              : e.type === 'run.finished'
                                ? `运行结束 · ${String(e.data.status)}`
                                : e.type === 'context.loaded'
                                  ? '项目上下文已载入'
                                  : e.type === 'progress.message'
                                    ? '更新执行进度'
                                    : e.type === 'model.usage'
                                      ? `模型缓存：${promptCacheLabel(e.data)}`
                                      : e.type === 'text.started'
                                        ? '整理本轮回复'
                                        : `${labels[String(e.data.name)] || e.type} · ${e.type === 'tool.finished' ? '已返回' : '开始'}`}
                          </strong>
                          <small>{formatTime(e.at)}</small>
                        </div>
                      </div>
                    ))}
                </>
              ) : (
                <p className="muted">暂无运行记录</p>
              )}
            </div>
          )}
        </div>
      </aside>
      </BrowserLinks.Provider>
      {visual.dialog}
      {permissionIssue && (
        <PermissionDialog issue={permissionIssue} close={() => setPermissionIssue(undefined)} />
      )}
      {fork && <ForkSessionDialog session={s} messageId={fork.messageId} onClose={closeFork} />}
      {manage && <ManageSessionDialog session={s} onClose={closeManage} />}
      {showProjectSettings && parentProject && (
        <ProjectSettings project={parentProject} onClose={closeProjectSettings} />
      )}
    </div>
  );
}
function ConceptPreview({ image }: { image: ReactNode }) {
  return (
    <article className="preview-document">
      <div className="preview-doc-heading">
        <span className="doc-overline">关卡设计 / 01</span>
        <h1>森林入口</h1>
        <p>星露秘境 · 从微光开始的旅程</p>
      </div>
      {image}
      <section className="concept-description">
        <h2>一次不被打断的探索</h2>
        <p>
          从一条林间小径开始，在微光与植物的陪伴下，
          <br className="large-only" />
          玩家将在探索中自然学会移动、收集与交互。
        </p>
        <div className="level-specs">
          <div>
            <span>体验时长</span>
            <strong>5–8 分钟</strong>
          </div>
          <div>
            <span>核心玩法</span>
            <strong>探索 · 收集</strong>
          </div>
          <div>
            <span>情绪曲线</span>
            <strong>好奇 → 发现</strong>
          </div>
        </div>
      </section>
      <section className="level-flow">
        <h2>关卡节奏</h2>
        {[
          ['初入森林', '沿着林间小径前进，跟随萤火熟悉移动，感受森林的气息。'],
          ['岔路与星露', '发现被植物环绕的发光点，收集第一枚星露，获得及时反馈。'],
          ['遇见守林人', '在大树下开启第一次对话，为接下来的探索留下一个目标。'],
        ].map(([a, b], i) => (
          <div key={a}>
            <span>{i + 1}</span>
            <div>
              <h3>{a}</h3>
              <p>{b}</p>
            </div>
          </div>
        ))}
      </section>
      <div className="document-footer">
        <Sparkles size={13} />
        内置设计示例 · 尚未在引擎中验证
      </div>
    </article>
  );
}
