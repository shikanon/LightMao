import { posix } from 'node:path';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import postcss from 'postcss';
import valueParser from 'postcss-value-parser';
import { tokenizeGodotSource, type GodotSourceToken } from './godot-integration.ts';
import type { ContractSourceEdge } from './game-contract-source-dependencies.ts';

type TextSource = { path: string; text: string };
type Unknown = { path: string; reason: string; line?: number };
export interface ContractResourceDependencies {
  edges: ContractSourceEdge[];
  unknowns: Unknown[];
  inlineScripts: Array<TextSource & { lineOffset: number }>;
}
/** Concrete local references only. Parsers never fetch, evaluate or resolve
 * paths on disk. All targets must be in the caller's authenticated inventory. */
export function inspectContractResourceDependencies(files: TextSource[], paths: Set<string>,
  nodeLimit: number): ContractResourceDependencies {
  const result: ContractResourceDependencies = { edges: [], unknowns: [], inlineScripts: [] };
  let nodes = 0;
  const unknown = (path: string, reason: string, line?: number) => {
    if (!result.unknowns.some(v => v.path === path && v.reason === reason && v.line === line))
      result.unknowns.push({ path, reason, ...(line === undefined ? {} : { line }) });
  };
  const tick = (path: string) => {
    if (++nodes <= nodeLimit) return true;
    unknown(path, 'resource-parser-budget-exceeded'); return false;
  };
  const edge = (file: TextSource, value: string, kind: ContractSourceEdge['kind'], line?: number,
    godot = false) => {
    // URL fragments in CSS/HTML address the same document. Everything else
    // must have one exact local file identity, including entity-decoded HTML.
    if (!godot && /^#[a-z0-9_-]+$/iu.test(value)) return;
    const relative = godot && value.startsWith('res://') ? value.slice(6) : value;
    if (!relative || /[\\\u0000-\u0020\u007f%?#:]/u.test(relative) ||
      relative.startsWith('/') || godot && !value.startsWith('res://') && value.startsWith('uid://')) {
      unknown(file.path, 'unresolved-or-external-resource', line); return;
    }
    const target = posix.normalize(godot && value.startsWith('res://') ? relative :
      posix.join(posix.dirname(file.path), relative));
    if (target === '..' || target.startsWith('../') || !paths.has(target)) {
      unknown(file.path, 'missing-exact-resource-target', line); return;
    }
    if (!result.edges.some(v => v.producerPath === target && v.consumerPath === file.path && v.kind === kind))
      result.edges.push({ producerPath: target, consumerPath: file.path, kind });
  };
  const css = (file: TextSource, text: string, lineOffset = 0) => {
    try {
      const root = postcss.parse(text, { from: file.path });
      root.walk(node => {
        if (!tick(file.path)) return false;
        const line = (node.source?.start?.line ?? 1) + lineOffset;
        if (node.type !== 'decl' && node.type !== 'atrule') return;
        if (node.type === 'atrule' && !['import', 'charset', 'layer', 'media', 'supports', 'font-face',
          'keyframes', '-webkit-keyframes', 'page', 'property', 'container', 'starting-style',
          'scope', 'counter-style'].includes(node.name.toLowerCase()))
          unknown(file.path, 'unclassified-css-directive:' + node.name, line);
        const raw = node.type === 'decl' ? node.value : node.params;
        const parsed = valueParser(raw);
        if (raw.includes('\\')) unknown(file.path, 'escaped-css-reference-or-token', line);
        if (node.type === 'atrule' && node.name.toLowerCase() === 'import') {
          const first = parsed.nodes.find(v => v.type !== 'space' && v.type !== 'comment');
          if (first?.type === 'string') edge(file, first.value, 'css-resource', line);
          else if (!(first?.type === 'function' && first.value.toLowerCase() === 'url'))
            unknown(file.path, 'unresolved-css-import', line);
        }
        parsed.walk(value => {
          if (!tick(file.path)) return false;
          if ('unclosed' in value && value.unclosed) unknown(file.path, 'unclosed-css-resource-value', line);
          if (value.type !== 'function') return;
          const name = value.value.toLowerCase();
          if (['paint', 'element', '-moz-element'].includes(name))
            unknown(file.path, 'unclassified-css-runtime-resource:' + name, line);
          if (name === 'url') {
            const args = value.nodes.filter(v => v.type !== 'space' && v.type !== 'comment');
            if (args.length === 1 && (args[0].type === 'string' ||
              args[0].type === 'word' && !/[()'"]/u.test(args[0].value)))
              edge(file, args[0].value, 'css-resource', line);
            else unknown(file.path, 'unresolved-css-url', line);
            return false;
          }
          if (['image-set', '-webkit-image-set'].includes(name))
            for (const arg of value.nodes) if (arg.type === 'string')
              edge(file, arg.value, 'css-resource', line);
        });
      });
    } catch { unknown(file.path, 'css-syntax-unresolved'); }
  };
  const html = (file: TextSource) => {
    const errors: Array<{ code: string; startLine?: number }> = [];
    const document = parse(file.text, { sourceCodeLocationInfo: true, scriptingEnabled: false,
      onParseError: error => errors.push(error) });
    for (const error of errors) if (error.code !== 'missing-doctype')
      unknown(file.path, 'html-syntax-unresolved:' + error.code, error.startLine);
    const walk = (node: DefaultTreeAdapterTypes.Node) => {
      if (!tick(file.path)) return;
      if ('tagName' in node) {
        const tag = node.tagName.toLowerCase(), line = node.sourceCodeLocation?.startLine;
        const attrs = new Map(node.attrs.map(a => [a.name.toLowerCase(), a.value]));
        if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml' ||
          ['base', 'iframe', 'frame', 'object', 'embed', 'portal'].includes(tag))
          unknown(file.path, 'unclassified-html-active-container:' + tag, line);
        for (const [key, value] of attrs) {
          if (key.startsWith('on') || key === 'srcdoc')
            unknown(file.path, 'unclassified-html-inline-execution:' + key, line);
          if (key === 'style') css(file, 'a{' + value + '}', (line ?? 1) - 1);
          if (['srcset', 'imagesrcset', 'ping', 'archive', 'codebase', 'manifest'].includes(key))
            unknown(file.path, 'unclassified-html-resource-list:' + key, line);
        }
        const text = node.childNodes.filter((v): v is DefaultTreeAdapterTypes.TextNode => 'value' in v)
          .map(v => v.value).join('');
        if (tag === 'script') {
          const type = (attrs.get('type') ?? '').trim().toLowerCase();
          if (type === 'module') {
            if (attrs.has('src')) edge(file, attrs.get('src')!, 'html-script', line);
            else if (text.trim()) result.inlineScripts.push({ path: file.path, text,
              lineOffset: (node.sourceCodeLocation?.startTag?.endLine ?? line ?? 1) - 1 });
          } else if (type !== 'application/json' && type !== 'application/ld+json')
            unknown(file.path, 'unclassified-html-script-type:' + (type || 'classic'), line);
        } else if (tag === 'style') {
          if (attrs.has('type') && attrs.get('type')!.toLowerCase() !== 'text/css')
            unknown(file.path, 'unclassified-html-style-type', line);
          else css(file, text, (line ?? 1) - 1);
        } else if (tag === 'link' && attrs.has('href')) {
          const rel = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/u);
          if (rel.some(r => ['stylesheet', 'modulepreload', 'preload', 'icon', 'prefetch'].includes(r)))
            edge(file, attrs.get('href')!, 'html-resource', line);
          else unknown(file.path, 'unclassified-html-link-resource', line);
        } else if (attrs.has('src'))
          edge(file, attrs.get('src')!, 'html-resource', line);
        if (tag === 'video' && attrs.has('poster'))
          edge(file, attrs.get('poster')!, 'html-resource', line);
        if ('content' in node) walk(node.content as DefaultTreeAdapterTypes.DocumentFragment);
      }
      if ('childNodes' in node) for (const child of node.childNodes) walk(child);
    };
    walk(document);
  };
  const godotFiles = files.filter(f => /\.(?:gd|tscn|tres|godot)$/iu.test(f.path));
  const tokenized = new Map<string, GodotSourceToken[]>(), classes = new Map<string, string[]>();
  let godotTokens = 0;
  for (const file of godotFiles) {
    const issues: Unknown[] = [];
    const tokens = tokenizeGodotSource(file.text, file.path, issues, !/\.gd$/iu.test(file.path));
    for (const issue of issues) unknown(issue.path, 'godot-' + issue.reason, issue.line);
    if ((godotTokens += tokens.length) > nodeLimit) {
      unknown(file.path, 'godot-token-budget-exceeded'); break;
    }
    tokenized.set(file.path, tokens);
    if (/\.gd$/iu.test(file.path)) for (const [i, token] of tokens.entries())
      if (token.kind === 'id' && token.value === 'class_name' && tokens[i + 1]?.kind === 'id') {
        const name = tokens[i + 1].value;
        classes.set(name, [...(classes.get(name) ?? []), file.path]);
      }
  }
  for (const [name, targets] of classes) if (targets.length !== 1)
    unknown(targets[0], 'ambiguous-godot-global-class:' + name);
  for (const file of files) {
    if (nodes > nodeLimit) break;
    if (/\.html?$/iu.test(file.path)) { html(file); continue; }
    if (/\.css$/iu.test(file.path)) { css(file, file.text); continue; }
    const tokens = tokenized.get(file.path);
    if (!tokens) continue;
    const gd = /\.gd$/iu.test(file.path);
    const externals = new Map<string, string>();
    if (!gd) {
      const stack: string[] = [];
      let section = '';
      if (/\.godot$/iu.test(file.path)) {
        const lines = new Map<number, GodotSourceToken[]>();
        for (const token of tokens) lines.set(token.line, [...(lines.get(token.line) ?? []), token]);
        for (const line of lines.values()) {
          if (line[0]?.value === '[' && line.at(-1)?.value === ']') {
            section = line.slice(1, -1).map(v => v.value).join(''); continue;
          }
          const equals = line.findIndex(v => v.value === '=');
          const key = line.slice(0, equals).map(v => v.value).join('');
          if (section !== 'autoload' && !(section === 'application' && key === 'run/main_scene')) continue;
          const value = line[equals + 1];
          if (equals < 0 || value?.kind !== 'string' || value.escaped || value.triple || line.length !== equals + 2)
            unknown(file.path, 'godot-entry-resource-unresolved', line[0]?.line);
          else edge(file, value.value.replace(/^\*/u, ''), 'godot-resource', value.line, true);
        }
      }
      for (const [i, token] of tokens.entries()) {
        if (token.kind === 'id' && ['code', 'source_code', 'GDScript', 'CSharpScript', 'Shader'].includes(token.value) ||
          token.kind === 'string' && (token.value.includes('\n') || ['GDScript', 'CSharpScript', 'Shader'].includes(token.value)))
          unknown(file.path, 'unclassified-godot-embedded-source', token.line);
        if (token.kind === 'string') continue;
        if (['[', '(', '{'].includes(token.value)) stack.push(token.value);
        if ([']', ')', '}'].includes(token.value) &&
          stack.pop() !== ({ ']': '[', ')': '(', '}': '{' } as Record<string, string>)[token.value])
          unknown(file.path, 'godot-resource-delimiters-unresolved', token.line);
        if (token.value !== '[' || tokens[i + 1]?.value !== 'ext_resource') continue;
        const end = tokens.findIndex((v, n) => n > i && v.kind === 'symbol' && v.value === ']');
        const header = tokens.slice(i + 2, end < 0 ? tokens.length : end);
        const attribute = (name: string) => {
          const index = header.findIndex(v => v.kind === 'id' && v.value === name);
          const value = header[index + 2];
          return index >= 0 && header[index + 1]?.value === '=' && value?.kind === 'string' &&
            !value.escaped && !value.triple ? value.value : undefined;
        };
        const path = attribute('path'), id = attribute('id');
        if (end < 0 || !path || !id || externals.has(id) || header.some(v => v.value === 'uid'))
          unknown(file.path, 'godot-external-resource-identity-unresolved', token.line);
        else { externals.set(id, path); edge(file, path, 'godot-resource', token.line, true); }
      }
      if (stack.length) unknown(file.path, 'godot-resource-delimiters-unresolved');
      for (const [i, token] of tokens.entries()) if (token.kind === 'id' && token.value === 'ExtResource' &&
        !(tokens[i + 1]?.value === '(' && tokens[i + 2]?.kind === 'string' &&
          !tokens[i + 2].escaped && externals.has(tokens[i + 2].value) && tokens[i + 3]?.value === ')'))
        unknown(file.path, 'godot-external-resource-id-unresolved', token.line);
    }
    for (const [i, token] of tokens.entries()) {
      if (!tick(file.path)) break;
      const prior = tokens[i - 1], next = tokens[i + 1];
      if (token.triple) unknown(file.path, 'unclassified-godot-triple-string', token.line);
      if (token.kind === 'string' && (token.value.startsWith('res://') || token.value.startsWith('uid://'))) {
        if (token.escaped) unknown(file.path, 'escaped-godot-resource', token.line);
        else edge(file, token.value, 'godot-resource', token.line, true);
        if (gd && next?.value !== ')' && !(prior?.value === 'extends') &&
          ['+', '%', '.'].includes(next?.value ?? ''))
          unknown(file.path, 'calculated-godot-resource', token.line);
      }
      if (!gd && token.kind === 'string' && token.value.startsWith('*res://')) {
        if (token.escaped) unknown(file.path, 'escaped-godot-resource', token.line);
        else edge(file, token.value.slice(1), 'godot-resource', token.line, true);
      }
      if (!gd || token.kind !== 'id') continue;
      if (classes.has(token.value) && prior?.value !== 'class_name')
        for (const target of classes.get(token.value)!)
          if (target !== file.path) edge(file, 'res://' + target, 'godot-class', token.line, true);
      if (['load', 'preload'].includes(token.value)) {
        const arg = tokens[i + 2];
        const builtin = prior?.value !== '.' && !['func', 'var', 'const'].includes(prior?.value ?? '');
        const resourceLoader = tokens[i - 2]?.value === 'ResourceLoader' && prior?.value === '.' &&
          token.value === 'load';
        if (!(builtin || resourceLoader) || next?.value !== '(' ||
          arg?.kind !== 'string' || arg.escaped || arg.triple ||
          tokens[i + 3]?.value !== ')')
          unknown(file.path, 'unclassified-or-calculated-godot-loader', token.line);
        else edge(file, arg.value, 'godot-resource', token.line, true);
      }
      if (token.value === 'extends' && next?.kind === 'string') {
        if (next.escaped || next.triple) unknown(file.path, 'unclassified-godot-inheritance', token.line);
        else edge(file, next.value, 'godot-resource', token.line, true);
      }
      if (token.value === 'extends' && next?.kind === 'id' && !classes.has(next.value) &&
        !['Node', 'Node2D', 'Node3D', 'Control', 'CanvasLayer', 'Resource', 'RefCounted',
          'Sprite2D', 'Sprite3D', 'AnimatedSprite2D', 'CharacterBody2D', 'CharacterBody3D',
          'Area2D', 'Area3D', 'RigidBody2D', 'RigidBody3D', 'StaticBody2D', 'StaticBody3D',
          'Camera2D', 'Camera3D', 'Timer', 'AudioStreamPlayer', 'AudioStreamPlayer2D',
          'AudioStreamPlayer3D', 'AnimationPlayer', 'Button', 'Label', 'TextureRect'].includes(next.value))
        unknown(file.path, 'godot-inheritance-class-unresolved:' + next.value, token.line);
      if (['ResourceLoader', 'GDScript', 'ClassDB', 'JavaScriptBridge', 'CSharpScript', 'Expression',
        'DirAccess', 'FileAccess', 'HTTPRequest', 'HTTPClient', 'source_code', 'set_script',
        'call', 'callv', 'call_deferred'].includes(token.value) &&
        !(token.value === 'ResourceLoader' && next?.value === '.' &&
          tokens[i + 2]?.value === 'load' && tokens[i + 3]?.value === '('))
        unknown(file.path, 'unclassified-godot-runtime-loader:' + token.value, token.line);
    }
  }
  return result;
}
