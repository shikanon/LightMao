import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import { selectJsonSourceRange } from './json-source-selection.ts';
import { replaceExactFileEdits } from './file-edit-batch.ts';

const key = z.string().min(1).max(80);
const integer = z.number().int().safe();
export const deriveSpec = z
  .object({
    left: key,
    op: z.enum(['subtract', 'add', 'multiply', 'ceilDivide']),
    right: key,
    target: z
      .string()
      .min(1)
      .max(240)
      .regex(/\.json$/iu),
    field: key,
    counts: z.array(integer.nonnegative()).min(1).max(64).optional(),
    listField: key.optional(),
  })
  .strict();
type Spec = z.infer<typeof deriveSpec>;
type Proof = { path: string; sha256: string; spec: Spec };
type Read = (path: string) => Promise<string>;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
function normalized(path: string) {
  const name = posix.normalize(path.replaceAll('\\', '/'));
  if (
    !name ||
    name.startsWith('/') ||
    name.startsWith('../') ||
    name.includes(':') ||
    name.includes('\0')
  )
    throw Error('派生计算需要项目相对路径');
  return process.platform === 'linux' ? name : name.normalize('NFC').toLowerCase();
}
function object(text: string): Record<string, unknown> {
  selectJsonSourceRange(text, '');
  const value = JSON.parse(text);
  if (!value || Array.isArray(value) || typeof value !== 'object') throw Error('需提供 JSON 对象');
  return value;
}
function ceil(n: bigint, d: bigint) {
  if (d <= 0n || n < 0n) throw Error('分组要求正容量和非负数量');
  return (n + d - 1n) / d;
}
function number(n: bigint) {
  const value = Number(n);
  if (!Number.isSafeInteger(value)) throw Error('派生值超出安全整数范围');
  return value;
}
export function deriveFields(text: string, spec: Spec) {
  const data = object(text);
  const get = (field: string) => {
    if (!Object.hasOwn(data, field) || !Number.isSafeInteger(data[field]))
      throw Error('需提供现行 JSON 的顶层安全整数列');
    return BigInt(data[field] as number);
  };
  const a = get(spec.left),
    b = get(spec.right);
  const v =
    spec.op === 'subtract'
      ? a - b
      : spec.op === 'add'
        ? a + b
        : spec.op === 'multiply'
          ? a * b
          : ceil(a, b);
  if (!!spec.listField !== !!spec.counts || spec.listField === spec.field)
    throw Error('counts 与独立的 listField 必须一起提供');
  return {
    [spec.field]: number(v),
    ...(spec.listField &&
      spec.counts && {
        [spec.listField]: spec.counts.map((n) => number(ceil(BigInt(n), v))),
      }),
  };
}

// Use only a single, unambiguous sequence explicitly present in the request.
// A missing or ambiguous sequence never supplies implicit test cases.
function requestedCounts(prompt: string) {
  const matches = [...prompt.matchAll(/(?<![\w.+-])\d+(?:\s*、\s*\d+){1,63}(?![\w.、])/gu)];
  if (matches.length !== 1 || !/各占|分别|按输入|依次|对应|每组/u.test(prompt)) return;
  const counts = matches[0][0].split('、').map(Number);
  return counts.every(Number.isSafeInteger) ? counts : undefined;
}

// A named, ordered integer grouping in a JSON delivery is a stronger
// contract than a loose request to summarize numbers. Avoid applying this
// validation to ambiguous requests, multiple outputs, or arbitrary arrays.
function orderedGroups(prompt: string, counts?: number[]) {
  if (
    !counts ||
    !/按输入(?:次序|顺序)|依次对应/u.test(prompt) ||
    !/各占多少|分成多少|需要多少|分别占/u.test(prompt)
  )
    return;
  const fields = prompt.match(
    /顶层\s*([A-Za-z_]\w*)\s*为每(?:页|组|批|箱|包|车)[^，。,;\n]{1,45}[，,]\s*([A-Za-z_]\w*)\s*为[^。，;\n]{0,32}数组/u,
  );
  const files = [...prompt.matchAll(/(?:^|[^\w./-])([\w./-]+\.json)\b/giu)];
  if (!fields || files.length !== 1 || fields[1] === fields[2]) return;
  const target = files[0][1];
  if (target.includes('..') || target.startsWith('/')) return;
  return { target: normalized(target), field: fields[1], listField: fields[2], counts };
}

export function needsDerivation(prompt: string) {
  return (
    /\.json\b/iu.test(prompt) &&
    /计算|核算|推导|派生|每组|每页|容量|配额|减去|加上|乘以|除以|\b(?:calculate|derive|capacity|quota|batch size|per page)\b/iu.test(
      prompt,
    )
  );
}

