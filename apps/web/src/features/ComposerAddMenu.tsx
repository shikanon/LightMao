import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type MouseEvent,
  type KeyboardEvent,
} from 'react';
import { CatalogIcon, catalogSummary } from './CatalogIcon';
import { Blocks, Check, ChevronLeft, ChevronRight, CircleDot, FileText, Lightbulb, Paperclip, Plus, Search, SquarePen, Target } from 'lucide-react';
import { SkillRecorder } from './SkillRecorder';
import { useWorkspace } from '../context';
import { composerWorkbenches, readRecentCommands, type AddCategory, type ComposerCommand } from './slash-composer';
import { useComposerMenuSpace } from './useComposerMenuSpace';
import { workbenchLabels } from './workbench-labels';
import { desktopShortcutLabels } from './useDesktopShortcuts';
import type { useSlashComposer } from './useSlashComposer';
import './composer-add-menu.css';

const icons = {
  upload: Paperclip,
  goal: Target,
  plan: Lightbulb,
  asset: FileText,
};

export function ComposerAddMenu({ slash }: { slash: ReturnType<typeof useSlashComposer> }) {
  const w = useWorkspace();
  const project = w.local.projects.find((p) => p.id === w.session?.projectId &&
    p.status !== 'archived' && p.access !== 'revoked');
  const [view, setView] = useState<'closed' | 'add' | 'teams'>('closed');
  const open = view !== 'closed';
  const [recording, setRecording] = useState(false);
  const teamTrigger = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const [overflow, setOverflow] = useState(false);
  const [query, setQuery] = useState('');
  const [selection, setCategory] = useState<AddCategory>('all');
  const [recent, setRecent] = useState<string[]>([]);
  const categories: { value: AddCategory; label: string }[] = [{ value: 'all', label: '全部' }];
  if (slash.hasSkills) categories.push({ value: 'skill', label: '技能' });
  if (slash.hasAssets) categories.push({ value: 'asset', label: '资料' });
  const category = categories.some(({ value }) => selection === value) ? selection : 'all';
  const hasSearch = overflow && categories.length > 1;
  const filtered = hasSearch && (category !== 'all' || !!query.trim());
  const items = view !== 'add' ? [] : hasSearch ? slash.addItems(query, category, recent) : slash.addItems();
  useComposerMenuSpace(panel, open);
  useLayoutEffect(() => {
    const body = list.current;
    if (!body || hasSearch || (!slash.hasSkills && !slash.hasAssets)) return;
    // Measure the actual unfiltered menu. Keep controls stable while narrowing
    // results, then measure afresh the next time the picker opens.
    const measure = () => {
      if (body.scrollHeight > body.clientHeight + 1) setOverflow(true);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, [view, hasSearch, slash.hasSkills, slash.hasAssets, items.length]);
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [category, query]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !trigger.current?.contains(target)) setView('closed');
    };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss, true);
    };
  }, [open]);

  function back() {
    setView('add');
    requestAnimationFrame(() => teamTrigger.current?.focus());
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composing.current) return;
    const input = search.current;
    if (view === 'teams' && (event.key === 'ArrowLeft' || event.key === 'Escape')) {
      event.preventDefault();
      event.stopPropagation();
      back();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (input && (query || filtered)) {
        setQuery('');
        setCategory('all');
        input.focus();
        return;
      }
      setView('closed');
      slash.focus();
      return;
    }
    if (input && event.target === input) {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (filtered && !event.repeat)
          list.current?.querySelector<HTMLButtonElement>('[role="checkbox"]')?.click();
        return;
      }
      if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    } else if (input && (event.key === '/' || ((event.ctrlKey || event.metaKey) && event.key === 'f'))) {
      event.preventDefault();
      input.focus();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const rows = Array.from(
      (list.current ?? event.currentTarget).querySelectorAll<HTMLElement>('button:enabled'),
    );
    if (!rows.length) return;
    const current = rows.indexOf(document.activeElement as HTMLElement);
    if (current === 0 && event.key === 'ArrowUp' && input) {
      input.focus();
      return;
    }
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? rows.length - 1
          : current < 0
            ? step > 0 ? 0 : rows.length - 1
            : (current + step + rows.length) % rows.length;
    rows[next]?.focus();
  }

  return (
    <>
      <span className="composer-add-trigger">
        <button
          type="button"
          ref={trigger}
          className="icon-button composer-add"
          data-tooltip={open || slash.open ? '' : '添加文件等内容'}
          data-tooltip-key="@"
          aria-label="添加技能或资料"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() => {
            slash.close();
            if (open) {
              setView('closed');
              slash.focus();
              return;
            }
            setQuery('');
            setCategory('all');
            setOverflow(false);
            composing.current = false;
            // Keep positions fixed during multi-select, even as the history changes.
            setRecent(readRecentCommands(slash.recentKey));
            setView('add');
          }}
        >
          <Plus size={19} />
        </button>
      </span>
      {recording && (
        <SkillRecorder
          key={w.cloud.user.id}
          onClose={() => setRecording(false)}
          onSaved={() => { setRecording(false); slash.focus(); }}
        />
      )}
      {open && (
        <div
          ref={panel}
          id={id}
          className="composer-add-menu"
          role="dialog"
          aria-label={view === 'teams' ? '用工作台新建会话' : '添加'}
          onKeyDown={navigate}
        >
          {view === 'teams' && project ? (
            <div role="group" aria-label="工作台">
              <button type="button" autoFocus onClick={back} aria-label="返回添加菜单">
                <ChevronLeft aria-hidden="true" />
                <span>用工作台新建会话</span>
                <small>{project.name}</small>
              </button>
              {composerWorkbenches(w.skills, project).map((team) => {
                const { icon: Icon, name, purpose } = workbenchLabels[team.id];
                const examples = team.skills.map((skill) => skill.name).join('、');
                return (
                  <button
                    type="button"
                    key={team.id}
                    disabled={w.creatingSession}
                    aria-label={`用${team.name}新建会话`}
                    data-tooltip={examples || team.description}
                    onClick={() => void w.newSession(project.id, team.id)}
                  >
                    <Icon aria-hidden="true" />
                    <span>{name}</span>
                    <small>{purpose}</small>
                    {team.skills.length > 0 && (
                      <span className="composer-team-count">{team.skills.length} 项技能</span>
                    )}
                    <SquarePen aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          ) : (
            <>
              {hasSearch && (
                <div className="composer-add-filters">
                  <label>
                    <Search size={14} aria-hidden="true" />
                    <input
                      ref={search}
                      type="search"
                      aria-label="搜索技能或资料"
                      aria-controls={id + '-results'}
                      placeholder="搜索技能或资料"
                      value={query}
                      onChange={(event) => setQuery(event.currentTarget.value)}
                      onCompositionStart={() => { composing.current = true; }}
                      onCompositionEnd={() => { composing.current = false; }}
                    />
                  </label>
                  <div role="group" aria-label="筛选类型">
                    {categories.map(({ value, label }) => (
                      <button
                        type="button"
                        key={value}
                        aria-pressed={category === value}
                        onClick={() => {
                          setCategory(value);
                          search.current?.focus();
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div
                className="composer-add-results"
                ref={list}
                id={id + '-results'}
                data-filtered={filtered || undefined}
              >
                {filtered && !items.length ? (
                  <div className="composer-add-empty" role="status">
                    没有匹配项
                    <button type="button" onClick={() => {
                      setQuery('');
                      setCategory('all');
                      search.current?.focus();
                    }}>清除筛选</button>
                  </div>
                ) : (
                  <CommandRows
                    slash={slash}
                    items={items}
                    fromSlash={false}
                    autoFocus={!hasSearch}
                    close={() => setView('closed')}
                  >
                    {!filtered && (
                      <button type="button" aria-label="录制技能" onClick={() => {
                        setView('closed');
                        setRecording(true);
                      }}>
                        <CircleDot aria-hidden="true" />
                        <span>录制技能</span>
                        <small>演示一次，保存为可复用的步骤</small>
                      </button>
                    )}
                    {!filtered && project && (
                      <button
                        ref={teamTrigger}
                        type="button"
                        onClick={() => setView('teams')}
                        onKeyDown={(event) => {
                          if (event.key === 'ArrowRight') setView('teams');
                        }}
                      >
                        <Blocks aria-hidden="true" />
                        <span>工作台</span>
                        <small>新建会话</small>
                        <ChevronRight aria-hidden="true" />
                      </button>
                    )}
                  </CommandRows>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}

function CommandRows({
  slash,
  fromSlash,
  items = slash.commands,
  autoFocus,
  children,
  close,
}: {
  slash: ReturnType<typeof useSlashComposer>;
  fromSlash: boolean;
  items?: ComposerCommand[];
  autoFocus?: boolean;
  children?: ReactNode;
  close?: () => void;
}) {
  if (!items.length) return <p className="slash-command-empty">没有匹配的命令</p>;
  const groups = new Map<string, ReactElement[]>();
  items.forEach((item, index) => {
    const { mode, id, group, name, description } = item;
    const command = item.command && slash.prefix + item.command.slice(1);
    const isMode = mode === 'plan' || mode === 'goal';
    if (!fromSlash && isMode && !slash.supported) return;
    const disabled = isMode && !slash.supported;
    const checked = isMode ? slash.mode === mode : item.checked;
    const Icon = mode === 'skill' ? undefined : icons[mode];
    const catalogId = item.slug || id;
    const caption = mode === 'skill' ? catalogSummary(catalogId, description) : description;
    const rows = groups.get(group) ?? [];
    rows.push(
      <button
        type="button"
        key={mode + ':' + id}
        data-tooltip={[name, description].filter(Boolean).join('\n')}
        {...(fromSlash
          ? {
              role: 'option',
              tabIndex: -1,
              id: slash.id + '-' + index,
              'aria-selected': index === slash.activeIndex,
              'aria-disabled': disabled,
              'aria-label': isMode
                ? name + ' ' + (mode === 'goal' ? 'Goal' : 'Plan') + ' ' + command
                : undefined,
              onMouseMove: () => slash.setActive(index),
              onMouseDown: (event: MouseEvent) => event.preventDefault(),
            }
          : mode === 'upload'
            ? {
                autoFocus,
                'aria-label': '添加本机图片、文件、录屏或音频',
              }
            : isMode
              ? { 'aria-pressed': checked }
              : { role: 'checkbox', 'aria-checked': checked })}
        onClick={() => {
          if (mode === 'upload') close?.();
          slash.choose(item, fromSlash);
        }}
      >
        {Icon ? <Icon aria-hidden="true" /> : <CatalogIcon id={catalogId} compact />}
        <span>{name}</span>
        {disabled ? (
          <small>当前版本暂不支持，请先升级</small>
        ) : (
          caption && (fromSlash || mode !== 'upload') && <small>{caption}</small>
        )}
        {fromSlash && command && <kbd>{command}</kbd>}
        {!fromSlash && mode === 'upload' && <kbd>{desktopShortcutLabels().upload}</kbd>}
        {checked && <Check className="add-check" aria-label="已选" />}
      </button>,
    );
    groups.set(group, rows);
  });
  return (
    <>
      {Array.from(groups, ([label, rows], index) => (
        <div role="group" aria-label={label} key={label}>
          <div className="composer-add-heading">{label}</div>
          {rows}
          {index === 0 && children}
        </div>
      ))}
    </>
  );
}

export function SlashCommandMenu({ composer }: { composer: ReturnType<typeof useSlashComposer> }) {
  const panel = useRef<HTMLDivElement>(null);
  useComposerMenuSpace(panel, composer.open);
  useEffect(() => {
    if (!composer.open) return;
    const list = panel.current;
    if (!list) return;
    if (composer.activeIndex === 0) list.scrollTop = 0;
    else list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [composer.open, composer.activeIndex, composer.commands.length]);
  if (!composer.open) return null;
  return (
    <div
      ref={panel}
      className="composer-add-menu slash-command-menu"
      role="listbox"
      id={composer.id}
      aria-label="选择工作方式"
    >
      <CommandRows slash={composer} fromSlash />
    </div>
  );
}
