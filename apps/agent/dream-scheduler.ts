import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Account } from './personal/account.ts';
import type { ProjectService } from './projects.ts';
import { personalDreamList, discardPersonalDream } from './personal/dream.ts';
import { accountDreamLimit } from './dream-budget.ts';
import { dueDreamScopes, idleDream, idlePersonalDream, personalDreamBudget } from './dream-idle.ts';
import type { DreamComplete } from './project-dream-candidates.ts';

export function personalDreamRoutes(app: FastifyInstance, account: (req: object) => Account) {
  const base = '/local/personal/dream';
  const view = (a: Account) => ({
    budget: personalDreamBudget(a),
    usage: accountDreamLimit(a),
    items: personalDreamList(a),
  });
  app.get(base, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return view(account(req));
  });
  app.post(base, async (req) => {
    const a = account(req);
    const operation = z
      .union([
        z.object({ intervalHours: z.union([z.literal(0), z.literal(3), z.literal(24)]) }).strict(),
        z
          .object({
            dailyRequestLimit: z.union([
              z.literal(6),
              z.literal(12),
              z.literal(24),
              z.literal(48),
              z.literal(96),
              z.literal(192),
            ]),
          })
          .strict(),
        z
          .object({ discard: z.string().min(1).max(128), revision: z.number().int().nonnegative() })
          .strict(),
      ])
      .parse(req.body);
    if ('discard' in operation) discardPersonalDream(a, operation.discard, operation.revision);
    else if ('dailyRequestLimit' in operation) accountDreamLimit(a, operation.dailyRequestLimit);
    else personalDreamBudget(a, operation.intervalHours);
    return view(a);
  });
}

type Host = {
  projects: ProjectService;
  idle: () => boolean;
  signal: () => AbortSignal;
  authenticate: (token: string, signal: AbortSignal) => Promise<string>;
  model: (owner: string, token: string, signal: AbortSignal) => Promise<DreamComplete>;
  failed: () => void;
};

// Only the local service owns the timer. Login credentials stay in memory.
// Login, wake and the timer can coalesce. A missed window does not generate
// one job per elapsed period, and inactive scopes cause no network calls.
export class DreamScheduler {
  private login?: { account: Account; token: string };
  private running?: Promise<void>;
  constructor(private host: Host) {}
  select(account: Account, token: string) {
    if (this.login?.account.key === account.key && this.login.token === token) return;
    this.login = { account, token };
    this.tick();
  }
  leave() {
    this.login = undefined;
  }
  async close() {
    this.leave();
    await this.running;
  }
  tick() {
    if (this.running || !this.login || !this.host.idle()) return;
    const login = this.login;
    this.running = this.drain(login)
      .catch(this.host.failed)
      .finally(() => {
        this.running = undefined;
      });
  }
  private async drain(login: { account: Account; token: string }) {
    const { account: a, token } = login;
    const signal = this.host.signal();
    const idle = () =>
      this.login === login && !signal.aborted && this.host.idle() && !a.get('turn');
    if (!idle()) return;
    const scopes = dueDreamScopes(a);
    const authorize = async () => {
      if (!idle() || (await this.host.authenticate(token, signal)) !== a.owner || !idle())
        throw Error('复盘登录状态已变化');
    };
    const model = () => this.host.model(a.owner, token, signal);
    const run = async (work: () => Promise<unknown>) => {
      try {
        await work();
      } catch (error) {
        if (!idle()) return;
        if ((error as { statusCode?: number }).statusCode === 401) this.leave();
        this.host.failed();
      }
    };
    const spent = accountDreamLimit(a).calls;
    if (scopes.personal) await run(() => idlePersonalDream(a, idle, authorize, model, signal));
    for (const projectId of scopes.projects) {
      if (!idle() || accountDreamLimit(a).calls > spent) break;
      await run(async () => {
        const project = await this.host.projects.requireAccess(projectId, a.owner, true);
        const check = async () => {
          await authorize();
          const current = await this.host.projects.requireAccess(
            projectId,
            a.owner,
            true,
            project.root,
          );
          if (current.revision !== project.revision) throw Error('复盘项目授权已变化');
        };
        return idleDream(
          a.store,
          a.owner,
          projectId,
          project.root,
          idle,
          check,
          model,
          signal,
          undefined,
          a,
        );
      });
    }
  }
}
