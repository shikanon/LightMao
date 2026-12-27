import { useEffect, useRef } from 'react';
import type { Run } from '../../../../packages/shared/types';
import { api, currentAuthUser, watchRun } from '../api';
import { createVoiceAgent, type VoiceWorkspace } from './voice-agent';

export function useVoiceAgent(workspace: VoiceWorkspace, refresh: () => Promise<void>) {
  const latest = useRef(workspace);
  latest.current = workspace;
  useEffect(() => {
    const desktop = window.lightmaoDesktop;
    const update = desktop?.voiceTaskUpdate;
    if (!desktop?.onVoiceTask || !update) return;
    const path = (id: string) => '/local/runs/' + encodeURIComponent(id);
    const bridge = createVoiceAgent({
      context: () => latest.current,
      owner: currentAuthUser,
      update,
      start: (session, body) => api<Run>('/local/sessions/' + encodeURIComponent(session) + '/runs', {
        method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(45000),
      }),
      watch: watchRun,
      read: (id, signal) => api<Run>(path(id), { signal }),
      stop: id => api<void>(path(id) + '/stop', {
        method: 'POST', body: '{}', signal: AbortSignal.timeout(15000),
      }),
      refresh: () => { void refresh().catch(() => {}); },
    });
    const unsubscribe = desktop.onVoiceTask(task => { void bridge.receive(task); });
    window.addEventListener('lightmao:auth-cleared', bridge.cancel);
    return () => {
      unsubscribe();
      window.removeEventListener('lightmao:auth-cleared', bridge.cancel);
      bridge.cancel();
    };
  }, [refresh]);
}
