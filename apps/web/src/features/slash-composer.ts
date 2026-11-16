export type SlashMode = 'act' | 'plan' | 'goal';
export type CommandMode = Exclude<SlashMode, 'act'>;
export const SLASH_COMMANDS = [
  { mode: 'plan', command: '/plan', label: 'Plan', description: '开启计划模式，确认计划后执行' },
  { mode: 'goal', command: '/goal', label: 'Goal', description: '设置要持续追求的目标' },
] as const;
export function slashQuery(text: string): string | undefined {
  return /^\/([^\s/]*)$/u.exec(text)?.[1].toLowerCase();
}
export function slashSelection(text: string): { mode: CommandMode; body: string } | undefined {
  const match = /^\/(plan|goal)(\r\n|\s)([\s\S]*)$/iu.exec(text);
  if (!match) return;
  return { mode: match[1].toLowerCase() as CommandMode, body: match[3] };
}
export function matchingCommands(query: string) {
  return SLASH_COMMANDS.filter((command) =>
    command.command.slice(1).startsWith(query.toLowerCase()),
  );
}
