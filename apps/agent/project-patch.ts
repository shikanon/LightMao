import { resourcePath } from './resource-leases.ts';
import { projectPathPartBlocked } from './missing-directory-observation.ts';

export const maxProjectPatchBytes = 128_000;
export const maxProjectPatchPaths = 16;
const maxHunks = 128;

type Hunk = { anchors: string[]; lines: string[]; eof: boolean };
type Operation =
  | { kind: 'add'; path: string; text: string }
  | { kind: 'delete'; path: string }
  | { kind: 'update'; path: string; moveTo?: string; hunks: Hunk[] };
export type ProjectPatchChange = { path: string; before: string | null; after: string | null };

function checkText(value: string, label: string) {
  if (
    typeof value !== 'string' ||
    value.length > maxProjectPatchBytes ||
    Buffer.byteLength(value) > maxProjectPatchBytes
  )
    throw Error(`${label}最多 ${maxProjectPatchBytes} UTF-8 字节`);
  if (/[\0\p{Cs}]|\r(?!\n)/u.test(value)) throw Error(`${label}需要有效的 LF 或 CRLF 文本`);
}

// Keep path identities stable across policy checks, preflight and Windows/macOS
// filesystems. The worker still checks project access, links and file versions.
function reservePath(path: string, paths: string[]) {
  if (paths.length >= maxProjectPatchPaths)
    throw Error(`补丁最多涉及 ${maxProjectPatchPaths} 个路径，移动占两个路径`);
  if (
    resourcePath(path)
      .split('/')
      .some(
        (part) =>
          !part ||
          part.trim() !== part ||
          Buffer.byteLength(part) > 255 ||
          projectPathPartBlocked(part) ||
          /[<>:"|?*\\\p{Cc}\u2028\u2029]|\.$|~\d+(?:\.|$)/u.test(part) ||
          /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?: *\.|$)/i.test(part),
      )
  )
    throw Error('补丁只允许项目内的普通相对路径，使用 / 分隔');
  const key = path.normalize('NFC').toUpperCase();
  if (
    paths.some((previous) => {
      const other = previous.normalize('NFC').toUpperCase();
      return key === other || key.startsWith(other + '/') || other.startsWith(key + '/');
    })
  )
    throw Error(`补丁路径重复或冲突，合并同文件修改后重试（${path}）`);
  paths.push(path);
}

function parsePatch(patch: string) {
  checkText(patch, '补丁');
  const lines = patch.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  if (lines[0] !== '*** Begin Patch' || lines.pop() !== '*** End Patch')
    throw Error('补丁需要 *** Begin Patch 和 *** End Patch');
  const paths: string[] = [],
    operations: Operation[] = [];
  let i = 1,
    hunkCount = 0;
  while (i < lines.length) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/u.exec(lines[i++]);
    if (!header) throw Error(`补丁第 ${i} 行应为 Add、Update 或 Delete File 标记`);
    const [, action, path] = header;
    reservePath(path, paths);
    if (action === 'Delete') {
      operations.push({ kind: 'delete', path });
    } else if (action === 'Add') {
      const added: string[] = [];
      while (lines[i]?.startsWith('+')) added.push(lines[i++].slice(1));
      if (!added.length) throw Error(`新增文件需要以 + 开头的内容行（${path}）`);
      operations.push({ kind: 'add', path, text: added.join('\n') + '\n' });
    } else {
      let moveTo: string | undefined;
      const move = '*** Move to: ';
      if (lines[i]?.startsWith(move)) {
        moveTo = lines[i++].slice(move.length);
        reservePath(moveTo, paths);
      }
      const hunks: Hunk[] = [];
      while (lines[i]?.startsWith('@@')) {
        if (++hunkCount > maxHunks) throw Error(`补丁最多包含 ${maxHunks} 个修改块`);
        const anchors: string[] = [];
        if (lines[i] === '@@') i++;
        else
          while (lines[i]?.startsWith('@@ ')) {
            const anchor = lines[i++].slice(3);
            if (!anchor.trim()) throw Error('@@ 后请提供精确上下文，或仅使用 @@');
            if (anchors.length >= 8) throw Error('单个修改块最多包含 8 行 @@ 定位信息');
            anchors.push(anchor);
          }
        const changes: string[] = [];
        while (i < lines.length && /^[ +\-]/.test(lines[i])) changes.push(lines[i++]);
        if (!changes.some((line) => line[0] !== ' '))
          throw Error(`补丁第 ${i + 1} 行附近的 @@ 缺少 + 或 - 修改行`);
        const eof = lines[i] === '*** End of File';
        hunks.push({ anchors, lines: changes, eof });
        if (eof) {
          i++;
          break;
        }
      }
      if (!hunks.length && !moveTo) throw Error(`更新文件缺少 @@ 修改块（${path}）`);
      operations.push({ kind: 'update', path, moveTo, hunks });
    }
  }
  if (!operations.length) throw Error('补丁没有文件操作');
  return { paths, operations };
}

export function patchPaths(patch: string): string[] {
  return parsePatch(patch).paths;
}

