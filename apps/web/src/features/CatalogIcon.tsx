import {
  AudioLines,
  BookOpen,
  Boxes,
  Clapperboard,
  CodeXml,
  Eye,
  Feather,
  FilePenLine,
  Film,
  FolderCode,
  Gamepad2,
  Globe,
  Image,
  Layers,
  LayoutTemplate,
  ListChecks,
  Monitor,
  MousePointer2,
  Music,
  Plug,
  ScanLine,
  Shapes,
  Terminal,
  Users,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import './catalog-icon.css';

const pluginIcons = {
  Eye,
  FilePenLine,
  Film,
  FolderCode,
  Gamepad2,
  Image,
  Monitor,
  Music,
  ScanLine,
  Shapes,
  Users,
};

type Appearance = { icon: LucideIcon; color: string; summary?: string };
const catalog: Record<string, Appearance> = {
  'native-shell': { icon: Terminal, color: '#596272', summary: '执行本机命令，查看进程输出' },
  'independent-consultation': {
    icon: Users,
    color: '#8270c9',
    summary: '请独立 Agent 复核方案和结论',
  },
  'modern-web-guidance': { icon: BookOpen, color: '#4584cd', summary: '查阅现代 Web 开发指南' },
  'frontend-engine': { icon: Gamepad2, color: '#4385ce' },
  collaboration: { icon: Workflow, color: '#9860c8', summary: '拆分任务，交给多个 Agent 协作' },
  workspace: { icon: FolderCode, color: '#d28a2c', summary: '搜索项目文件，阅读源码和文档' },
  writer: { icon: FilePenLine, color: '#219887', summary: '写入和编辑文档、代码与配置' },
  'audio-generation': { icon: AudioLines, color: '#dc608a', summary: '制作背景音乐和音效' },
  'builtin-browser': { icon: Globe, color: '#428bd8', summary: '打开网页，浏览和操作页面' },
  'computer-use': { icon: MousePointer2, color: '#8b68cf', summary: '操作桌面应用和浏览器' },
  perception: { icon: Eye, color: '#5486bf', summary: '分析图片、录屏和音频' },
  horizon: { icon: Globe, color: '#2c859e', summary: '筛选订阅源，制作带出处的资讯日报' },
  'agent-sprite-forge': { icon: Gamepad2, color: '#9161ca', summary: '处理精灵图、视频帧和地图，导出游戏素材' },
  'ui-ux-pro-max': { icon: LayoutTemplate, color: '#5753c7', summary: '检索界面规范，生成设计系统和预览' },
  'linkedin-skills': { icon: Users, color: '#166bae', summary: '规划领英内容，起草帖子、评论和回复' },
  'natural-writing': { icon: Feather, color: '#219887', summary: '润色文稿，保留原来的口吻' },
  'music-search': { icon: Music, color: '#ce5079', summary: '按歌名或场景选曲，查官方库与音乐平台' },
  'short-video-storyboard': {
    icon: Clapperboard,
    color: '#cc6688',
    summary: '把选题或口播稿拆成分镜和拍摄清单',
  },
  'code-video': { icon: CodeXml, color: '#3574d6' },
  'video-materials': { icon: Film, color: '#237fc7', summary: '搜索视频、预览原片和导出片段' },
  'video-material-search': { icon: ScanLine, color: '#237fc7', summary: '找出处、看画面，按时间码选段' },
  'knowledge-opinion-video': { icon: Clapperboard, color: '#138881', summary: '为口播配实景、图表和字幕' },
  'cinematic-video': { icon: Film, color: '#9860c8' },
  'interface-state-map': {
    icon: LayoutTemplate,
    color: '#7880cf',
    summary: '梳理加载、空白、失败和恢复状态',
  },
  'playtest-observation': { icon: Gamepad2, color: '#4584cd' },
  'game-feature-brief': { icon: Layers, color: '#8270c9' },
  'asset-handoff-sheet': { icon: ListChecks, color: '#219887' },
  'code-review': { icon: CodeXml, color: '#4781b6' },
};

export function catalogSummary(id: string, description?: string) {
  return catalog[id]?.summary || description?.split(/[。！？\n]/, 1)[0].trim() || description;
}

export function CatalogIcon({
  id,
  pluginIcon,
  compact = false,
}: {
  id: string;
  pluginIcon?: string;
  compact?: boolean;
}) {
  const entry = Object.hasOwn(catalog, id) ? catalog[id] : undefined;
  const declared =
    pluginIcon && Object.hasOwn(pluginIcons, pluginIcon)
      ? pluginIcons[pluginIcon as keyof typeof pluginIcons]
      : undefined;
  const Icon = entry?.icon ?? declared ?? (pluginIcon ? Plug : Boxes);
  return (
    <span
      className={compact ? 'catalog-icon compact' : 'catalog-icon'}
      aria-hidden="true"
      style={{ color: entry?.color ?? (pluginIcon ? '#5486bf' : '#9270cb') }}
    >
      <Icon size={compact ? 16 : 22} strokeWidth={1.85} />
    </span>
  );
}