function check(text: string, fields: ReturnType<typeof deriveFields>) {
  const data = object(text);
  for (const [k, v] of Object.entries(fields)) {
    if (!Object.hasOwn(data, k) || JSON.stringify(data[k]) !== JSON.stringify(v))
      throw Error('交付字段的类型、数值或数组顺序不符。预期 ' + JSON.stringify(fields));
  }
}

/** One tool pool, one turn. Only a complete authorized read can bind a source.
 * The formula checks specific fields, never authorizes an operation or claims
 * that the whole task passed. No executing user expressions or generated code. */
export class DerivedDelivery {
  private readonly targets = new Map<string, Proof>();
  private readonly counts;
  private readonly groups;
  private readonly sources = new Set<string>();
  constructor(prompt: string) {
    this.counts = requestedCounts(prompt);
    this.groups = orderedGroups(prompt, this.counts);
  }

  // Called only for a matching host-approved memory with drift. The path
  // cannot authorize a read. A model must still request it and bind a formula.
  changed(paths: string[]) {
    for (const path of paths) {
      if (
        /\.json$/iu.test(path) &&
        !path.includes('..') &&
        !path.startsWith('/') &&
        !path.includes(':')
      )
        this.sources.add(normalized(path));
    }
  }

  bind(path: string, text: string, raw: unknown) {
    const spec = deriveSpec.parse(raw);
    const target = normalized(spec.target);
    if (!/\.json$/iu.test(path) || normalized(path) === target)
      throw Error('使用不同的 JSON 来源文件和交付文件');
    if (this.counts && spec.counts && JSON.stringify(spec.counts) !== JSON.stringify(this.counts))
      throw Error('按原请求数量与次序核算 ' + JSON.stringify(this.counts));
    if (this.groups?.target === target) {
      if (this.sources.size === 1 && !this.sources.has(normalized(path)))
        throw Error('该输入并非当前关联源。请重新核对来源，不能用历史输出替代当前配置。');
      if (
        spec.field !== this.groups.field ||
        spec.listField !== this.groups.listField ||
        !spec.counts
      )
        throw Error(
          '派生结果需包含数值字段 ' +
            this.groups.field +
            ' 与数组字段 ' +
            this.groups.listField +
            '，counts 按用户输入。',
        );
    }
    const expected = deriveFields(text, spec);
    if (this.targets.size >= 8 && !this.targets.has(target))
      throw Error('本轮派生文件数量已达上限');
    this.targets.set(target, { path, sha256: hash(text), spec });
    return { target: spec.target, expected, checkOnly: true };
  }

  async prepare(args: Record<string, unknown>, edit: boolean, read: Read) {
    if ((!this.targets.size && !this.groups) || typeof args.path !== 'string') return;
    const path = args.path;
    const key = normalized(path);
    const proof = this.targets.get(key);
    const groups = this.groups?.target === key ? this.groups : undefined;
    if (!proof && !groups) return;
    if (!proof && groups && this.sources.size === 1 && !this.sources.has(key))
      throw Error(
        '关联配置已变化，先对现行 JSON 用 read_file.derive 绑定目标、结果字段和原序 counts，再写入。',
      );
    const validate = (text: string) => {
      if (!groups) return;
      const data = object(text);
      const size = data[groups.field];
      if (!Number.isSafeInteger(size) || Number(size) <= 0) throw Error('分组大小必须为正整数');
      check(text, {
        [groups.listField]: groups.counts.map((n) => number(ceil(BigInt(n), BigInt(Number(size))))),
      });
    };
    const current = async () => {
      if (!proof) return {};
      const source = await read(proof.path);
      if (this.targets.get(key) !== proof || hash(source) !== proof.sha256)
        throw Error('来源或核算条件已变化，重新 read_file 并传 derive 核算');
      return deriveFields(source, proof.spec);
    };
    let content = args.content;
    let beforeSha: string | undefined;
    if (edit) {
      const before = await read(path);
      beforeSha = hash(before);
      if (args.expectedSha256 && args.expectedSha256 !== beforeSha)
        throw Error('交付文件已变化，请重新读取');
      content = replaceExactFileEdits(
        before,
        args.edits ?? [{ oldText: args.oldText, newText: args.newText }],
      );
    }
    if (typeof content !== 'string') throw Error('缺少交付内容');
    validate(content);
    check(content, await current());
    return {
      beforeSha,
      verify: async () => {
        const actual = await read(path);
        const fields = await current();
        validate(actual);
        check(actual, fields);
        if (actual !== content) throw Error('落盘内容与本次写入有差异，需复核');
        return proof
          ? { source: proof.path, sourceSha256: proof.sha256, verifiedFields: Object.keys(fields) }
          : { groupingOnly: true, verifiedFields: [groups!.field, groups!.listField] };
      },
    };
  }
}
