import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import ts from 'typescript';
import postcss from 'postcss';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { verificationSource } from './general-verification-policy.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';

// This bundled, read-only checker runs in its own bounded process. Never
// require, evaluate or follow imports in the project's source. Emit locations
// and diagnostic IDs only, never raw exception messages or source lines.
type Issue = { path: string; line: number; column: number; code: string };
function syntax(path: string, text: string): Issue | undefined {
  function script(name: string, content: string, startLine = 1, startColumn = 1) {
    const source = ts.createSourceFile(name, content, ts.ScriptTarget.Latest, false);
    // A standalone virtual program also rejects TS-only syntax in JS files.
    const program = ts.createProgram(
      [name],
      {
        allowJs: true,
        noResolve: true,
        noEmit: true,
        noLib: true,
        types: [],
      },
      {
        getSourceFile: (path) => (path === name ? source : undefined),
        fileExists: (path) => path === name,
        readFile: (path) => (path === name ? content : undefined),
        getDefaultLibFileName: () => '',
        getCurrentDirectory: () => '',
        writeFile: () => {},
        getCanonicalFileName: (path) => path,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => '\n',
      },
    );
    const error = program.getSyntacticDiagnostics(source)[0];
    if (!error) return;
    const { line, character } = source.getLineAndCharacterOfPosition(error.start ?? 0);
    return {
      path,
      line: line + startLine,
      column: character + (line ? 1 : startColumn),
      code: 'TS' + error.code,
    };
  }
  if (/\.json$/i.test(path)) {
    if (/(?:^|\/)(?:tsconfig|jsconfig)(?:\..*)?\.json$/i.test(path)) {
      const err = ts.parseConfigFileTextToJson(path, text).error;
      if (err) return { path, line: 1, column: 1, code: 'TS' + err.code };
      return;
    }
    try {
      JSON.parse(text);
    } catch {
      return { path, line: 1, column: 1, code: 'INVALID_JSON' };
    }
    return;
  }
  if (/\.css$/i.test(path)) {
    try {
      postcss.parse(text);
    } catch (e) {
      if (!(e instanceof postcss.CssSyntaxError)) throw e;
      return { path, line: e.line ?? 1, column: e.column ?? 1, code: 'CSS_SYNTAX' };
    }
    return;
  }
  if (!/\.html?$/i.test(path)) return script(path, text);
  const queue: DefaultTreeAdapterTypes.Node[] = [parse(text, { sourceCodeLocationInfo: true })];
  while (queue.length) {
    const node = queue.pop()!;
    if (!('childNodes' in node)) continue;
    if ('tagName' in node && node.tagName === 'script') {
      const type =
        node.attrs
          .find((a) => a.name === 'type')
          ?.value.toLowerCase()
          .trim() ?? '';
      if (
        node.attrs.some((a) => a.name === 'src') ||
        !['', 'module', 'text/javascript', 'application/javascript'].includes(type)
      )
        continue;
      const location = node.sourceCodeLocation?.startTag;
      for (const child of node.childNodes) {
        if (!('value' in child)) continue;
        const issue = script(path + '.js', child.value, location?.endLine, location?.endCol);
        if (issue) return issue;
      }
    } else for (const child of node.childNodes) queue.push(child);
  }
}

async function main() {
  const input: Buffer[] = [];
  for await (const data of process.stdin) input.push(Buffer.from(data));
  const files: EngineSnapshot['files'] = JSON.parse(Buffer.concat(input).toString());
  const diagnostics: Issue[] = [];
  let failures = 0;
  for (const file of files) {
    if (!verificationSource(file.path)) throw Error('invalid path');
    const data = await readFile(file.path);
    if (createHash('sha256').update(data).digest('hex') !== file.sha256)
      throw Error('stale snapshot');
    const problem = syntax(file.path, data.toString('utf8'));
    if (problem) {
      failures++;
      if (diagnostics.length < 10) diagnostics.push(problem);
    }
  }
  process.stdout.write(JSON.stringify({ checked: files.length, failures, diagnostics }));
}
void main().catch(() => {
  process.exitCode = 1;
});
