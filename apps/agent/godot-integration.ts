import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { EngineSnapshot } from './engine-snapshot.ts';

export const godotIntegrationLimits = { files: 64, fileBytes: 128000,
  sourceBytes: 1024 * 1024, tokens: 200000, resources: 256, outputBytes: 16000 } as const;
export const godotIntegrationInput = z.object({
  path: z.string().min(1).max(400).optional(),
}).strict();
type TextFile = { path: string; text: string; sha256: string };
export type GodotSourceToken = { value: string; kind: 'id' | 'string' | 'symbol'; line: number;
  escaped?: boolean; triple?: boolean };
type Token = GodotSourceToken;
type Issue = { path: string; line?: number; reason: string };
type Resource = { path: string; fileSha256: string; line: number; target: string;
  kind: 'main_scene' | 'autoload' | 'ext_resource' | 'load' | 'preload' | 'resource_literal';
  exists: boolean; targetSha256?: string; consumerStaticEntryReachable: boolean };
type Module = { path: string; sha256: string; classes: string[]; staticEntryReachable: boolean };
export interface GodotIntegrationReport {
  protocol: 'godot-entry-integration-v1';
  entry: string; sourceSnapshotSha256: string; sourceFilesDigest: string;
  scope: 'bounded-static-entry-resource-paths-and-global-class-identifiers';
  modules: Module[]; resources: Resource[]; issues: Issue[];
  omittedModules: number; omittedResources: number; omittedIssues: number;
  complete: boolean; executed: false; grantsAcceptance: false;
  interpretation: string;
}
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
export const godotSourceFilesDigest = (files: Iterable<readonly [string, string]>) =>
  sha(JSON.stringify([...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
const textPath = (p: string) => p === 'project.godot' || /\.(?:gd|tscn|tres)$/iu.test(p);
function exactPath(path: string) {
  if (!path || path.length > 400 || /[\\\u0000-\u001f\u007f?#:]/u.test(path) ||
    path.split('/').some(p => !p || p === '.' || p === '..' || p.startsWith('.') ||
      /^(password|secrets?)(\.(md|txt|json|ya?ml|toml|env))?$/iu.test(p) ||
      ['node_modules', 'credentials', 'id_rsa', 'id_ed25519'].includes(p.toLowerCase())))
    throw Object.assign(Error('Godot资源路径超出当前工程读取范围'), { code: 'PROJECT_PATH_FORBIDDEN' });
  return path;
}
/** Lexical evidence only, not a GDScript parser. Comments and quoted fake code
 * cannot manufacture load calls or global class identifier edges. */
export function tokenizeGodotSource(text: string, path: string, issues: Issue[], ini = false) {
  const tokens: Token[] = [];
  let at = 0, line = 1;
  const advance = () => { if (text[at++] === '\n') line++; };
  while (at < text.length) {
    if (tokens.length >= godotIntegrationLimits.tokens) {
      issues.push({ path, line, reason: 'token_budget' }); break;
    }
    const c = text[at];
    if (/\s/u.test(c)) { advance(); continue; }
    if (c === '#' || ini && c === ';') { while (at < text.length && text[at] !== '\n') advance(); continue; }
    const startLine = line;
    if (c === '"' || c === "'") {
      const triple = text.slice(at, at + 3) === c.repeat(3), delimiter = triple ? c.repeat(3) : c;
      at += delimiter.length;
      let value = '', escaped = false, closed = false;
      while (at < text.length) {
        if (text.slice(at, at + delimiter.length) === delimiter) {
          at += delimiter.length; closed = true; break;
        }
        if (text[at] === '\\') {
          escaped = true; advance();
          if (at < text.length) { value += text[at]; advance(); }
        } else { value += text[at]; advance(); }
      }
      if (!closed) issues.push({ path, line: startLine, reason: 'unterminated_string' });
      tokens.push({ value: triple ? '' : value, kind: 'string', line: startLine, escaped,
        ...(triple ? { triple: true } : {}) });
    } else if (/[a-z_]/iu.test(c)) {
      const start = at++;
      while (at < text.length && /[a-z0-9_]/iu.test(text[at])) at++;
      tokens.push({ value: text.slice(start, at), kind: 'id', line: startLine });
    } else { tokens.push({ value: c, kind: 'symbol', line: startLine }); advance(); }
  }
  return tokens;
}

/** Verified in-memory bytes only. The caller owns the project path policy,
 * readonly worker reads, actual file fingerprint and end-of-read race checks. */
export function analyzeGodotIntegration(
  entry: string, source: EngineSnapshot, files: TextFile[], initialIssues: Issue[] = [],
) {
  exactPath(entry);
  if (!textPath(entry) || files.length > godotIntegrationLimits.files ||
    files.reduce((n, f) => n + Buffer.byteLength(f.text), 0) > godotIntegrationLimits.sourceBytes)
    throw Error('Godot入口检查超过文本范围');
  const index = new Map(source.files.map(f => [f.path, f]));
  if (index.size !== source.files.length || sha(JSON.stringify(source.files)) !== source.sha256 ||
    source.totalBytes !== source.files.reduce((n, f) => n + f.bytes, 0))
    throw Error('Godot检查缺少完整工程指纹');
  const texts = new Map<string, TextFile>();
  for (const f of files) {
    exactPath(f.path);
    if (!textPath(f.path) || texts.has(f.path) || sha(f.text) !== f.sha256 ||
      index.get(f.path)?.sha256 !== f.sha256 || index.get(f.path)?.bytes !== Buffer.byteLength(f.text) ||
      Buffer.byteLength(f.text) > godotIntegrationLimits.fileBytes)
      throw Error('Godot检查文本与当前工程字节不符');
    texts.set(f.path, f);
  }
  if (!texts.has(entry)) throw Error('Godot入口未在文本预算内读取');
  const issues = [...initialIssues], resources: Resource[] = [];
  const edges = new Map<string, Set<string>>();
  const classes = new Map<string, string[]>();
  const tokens = new Map<string, Token[]>();
  const addEdge = (from: string, to: string) => {
    if (!edges.has(from)) edges.set(from, new Set());
    edges.get(from)!.add(to);
  };
  function resource(file: TextFile, value: string, line: number, kind: Resource['kind'], escaped = false) {
    if (escaped || !value.startsWith('res://')) {
      issues.push({ path: file.path, line, reason: escaped ? 'escaped_resource_path' : 'non_res_resource_path' });
      return;
    }
    if (value === 'res://' || value.endsWith('/')) {
      issues.push({ path: file.path, line, reason: 'dynamic_or_directory_resource_literal' });
      return;
    }
    const target = exactPath(value.slice('res://'.length));
    if (resources.length >= godotIntegrationLimits.resources) {
      issues.push({ path: file.path, line, reason: 'resource_budget' }); return;
    }
    const present = index.get(target);
    resources.push({ path: file.path, fileSha256: file.sha256, line, target, kind,
      exists: !!present, ...(present ? { targetSha256: present.sha256 } : {}),
      consumerStaticEntryReachable: false });
    if (kind !== 'resource_literal' && textPath(target)) {
      addEdge(file.path, target);
      if (present && !texts.has(target)) issues.push({ path: target, reason: 'referenced_text_unread' });
    }
  }
  for (const file of files) {
    if (file.path.endsWith('.gd')) {
      const all = tokenizeGodotSource(file.text, file.path, issues);
      tokens.set(file.path, all);
      for (const [i, token] of all.entries()) if (token.kind === 'id' && token.value === 'class_name' &&
        all[i + 1]?.kind === 'id') {
        const name = all[i + 1].value;
        classes.set(name, [...classes.get(name) ?? [], file.path]);
      }
    } else {
      let section = '';
      let quoted = false, escaped = false;
      for (const [i, line] of file.text.split('\n').entries()) {
        const startsInsideString = quoted;
        for (const char of line) {
          if (escaped) { escaped = false; continue; }
          if (quoted && char === '\\') { escaped = true; continue; }
          if (char === '"') quoted = !quoted;
          if (!quoted && (char === ';' || char === '#')) break;
        }
        if (startsInsideString || quoted) {
          issues.push({ path: file.path, line: i + 1, reason: 'embedded_or_multiline_resource' });
          continue;
        }
        const header = /^\s*\[([^\]]+)\]\s*$/u.exec(line);
        if (header) section = header[1];
        if (file.path === 'project.godot') {
          if (section === 'application' && /^\s*run\/main_scene\s*=/u.test(line) ||
            section === 'autoload' && /^\s*[^;#=]+\s*=/u.test(line)) {
            const value = /=\s*"([^"]*)"\s*(?:[;#].*)?$/u.exec(line)?.[1];
            if (value) resource(file, value.replace(/^\*/u, ''), i + 1,
              section === 'autoload' ? 'autoload' : 'main_scene', value.includes('\\'));
            else issues.push({ path: file.path, line: i + 1, reason: 'dynamic_entry_resource' });
          }
        } else if (/^\s*\[ext_resource\b/u.test(line)) {
          const value = /\bpath\s*=\s*"([^"]*)"/u.exec(line)?.[1];
          if (value) resource(file, value, i + 1, 'ext_resource', value.includes('\\'));
          else issues.push({ path: file.path, line: i + 1, reason: 'unresolved_ext_resource' });
        }
      }
    }
  }
  if (entry === 'project.godot' && !resources.some(r => r.path === entry && r.kind === 'main_scene'))
    issues.push({ path: entry, reason: 'main_scene_not_resolved' });
  for (const [name, paths] of classes)
    if (paths.length > 1) issues.push({ path: paths[0], reason: 'ambiguous_global_class:' + name });
  for (const [path, all] of tokens) {
    const file = texts.get(path)!;
    const shadowed = all.some((t, i) => ['func', 'var', 'const'].includes(t.value) &&
      ['load', 'preload'].includes(all[i + 1]?.value));
    if (shadowed) issues.push({ path, reason: 'shadowed_resource_loader' });
    const loads = new Map<number, 'load' | 'preload'>();
    for (const [i, token] of all.entries()) {
      if (token.kind === 'id' && classes.has(token.value) && classes.get(token.value)!.length === 1 &&
        all[i - 1]?.value !== 'class_name' && all[i - 1]?.value !== '.' &&
        classes.get(token.value)![0] !== path)
        addEdge(path, classes.get(token.value)![0]);
      const builtin = !shadowed && all[i - 1]?.value !== '.' && all[i - 1]?.value !== 'func';
      const resourceLoader = all[i - 2]?.value === 'ResourceLoader' && all[i - 1]?.value === '.';
      if (token.kind !== 'id' || !['load', 'preload'].includes(token.value) ||
        !(builtin || resourceLoader && token.value === 'load') || all[i + 1]?.value !== '(') continue;
      if (all[i + 2]?.kind === 'string' &&
        (all[i + 3]?.value === ')' || resourceLoader && all[i + 3]?.value === ',')) {
        loads.set(i + 2, token.value as 'load' | 'preload');
        resource(file, all[i + 2].value, token.line, token.value as 'load' | 'preload', all[i + 2].escaped);
      } else issues.push({ path, line: token.line, reason: 'dynamic_resource_load' });
    }
    for (const [i, token] of all.entries())
      if (token.kind === 'string' && token.value.startsWith('res://') && !loads.has(i))
        resource(file, token.value, token.line, 'resource_literal', token.escaped);
  }
  const reached = new Set<string>(), pending = [entry];
  while (pending.length) {
    const p = pending.shift()!;
    if (reached.has(p)) continue;
    reached.add(p); pending.push(...edges.get(p) ?? []);
  }
  const modules: Module[] = files.filter(f => f.path.endsWith('.gd')).map(f => ({
    path: f.path, sha256: f.sha256,
    classes: [...classes].filter(([, paths]) => paths.includes(f.path)).map(([name]) => name),
    staticEntryReachable: reached.has(f.path),
  }));
  for (const r of resources) r.consumerStaticEntryReachable = reached.has(r.path);
  const result: GodotIntegrationReport = {
    protocol: 'godot-entry-integration-v1', entry, sourceSnapshotSha256: source.sha256,
    sourceFilesDigest: godotSourceFilesDigest(source.files.map(f => [f.path, f.sha256] as const)),
    scope: 'bounded-static-entry-resource-paths-and-global-class-identifiers',
    modules, resources, issues, omittedModules: 0, omittedResources: 0, omittedIssues: 0,
    complete: !issues.length, executed: false, grantsAcceptance: false,
    interpretation: '只核对当前字节的静态入口路径、全局类标识和资源字符串。staticEntryReachable不证明构造、add_child、绘制或播放；false只表示扫描范围未发现入口路径，动态加载和未读文本保持未知。resource_literal仅是字符串，其exists只证明文件存在，不能补映射或确认身份。缺失资源先核对合同、生成/导入回执和实际消费路径，再由Main按权限接线。原生解析、真实输入、同阶段像素、连续动作和完整同步声音仍须实际验证。',
  };
  while (Buffer.byteLength(JSON.stringify(result)) > godotIntegrationLimits.outputBytes) {
    result.complete = false;
    if (result.issues.length) { result.issues.pop(); result.omittedIssues++; }
    else if (result.resources.length) { result.resources.pop(); result.omittedResources++; }
    else if (result.modules.length) { result.modules.pop(); result.omittedModules++; }
    else throw Error('Godot诊断输出超出预算');
  }
  return result;
}

/** Original isolated readonly file operation, no engine or project writes. */
export async function inspectGodotIntegrationProject(
  root: string, raw: unknown,
  policy: { read: (path: string) => Promise<string>; path: (path: string) => Promise<string>;
    snapshot: () => Promise<EngineSnapshot> }, signal?: AbortSignal,
) {
  const entry = exactPath(godotIntegrationInput.parse(raw).path ?? 'project.godot');
  if (!textPath(entry)) throw Error('Godot入口只接收project.godot、gd、tscn或tres');
  signal?.throwIfAborted();
  await policy.path(entry);
  const before = await policy.snapshot();
  const candidates = before.files.filter(f => textPath(f.path));
  candidates.sort((a, b) => a.path === entry ? -1 : b.path === entry ? 1 : a.path.localeCompare(b.path));
  const files: TextFile[] = [], issues: Issue[] = [];
  let bytes = 0;
  for (const f of candidates) {
    signal?.throwIfAborted();
    if (files.length >= godotIntegrationLimits.files || f.bytes > godotIntegrationLimits.fileBytes ||
      bytes + f.bytes > godotIntegrationLimits.sourceBytes) {
      issues.push({ path: f.path, reason: 'source_budget' }); continue;
    }
    const text = await policy.read(f.path);
    files.push({ path: f.path, text, sha256: f.sha256 }); bytes += f.bytes;
  }
  const report = analyzeGodotIntegration(entry, before, files, issues);
  for (const r of report.resources) {
    signal?.throwIfAborted();
    try { await policy.path(r.target); }
    catch (e) { if ((e as { code?: string }).code !== 'ENOENT') throw e; }
  }
  signal?.throwIfAborted();
  const after = await policy.snapshot();
  if (after.sha256 !== before.sha256) throw Object.assign(Error('Godot检查期间工程已变化，请按当前版本重查'),
    { code: 'PROJECT_GODOT_SOURCE_CHANGED' });
  signal?.throwIfAborted();
  return report;
}
