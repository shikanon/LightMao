import type { Plugin } from './types.ts';

export const browserNames = ['browser_open', 'browser_observe', 'browser_action', 'browser_close'];
export const browserPlugin: Plugin = {
  id: 'builtin-browser',
  publisher: 'LightMao',
  name: '内置浏览器',
  version: '1.0.0',
  icon: 'Monitor',
  category: '运行与验证',
  color: 'blue',
  description:
    '在会话右栏预览本地网页、访问公开 HTTP 和 HTTPS 网站和演示交互。随桌面端提供，无需另装浏览器。',
  capabilities: [
    '从当前项目的只读副本加载 HTML',
    '连续点击、输入、按键、滚动与截图',
    '临时浏览或使用用户授权的本机档案，不读取系统浏览器登录状态',
  ],
  installed: true,
  enabled: true,
  tools: browserNames,
};
