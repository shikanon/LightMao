import { useWorkspace } from '../context';
import { ToolTabs } from '../components/ToolTabs';
import { Plugins } from './Plugins';
import { Skills } from './Skills';
import { ExpertTeams } from './ExpertTeams';
import { isToolPage, toolSections } from './toolNavigation';
import './tools.css';

export function ToolCenter() {
  const { page, setPage } = useWorkspace();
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
        {page === 'plugins' && <Plugins />}
        {page === 'skills' && <Skills />}
        {page === 'expert-teams' && <ExpertTeams />}
      </ToolTabs>
    </section>
  );
}
