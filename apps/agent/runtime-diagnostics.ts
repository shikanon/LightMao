import type { FastifyInstance } from 'fastify';
import { transportCode } from '../../packages/shared/transport-code.ts';

export function installRuntimeDiagnostics(app: FastifyInstance, report = (event: object) =>
  console.warn('[local-agent]', JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...event }))) {
  let timer: NodeJS.Timeout | undefined;
  let lastDelay: { at: number; lagMs: number } | undefined;
  const interval = 500;
  app.addHook('onReady', async () => {
    let previous = performance.now();
    timer = setInterval(() => {
      const now = performance.now();
      const lagMs = Math.round(now - previous - interval);
      previous = now;
      if (lagMs >= interval) {
        lastDelay = { at: now, lagMs };
        report({ stage: 'event_loop', lagMs });
      }
    }, interval);
    timer.unref();
    report({ stage: 'agent_ready' });
  });
  app.addHook('onClose', async () => { clearInterval(timer); report({ stage: 'agent_closed' }); });
  function nearbyDelay(durationMs: number) {
    if (lastDelay && performance.now() - lastDelay.at <= durationMs + interval)
      return { recentLoopLagMs: lastDelay.lagMs };
  }
  app.addHook('onResponse', async (request, reply) => {
    const durationMs = Math.round(reply.elapsedTime);
    if (durationMs < 1000 && reply.statusCode < 500) return;
    report({ stage: 'local_http', route: request.routeOptions.url, method: request.method,
      requestId: request.id, status: reply.statusCode, durationMs, ...nearbyDelay(durationMs) });
  });
  return (path: string, started: number, status?: number, error?: unknown, requestId?: string) => {
    const durationMs = Math.round(performance.now() - started);
    if (durationMs < 1000 && status && status < 400 && !error) return;
    const operation = path === '/api/account/local-session' ? 'session' :
      path === '/api/bootstrap' ? 'bootstrap' : 'other';
    report({ stage: 'backend', operation, requestId, status, durationMs, ...nearbyDelay(durationMs),
      ...(error !== undefined && { code: transportCode(error) ?? 'unknown' }) });
  };
}
