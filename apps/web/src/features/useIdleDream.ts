import { useEffect } from 'react';
import { api, currentAuthUser, post } from '../api';
import type { idleBudget } from '../../../agent/dream-idle';

export type IdleReview = ReturnType<typeof idleBudget>;
export const idleSettingsChanged = 'lightmao:idle-review';

// Send only an authenticated pulse for the selected project. The host owns
// the actual budget, workload gate and lock across desktop windows.
export function useIdleDream(owner?: string, project?: string, busy = false) {
  useEffect(() => {
    if (!owner || !project || busy || currentAuthUser() !== owner) return;
    const path = '/local/projects/' + encodeURIComponent(project) + '/memory/idle-review';
    const controller = new AbortController();
    let timer: ReturnType<typeof setInterval> | undefined;
    let running = false;
    const tick = async () => {
      if (running || controller.signal.aborted || currentAuthUser() !== owner) return;
      running = true;
      try {
        const { ran } = await post<{ ran: boolean }>(path + '/tick', {});
        if (ran && !controller.signal.aborted)
          window.dispatchEvent(new Event('lightmao:idle-review-done'));
      } catch {
        if (!controller.signal.aborted)
          window.dispatchEvent(new Event('lightmao:idle-review-done'));
        // A transient failure can retry on the next idle pulse. The host
        // records attempted batches, including failures, against the cap.
      } finally {
        running = false;
      }
    };
    let sequence = 0;
    const check = () => {
      const request = ++sequence;
      clearInterval(timer);
      void api<IdleReview>(path, { signal: controller.signal })
        .then((value) => {
          if (value.dailyRuns && request === sequence && !controller.signal.aborted)
            timer = setInterval(tick, 180_000);
        })
        .catch(() => {});
    };
    check();
    window.addEventListener(idleSettingsChanged, check);
    return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener(idleSettingsChanged, check);
    };
  }, [owner, project, busy]);
}
