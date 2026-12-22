import type { McpPlugin } from '../../../../packages/shared/types';
import { Status } from '../components/UI';
import { mcpState } from './capability-state';

export function McpConnectionStatus({
  plugin,
  showGlobal = false,
}: {
  plugin: McpPlugin;
  showGlobal?: boolean;
}) {
  const state = mcpState(plugin);
  return (
    <Status tone={state.tone}>
      {showGlobal && state.label === '已停用' ? '全局已停用' : state.label}
    </Status>
  );
}
