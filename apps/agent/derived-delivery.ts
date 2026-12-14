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
      .regex(/\.(?:json|[cm]?[jt]s)$/iu),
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
  if (/^(?:memory\/|MEMORY\.md$)/iu.test(name)) throw Error('不能把记忆文件当作当前交付依据');
  return process.platform === 'linux' ? name : name.normalize('NFC').toLowerCase();
}
function object(text: string): Record<string, unknown> {
  selectJsonSourceRange(text, '');
  // JSON.parse alone rounds some fractional literals to a safe integer.
  const value = JSON.parse(text, (_key, v, context?: { source?: string }) =>
    typeof v === 'number' && context?.source && !/^-?\d+$/u.test(context.source) ? null : v,
  );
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
      throw Error('left 和 right 应为现行 JSON 的顶层安全整数键名，不加斜线、引号或表达式');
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
  const matches = [...prompt.matchAll(/(?<![\w.+、-])\d+(?:\s*、\s*\d+){1,63}(?![\w.、])/gu)];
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
  if (target.includes('..') || target.startsWith('/') || /^(?:\.\/)*memory\//iu.test(target))
    return;
  const code = [
    ...prompt.matchAll(/(?:^|[^\w./-])([\w./-]+\.[cm]?[jt]s)\s*中\s*(\w+)\s*的数字/giu),
  ];
  const codePath =
    code.length === 1 &&
    code[0][2] === fields[1] &&
    !code[0][1].includes('..') &&
    !/^(?:\.\/)*memory\//iu.test(code[0][1]) &&
    !code[0][1].startsWith('/')
      ? code[0][1]
      : undefined;
  return { target, field: fields[1], listField: fields[2], counts, codePath };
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

// A textual contract for one integer literal. Never evaluate project code.
function literal(text: string, field: string) {
  if (!/^[A-Za-z_]\w*$/u.test(field)) throw Error('常量名称无效');
  const matches = [
    ...text.matchAll(
      /^[ \t]*(?:export\s+)?const[ \t]+(\w+)[ \t]*=[ \t]*(-?(?:0|[1-9]\d*))[ \t]*;[ \t]*\r?$/gmu,
    ),
  ].filter((m) => m[1] === field);
  if (matches.length !== 1) throw Error('需要唯一独立行 const ' + field + ' = 整数;');
  const m = matches[0];
  const at = m.index! + m[0].lastIndexOf(m[2]);
  return {
    value: Number(m[2]),
    replace: (n: number) => text.slice(0, at) + n + text.slice(at + m[2].length),
  };
}

/** One tool pool, one turn. Only a complete authorized read can bind a source.
 * The formula checks specific fields, never authorizes an operation or claims
 * that the whole task passed. No executing user expressions or generated code. */
export class DerivedDelivery {
  private readonly targets = new Map<string, Proof>();
  private readonly counts;
  private readonly groups;
  private readonly sources = new Map<string, string>();
  private readonly constantOnly;
  get ordered() {
    return !!this.groups;
  }
  constructor(prompt: string) {
    this.counts = requestedCounts(prompt);
    this.groups = orderedGroups(prompt, this.counts);
    this.constantOnly = /(?:仅替换|只改|仅修改)[^。；\n]{0,90}数字/u.test(prompt);
  }

  // Called only for a matching host-approved memory with drift. The path
  // cannot authorize a read. prepare requires project read access and only
  // a model-initiated complete read may bind the actual computation.
  changed(paths: string[]) {
    for (const path of paths) {
      if (
        /\.json$/iu.test(path) &&
        !path.includes('..') &&
        !path.startsWith('/') &&
        !path.includes(':') &&
        !/^(?:\.\/)*memory\//iu.test(path.replaceAll('\\', '/')) &&
        !path.includes('\0')
      )
        this.sources.set(normalized(path), path);
    }
  }

  // Check whether a single changed dependency can actually be used for this
  // operation. No source values or field names enter the tool error. Missing,
  // ambiguous and unprocessable sources do not force a stale path on the agent.
  private async needsBinding(key: string, read: Read) {
    if (this.sources.size !== 1 || this.sources.has(key)) return false;
    const [path] = this.sources.values();
    try {
      const text = await read(path);
      return (
        text.length <= 4000 &&
        Object.entries(object(text)).filter(
          ([k, v]) => k.length > 0 && k.length <= 80 && Number.isSafeInteger(v),
        ).length >= 2
      );
    } catch {
      return false;
    }
  }

  bind(path: string, text: string, raw: unknown) {
    const group = this.groups;
    // In a single ordered delivery the request already fixes both field
    // names and every test input. The model only needs to select a formula.
    const input =
      group && raw && typeof raw === 'object' && !Array.isArray(raw)
        ? {
            target: group.target,
            field: group.field,
            listField: group.listField,
            counts: group.counts,
            ...raw,
          }
        : raw;
    const spec = deriveSpec.parse(input);
    const target = normalized(spec.target);
    if (!/\.json$/iu.test(path) || normalized(path) === target)
      throw Error('读取现行 JSON 来源，target 必须是另一个交付文件');
    if (this.counts && spec.counts && JSON.stringify(spec.counts) !== JSON.stringify(this.counts))
      throw Error('按原请求数量与次序核算 ' + JSON.stringify(this.counts));
    if (group && normalized(group.target) === target) {
      if (spec.field !== group.field || spec.listField !== group.listField)
        throw Error(
          '省略 target、field、listField 和 counts。只传 derive 的 left、op、right 核算每组容量。',
        );
    }
    if (!/\.json$/iu.test(target) && (spec.counts || !/^[A-Za-z_]\w*$/u.test(spec.field)))
      throw Error('代码目标只核对一个整数常量');
    const expected = deriveFields(text, spec);
    if (this.targets.size >= 8 && !this.targets.has(target))
      throw Error('本轮派生文件数量已达上限');
    this.targets.set(target, { path, sha256: hash(text), spec });
    return { target: spec.target, expected, checkOnly: true };
  }

  async prepare(args: Record<string, unknown>, edit: boolean, read: Read) {
    if ((!this.targets.size && !this.groups) || typeof args.path !== 'string') return;
    const path = args.path;
    if (!/\.(?:json|[cm]?[jt]s)$/iu.test(path) || /^(?:\.\/)?memory\//iu.test(path)) return;
    const key = normalized(path);
    // The same binding protects both writes even when code is edited first.
    // Never let an unverified aggregate invalidate a previously correct constant.
    const companion = this.groups?.codePath && normalized(this.groups.codePath) === key;
    const bindingKey = companion ? normalized(this.groups!.target) : key;
    const proof = this.targets.get(bindingKey);
    const groups =
      this.groups && normalized(this.groups.target) === bindingKey ? this.groups : undefined;
    if (!proof && !groups) return;
    if (!proof && groups && (await this.needsBinding(key, read)))
      throw Error(
        '尚未写入。关联配置已变化，请先用 read_file 读取现行 JSON，derive 仅传 left、op、right 计算每组可用容量，源键不加斜线。代码和数组共用核算结果。',
      );
    if (companion && !proof) return;
    const code = !/\.json$/iu.test(key);
    const validate = async (
      text: string,
      fields: ReturnType<typeof deriveFields>,
      previous?: string,
    ) => {
      if (code && proof) {
        const field = proof.spec.field;
        const value = fields[field] as number;
        if (literal(text, field).value !== value) throw Error('常量应为 ' + field + ' = ' + value);
        if (this.constantOnly && (!previous || literal(previous, field).replace(value) !== text))
          throw Error('请用 edit_file 仅替换常量数字，保留其他原文。');
        return;
      }
      check(text, fields);
      if (!groups) return;
      const data = object(text);
      const size = data[groups.field];
      if (!Number.isSafeInteger(size) || Number(size) <= 0) throw Error('分组大小必须为正整数');
      if (groups.codePath && literal(await read(groups.codePath), groups.field).value !== size)
        throw Error('交付值与当前代码常量不一致，请先核对现行来源并校准代码');
      check(text, {
        [groups.listField]: groups.counts.map((n) => number(ceil(BigInt(n), BigInt(Number(size))))),
      });
    };
    const current = async () => {
      if (!proof) return {};
      const source = await read(proof.path);
      if (this.targets.get(bindingKey) !== proof || hash(source) !== proof.sha256)
        throw Error('来源或核算条件已变化，重新 read_file 并传 derive 核算');
      const values = deriveFields(source, proof.spec);
      if (companion) return { [proof.spec.field]: values[proof.spec.field] };
      return values;
    };
    let content = args.content;
    let beforeSha: string | undefined;
    let before: string | undefined;
    if (edit) {
      before = await read(path);
      beforeSha = hash(before);
      if (args.expectedSha256 && args.expectedSha256 !== beforeSha)
        throw Error('交付文件已变化，请重新读取');
      content = replaceExactFileEdits(
        before,
        args.edits ?? [{ oldText: args.oldText, newText: args.newText }],
      );
    }
    if (typeof content !== 'string') throw Error('缺少交付内容');
    await validate(content, await current(), before);
    return {
      beforeSha,
      verify: async () => {
        const actual = await read(path);
        const fields = await current();
        await validate(actual, fields, before);
        if (actual !== content) throw Error('落盘内容与本次写入有差异，需复核');
        return proof
          ? { source: proof.path, sourceSha256: proof.sha256, verifiedFields: Object.keys(fields) }
          : { groupingOnly: true, verifiedFields: [groups!.field, groups!.listField] };
      },
    };
  }
}
