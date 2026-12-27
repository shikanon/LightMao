import type { CloudBootstrap } from './types.ts';

// Desktop and API upgrades can arrive independently. Never offer the old
// verifier as an installable plugin or ask for its retired grant.
export const legacyVerificationPluginId = 'project-verification';

export function currentPluginCatalog(bootstrap: CloudBootstrap): CloudBootstrap {
  if (!bootstrap.plugins?.some(p => p.id === legacyVerificationPluginId)) return bootstrap;
  return { ...bootstrap, plugins: bootstrap.plugins.filter(p => p.id !== legacyVerificationPluginId) };
}

// Installation is permanent. Account, project and platform controls still govern use.
export const permanentPlugins = {
  browser: { id: 'builtin-browser', name: 'browser use', category: '官方内置' },
  computer: { id: 'computer-use', name: 'computer use', category: '官方内置' },
} as const;

const names = new Map<string, string>(
  Object.values(permanentPlugins).map(({ id, name }) => [id, name]),
);

export function permanentPluginName(id: string): string | undefined {
  return names.get(id);
}

export function isPermanentPlugin(id: string): boolean {
  return names.has(id);
}
