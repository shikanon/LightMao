import type { WorkMode } from './types.ts';

// The composer cannot consult a model. Recognise explicit lifecycle shortcuts
// here. Free-form instructions may be promoted by the model on the first turn.
export function generalRequestWorkMode(input: {
  prompt: string;
  access: 'read' | 'write';
  workMode?: WorkMode;
}): WorkMode {
  if (input.workMode) return input.workMode;
  if (input.access !== 'write') return 'act';
  const text = unquotedInstructions(input.prompt).trim().toLowerCase();
  const clauses = text
    .split(/[，,。；;！!\n]/u)
    .map((s) => s.trim())
    .filter(Boolean);
  const onlyOnce = [
    '只读',
    '只做一次',
    '只运行一次',
    '仅执行一次',
    '不要持续执行',
    '不要自动继续',
    '不需要持续执行',
    '不要持续',
    'do not continue',
    'once only',
    'read only',
  ];
  if (clauses.some((part) => onlyOnce.includes(part) || part.endsWith('方案即可'))) return 'act';
  if (
    clauses.some((c) =>
      /^(?:请|帮我|务必)?持续(?:执行|修复|迭代|改进)(?:直到|直至|到|至|，|$)/u.test(c),
    )
  )
    return 'goal';
  // Legacy shortcuts for an explicit deliverable + repair cycle. Do not
  // interpret unrelated clauses (e.g. login, push, URL, budget) as vetoes.
  const first = clauses[0] ?? '';
  if (
    !/^(?:请|帮我|please )?(?:生成|修复|实现|做|交付|创建|开发|修改|完善|重构|制作|导出|复刻|还原|implement |fix |build |create |deliver |refactor )/u.test(
      first,
    )
  )
    return 'act';
  if (
    clauses.some(
      (c) =>
        /(?:直到(?:完成|验收通过|测试通过|达标|交付)|完成为止|通过为止|不通过就继续|until (?:all )?(?:tests pass|it passes|everything passes))[.。]?$/u.test(
          c,
        ) &&
        !/(?:不要|禁止|不要再|无需|不用|不需要)(?:持续|继续|自动|执行|修复|反复|迭代|直到)/u.test(
          c,
        ),
    )
  )
    return 'goal';
  // Only complete imperative shortcuts. A document discussing a repair
  // workflow must not turn into an autonomous job because three words occur.
  const cycles = [
    '测试后修复再复测',
    '验证后修复再重新验证',
    '验收后改进再验收',
    'test then fix and retest',
  ];
  if (clauses.some((c) => cycles.includes(c))) return 'goal';
  return 'act';
}

// Quoted literals and example code are data. This is used only for local
// shortcuts before the first response. The model still sees the complete text.
export function unquotedInstructions(text: string) {
  return text.replace(
    /\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]+\x60|“[^”\n]*”|「[^」\n]*」|"[^"\n]*"/gu,
    ' ',
  );
}
