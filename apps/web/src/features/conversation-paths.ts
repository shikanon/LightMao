import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { remarkTables } from '../components/MarkdownContent';
import { messageFiles, type FileContext } from './message-files';
import type { ArtifactTabState } from './workspace-tabs';
import { canvasItemKey, itemKey, projectMedia } from './media-canvas-state';

const parser = unified().use(remarkParse).use(remarkTables);

export function conversationPaths(
  root: string,
  replies: { id: string; text: string; files?: FileContext['files'] }[],
) {
  const contexts = new Map<string, FileContext>();
  const media = new Map<string, string[]>();
  const aliases = new Map<string, string>();
  const prior = new Map<string, string>();
  for (const { id, text, files } of replies) {
    const context = { root, files, previous: /上一版|上次|之前|此前/.test(text) ? new Map(prior) : undefined };
    contexts.set(id, context);
    const { links } = messageFiles(parser.parse(text), context);
    const paths = new Set<string>();
    for (const [original, targets] of links) {
      for (const path of targets) {
        const name = path.split('/').at(-1)!;
        prior.set(name, path);
        if (projectMedia(path)) paths.add(path);
        // An empty mapping records an ambiguous name, including explicit root links.
        if (!original.includes('/'))
          aliases.set(original, aliases.has(original) && aliases.get(original) !== path ? '' : path);
      }
    }
    if (paths.size) media.set(id, [...paths]);
  }
  for (const [name, path] of aliases) if (!path || name === path) aliases.delete(name);
  return { contexts, media, aliases };
}

type Entry = { name: string; type: string };

// Older clients stored the displayed filename as the project path. Require both
// a missing original and a confirmed destination before migrating saved edits.
export async function verifiedAliases(
  state: ArtifactTabState,
  aliases: Map<string, string>,
  list: (directory: string) => Promise<Entry[]>,
) {
  const saved = new Set(state.tabs.filter(t => !t.media).map(t => t.path));
  for (const { source } of state.canvas.items) if (source.type === 'project') saved.add(source.path);
  for (const key of state.canvas.hidden ?? []) if (key.startsWith('project:')) saved.add(key.slice(8));
  const candidates = [...aliases].filter(([name]) => saved.has(name));
  const verified = new Map<string, string>();
  if (!candidates.length) return verified;
  const root = await list('.');
  // list_project_files truncates after 150 entries.
  if (root.length >= 150) return verified;
  const dirs = new Map<string, Promise<Entry[]>>();
  await Promise.all(candidates.map(async ([name, path]) => {
    if (root.some(e => e.name.toLowerCase() === name.toLowerCase())) return;
    const dir = path.slice(0, path.lastIndexOf('/'));
    if (!dirs.has(dir)) dirs.set(dir, list(dir).catch(() => []));
    const entries = await dirs.get(dir)!;
    if (entries.some(e => e.type === 'file' && dir + '/' + e.name === path)) verified.set(name, path);
  }));
  return verified;
}

export function restorePreviewPaths(state: ArtifactTabState, aliases: Map<string, string>) {
  if (!aliases.size) return state;
  const resolve = (path: string) => aliases.get(path) ?? path;
  const tabs = state.tabs
    .filter(t => !aliases.has(t.path) || !state.tabs.some(other => other.path === resolve(t.path)))
    .map(t => aliases.has(t.path) ? { ...t, path: resolve(t.path) } : t);
  const board = state.canvas;
  let selected = board.selected;
  const items = board.items.map(item => {
    if (item.source.type !== 'project' || !aliases.has(item.source.path)) return item;
    const next = { ...item, source: { ...item.source, path: resolve(item.source.path) } };
    if (board.items.some(other => canvasItemKey(other) === canvasItemKey(next))) return item;
    if (selected === canvasItemKey(item)) selected = canvasItemKey(next);
    return next;
  });
  const hidden = board.hidden?.map(key => key.startsWith('project:')
    ? itemKey({ type: 'project', path: resolve(key.slice(8)) }) : key);
  return { ...state, tabs, active: resolve(state.active), canvas: { ...board, items, selected, hidden } };
}
