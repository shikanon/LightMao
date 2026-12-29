import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';
import type { Session } from '../../packages/shared/types.ts';
import { browserNames } from '../../packages/shared/builtin-browser.ts';
import { computerNames } from '../../packages/shared/computer-use.ts';
import { BuiltinBrowser, BrowserWindows } from './builtin-browser.ts';
import { ComputerSession } from './computer/tools.ts';
import type { desktopContext } from './desktop-runtime.ts';
import type { panelBrowsers } from './panel-browser.ts';
import { systemBrowserTool } from './system-browser.ts';

type BrowserOptions = ConstructorParameters<typeof BuiltinBrowser>[1];

// Delegation is explicit per role. A worker shares the selected account's
// cookie partition but owns its view, stop identity and private checkout.
export function delegatedDesktop(o: Pick<BrowserOptions,
  'host' | 'root' | 'executor' | 'signal' | 'stop' | 'run' | 'images' | 'electronPath' | 'dataDir' | 'fullAccess'> & {
  windows: BrowserWindows;
  panel?: ReturnType<typeof panelBrowsers>;
  owner: string;
  parent: Session;
  binding: ReturnType<typeof desktopContext>;
  allowed: string[];
  computerSkill: boolean;
  observeOnly: boolean;
  task: string;
  prompt: string;
  authorize: (kind: 'browser' | 'computer') => Promise<void>;
  preview: Parameters<typeof systemBrowserTool>[0]['preview'];
  closePreview: Parameters<typeof systemBrowserTool>[0]['closePreview'];
}) {
  const { host, binding, parent, run, signal, stop, root, fullAccess, observeOnly } = o;
  const tools: AgentTool[] = [];
  let browser: BuiltinBrowser | undefined;
  let computer: ComputerSession | undefined;
  const authorized = (names: string[]) => names.every(name => o.allowed.includes(name));
  const authorize = () => o.authorize('browser');
  if (authorized(['read_file', 'browser_open', 'browser_observe', 'browser_close'])) {
    if (binding.preference === 'system') {
      if (host?.openWebUrl) tools.push(systemBrowserTool({
        host, run, signal, stop, fullAccess: !!fullAccess, authorize,
        preview: o.preview, closePreview: o.closePreview,
        connect: async (app, s) => computer?.connectLaunchedBrowser(app,s),
      }));
    } else if (o.panel || o.electronPath) {
      browser = new BuiltinBrowser(o.windows, {
        host, run, signal, stop, root, fullAccess, authorize, background: true,
        observeOnly: observeOnly || !authorized(browserNames),
        key: JSON.stringify([o.owner, parent.projectId, parent.id, o.task, root, binding.profile?.id]),
        executor: o.executor, electronPath: o.electronPath, dataDir: o.dataDir, images: o.images,
        panel: o.panel ? entry => o.panel!({
          owner: o.owner, project: parent.projectId, session: parent.id,
          run, entry, browserMode: parent.browserMode, profile: binding.profile, background: true,
        }) : undefined,
      });
      tools.push(...browser.tools());
    }
  }
  if (host && o.computerSkill && authorized(['computer_session', 'computer_observe', 'computer_wait']) &&
      (!host.platform || host.platform.nativeWindows || host.platform.browsers.length)) {
    computer = new ComputerSession({
      host, run, signal, stop, root, fullAccess, background: true,
      observeOnly: observeOnly || !authorized(computerNames),
      modelCanSee: o.images, panel: o.panel ? browser : undefined, prompt: o.prompt,
      window: binding.window, onWindow: binding.onWindow,
      validate: () => o.authorize('computer'),
    });
    tools.push(...computer.tools());
  }
  return {
    tools: tools.filter(t => o.allowed.includes(t.name) && (!observeOnly || !t.name.endsWith('_action'))),
    project(messages: AgentMessage[]) {
      const observed = browser?.project(messages, o.images()) ?? messages;
      return computer?.project(observed) ?? observed;
    },
    async close() {
      await browser?.release(false).catch(() => {});
      await computer?.close().catch(() => {});
      host?.end(run);
    },
  };
}
