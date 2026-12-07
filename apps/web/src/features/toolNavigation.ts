import type { Page } from '../context';

export const toolSections = [
  { id: 'plugins', label: '插件' },
  { id: 'skills', label: '技能' },
  { id: 'expert-teams', label: '专家团' },
  { id: 'engines', label: '运行与验证' },
  { id: 'schedules', label: '定时任务' },
] as const satisfies readonly { id: Page; label: string }[];

export function isToolPage(page: Page): page is (typeof toolSections)[number]['id'] {
  return toolSections.some((section) => section.id === page);
}
