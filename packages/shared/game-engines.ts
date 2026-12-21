export const projectEngineNames = ['Web', 'Three.js', 'Godot', 'Unity', 'Unreal', '通用'] as const;
export type ProjectEngineName = typeof projectEngineNames[number];
export const isBrowserGameEngine = (engine: string) => engine === 'Web' || engine === 'Three.js';
export const projectEngineLabel = (engine: string) =>
  engine === 'Web' ? '纯前端 · HTML / Canvas 2D' :
    engine === 'Three.js' ? '纯前端 · Three.js 3D' : engine;
/** Actual renderer identity is separate from the frozen web execution family. */
export function gameEngineContext(engine: string) {
  return engine === 'Three.js'
    ? '当前引擎：Three.js 3D（web执行族）。用prepare_frontend_engine导入本地ESM库；核对安装回执与导出后按场景选用反射水面、PBR材质和烘焙光照，先规划相机和可通行空间，再实测移动和明暗变化。不能用CDN、录屏播放器或Canvas占位代替3D游戏。Canvas draw检查不证明WebGL素材位置；用真实截图、输入和音视频比较验收。'
    : engine === 'Web'
      ? '当前引擎：纯前端HTML / Canvas 2D（web执行族）。交付本地自包含HTML/ESM与真实资源，用浏览器输入及音视频比较验收。'
      : `当前引擎：${engine}。按当前引擎格式实现并实际运行验收。`;
}
