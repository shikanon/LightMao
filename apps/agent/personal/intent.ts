import { randomUUID } from 'node:crypto';
import type { Project } from '../../../packages/shared/types.ts';
import { isProjectAvailable } from '../../../packages/shared/project-state.ts';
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
// Match a directory component or a path below it. /unit-new is not inside /unit.
export function mentionsRoot(source: string, root: string) {
  if (!root) return false;
  for (let i = source.indexOf(root); i !== -1; i = source.indexOf(root, i + 1)) {
    const next = source[i + root.length];
    if (!next || /[\/\\\s"'“”‘’「」,，。；;：:！？!?、)\]）】]/u.test(next) || next === '\x60')
      return true;
  }
  return false;
}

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
  const live = projects.filter(isProjectAvailable);
  const same = live.filter((p) => normalize(p.name) === needle);
  const ref = item.projectId || prior?.projectId;
  const pointed = ref ? projects.find((p) => p.id === ref) : undefined;
  const path = live.filter((p) => mentionsRoot(source, p.root));
  // Keep explicit historical references pinned. A new project at the same
  // address can receive new work, never the old project's existing delegation.
  const unavailable = (p: Project) =>
    conflict('「' + p.name + '」已经归档或断开。请先在项目管理中恢复原项目。');
  if (pointed && !isProjectAvailable(pointed)) return unavailable(pointed);
  if (!path.length) {
    const historical = projects.find(
      (p) =>
        !isProjectAvailable(p) &&
        (mentionsRoot(source, p.root) ||
          (!same.length && item.destination !== 'new' && normalize(p.name) === needle)),
    );
    if (historical) return unavailable(historical);
  }
  const declared = live.filter(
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
    if (item.destination === 'new' && !prior)
      return conflict('已经有同名项目，请核对已有项目或另选新名称。');
    if (p.access === 'read' && item.intent !== 'research')
      return conflict('「' + p.name + '」目前只读。请先恢复读写权限，或者只安排调研。');
    return { projectId: p.id, projectName: p.name, projectRevision: p.revision, root: p.root };
  }
  const similar = live.filter(
    (p) =>
      normalize(p.name).length >= 2 &&
      (normalize(p.name).includes(needle) || needle.includes(normalize(p.name))),
  );
  const fresh = item.destination === 'new';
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
  if (item.destination === 'existing')
    return conflict('没找到要修改的原项目。请告诉我登记的项目名，或先在项目管理里接入原目录。');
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
