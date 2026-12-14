import { isLocalIntent } from './memory-intent.ts';

export type ProjectMemoryCorrection = {
  subject: string;
  previous?: string;
  current: string;
  start: number;
  end: number;
};

const futureRule = /^(?:以后|今后|从现在起|从现在开始)[，,\s]*(?:本项目(?:的)?|这个项目(?:的)?)?(.{1,100}?)(?:请)?(?:一律|统一|都|固定|默认)(?:改用|采用|使用|用)\s*(.+)$/u;
const background = /^(?:[这此下]段(?:仅是|只是|是)?|补充)?(?:背景|附注|补充说明)/u;
const ambiguousBackground = /[\r\n\u2028\u2029?？不别勿没否未禁撤]|\d+\.\d+|(?:更正|纠正|示例|举例|假设|如果|仅供|取消|作废|无效|无需|引用|转述|仍用|继续用|改用|改为|请记住|ignore|example|correction|cancel|don't|\bnot\b)/iu;

export function isProjectMemoryDeclaration(text: string): boolean {
  return /^(?:请记住|项目记忆|Remember)\s*[:：]/iu.test(text.trim()) || futureRule.test(text.trim());
}

/** Only explicit, standalone declarations in a real user's message enter the intake. */
export function parseProjectMemoryCorrection(text: string): ProjectMemoryCorrection | undefined {
  if (isLocalIntent(text)) return;
  const body = text.trimStart();
  const start = text.length - body.length;
  // An apparent directive on the first line can be withdrawn or qualified below it.
  const trimmed = body.split(/[\r\n\u2028\u2029]/u, 1)[0].trimEnd();
  if (trimmed.length < 8 || trimmed.length > 600 || /[?？]|(?:假如|如果|例如|也许|举例|假设|比如|示例|仅供|是否|据说)/u.test(trimmed)) return undefined;
  const change = trimmed.match(/^(?:更正|纠正|Correction)\s*[:：]\s*(.+)$/iu)?.[1];
  const tail = body.slice(trimmed.length).trim();
  // A labelled background note may accompany a correction for review. A
  // second directive, quote or qualification is not unambiguous evidence.
  if (tail && (!change || !background.test(tail) || ambiguousBackground.test(tail))) return;
  // Never persist an execution request as part of an assigned value.
  // A clearly separated task can follow a complete, explicit assignment.
  const mixed = trimmed.match(/^((?:请记住|项目记忆|Remember)\s*[:：]\s*[^，,。；;=：:]{1,60}\s*[=：:]\s*[\p{L}\p{N}_./+@-]{1,100})[，,；;。]\s*(?:并且?|再|然后|同时|请|and\s+|then\s+)?(?:请)?(?:写入|生成|修改|创建|更新|保存到|导出|读取|检查|write\b|generate\b|edit\b)/iu);
  if (mixed) {
    if (/撤销|勿记|不要记|别记|取消|作废|无效|do not remember|forget/iu.test(trimmed)) return;
    return parseProjectMemoryCorrection(text.slice(0, start + mixed[1].length));
  }
  const remember = trimmed.match(/^(?:请记住|项目记忆|Remember)\s*[:：]\s*(.+)$/iu)?.[1];
  const transition =
    change?.match(/^(.{1,100}?)\s*从\s*(.+?)\s*(?:改为|改成|更正为)\s*(.+)$/u) ??
    change?.match(/^(.{1,100}?)\s+from\s+(.+?)\s+to\s+(.+)$/iu);
  const assignment =
    trimmed.match(futureRule) ??
    remember?.match(/^(.{1,100}?)\s*[:：=]\s*(.+)$/u) ??
    (remember && !/(?:勿|禁|不|别|从未|无法|避免|能否|可以吗)/u.test(remember)
      ? remember.match(/^([^，。；、:：=]{2,80}?)(?:统一|默认|一律)?(?:改用|使用|采用|用)\s*([a-z0-9@_./+~:$-]+(?: [a-z0-9@_./+~:$-]+){0,15})。?$/iu)
      : null) ??
    change?.match(/^(.{1,100}?)\s*(?:应为|改为|改用|更正为|[:：=])\s*(.+)$/u);
  if (!transition && !assignment) return undefined;
  const subject = (transition?.[1] ?? assignment![1]).trim()
    .replace(/^(?:现在|以后|今后|从现在起)\s*/u, '')
    .replace(/(?:一律|统一|都)\s*$/u, '').trim();
  const previous = transition?.[2].trim();
  const current = (transition?.[3] ?? assignment![2]).trim().replace(/[。；;]$/u, '');
  if (!subject || !current || !/[\p{L}\p{N}]/u.test(subject) || current === previous)
    return undefined;
  return { subject, previous, current, start, end: start + trimmed.length };
}

/** Inline, first-person development observations can suggest a note. Only the
 * standalone declaration path can publish or retire an existing rule. */
export function parseProjectMemoryObservation(text: string) {
  if (isLocalIntent(text) || text.length > 12_000 || /(?:以下|下面|这是|引用|转述).{0,30}(?:材料|文档|示例|反馈|原话|建议|日志|代码|粘贴的记录)|(?:文档|日志|示例|原文|对方|另一个\s*Agent).{0,12}(?:写道|提到|指出|如下|[：:])/iu.test(text))
    return;
  let offset = 0;
  let fence = '';
  for (const line of text.split('\n')) {
    const start = offset + line.length - line.trimStart().length;
    offset += line.length + 1;
    const trimmed = line.trim();
    const delimiter = trimmed.match(/^(\x60{3,}|~{3,})/u)?.[1];
    if (delimiter) {
      if (!fence) fence = delimiter;
      else if (delimiter[0] === fence[0] && delimiter.length >= fence.length) fence = '';
      continue;
    }
    if (fence || /^ {4}|^\t/u.test(line) || trimmed.length < 8 || trimmed.length > 600 ||
        /^[>\-*“「"'\x60]/u.test(trimmed) || /[?？]|(?:举例|比如|也许|好像|据说)/u.test(trimmed))
      continue;
    const explicit = parseProjectMemoryCorrection(trimmed);
    const avoid = trimmed.match(/^(?:不对[，,、 ]*|以后[，,、 ]*|今后[，,、 ]*)(?:别再?|不要再?)(?:调用?|使用|用|走|改|编辑)\s*(.+?)(?:[，,。！!]|$)/u);
    // Never rescue a rejected first-line directive as an active observation.
    // A concluding first-person observation may still follow genuine context.
    if (explicit || avoid) {
      if (text.slice(offset).trim()) return;
      return { title: explicit?.subject ?? avoid![1].trim().slice(0, 100), claim: trimmed,
        start, end: start + trimmed.length };
    }
  }
}

export function transientMemoryFact(subject: string, current: string) {
  return isLocalIntent(subject) || isLocalIntent(current) || /(?:当前|本次|这次|正在|此刻).{0,10}(?:运行\s*ID|进程号|PID|分支名|分支|日志末行|工作目录|端口占用)/iu.test(subject) ||
    /(?:文件|模块).{0,48}(?:目前|当前|现在).{0,6}(?:导出|包含如下)/u.test(subject + current);
}
