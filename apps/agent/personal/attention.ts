import { workLabels } from '../../../packages/shared/personal-agent.ts';
import { activeWork, type Account, type Work } from './account.ts';
import { preferWork } from './context.ts';
import { namesProject } from './intent.ts';

// These are short-lived priorities, never a change to project authorization or
// scheduling. Use local calendar boundaries (including daylight-saving changes).
export function focusRequest(text: string, at = new Date()) {
  const m = text.match(
    /^(?:我)?(现在|目前|今天上午|今天下午|今天晚上|今天|今晚|上午|下午|这周|本周)?(?:我)?(?:最关注|关注重点是|重点关注|优先关注|最关心|只关注|只看|先关注|现在先看|只想关注)(?:的是|是)?[，,：:\s]*(.{1,220})$/s,
  );
  if (!m || /[?？]|(?:帮我|请你|给我|顺便|再帮|然后|并且|同时|请把|麻烦你|需要你)/.test(m[2]))
    return;
  const focus = m[2].replace(/[。！\s]+$/, '').trim();
  if (!focus || /^(?:什么|谁|哪里|哪一|哪件|哪项)/.test(focus)) return;
  const span = m[1];
  if (text.includes('只看') && (!span || !/(?:消息|进度|进展|结果|动静)$/.test(focus))) return;
  if (!span || span === '现在' || span === '目前') return { focus };
  const end = new Date(at);
  if (span.endsWith('周')) end.setDate(end.getDate() + ((7 - end.getDay()) % 7));
  end.setHours(span.endsWith('上午') ? 12 : span.endsWith('下午') ? 18 : 24, 0, 0, 0);
  return { focus, focusUntil: end.toISOString() };
}

const statuses = {
  pending: /(?:卡住|受阻|阻塞|待处理|待决定|需要我|等我|等着我|待我|待办)/,
  ongoing: /(?:在做|进行中|执行中|还没完成|还没做完|没做完)/,
  results: /(?:完成了哪些|已完成|已经完成|都完成了什么|做完了哪些|交付了哪些|有哪些结果)/,
};
const progressParts =
  /(?:帮我|查一下|看一下|看看|说说|告诉我|请|汇总一下|目前|现在|还有|哪些|什么|其他|所有|我的|一下|全部|项目|进度|进展|事情|工作|任务|委托|的|都|还|各|事|有|哪|些|项|件|在|汇总|查|到哪[里儿]?了|怎么样|如何|呢|了吗|了没|了|呀|吗|这边|做完|需要我|待处理|待决定|待我|待办|等我|等着我|处理|决定|选择|确认|卡住|受阻|阻塞|做|执行情况|工作状态|列表|执行中|进行中|没完成|没做完|已完成|已经完成|完成|交付|结果|更新|[？?！!。，,\s])/g;
const term =
  /进度|进展|在做|进行中|待处理|待决定|待我|待办|等我|等着我|受阻|卡住|阻塞|需要我|任务列表|工作状态|做完|完成|交付|执行情况|执行中|到哪[里儿]?了|有哪些结果/;

// Only shortcut unambiguous local questions. In particular, never treat "开发
// 进度条" or "帮我把尚未完成的部分做完" as a request to list work.
export function progress(a: Account, text: string, all: Work[]) {
  if (text.length > 80) return;
  const named = all.filter((w) => namesProject(text, w.projectName) || namesProject(text, w.title));
  let q = text;
  for (const w of named) {
    for (const label of [w.projectName, w.title]) if (label) q = q.replace(label, '');
  }
  q = q.replace(/[「」“”]/g, '').trim();
  if (!/^(?:任务|现在怎么样了|其他项目呢|status)[。？?]*$/i.test(q)) {
    if (
      !term.test(q) ||
      q.replace(progressParts, '') ||
      /把|做完剩|帮我(?:完成|做)|帮我确认/.test(q)
    )
      return;
  }
  const items = preferWork(a, named.length ? named : all);
  let list = items;
  let empty = '目前还没有交给我跟进的工作。';
  if (statuses.pending.test(q)) {
    list = items.filter((w) =>
      ['decision', 'confirm', 'blocked', 'review', 'planned'].includes(w.state),
    );
    empty = '目前没有卡住或需要你决定的委托。';
  } else if (statuses.ongoing.test(q)) {
    list = items.filter(activeWork);
    empty = '目前没有还在跟进的工作。';
  } else if (statuses.results.test(q)) {
    list = items.filter((w) => ['completed', 'reported', 'review'].includes(w.state));
    empty = '目前还没有已交回的结果。';
  } else if (!/全部|所有|其他/.test(q)) {
    const recent = items.filter(
      (w) => !activeWork(w) && ['completed', 'reported'].includes(w.state),
    );
    list = [...items.filter(activeWork), ...recent.slice(0, 3)];
    if (!list.length) list = items.slice(0, 3);
  }
  const limit = /全部|所有/.test(q) ? 80 : 24;
  const visible = list.slice(0, limit);
  const lines = visible.map((w, i) => {
    const note = w.decision?.question || w.detail;
    return (
      i +
      1 +
      '. 「' +
      w.projectName +
      '」' +
      w.title +
      ' · ' +
      workLabels[w.state] +
      (note ? '，' + note : '')
    );
  });
  if (list.length > visible.length)
    lines.push('\n还有 ' + (list.length - visible.length) + ' 项。可以指定项目查看。');
  a.say(lines.join('\n') || empty, { kind: 'progress', workIds: visible.map((w) => w.id) });
  return true;
}
