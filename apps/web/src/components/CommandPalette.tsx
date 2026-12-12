import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Search,
  House,
  History,
  Folder,
  Gamepad2,
  Puzzle,
  Lightbulb,
  Cloud,
  Clock3,
  Settings,
  Plus,
  MessageSquare,
  PanelLeft,
  PanelRight,
  ShieldCheck,
  Terminal,
  Pin,
} from 'lucide-react';
import { useWorkspace, type Page } from '../context';
import { formatTime } from './UI';
import './command-palette.css';

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  keywords: string;
  icon: ReactNode;
  run: () => void;
}

export function CommandPalette({
  open,
  onClose,
  onToggleSidebar,
  onTogglePreview,
}: {
  open: boolean;
  onClose: () => void;
  onToggleSidebar: () => void;
  onTogglePreview?: () => void;
}) {
  const w = useWorkspace();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      const previous = document.activeElement;
      setQuery('');
      setSelected(0);
      inputRef.current?.focus();
      return () => {
        if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
      };
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    if (!open) return [];
    const result: PaletteItem[] = [
      {
        id: 'action:new-session',
        group: '快捷操作',
        label: '新建会话',
        hint: '当前项目',
        keywords: 'new session chat 新建会话 对话',
        icon: <Plus size={15} />,
        run: () => void w.newSession(),
      },
      {
        id: 'action:toggle-sidebar',
        group: '快捷操作',
        label: '切换侧边栏',
        hint: navigator.platform.startsWith('Mac') ? '⌘B' : 'Ctrl+B',
        keywords: 'sidebar toggle 侧边栏 折叠 展开',
        icon: <PanelLeft size={15} />,
        run: onToggleSidebar,
      },
    ];
    if (onTogglePreview) {
      result.push({
        id: 'action:toggle-preview',
        group: '快捷操作',
        label: '切换预览',
        hint: '工作台分栏',
        keywords: 'preview panel split 预览 分栏 文件',
        icon: <PanelRight size={15} />,
        run: onTogglePreview,
      });
    }
    result.push({
      id: 'action:focus-composer',
      group: '快捷操作',
      label: '聚焦消息输入框',
      hint: '工作台',
      keywords: 'focus composer input 输入 消息',
      icon: <Terminal size={15} />,
      run: () => {
        w.setPage('workspace');
        requestAnimationFrame(() =>
          document
            .querySelector<HTMLTextAreaElement>('textarea[aria-label="发送消息"]')
            ?.focus({ preventScroll: true }),
        );
      },
    });

    const pages: { id: Page; label: string; hint: string; icon: ReactNode; keywords: string }[] = [
      { id: 'workspace', label: '工作台', hint: '对话与预览', icon: <House size={15} />, keywords: 'workspace home 工作台' },
      { id: 'sessions', label: '历史会话', hint: '检索与分叉', icon: <History size={15} />, keywords: 'sessions history 历史会话' },
      { id: 'projects', label: '项目管理', hint: '目录与授权', icon: <Folder size={15} />, keywords: 'projects 目录 项目' },
      { id: 'engines', label: '运行与验证', hint: '试玩与引擎', icon: <Gamepad2 size={15} />, keywords: 'engines playtest 运行 验证 试玩' },
      { id: 'plugins', label: '插件与 MCP', hint: '扩展能力', icon: <Puzzle size={15} />, keywords: 'plugins mcp 插件' },
      { id: 'skills', label: '技能库', hint: '工作流指引', icon: <Lightbulb size={15} />, keywords: 'skills 技能' },
      { id: 'assets', label: '资源', hint: '文档与素材', icon: <Cloud size={15} />, keywords: 'assets 资料空间' },
      { id: 'schedules', label: '定时任务', hint: '自动调度', icon: <Clock3 size={15} />, keywords: 'schedules 定时任务' },
      { id: 'settings', label: '设置', hint: '账号与环境', icon: <Settings size={15} />, keywords: 'settings 设置' },
    ];
    if (w.cloud.user.role === 'admin') {
      pages.push({
        id: 'admin',
        label: '管理后台',
        hint: '系统配置',
        icon: <ShieldCheck size={15} />,
        keywords: 'admin 管理后台',
      });
    }
    for (const p of pages) {
      result.push({
        id: `page:${p.id}`,
        group: '导航页面',
        label: p.label,
        hint: p.hint,
        keywords: p.keywords,
        icon: p.icon,
        run: () => w.setPage(p.id),
      });
    }

    const projectsById = new Map(w.local.projects.map((p) => [p.id, p]));
    const activeSessions = w.local.sessions
      .filter((s) => !s.archivedAt)
      .toSorted(
        (a, b) =>
          Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt.localeCompare(a.updatedAt),
      );
    for (const s of activeSessions) {
      const project = projectsById.get(s.projectId);
      result.push({
        id: `session:${s.id}`,
        group: '切换会话',
        label: s.title,
        hint: `${project?.name || '项目'} · ${formatTime(s.updatedAt)}`,
        keywords: `${s.title} ${project?.name || ''} session 会话`,
        icon: s.pinned ? <Pin size={14} /> : <MessageSquare size={14} />,
        run: () => w.openSession(s.id),
      });
    }

    for (const p of w.local.projects.filter((item) => item.status !== 'archived' && item.access !== 'revoked')) {
      result.push({
        id: `project:${p.id}`,
        group: '新建项目会话',
        label: `在「${p.name}」新建会话`,
        hint: p.engine,
        keywords: `${p.name} ${p.engine} project 新建`,
        icon: <Folder size={14} />,
        run: () => void w.newSession(p.id),
      });
    }
    return result;
  }, [open, w, onToggleSidebar, onTogglePreview]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) {
      const recent = items.filter((item) => item.id.startsWith('session:')).slice(0, 5);
      return [...recent, ...items.filter((item) => item.id.startsWith('action:') || item.id.startsWith('page:'))];
    }
    return items.filter(
      (item) =>
        item.label.toLowerCase().includes(needle) ||
        item.keywords.toLowerCase().includes(needle) ||
        (item.hint || '').toLowerCase().includes(needle),
    );
  }, [items, query]);

  const safeIndex = Math.min(selected, Math.max(0, filtered.length - 1));

  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [safeIndex, query, open]);

  if (!open) return null;

  const grouped: { group: string; items: { item: PaletteItem; index: number }[] }[] = [];
  filtered.forEach((item, index) => {
    let bucket = grouped.find((g) => g.group === item.group);
    if (!bucket) {
      bucket = { group: item.group, items: [] };
      grouped.push(bucket);
    }
    bucket.items.push({ item, index });
  });

  const execute = (item: PaletteItem) => {
    onClose();
    item.run();
  };

  return (
    <div
      className="command-palette-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="快速命令面板"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Tab') {
            e.preventDefault();
            inputRef.current?.focus();
            return;
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
          } else if (e.key === 'ArrowDown' && filtered.length) {
            e.preventDefault();
            setSelected((i) => (i + 1) % filtered.length);
          } else if (e.key === 'ArrowUp' && filtered.length) {
            e.preventDefault();
            setSelected((i) => (i - 1 + filtered.length) % filtered.length);
          } else if (e.key === 'Enter' && filtered[safeIndex]) {
            e.preventDefault();
            execute(filtered[safeIndex]);
          }
        }}
      >
        <div className="command-palette-input">
          <Search size={16} />
          <input
            ref={inputRef}
            aria-label="搜索命令、会话或页面"
            placeholder="搜索会话、项目或命令…"
            role="combobox"
            aria-expanded="true"
            aria-controls="command-results"
            aria-activedescendant={filtered.length ? `command-option-${safeIndex}` : undefined}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelected(0);
            }}
          />
          <kbd>ESC</kbd>
        </div>
        <div id="command-results" className="command-palette-list" ref={listRef} role="listbox" aria-label="命令结果">
          {filtered.length === 0 ? (
            <div className="command-palette-empty">没有匹配「{query}」的结果</div>
          ) : (
            grouped.map((g) => (
              <div className="command-palette-group" key={g.group}>
                <div className="command-palette-group-title">{g.group}</div>
                {g.items.map(({ item, index }) => (
                  <button
                    key={item.id}
                    id={`command-option-${index}`}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={index === safeIndex}
                    data-active={index === safeIndex}
                    className={`command-palette-item ${index === safeIndex ? 'active' : ''}`}
                    onMouseMove={() => setSelected(index)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => execute(item)}
                  >
                    <span className="command-palette-icon">{item.icon}</span>
                    <span className="command-palette-label">{item.label}</span>
                    {item.hint && <span className="command-palette-hint">{item.hint}</span>}
                  </button>
                ))}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
