import type { McpPlugin } from '../../../../packages/shared/types';
import { Status } from '../components/UI';

export function McpConnectionStatus({
  plugin,
  showGlobal = false,
}: {
  plugin: McpPlugin;
  showGlobal?: boolean;
}) {
  if (plugin.enabled) return <Status tone="green">已启用</Status>;
  if (!plugin.lastProbe) return <Status>待探测</Status>;
  if (!plugin.lastProbe.ok) return <Status tone="orange">探测失败</Status>;
  return <Status>{plugin.approvedTools.length ? (showGlobal ? '全局已停用' : '已停用') : '待授权'}</Status>;
}
