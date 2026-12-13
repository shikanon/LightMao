import { useState } from 'react';
import { useWorkspace } from '../context';
import { AssetLibrary } from './AssetLibrary';
import { OfficialResources } from './OfficialResources';
import './tools.css';
import './resources.css';

export function Assets({ source }: { source: 'user' | 'official' }) {
  const w = useWorkspace();
  const [reset, setReset] = useState(0);
  const back = () => w.setPage('assets', 'user');
  return (
    <section className="resource-hub tool-center" aria-label="资源">
      <div hidden={source !== 'user'} className="resource-library">
        <AssetLibrary key={reset} openOfficial={() => w.setPage('assets', 'official')} />
      </div>
      {source === 'official' && (
        <OfficialResources
          key={w.cloud.user.id}
          onBack={back}
          openUser={() => {
            setReset((n) => n + 1);
            back();
          }}
        />
      )}
    </section>
  );
}
