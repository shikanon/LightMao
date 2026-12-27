import { permanentPlugins } from './builtin-plugins.ts';
import type { Plugin } from './types.ts';

export const browserNames = ['browser_open', 'browser_observe', 'browser_action', 'browser_close'];
export const browserPlugin: Plugin = {
  ...permanentPlugins.browser,
  publisher: 'LightMao',
  version: '1.0.0',
  icon: 'Monitor',
  color: 'blue',
  description:
    '在会话右栏预览本地网页、访问公开 HTTP 和 HTTPS 网站和演示交互。随桌面端提供，无需另装浏览器。',
  capabilities: [
    '从当前项目的只读副本加载 HTML',
    '连续点击、输入、按键、滚动与截图',
    '共享档案可跨会话使用登录状态，隔离档案仅限当前会话，均保存在本机',
  ],
  installed: true,
  enabled: true,
  tools: browserNames,
};
