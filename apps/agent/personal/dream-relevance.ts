// A preference's scope ("always", "all projects") and its preferred output
// ("a list") must not by themselves turn into a task topic. The offline
// generator may supply equivalent names. Never use those names as advice.
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const weak = new Set(
  (
    '项目 任务 用户 当前 工作 默认 每次 以后 今后 所有 任何 之前 总是 偏好 希望 助手 进行 查看 需要 要求 使用 显示 ' +
    '提供 告诉 整理 生成 准备 处理 确认 这个 这次 请问 如何 什么 可以 帮我 一下 形式 文件 清单 编号 回执 逐条 按照 汇报 ' +
    '状态 内容 结果 格式 展示 输出 信息 记录 表格 成功 最终 完成 原始 相关 具体 是否 真正 核对 检查 验证 核验 ' +
    '核查 比对 查证 查看 确认 复核 查验 验收 检验 核实 比较 对比 对照 审核 审查 ' +
    'about across all always an and are as at by can default do every for from have in into is it list me ' +
    'my of on or our please prefer prepare project show task that the this to use want with you your ' +
    'check verify review validate compare'
  ).split(' '),
);

function terms(text: string) {
  const words = new Set<string>();
  let single = '';
  for (const part of segmenter.segment(text.normalize('NFKC').toLowerCase())) {
    let word = part.segment;
    if (part.isWordLike && /^\p{Script=Han}$/u.test(word)) {
      const last = single;
      single = word;
      if (!last) continue;
      word = last + single;
    } else {
      single = '';
      if (!part.isWordLike || word.length < 2) continue;
    }
    if (/^[a-z]{4,}s$/u.test(word)) word = word.slice(0, -1);
    if (!weak.has(word) && !/^\d+$/u.test(word)) words.add(word);
  }
  return words;
}

type Topic = {
  title: string;
  summary: string;
  appliesWhen: string;
  topics?: string[];
  kind: string;
  updatedAt: string;
};

export function relevant<T extends Topic>(lessons: T[], query: string) {
  if (!query.trim() || !lessons.length) return [];
  const requested = terms(
    query.length <= 3000 ? query : query.slice(0, 2000) + '\n' + query.slice(-1000),
  );
  if (!requested.size) return [];
  const checks =
    /检验|检查|比对|核对|核实|复核|核查|验证|核验|验收|\b(?:review|verify|validate|check|compare)\b/iu.test(
      query,
    );
  const matches = (value: string) => [...terms(value)].filter((s) => requested.has(s));
  return lessons
    .flatMap((lesson) => {
      const title = matches(lesson.title);
      const scope = matches(lesson.appliesWhen);
      const aliases = lesson.kind === 'preference' ? [] : matches(lesson.topics?.join(' ') ?? '');
      const topical = new Set([...title, ...scope, ...aliases]);
      const body = matches(lesson.summary);
      // Bilingual lessons may have Chinese labels and an English verbatim
      // topic. Never let the preferred format stand in for the task.
      if (lesson.kind === 'preference' && !topical.size) {
        for (const [, subject] of lesson.summary.matchAll(
          /\b(?:for|prefer|about)\s+(.{3,80}?)(?:\s+(?:in|as|using|with|to be)\b|[.,!;]|$)/giu,
        )) {
          if (matches(subject).length >= 2) return [{ lesson, score: 2 }];
        }
      }
      if (!topical.size) return [];
      // A method should match both its subject and an action, or a second
      // facet of the request. Check verbs alone never establish a subject.
      const covered = new Set([...topical, ...body]);
      if (lesson.kind !== 'preference' && covered.size < 2 && !(checks && aliases.length))
        return [];
      if (lesson.kind === 'preference' && !scope.length && title.length < 2) return [];
      return [{ lesson, score: topical.size * 3 + scope.length + title.length + body.length }];
    })
    .sort((x, y) => y.score - x.score || y.lesson.updatedAt.localeCompare(x.lesson.updatedAt))
    .map(({ lesson }) => lesson);
}
