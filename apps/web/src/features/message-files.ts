import { linkedProjectFile, linkedProjectPath } from './project-preview-paths';
import type { Plugin } from 'unified';

type Node = { type: string; value?: string; url?: string; children?: Node[] };
export type FileContext = {
  root: string;
  files?: { path: string }[];
  previous?: ReadonlyMap<string, string>;
};
export type FileRange = { first: string; last: string };

// Interpret a directory followed by a list of filenames within this reply only.
// Explicit absolute paths and paths from a run's file receipts stay authoritative.
export function messageFiles(tree: Node, { root, files = [], previous: prior }: FileContext) {
  let base = '';
  const paths = new Set<string>();
  const links = new Map<string, Set<string>>();
  const ranges: FileRange[] = [];
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(root);
  const same = (a: string, b: string) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
  const outputs = files
    .map((f) => f.path)
    .filter((p) => linkedProjectFile(encodeURI(p), root) === p);
  function directory(value: string) {
    const dir = value.trim().replace(/[\\/]+$/, '');
    const path = linkedProjectPath(dir, root);
    return path ? path + '/' : '';
  }

  function visit(parent: Node) {
    let previous = '';
    const nodes = parent.children ?? [];
    const outer = base;
    // A list may give the first output(s) in full, then name siblings relatively.
    // Never infer a shared directory from conflicting absolute paths.
    if (parent.type === 'list' && !base) {
      const dirs = new Set<string>();
      for (const item of nodes) {
        const first = item.children?.[0]?.children?.[0];
        const target = first?.type === 'inlineCode' ? first.value : first?.url;
        if (!target || !/^(?:[a-z]:[\\/]|[\\/]|(?:file|computer):\/\/\/)/i.test(target)) continue;
        const path = linkedProjectFile(target, root);
        if (path) dirs.add(path.slice(0, path.lastIndexOf('/') + 1));
      }
      if (dirs.size === 1) base = [...dirs][0];
    }
    nodes.forEach((node, i) => {
      if (node.type === 'heading' || node.type === 'thematicBreak') base = '';
      if (node.type === 'linkReference' || node.type === 'code') return;
      const inline = node.type === 'inlineCode';
      const target = inline
        ? node.value
        : node.type === 'link' || node.type === 'image'
          ? node.url
          : undefined;
      const before = nodes[i - 1]?.value ?? '';
      if (!target) {
        if (node.type === 'text') {
          const match = node.value?.match(
            /(?:成品位置|输出目录|保存目录|文件夹|目录|保存位置)\s*[：:]\s*(.+?)\s*$/,
          );
          if (match) base = directory(match[1]);
        }
        visit(node);
        return;
      }
      const local = linkedProjectFile(target, root);
      if (!local) {
        if (
          inline &&
          (/[\\/]$/.test(target) || /(?:位置|目录|文件夹|路径)\s*[：:]\s*$/.test(before))
        )
          base = directory(target);
        return;
      }
      const range = previous && /^\s*(?:\.{2,}|…+|至|到|~|～)\s*$/.test(before);
      let path = local;
      if (!/^(?:[a-z][\w+.-]*:|[\\/]|\.\/)/i.test(target.trim())) {
        const prefix =
          range && !local.includes('/') ? previous.slice(0, previous.lastIndexOf('/') + 1) : base;
        const scoped =
          prefix && !same(local.slice(0, prefix.length), prefix) ? prefix + local : local;
        const matches = outputs.filter(
          (p) => same(p, local) || same(p.slice(-local.length - 1), '/' + local),
        );
        const referenced = /(?:上一版|上次|之前|此前)(?:的)?\s*$/.test(before) ? prior?.get(local) : undefined;
        path =
          matches.find((p) => same(p, scoped)) ??
          matches.find((p) => same(p, local)) ??
          referenced ??
          (matches.length === 1 && !base ? matches[0] : scoped);
      }
      if (/[\uD800-\uDFFF]/u.test(path)) return;
      const url = encodeURI(path);
      if (linkedProjectFile(url, root) !== path) return;
      if (range && previous !== path) ranges.push({ first: previous, last: path });
      previous = path;
      paths.add(path);
      const targets = links.get(local) ?? new Set<string>();
      targets.add(path);
      links.set(local, targets);
      if (inline) nodes[i] = { type: 'link', url, children: [node] };
      else node.url = url;
    });
    if (parent.type === 'list') base = outer;
  }
  visit(tree);
  for (const path of outputs) paths.add(path);
  return { paths, ranges, links };
}

export const remarkProjectFiles: Plugin<[FileContext]> = (context) => (tree) => {
  messageFiles(tree, context);
};
