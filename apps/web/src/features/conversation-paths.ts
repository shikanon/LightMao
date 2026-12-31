import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { remarkTables } from '../components/MarkdownContent';
import { messageFiles, type FileContext, type SessionVersion } from './message-files';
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
  const sessionFiles = new Map<string, SessionVersion>();
  const remember = (original: string, path: string) => {
    // An empty mapping records ambiguity, including explicit project links.
    aliases.set(original, aliases.has(original) && aliases.get(original) !== path ? '' : path);
  };
  const prior = new Map<string, string>();
  for (const { id, text, files } of replies) {
    const context = { root, files, previous: /上一版|上次|之前|此前/.test(text) ? new Map(prior) : undefined };
    contexts.set(id, context);
    const { links, legacyLinks, sessionFiles: documents } = messageFiles(parser.parse(text), context);
    for (const [path, version] of documents) sessionFiles.set(path, version);
    const paths = new Set<string>();
    for (const [original, targets] of links) {
      for (const path of targets) {
        const name = path.split('/').at(-1)!;
        prior.set(name, path);
        if (projectMedia(path)) paths.add(path);
        remember(original, path);
      }
    }
    for (const [old, targets] of legacyLinks)
      for (const path of targets) remember(old, path);
    if (paths.size) media.set(id, [...paths]);
  }
  for (const [name, path] of aliases)
    if (!path || name === path || sessionFiles.has(name)) aliases.delete(name);
  return { contexts, media, aliases, sessionFiles };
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
  const dirs = new Map<string, Promise<Entry[] | undefined>>();
  function entries(dir: string) {
    if (!dirs.has(dir)) dirs.set(dir, list(dir).catch(() => undefined));
    return dirs.get(dir)!;
  }
  async function missing(original: string) {
    let dir = '.';
    for (const part of original.split('/')) {
      const files = await entries(dir);
      // Inaccessible and truncated listings cannot establish absence.
      if (!files || files.length >= 150) return false;
      const entry = files.find(e => e.name.toLowerCase() === part.toLowerCase());
      if (!entry) return true;
      if (entry.type !== 'directory') return false;
      dir = dir === '.' ? entry.name : dir + '/' + entry.name;
    }
    return false;
  }
  await Promise.all(candidates.map(async ([name, path]) => {
    if (!await missing(name)) return;
    const slash = path.lastIndexOf('/');
    const files = await entries(slash < 0 ? '.' : path.slice(0, slash));
    if (files?.some(e => e.type === 'file' && e.name === path.slice(slash + 1))) verified.set(name, path);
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
