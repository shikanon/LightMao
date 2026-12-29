import { randomUUID } from 'node:crypto';
import type { Project } from '../../../packages/shared/types.ts';
import type { WorkAction } from '../../../packages/shared/personal-agent.ts';
import { type Account, type RecordMessage, type Work, type WorkTarget, reject } from './account.ts';
import type { Assignment } from './model.ts';

export const containsCredentials = (text: string) =>
  /(?:\b(?:access[_ -]?token|password|api[_ -]?key|secret|cookie)|验证码|密码|私钥|密钥)\s*[:=：]\s*["']?[^\s]{4,}|-----BEGIN [\w ]*PRIVATE KEY|\bbearer\s+[a-z0-9._-]{12,}|\bsk-[a-z\d_-]{12,}/i.test(
    text,
  );
export const normalize = (s: string) =>
  s
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s「」『』"'“”]+/g, '');
export const shortAgree =
  /^(?:好(?:的|啊|呀)?|行|对|是的|可以|同意|确认|ok|yes|批准|执行吧|开始吧)[!！。.\s]*$/i;
// Directive checks only narrow a structured proposal. Quoted UI labels, code
// and project names must not become commands or erase the user's other steps.
function directiveText(input: string) {
  return input.normalize('NFKC').replace(/(?<=\d),(?=\d{3}\b)/g, '').replace(/「[^」\n]+」|『[^』\n]+』|“[^”\n]+”|"[^"\n]+"|`[^`\n]+`/g, '□');
}
const clauses = (text: string) => directiveText(text).split(/[,。;!！?？\n]/u).map(s => s.trim()).filter(Boolean);

