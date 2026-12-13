import { Clock3, Gamepad2, Lightbulb, Puzzle, UsersRound, type LucideIcon } from 'lucide-react';
import type { Page } from '../context';

export const toolSections = [
  { id: 'plugins', label: '插件', icon: Puzzle },
  { id: 'skills', label: '技能', icon: Lightbulb },
  { id: 'expert-teams', label: '专家团', icon: UsersRound },
  { id: 'engines', label: '运行与验证', icon: Gamepad2 },
  { id: 'schedules', label: '定时任务', icon: Clock3 },
] as const satisfies readonly { id: Page; label: string; icon: LucideIcon }[];

export function isToolPage(page: Page): page is (typeof toolSections)[number]['id'] {
  return toolSections.some((section) => section.id === page);
}