// Match every hunk against the same original, including context. New text
// cannot become an anchor for a later hunk. Surround lines with LF sentinels
// so a match never starts or ends in the middle of a source line.
function update(path: string, before: string, hunks: Hunk[]) {
  if (!hunks.length) return before; // Pure move.
  const bom = before.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = before.slice(bom.length);
  const eol = body.match(/\r?\n/)?.[0] || '\n';
  const source = body ? body.split(/(?<=\n)/) : [];
  const lineAt = new Map<number, number>();
  let original = '\n';
  for (let i = 0; i < source.length; i++) {
    lineAt.set(original.length - 1, i);
    original += source[i].replace(/\r?\n$/, '') + '\n';
  }

  const unique = (pattern: string, from: number, eof = false) => {
    const token = '\n' + pattern + '\n';
    const position = eof ? original.length - token.length : original.indexOf(token, from);
    if (position < from || (eof && !original.endsWith(token)))
      throw Error(`未匹配补丁原文，请重新读取 ${path} 并核对上下文和缩进`);
    if (!eof && original.indexOf(token, position + 1) >= 0)
      throw Error(`补丁原文不唯一，请为 ${path} 增加上下文`);
    return position;
  };

  let cursor = 0,
    lastAdded = false;
  const output: string[] = [];
  for (const { anchors, lines, eof } of hunks) {
    let from = 0;
    for (const anchor of anchors) from = unique(anchor, from) + anchor.length + 1;
    const old = lines.filter((line) => line[0] !== '+').map((line) => line.slice(1));
    const next = lines.filter((line) => line[0] !== '-').map((line) => line.slice(1));
    if (old.length === next.length && old.every((line, i) => line === next[i]))
      throw Error(`补丁修改块没有变化（${path}）`);
    if (!old.length && !source.length && hunks.length > 1)
      throw Error(`空文件的插入需要合并为一个修改块（${path}）`);
    if (!old.length && source.length && !eof)
      throw Error(`插入时请提供相邻原文，或使用 *** End of File 明确追加（${path}）`);
    // Some callers split a newline-terminated file on LF and send the resulting
    // empty tail as a context line. Accept it only at the physical end of the
    // last hunk when no literal match exists. Still require a unique full-line
    // match and never discard an addition, deletion or actual empty line.
    const pattern = old.join('\n');
    const terminatorContext =
      lines === hunks.at(-1)!.lines &&
      lines.at(-1) === ' ' &&
      old.length > 1 &&
      old.at(-2) !== '' &&
      body.endsWith('\n') &&
      original.endsWith('\n' + pattern) &&
      !original.includes('\n' + pattern + '\n', from);
    const target = terminatorContext ? pattern.slice(0, -1) : pattern;
    const start = old.length ? lineAt.get(unique(target, from, eof))! : source.length;
    if (start < cursor) throw Error(`补丁原文重叠或顺序错误，请按原文件顺序提交（${path}）`);
    if (start > cursor) {
      output.push(source.slice(cursor, start).join(''));
      lastAdded = false;
    }
    cursor = start;
    for (const line of terminatorContext ? lines.slice(0, -1) : lines) {
      if (line[0] === ' ') {
        output.push(source[cursor++]);
        lastAdded = false;
      } else if (line[0] === '-') cursor++;
      else {
        if (output.length && !output.at(-1)!.endsWith('\n')) output.push(eol);
        output.push(line.slice(1) + eol);
        lastAdded = true;
      }
    }
  }
  if (cursor < source.length) output.push(source.slice(cursor).join(''));
  else if (body && !body.endsWith('\n') && lastAdded) {
    const last = output.pop()!;
    output.push(last.slice(0, -eol.length));
  }
  return bom + output.join('');
}

/** Pure preflight. No writes take place until the caller has the complete plan.
 * A reader must return null only for a missing path, and throw for other errors. */
export async function planProjectPatch(
  patch: string,
  read: (path: string) => Promise<string | null>,
): Promise<ProjectPatchChange[]> {
  const { operations } = parsePatch(patch);
  const changes: ProjectPatchChange[] = [];
  for (const operation of operations) {
    const { path } = operation;
    const before = await read(path);
    if (operation.kind === 'add') {
      if (before !== null) throw Error(`新增目标已存在，请回读后改用 Update File（${path}）`);
      changes.push({ path, before, after: operation.text });
      continue;
    }
    if (before === null) throw Error(`补丁原文件不存在（${path}）`);
    checkText(before, path);
    if (operation.kind === 'delete') {
      changes.push({ path, before, after: null });
      continue;
    }
    const after = update(path, before, operation.hunks);
    checkText(after, path);
    if (operation.moveTo) {
      if ((await read(operation.moveTo)) !== null)
        throw Error(`移动目标已存在（${operation.moveTo}）`);
      changes.push({ path: operation.moveTo, before: null, after }, { path, before, after: null });
    } else {
      if (after === before) throw Error(`补丁没有变化（${path}）`);
      changes.push({ path, before, after });
    }
  }
  return changes;
}
