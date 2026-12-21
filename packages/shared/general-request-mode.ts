import type { WorkMode } from './types.ts';

/** Persistent work consumes additional requests. Infer it only for a concrete deliverable
 * with clear permission to continue or an explicit implement/test/repair cycle. */
export function generalRequestWorkMode(input: {
  prompt: string;
  access: 'read' | 'write';
  workMode?: WorkMode;
}): WorkMode {
  if (input.workMode) return input.workMode;
  const text = input.prompt.trim();
  if (
    input.access !== 'write' ||
    /只读|仅(?:分析|讨论|建议|检查|评审)|只(?:分析|讨论|给|看|检查|回答|解释|运行一次)|方案即可|先别|不要|禁止|不必|无需|不需要|不允许|别自动|只做一次|如何|怎么|是否|[？?]|浏览器|电脑操作|登录|操作系统|下载|付款|发布到|发送给|上传到|https?:\/\/|\b(?:browser|download|login|publish|read.only|how|only|never|without|don't|do not)\b/iu.test(
      text,
    )
  )
    return 'act';
  const produce =
    /生成|修复|实现|做(?:一|个)|交付|创建|开发|修改|重构|制作|导出|复刻|还原|\b(?:implement|fix|build|create|deliver|refactor)\b/iu.test(
      text,
    );
  const deliverable =
    /文件|报告|项目|工程|网页|网站|首页|页面|程序|功能|脚本|代码|表格|演示文稿|文档|数据集|\.(?:html?|js|ts|csv|json|pdf|pptx)\b|\b(?:project|app|report|website|script|file|code)\b/iu.test(
      text,
    );
  const until =
    /直到.{0,24}(?:通过|达标|完成|交付)|持续(?:执行|修复|迭代|改进)|完成为止|通过为止|不通过就继续|\buntil (?:.{0,30})(?:pass(?:es)?|done|complete)\b/iu.test(
      text,
    );
  const loop =
    /(?:测试|验证|验收|复查|检查).{0,28}(?:修复|修正|改进|迭代).{0,20}(?:复测|重新验证|再测|复验|再验收|再次测试)|\btest\b.{0,24}\bfix\b.{0,24}\bretest\b/isu.test(
      text,
    );
  return produce && deliverable && (until || loop) ? 'goal' : 'act';
}
