import { linkedProjectFile, linkedProjectPath } from './project-preview-paths';
import { webTarget } from './browser-routing';
import type { Plugin } from 'unified';

type Node = {
  type: string; value?: string; url?: string; children?: Node[];
  data?: { hProperties?: Record<string, unknown> };
};
export type SessionVersion = number | 'current';
const generatedDocument = /^(?:报告|回答|补充|未写完|阶段记录)\/(?:[\da-f-]{36}\/)?[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.md$/i;

function sessionVersion(after: string): SessionVersion {
  const match = after.match(/^\s*[（(]?\s*(?:v\s*(\d+)\b|第\s*(\d+)\s*版)/i);
  const version = Number(match?.[1] ?? match?.[2]);
  return Number.isSafeInteger(version) && version > 0 ? version : 'current';
}
export type FileContext = {
  root: string;
  files?: { path: string }[];
  sessionPaths?: string[];
  previous?: ReadonlyMap<string, string>;
};
export type FileRange = { first: string; last: string };

// Personal summaries often contain bare links, including an inline HTTP
// method and URL. Preserve existing Markdown links, fences and image alt text.
export const remarkMessageLinks: Plugin<[FileContext?]> = (context) => (tree) => {
  const names = new Set(context?.files?.flatMap(({ path }) => [path, path.split('/').at(-1)!]));
  function split(node: Node): Node[] {
    if (['link', 'linkReference', 'image', 'imageReference', 'code'].includes(node.type)) return [node];
    if (node.children) node.children = node.children.flatMap(split);
    if (!node.value || (node.type !== 'text' && node.type !== 'inlineCode')) return [node];
    const text = node.value;
    const parts: Node[] = [];
    let start = 0;
    const tokens = /https?:\/\/[^\s<>"'“”‘’。，、；！？「」【】（）]+|[^\s<>"'“”‘’。，、；！？「」【】（）：,;()]+/gi;
    for (const match of text.matchAll(tokens)) {
      const token = match[0].replace(/[.,;!?]+$/, '').replace(/[)\]]+$/, end =>
        end.length === 1 && match[0].includes(end === ')' ? '(' : '[') ? end : '');
      if (!token || token.includes('••••')) continue;
      const url = webTarget(token);
      const file = context && node.type === 'text' &&
        (names.has(token) || context.sessionPaths?.includes(token.normalize('NFC')) || generatedDocument.test(token) ||
          /会话(?:内)?文件[：:\s]*$/.test(text.slice(0, match.index))) &&
        linkedProjectFile(token, context.root);
      if (!url && !file) continue;
      if (match.index > start) parts.push({ type: node.type, value: text.slice(start, match.index) });
      parts.push({ type: 'link', url: url ?? token, children: [{ type: 'text', value: token }] });
      start = match.index + token.length;
    }
    if (!parts.length) return [node];
    if (start < text.length) parts.push({ type: node.type, value: text.slice(start) });
    return parts;
  }
  split(tree);
};

// Interpret a directory followed by a list of filenames within this reply only.
// Explicit absolute paths and paths from a run's file receipts stay authoritative.
export function messageFiles(tree: Node, { root, files = [], sessionPaths, previous: prior }: FileContext) {
  let base = '', section = '', legacyDirectory = '';
  const paths = new Set<string>();
  const links = new Map<string, Set<string>>();
  const legacyLinks = new Map<string, Set<string>>();
  const sessionFiles = new Map<string, SessionVersion>();
  const ranges: FileRange[] = [];
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(root);
  const same = (a: string, b: string) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
  const outputs = files
    .map((f) => linkedProjectFile(encodeURI(f.path), root))
    .filter((p): p is string => !!p);
  function directory(value: string, relativeSection = false) {
    const dir = value.trim().replace(/[\\/]+$/, '');
    const path = linkedProjectPath(dir, root);
    const prefix = path ? path + '/' : '';
    if (relativeSection && base && prefix && !/^(?:[a-z][\w+.-]*:|[\\/]|\.\/)/i.test(dir) &&
        !same(prefix.slice(0, base.length), base)) {
      // A subfolder labels the following file list, not later sibling lists.
      section = prefix;
      // Old desktop tabs used that subfolder as the root for the rest of the reply.
      legacyDirectory = prefix;
    } else {
      base = prefix;
      section = legacyDirectory = '';
    }
  }

  function visit(parent: Node) {
    let previous = '';
    const nodes = parent.children ?? [];
    const outer = base;
    const outerSection = section;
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
      if (node.type === 'heading' || node.type === 'thematicBreak') base = section = legacyDirectory = '';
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
          if (match) directory(match[1]);
        }
        visit(node);
        if (node.type === 'list' && parent.type === 'root') section = '';
        return;
      }
      const local = linkedProjectFile(target, root);
      if (!local) {
        // A Markdown link to a glob must not become a browser navigation either.
        if (node.type === 'link' && /(?:\*|%2a)/i.test(target) &&
            linkedProjectFile(target.replace(/\*|%2a/gi, 'x'), root))
          nodes[i] = { type: 'text', value: node.children?.map(child => child.value).join('') || target };
        if (
          inline &&
          (/[\\/]$/.test(target) || /(?:位置|目录|文件夹|路径)\s*[：:]\s*$/.test(before))
        )
          directory(target, /[\\/]$/.test(target) && !/(?:位置|目录|文件夹|路径)\s*[：:]\s*$/.test(before));
        return;
      }
      const range = previous && /^\s*(?:\.{2,}|…+|至|到|~|～)\s*$/.test(before);
      let path = local;
      if (!/^(?:[a-z][\w+.-]*:|[\\/]|\.\/)/i.test(target.trim())) {
        // Session documents have their own versioned storage, independent of
        // both the project root and any output directory mentioned above.
        if ((generatedDocument.test(local) || sessionPaths?.includes(local.normalize('NFC')) ||
            /会话(?:内)?文件[：:\s]*$/.test(before)) &&
            !outputs.some(p => same(p, local)) && node.type !== 'image' &&
            !/[\uD800-\uDFFF]/u.test(local)) {
          const version = sessionVersion(nodes[i + 1]?.value ?? '');
          sessionFiles.set(local, version);
          nodes[i] = {
            type: 'link', url: encodeURI(local), children: inline ? [node] : node.children,
            data: { hProperties: { 'data-session-file': String(version) } },
          };
          return;
        }
        const prefix = range && !local.includes('/')
          ? previous.slice(0, previous.lastIndexOf('/') + 1)
          : base + (section && !same(local.slice(0, section.length), section) ? section : '');
        const scoped =
          prefix && !same(local.slice(0, prefix.length), prefix) &&
          !(section && same(local.slice(0, base.length), base)) ? prefix + local : local;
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
      if (legacyDirectory && !local.includes('/') && !/^(?:[a-z][\w+.-]*:|[\\/]|\.\/)/i.test(target.trim())) {
        const old = legacyDirectory + local;
        const alternatives = legacyLinks.get(old) ?? new Set<string>();
        alternatives.add(path);
        legacyLinks.set(old, alternatives);
      }
      if (inline) nodes[i] = { type: 'link', url, children: [node] };
      else node.url = url;
    });
    if (parent.type === 'list') {
      base = outer;
      section = outerSection;
    }
  }
  visit(tree);
  for (const path of outputs) paths.add(path);
  return { paths, ranges, links, legacyLinks, sessionFiles };
}

export const remarkProjectFiles: Plugin<[FileContext]> = (context) => (tree) => {
  messageFiles(tree, context);
};
