import { workLabels } from '../../../packages/shared/personal-agent.ts';
import { activeWork, type Account, type Work } from './account.ts';
import { preferWork } from './context.ts';
import type { Proposal } from './model.ts';

// The model assigns the period. Use calendar boundaries in the user's time zone.
export function focusRequest(
  focus: string,
  period?: 'morning' | 'afternoon' | 'day' | 'week',
  at = new Date(),
) {
  if (!period) return { focus };
  const end = new Date(at);
  if (period === 'week') end.setDate(end.getDate() + ((7 - end.getDay()) % 7));
  end.setHours(period === 'morning' ? 12 : period === 'afternoon' ? 18 : 24, 0, 0, 0);
  return { focus, focusUntil: end.toISOString() };
}

export function progress(
  a: Account,
  { filter, workIds }: Extract<Proposal, { kind: 'progress' }>,
  all: Work[],
) {
  const items = preferWork(a, workIds?.length ? all.filter((w) => workIds.includes(w.id)) : all);
  let list = items;
  let empty = '目前还没有交给我跟进的工作。';
  if (filter === 'pending') {
    list = items.filter((w) =>
      ['decision', 'confirm', 'blocked', 'review', 'planned'].includes(w.state),
    );
    empty = '目前没有卡住或需要你决定的委托。';
  } else if (filter === 'ongoing') {
    list = items.filter(activeWork);
    empty = '目前没有还在跟进的工作。';
  } else if (filter === 'results') {
    list = items.filter((w) => ['completed', 'reported', 'review'].includes(w.state));
    empty = '目前还没有已交回的结果。';
  } else if (filter === 'recent') {
    const recent = items.filter(
      (w) => !activeWork(w) && ['completed', 'reported'].includes(w.state),
    );
    list = [...items.filter(activeWork), ...recent.slice(0, 3)];
    if (!list.length) list = items.slice(0, 3);
  }
  const limit = filter === 'all' ? 80 : 24;
  const visible = list.slice(0, limit);
  const lines = visible.map((w, i) => {
    const note = w.decision?.question || (w.state === 'running' && w.progress?.phase) || w.detail;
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
