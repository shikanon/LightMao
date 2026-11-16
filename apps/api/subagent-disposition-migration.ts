import type { Store } from '../../packages/shared/store.ts';
import type { Plugin } from '../../packages/shared/types.ts';
import { catalog } from '../../packages/shared/catalog.ts';

/** Add the source-decision tool only to an intact builtin collaboration tool
 * grant. Never restore deleted plugins, enable disabled ones or fill a user's
 * deliberately reduced tool list. Extra custom tools and settings survive. */
export function seedSubagentDispositionTool(store: Store, owner: string) {
  const id = owner + ':collaboration-disposition-v1',
    pluginId = owner + ':collaboration';
  if (store.get('plugin-upgrade', id, owner)) return;
  const current = store.get<Plugin & { catalogId?: string }>('plugin', pluginId, owner);
  if (!current || current.catalogId !== 'collaboration') return;
  const tool = 'record_subagent_disposition';
  const stock = catalog
    .find((plugin) => plugin.id === 'collaboration')!
    .tools.filter((name) => name !== tool);
  store.db.exec('BEGIN IMMEDIATE');
  try {
    if (!store.get('plugin-upgrade', id, owner)) {
      const fresh = store.get<Plugin & { catalogId?: string }>('plugin', pluginId, owner);
      const eligible =
        !!fresh && Array.isArray(fresh.tools) && stock.every((name) => fresh.tools.includes(name));
      if (eligible && !fresh.tools.includes(tool))
        store.put('plugin', owner, { ...fresh, tools: [...fresh.tools, tool] });
      store.put('plugin-upgrade', owner, {
        id,
        tool,
        applied: eligible,
        authority: 'intact-builtin-tool-list-only',
        enabledChanged: false,
      });
    }
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}
