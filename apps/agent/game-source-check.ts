import { createHash } from 'node:crypto';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import ts from 'typescript';
import { replaceExactFileEdits } from './file-edit-batch.ts';
import type { GameWriteCheck } from './game-write-check.ts';
import type { IsolatedExecutor } from './isolation.ts';

// Conservative fallback for sessions without an authorized browser. Parse only,
// never import or evaluate project code. Leave data blocks and shaders alone.
export function checkGameSyntax(path: string, text: string) {
  function check(script: string, offset: number) {
    const source = ts.createSourceFile(
      path + '.js',
      script,
      ts.ScriptTarget.Latest,
      false,
      ts.ScriptKind.JS,
    );
    const error = (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] })
      .parseDiagnostics[0];
    if (error) {
      const { line, character } = source.getLineAndCharacterOfPosition(error.start ?? 0);
      throw Error(
        '候选脚本语法错误，未写入。' +
          path +
          ':' +
          (line + 1 + offset) +
          ':' +
          (character + 1) +
          ' ' +
          ts.flattenDiagnosticMessageText(error.messageText, ' '),
      );
    }
  }
  if (!/\.html?$/i.test(path)) return check(text, 0);
  const stack: DefaultTreeAdapterTypes.Node[] = [parse(text, { sourceCodeLocationInfo: true })];
  while (stack.length) {
    const node = stack.pop()!;
    if (!('childNodes' in node)) continue;
    if ('tagName' in node && node.tagName === 'script') {
      const type =
        node.attrs
          .find((a) => a.name === 'type')
          ?.value.trim()
          .toLowerCase() || '';
      if (
        ['', 'module', 'application/javascript', 'text/javascript'].includes(type) &&
        !node.attrs.some((a) => a.name === 'src')
      ) {
        for (const child of node.childNodes)
          if ('value' in child)
            check(child.value, (node.sourceCodeLocation?.startTag?.endLine ?? 1) - 1);
      }
    } else for (const child of node.childNodes) stack.push(child);
  }
}

export function sourceOnlyCheck(
  executor: IsolatedExecutor,
  root: string,
  report: (problem?: string) => void,
): GameWriteCheck {
  return async (operation, args, signal) => {
    const path = String(args.path);
    if (!/\.(?:html?|[cm]?js)$/i.test(path) || operation === 'delete_file') return;
    let text = String(args.content);
    if (operation === 'edit_file') {
      const original = await executor.file<string>(root, false, 'read_file', { path }, signal);
      args.expectedSha256 ??= createHash('sha256').update(original).digest('hex');
      text = replaceExactFileEdits(
        original,
        args.edits ?? [{ oldText: args.oldText, newText: args.newText }],
      );
    }
    try {
      checkGameSyntax(path, text);
    } catch (error) {
      report('候选脚本语法错误，请根据错误行修正。');
      throw error;
    }
    return {
      evidence: {
        status: 'unverified',
        reason: '仅检查脚本语法，缺少入口或隔离试玩能力。',
        grantsAcceptance: false,
      },
      applied: () => report(),
    };
  };
}
