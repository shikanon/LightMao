import type { GenerationKind, Plugin } from './types.ts';

export const contentCreationTeam = {
  id: 'content-creation',
  name: '内容创作工作台',
  description:
    '搜索和选取真实视频素材，配合口播、数据图表和字幕制作知识视频。也可用代码制作动画和 3D 演示，或用模型生成电影镜头。',
} as const;

export const contentSkillIds = [
  'code-video',
  'cinematic-video',
  'video-material-search',
  'knowledge-opinion-video',
] as const;

export const videoMaterialNames = [
  'search_video_materials',
  'prepare_video_source',
  'inspect_video_material',
  'export_video_clip',
];
export const videoMaterialPlugin: Plugin = {
  id: 'video-materials',
  name: '视频素材检索与选段',
  category: '内容创作',
  version: '1.0.0',
  publisher: 'LightMao',
  icon: 'Film',
  color: 'blue',
  installed: true,
  enabled: true,
  description:
    '按关键词搜索多平台视频或从原始网页查找视频文件。用内置 FFmpeg 查看时间码与取景，导出静音片段。',
  capabilities: [
    '搜索公开视频与核对来源',
    '按需缓存原片并显示时间码联系表',
    '按写入授权导出项目内 MP4 片段',
  ],
  tools: videoMaterialNames,
};

// The client selects a workflow only. Routing, model identity and pricing are resolved by the API.
export const contentMedia = {
  video: {
    modelId: 'doubao-seedance-2-6-flash-261215',
    name: '视频生成 · Seedance 2.6 Flash',
    description: '用文字或首尾帧生成真人、自然运动和电影镜头，可选择同步生成声音。',
    hint: '生成 4–30 秒 720p 视频。用 duration 指定秒数，ratio 指定画幅。可选首图和尾图，传图后沿用首帧比例。generateAudio 默认开启，单独配音时可关闭。',
  },
  audio: {
    modelId: 'doubao-seed-audio-1-5-261128',
    name: '语音生成 · Seed-Audio 1.5',
    description: '为视频生成旁白、对白与环境声，支持指定音色、语速和情绪。',
    hint: '生成 WAV 语音。用引号标出台词，说明说话人、语言、情绪、语速和停顿。参考音色仅用已授权的 2–30 秒 WAV，提示词中引用 @音频1。',
  },
  image: {
    modelId: 'doubao-seedream-5-5-261028',
    name: '图片生成 · Seedream 5.5',
    description: '生成视频封面、分镜插图、场景和视频首尾帧，支持多张参考图。',
    hint: '生成 PNG 图片。size 可用 1K、2K 或明确宽x高。可用已选参考图或本会话产物，按顺序说明主图与附加参考图的用途。',
  },
} as const satisfies Record<
  GenerationKind,
  { modelId: string; name: string; description: string; hint: string }
>;

const mediaKinds = Object.keys(contentMedia) as GenerationKind[];
export function contentPluginKind(id: string) {
  return mediaKinds.find((kind) => id === kind + '-generation');
}

export function contentPluginTools(plugin: Pick<Plugin, 'id' | 'tools'>) {
  const kind = contentPluginKind(plugin.id);
  if (!kind) return [];
  const tools = ['generate_' + kind, 'get_media_job', 'wait_media_job', 'import_generated_asset'];
  return plugin.tools.filter((tool) => tools.includes(tool));
}

// Retain the existing per-plugin switch, project pause and admin availability.
export function contentPlugin(plugin: Plugin): Plugin {
  const kind = contentPluginKind(plugin.id);
  if (!kind) return plugin;
  const { name, description, modelId } = contentMedia[kind];
  return {
    ...plugin,
    name,
    description: description + '通过 LightMao 官方后台调用方舟，统一计费。',
    capabilities: [modelId, '查询原任务并导入已完成的素材'],
    tools: contentPluginTools(plugin),
  };
}
