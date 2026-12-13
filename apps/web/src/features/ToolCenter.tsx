import { useState } from 'react';
import { useWorkspace } from '../context';
import { ToolTabs } from '../components/ToolTabs';
import { Plugins } from './Plugins';
import { Skills } from './Skills';
import { ExpertTeams, type TeamMemberList } from './ExpertTeams';
import type { ExpertTeamId } from '../../../../packages/shared/expert-teams';
import { isToolPage, toolSections } from './toolNavigation';
import './tools.css';

export function ToolCenter() {
  const { page, setPage } = useWorkspace();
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
  if (!isToolPage(page)) return null;
  return (
    <section className="tool-center tool-hub" aria-label="工具">
      <ToolTabs
        label="工具分类"
        items={toolSections}
        selected={page}
        variant="segment"
        onSelect={(id) => setPage(id)}
      >
        {page === 'plugins' && (
          <Plugins
            teamMembers={members?.list === 'skills' ? undefined : members?.list}
            teamId={members?.team}
          />
        )}
        {page === 'skills' && <Skills teamId={members?.team} />}
        {page === 'expert-teams' && <ExpertTeams onManage={openMembers} />}
      </ToolTabs>
    </section>
  );
}
