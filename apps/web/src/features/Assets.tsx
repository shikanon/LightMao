import { useWorkspace } from '../context';
import { AssetLibrary } from './AssetLibrary';
import { OfficialResources } from './OfficialResources';
import './tools.css';
import './resources.css';

export function Assets({ source }: { source: 'user' | 'official' }) {
  const w = useWorkspace();
  return (
    <section className="resource-hub tool-center" aria-label="资源" key={w.cloud.user.id}>
      {source === 'official' ? (
        <OfficialResources openUser={() => w.setPage('assets', 'user')} />
      ) : (
        <AssetLibrary />
      )}
    </section>
  );
}
