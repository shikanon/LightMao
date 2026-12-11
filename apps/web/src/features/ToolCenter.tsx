import { lazy, Suspense, useState } from 'react';
import { Clock3, Gamepad2, Lightbulb, Puzzle, UsersRound } from 'lucide-react';
import { useWorkspace } from '../context';
import { ToolTabs } from '../components/ToolTabs';
import { Spinner } from '../components/UI';
import { Plugins } from './Plugins';
import { Schedules } from './Schedules';
import { Skills } from './Skills';
import { ExpertTeams, type TeamMemberList } from './ExpertTeams';
import type { ExpertTeamId } from '../../../../packages/shared/expert-teams';
import { isToolPage, toolSections } from './toolNavigation';
import './tools.css';

const GameStudio = lazy(() => import('./GameStudio'));
const icons = {
  plugins: Puzzle,
  skills: Lightbulb,
  'expert-teams': UsersRound,
  engines: Gamepad2,
  schedules: Clock3,
};
const tabs = toolSections.map((section) => ({ ...section, icon: icons[section.id] }));

export function ToolCenter() {
  const { page, setPage } = useWorkspace();
  const [members, setMembers] = useState<{ list: TeamMemberList; team: ExpertTeamId }>();
  const openMembers = (list: TeamMemberList, team: ExpertTeamId) => {
    setMembers({ list, team });
    setPage(list === 'skills' ? 'skills' : 'plugins');
  };
  if (!isToolPage(page)) return null;
  return (
    <section className="tool-center" aria-label="工具中心">
      <ToolTabs
        label="工具分类"
        items={tabs}
        selected={page}
        onSelect={(section) => {
          if (section !== page) setMembers(undefined);
          setPage(section);
        }}
      >
        {page === 'plugins' && <Plugins teamMembers={members?.list === 'skills' ? undefined : members?.list} teamId={members?.team} />}
        {page === 'skills' && <Skills teamId={members?.list === 'skills' ? members.team : undefined} />}
        {page === 'expert-teams' && <ExpertTeams onManage={openMembers} />}
        {page === 'schedules' && <Schedules />}
        {page === 'engines' && (
          <Suspense
            fallback={
              <div className="loading-screen">
                <Spinner />
              </div>
            }
          >
            <GameStudio />
          </Suspense>
        )}
      </ToolTabs>
    </section>
  );
}
