import { isBrowserGameEngine } from '../../packages/shared/game-engines.ts';

// Defaults expose declarations, never execute them. Selection is independent
// of user prose. The loader still projects active grants and runtime readiness.
export function workbenchCapabilities(
  planning: boolean,
  options: {
    gameTeamActive?: boolean;
    contentCreation?: boolean;
    goal?: boolean;
    selectedAttachments?: boolean;
    selectedGroups?: readonly string[];
    engine?: string;
  },
  groups: Record<string, string[]>,
  webPlaytest: string,
) {
  const selected = new Set(['code']);
  if (!planning) {
    for (const name of ['project', 'verification', 'progress', 'image', 'video', 'audio'])
      selected.add(name);
    if (options.goal) selected.add('consultation');
    if (options.gameTeamActive) {
      selected.add(
        options.engine?.toLowerCase() === 'godot'
          ? 'godot'
          : isBrowserGameEngine(options.engine ?? '')
            ? webPlaytest
            : 'game',
      );
      selected.add('perception');
      selected.add('collaboration');
    }
    if (options.contentCreation) {
      for (const name of ['materials', 'browser', 'terminal', 'media']) selected.add(name);
      if (options.selectedAttachments) selected.add('perception');
    }
  }
  const priority = [...(options.selectedGroups ?? []), 'game', ...selected].flatMap(
    (group) => groups[group] ?? [],
  );
  return { selected, priority };
}
