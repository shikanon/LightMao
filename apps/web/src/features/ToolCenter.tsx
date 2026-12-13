import { lazy, Suspense, useState } from 'react';
import { useWorkspace } from '../context';
import { Spinner } from '../components/UI';
import { Plugins } from './Plugins';
import { Schedules } from './Schedules';
import { Skills } from './Skills';
import { ExpertTeams, type TeamMemberList } from './ExpertTeams';
import type { ExpertTeamId } from '../../../../packages/shared/expert-teams';
import { toolSections } from './toolNavigation';
import './tools.css';

const GameStudio = lazy(() => import('./GameStudio'));

export function ToolCenter() {
  const { page, setPage } = useWorkspace();
  const section = toolSections.find((item) => item.id === page);
  const [members, setMembers] = useState<{
    page: 'skills' | 'plugins';
    list: TeamMemberList;
    team: ExpertTeamId;
  }>();
  // The team filter belongs only to the page opened from the roster.
  if (members && members.page !== page) setMembers(undefined);
  const openMembers = (list: TeamMemberList, team: ExpertTeamId) => {
    const target = list === 'skills' ? 'skills' : 'plugins';
    setMembers({ page: target, list, team });
    setPage(target);
  };
  if (!section) return null;
  return (
    <section className="tool-center" aria-label={section.label}>
      {page === 'plugins' && (
        <Plugins
          teamMembers={members?.list === 'skills' ? undefined : members?.list}
          teamId={members?.team}
        />
      )}
      {page === 'skills' && <Skills teamId={members?.team} />}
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
    </section>
  );
}
