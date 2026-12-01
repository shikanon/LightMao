import { lazy, Suspense } from 'react';
import { Clock3, Gamepad2, Lightbulb, Puzzle } from 'lucide-react';
import { useWorkspace } from '../context';
import { ToolTabs } from '../components/ToolTabs';
import { Spinner } from '../components/UI';
import { Plugins } from './Plugins';
import { Schedules } from './Schedules';
import { Skills } from './Skills';
import { isToolPage, toolSections } from './toolNavigation';
import './tools.css';

const GameStudio = lazy(() => import('./GameStudio'));
const icons = { plugins: Puzzle, skills: Lightbulb, engines: Gamepad2, schedules: Clock3 };
const tabs = toolSections.map((section) => ({ ...section, icon: icons[section.id] }));

export function ToolCenter() {
  const { page, setPage } = useWorkspace();
  if (!isToolPage(page)) return null;
  return (
    <section className="tool-center" aria-label="工具中心">
      <ToolTabs label="工具分类" items={tabs} selected={page} onSelect={setPage}>
        {page === 'plugins' && <Plugins />}
        {page === 'skills' && <Skills />}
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