export function discussionOnly(input: string) {
  return clauses(input).some(part =>
    /(?:只|仅)(?:需要|要|给我|给|出|讨论|做|聊聊|看看|提供|看|讲|列|说)?(?:一下|一份|一个|下|个|出)?(?:设计|开发|实现|技术|具体|可行性)?(?:方案|思路|计划|建议|讨论|聊聊)(?:即可|就行|就好|为止)?$/u.test(part) ||
    /(?:不(?:需要|要|用|必|许)?|别|禁止|无需)(?:直接|真的|马上|替我|代我)?(?:动手|操作|开工|派发|安排会话|执行|实施|开发|开始|创建会话|开会话|启动会话|建项目|创建项目|安排)(?:任何(?:操作|任务|工作)|本次任务|这个任务|项目|了|吧)?$/u.test(part) ||
    /随口(?:聊|说)|只(?:是)?(?:想)?(?:问问|聊聊|讨论)|别替我(?:写|做)|我(?:想|要)自己(?:做|写|练)|\b(?:just discuss|plan only|(?:don't|do not) (?:start|implement|execute)(?: anything)?)\.?$/i.test(part));
}

// Run before any provider call, including messages with attachments. A price
// in ad copy, a procurement plan or a named project is not an execution fee.
export function agentSpendLimit(input: string) {
  return clauses(input).some(part => {
    const cap = /(?:预算|上限|最多(?:花|用|消耗)?|不超过|不要超过|不得超过|至多|限额|控制在|限制在|at most|no more than|budget|cap)/i;
    const units = /[¥$€]\s*\d|\d[\d,.]*\s*(?:元|块钱|美元|猫粮|tokens?\b|美金)/i;
    if (!cap.test(part) || !units.test(part)) return false;
    const charge = /(?:模型|工具|推理|调用|agent|token|api)\s*(?:调用)?\s*(?:费(?:用)?|成本|开销|花费|预算|扣费|消耗)|(?:本次|这次|当前)(?:执行|任务|会话|委托)(?:总共|合计|一共)?(?:最多花|最多用|费用|花费|预算|不超)|\b(?:api|model|agent) (?:costs?|fees?|budget)\b/i;
    if (charge.test(part) || /\d\s*(?:猫粮|tokens?\b)|tokens?\s*(?:限额|上限|最多|消耗|不超过)/i.test(part)) return true;
    // Preserve explicit shared execution caps even if no provider is named.
    return /^(?:请|这|请把)?(?:[两二三四五六七八九十多几各全]|\d+)(?:个)?(?:项目|任务|委托|会话)(?:总共|合计|一共)(?:最多花|最多用|预算|不超过)/u.test(part);
  });
}
export const wantsConfirmation = (text: string) =>
  /(?:等|待|经|让我|先给我).{0,12}(?:确认|同意|批准|审[批核]|过目|看完|看过)|确认后|先问我|等我说|wait for (?:my )?(?:approval|confirmation)/i.test(
    directiveText(text),
  );
export const wantsResearch = (text: string) =>
  clauses(text).some(part =>
    /(?:只|仅)(?:做|帮我)?(?:调研|检查|核查|调查|分析|查一下|审查|研究|评估)|只读(?:调研|检查|分析)|(?:仅限|只需)只读|\bresearch only\b/i.test(part) ||
    /(?:不|别|禁止|无需)(?:要|用)?(?:动|改|修改|写入|写|更改)(?:任何|项目|本地)?(?:文件|项目|内容|工程)(?:了|即可)?$/u.test(part));
const sensitiveVerb =
  /(?:上传|推送|部署|上线|转账|付款|支付|发给|发送|发布|删除|联系|购买|\b(?:publish|deploy|pay|push|upload|send|delete|purchase)\b)/gi;
export function operations(input: string) {
  const text = input.normalize('NFKC').toLowerCase();
  const found = new Set<string>();
  for (const match of text.matchAll(sensitiveVerb)) {
    const verb = match[0];
    const before = text.slice(0, match.index).trimEnd();
    const after = text.slice(match.index + verb.length).trimStart();
    const negative =
      /(?:不|别|禁止|不允许|不要|不能|不可|不做|无需|暂不|没有|未|避免|不得|严禁|不需要|不许|不涉及|勿|do not|don't|no|never)(?:直接|自动|对外|实际|擅自|主动|任何|进行|执行|实际执行|再|真实)*$/.test(
        before,
      );
    const noun =
      /^(?:按钮|功能|界面|组件|脚本|文档|窗口|入口|页面|菜单|弹窗|模块|接口|控件|文案|策略|权限|选项|流程说明|失败原因|进度条|日志|状态|记录|队列|列表|错误提示|示例|开关|测试用例|button\b|component\b|widget\b)/.test(
        after,
      );
    if (!negative && !noun) found.add(verb);
  }
  return found;
}
const imperative =
  /(?:请|帮我|麻烦|给我|帮忙|需要你|交给你|动手|开始|安排|去做|继续|执行|新建|创建|建个|建一|开发|实现|增加|更新|完善|修复|修改|改成|做一|做个|写一|写个|生成|完成|导出|整理|验证|调查|检查|审查|调研|搜索|查一下|测试|设计|转换|制作|落地|处理|优化|重做|加一|加个|加入|让.{0,16}会话|再加|只改|按.{0,16}做|\b(?:please|create|build|implement|fix|start|research|investigate|add|make|change|update|run|write)\b)/i;
const tentative =
  /(?:是不是|怎么样|可不可以|行不行|如何|你觉得|你认为|假如|假设|考虑一下|如果有一天|能不能|能否|有没有|我想了解|想知道|你会|怎么做|想聊|建议吗|以后有空|也许|有机会|有一天|希望以后|可以吗|吗[?？]?$|[?？]$|\b(?:what if|how (?:would|can|to)|should we|can you)\b)/i;

export function gates(text: string) {
  const confirm = wantsConfirmation(text);
  const research = wantsResearch(text);
  const discuss =
    discussionOnly(text) ||
    /(?:提醒我|到时(?:候)?再|等.{1,16}(?:之后|以后|完成|结束)再|有空再|明天再|下周再|有时间再)/.test(text);
  const risky = operations(text).size > 0;
  const doubtful =
    !imperative.test(text) ||
    tentative.test(text) ||
    (/^(?:我想|我希望|我有个想法)/.test(text) && !/(帮我|请|给我|开始|交给)/.test(text));
  return { discuss, research, confirm: confirm || risky || doubtful };
}
export function controlIntent(text: string): WorkAction | undefined {
  const phrase = normalize(text);
  // Control words inside a feature request, a quoted command, or a question
  // do not confer authority to interrupt unrelated work.
  if (
    text.length > 110 ||
    /[?？]|怎么|如何|为什么|能否|如果|有没有|可不可以|说到|提到|暂停电脑|关闭历史|暂停记录|按钮|功能|支持|文案|命令|报错|逻辑|举例|方案|需求|实现|开发|设计|增加|添加|改成|改为|不要再问|授权|通讯应用|获取信息|断开连接|订阅|闹钟|通知|取消订单|讲讲|说明一下|比较一下|讨论|暂时不想|翻译|解释/.test(
      text,
    ) ||
    /(?:暂停|取消|停止|继续|重试)\s*(?:开关|接口|页面|状态|组件|图标|权限|条件|描述|事件|问题|原因|失败|提示|提醒|动作|时候|之后|如何)/.test(
      text,
    ) ||
    /(?:不要|别|不许|不用|不能|无需|没有让你|不想)(?:先|再|现在)?(?:停止|暂停|取消|重试|继续|接管)/.test(
      phrase,
    ) ||
    /\b(?:don't|do not|never) (?:stop|cancel|pause|resume)\b/i.test(text)
  )
    return;
  if (/^(?:我(?:自己|亲自)来(?:吧)?|交给我|我来接管|我接管|take over)[。！\s]*$/i.test(text))
    return 'takeover';
  if (/(?:暂停|先停(?!止)|停一下|先别做|先等等|挂起|\bpause\b)|^等一下[。！\s]*$/i.test(text))
    return 'pause';
  if (
    /(?:取消|停止|停掉|终止|不用做了|不做了|别做了|别再做|算了|^停[。！\s]*$|\b(?:stop|cancel)\b)/i.test(
      text,
    )
  )
    return 'cancel';
  if (
    /^(?:请|帮我|那就|现在|可以)?(?:恢复|继续|接着)(?:执行|开始|做|刚才的工作|刚才的任务|任务|.{1,35}(?:的任务|项目|委托|的工作))?(?:吧|了)?[。！\s]*$/i.test(
      text,
    ) ||
    /^resume\b/i.test(text)
  )
    return 'resume';
  if (/^(?:请|帮我)?(?:重试|再试一次|重新执行|retry\b)(?:吧)?[。！\s]*$/i.test(text))
    return 'retry';
}
export const ordinal = (text: string) => {
  const m = text.match(/第\s*([一二三四五六七八九十两\d])\s*(?:个|项|条|件|份|组|步)/);
  if (!m) return;
  return Number(m[1]) || (m[1] === '两' ? 2 : '一二三四五六七八九十'.indexOf(m[1]) + 1);
};
export function chooseWorks(candidates: Work[], message: RecordMessage | undefined, text: string) {
  if (!candidates.length) return [];
  const index = ordinal(text);
  const ids = message?.workIds;
  const sameRevision = (w: Work) => !message?.revisions || message.revisions[w.id] === w.revision;
  if (index) return ids ? candidates.filter((w) => sameRevision(w) && w.id === ids[index - 1]) : [];
  const explicit = candidates.filter((w) =>
    [w.title, w.projectName].some((name) => name && namesProject(text, name)),
  );
  if (explicit.length) return explicit;
  if (/(?:全部|所有|全都|都停|一起停|all\b)/i.test(text)) return candidates;
  const target = normalize(text).replace(
    /先别做|停一下|再试一次|我自己来|我亲自来|我来接管|请你|麻烦|帮我|请|把|将|让|给我|先|停一下|暂停|停掉|停止|取消|终止|挂起|先别做|别做了|别再做|不做了|不用做了|算了|接着|继续|恢复|任务|委托|项目|刚才|这个|这项|那个|那项|上一个|当前|还在|工作|执行|一下|吧|了|的|现在|我来接管|我接管|我自己来|我亲自来|交给我|我来|重试|重新|再试一次|takeover|stop|cancel|pause|resume|retry|[。！!，,]/g,
    '',
  );
  if (target && target !== '停' && target !== '做' && target !== '开始' && target !== '等')
    return [];
  if (ids?.length === 1) return candidates.filter((w) => sameRevision(w) && w.id === ids[0]);
  if (ids?.length) return [];
  return candidates.length === 1 ? candidates : [];
}
export function namesProject(text: string, name: string) {
  const key = normalize(name);
  if (!key) return false;
  if (!/^[\x00-\x7f]+$/.test(key)) return normalize(text).includes(key);
  const word = name
    .trim()
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s+/g, '\\s*');
  return new RegExp('(?:^|[^a-z0-9_])' + word + '(?=$|[^a-z0-9_])', 'i').test(
    text.normalize('NFKC'),
  );
}
const conflict = (message: string) => reject(409, message);
export function resolveTarget(
  a: Account,
  projects: Project[],
  item: Assignment,
  source: string,
  prior?: Work,
): WorkTarget {
  const name = item.projectName.trim() || prior?.projectName || '临时工作';
  if (/[\/\\\n\r\0]/.test(name))
    return conflict('请告诉我项目名称。指定本机目录时，请先通过项目管理选择该目录。');
  const needle = normalize(name);
  const same = projects.filter((p) => normalize(p.name) === needle);
  const ref = item.projectId || prior?.projectId;
  const pointed = ref ? projects.find((p) => p.id === ref) : undefined;
  const path = projects
    .filter((p) => p.root && source.includes(p.root))
    .filter(
      (p) =>
        !projects.some(
          (sub) => sub !== p && sub.root.startsWith(p.root + '/') && source.includes(sub.root),
        ),
    );
  const declared = projects.filter(
    (p) =>
      namesProject(source, p.name) &&
      (source.includes('「' + p.name + '」') ||
        source.includes('“' + p.name + '”') ||
        normalize(source).includes(normalize(p.name) + '项目') ||
        normalize(source).includes('项目' + normalize(p.name))),
  );
  if (
    !path.length &&
    declared.length &&
    !declared.some((p) => normalize(p.name) === needle || p.id === ref)
  )
    return conflict(
      '你提到了「' + declared[0].name + '」，与拟交办的项目不一致。我需要先核对接收项目。',
    );
  if (path.length > 1) return conflict('这段要求涉及多个项目目录，请分别说明每个项目要交付什么。');
  if (ref && !pointed) return conflict('原来的项目已不可用，请在项目管理里核对绑定后再继续。');
  if (pointed && item.projectName && normalize(pointed.name) !== needle)
    return conflict('项目名称和已有项目的引用不一致。你想安排在哪个项目？');
  if (prior && item.projectId && prior.projectId !== item.projectId)
    return conflict('这会改变原委托的项目，请明确说要另开哪一项工作。');
  if (
    path[0] &&
    ((ref && ref !== path[0].id) || (same.length && !same.some((s) => s.id === path[0].id)))
  )
    return conflict('名称与目录指向不同项目，请确认要用哪个目录。');
  if (same.length > 1 && !path.length && !prior)
    return conflict(
      '有几个同名项目。请回复要用的目录。\n' +
        same
          .slice(0, 6)
          .map((p) => '• ' + p.root)
          .join('\n'),
    );
  const p = path[0] || pointed || same[0];
  if (p) {
    if (p.status === 'archived' || p.access === 'revoked')
      return conflict(
        '「' + p.name + '」已经归档或断开。请先在项目管理中恢复原项目，我不会另建同名副本。',
      );
    if (p.access === 'read' && item.intent !== 'research')
      return conflict('「' + p.name + '」目前只读。请先恢复读写权限，或者只安排调研。');
    return { projectId: p.id, projectName: p.name, projectRevision: p.revision, root: p.root };
  }
  const similar = projects.filter(
    (p) =>
      normalize(p.name).length >= 2 &&
      (normalize(p.name).includes(needle) || needle.includes(normalize(p.name))),
  );
  const fresh = /(?:新建|创建|全新|从零|新项目|另起|新做|新开|开个|建个|create|new project)/i.test(
    source,
  );
  if (!fresh && similar.length)
    return conflict(
      '已经有名称相近的项目 ' +
        similar
          .slice(0, 3)
          .map((p) => '「' + p.name + '」')
          .join('、') +
        '。是用其中一个，还是新建「' +
        name +
        '」？',
    );
  if (
    !fresh &&
    /(?:修复|修改原|原来的|现有|原项目|已有项目|之前的项目|改一下|bug|fix|existing project)/i.test(
      source,
    )
  )
    return conflict('没找到要修改的原项目。请告诉我登记的项目名，或先在项目管理里接入原目录。');
  if (
    /(?:目录|路径|文件夹|位置|项目在|项目放在|放到|放在|使用)\s*(?:为|是|到|[:：])?\s*[“"`]?(?:\/|~\/|[A-Za-z]:[\\/])/.test(
      source,
    )
  )
    return conflict(
      '这个目录还没有绑定到 LightMao。请从项目管理选择该目录，避免在其他位置重复创建。',
    );
  return { projectName: name, reservedId: prior?.reservedId ?? randomUUID() };
}
export function branchSource(text: string, item: Assignment, count: number) {
  if (count === 1) return text;
  const source = item.source?.trim();
  if (!source || !text.includes(source) || source === text)
    return conflict('这些工作需要分别交给不同会话。哪些要求属于哪个项目？请把各项要求分行告诉我。');
  // A branch may not strip a negation or an exception from its own line.
  const i = text.indexOf(source),
    end = i + source.length;
  if (
    (i && !/[。；;，,\n]\s*$/.test(text.slice(0, i))) ||
    (end < text.length && !/^\s*[。；;，,\n]/.test(text.slice(end)))
  )
    return conflict('我还不能准确分开这些要求。可以每个项目写一行吗？');
  return source;
}
export function displayedContext(
  a: Account,
  replyTo: string | undefined,
  visibleSeq: number | undefined,
) {
  if (replyTo) {
    const ref = a.get<RecordMessage>('message', replyTo);
    if (!ref || ref.hidden || ref.seq > (visibleSeq ?? a.seq))
      return conflict('引用的消息已经失效，请重新选择。');
    return ref;
  }
  return a
    .page((visibleSeq ?? a.seq) + 1, 40)
    .messages.findLast(
      (m) =>
        m.role === 'assistant' &&
        (m.kind === 'plan' ||
          m.kind === 'chat' ||
          m.kind === 'progress' ||
          (m.kind === 'question' && !m.source) ||
          (m.kind === 'note' && m.workIds?.length) ||
          (m.kind === 'suggestion' && m.source === 'im-offer')),
    );
}
