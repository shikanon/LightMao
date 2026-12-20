import type { Skill } from './types.ts';
function skill(id: string, name: string, description: string, body: string): Skill {
  return { id, slug: id, name, description, category: '开发工具', enabled: true,
    format: 'agent-skill', updatedAt: '2026-11-13T00:00:00.000Z',
    content: `---\nname: ${id}\ndescription: ${description}\n---\n\n${body}` };
}
export const frontendDevelopmentSkills: Skill[] = [
  skill('modern-web-guidance', '官方现代Web指南',
    '离线检索GoogleChrome官方Web指南。前端布局、性能、输入、音频或浏览器兼容问题时使用，不用于游戏质量验收。',
    `# Modern Web Guidance — LightMao工具适配
来源 https://github.com/GoogleChrome/modern-web-guidance ，npm modern-web-guidance@1.0.0，官方skill版本2026_11_09-5bcc021b，Apache-2.0。原始正文随发行包保留。本入口只适配调用方式，指南内容由官方CLI原样检索。

用search_web_guidance提交一个当前实际问题，按返回的ID选择相关指南。用read_web_guidance读取，传id、offset、limit（最多4000）；续页使用nextOffset和expectedSha256。保留来源、版本、全文SHA及拒绝结果。不得从结果列表推测未读指南内容。
只加载当前问题所需指南，例如画布尺寸、后台暂停、帧调度、Web音频或键盘可访问性。根据当前引擎和真实错误应用建议，再运行受影响功能。
工具只开放离线search/retrieve，不能执行安装、遥测、shell或修改策略。官方拒绝实验性feature时保留拒绝，不能编辑.mwgrc或读取原始文件绕过。Three.js界面用标准DOM覆盖canvas；不启用canvas-html Origin Trial。Web指南不是项目权限、原片事实或验收证据。`),
  skill('frontend-game-development', '纯前端游戏实现',
    '在LightMao中实现HTML Canvas或Three.js游戏。纯前端游戏、3D场景、渲染和框架实现时使用，不替代原片理解、美术生产或试玩验收。',
    `# 纯前端游戏实现
先核对实际project.engine和冻结契约。Web使用HTML/Canvas 2D；Three.js使用真正WebGL 3D场景、相机、灯光及真实输入，执行族仍是web。不要把Three.js项目实现为纯Canvas游戏或播放参考视频。

Three.js依赖由prepare_frontend_engine({engine:"threejs",outputDir:"当前授权范围内的新目录"})提供。返回three.mjs同时导出Three核心、OrbitControls、GLTFLoader、Water和Reflector，使用相对ESM路径导入；保留清单、版本、MIT license和SHA。库安装不创建场景或玩法。不得复制CDN脚本，也不运行导入package.json的脚本。
仅在当前引擎回执列出 helpers 时按需使用：
- createReflectiveWater(new PlaneGeometry(w,h),{waterColor:0x146568}) 已水平放置。每帧累加 water.material.uniforms.time.value，设置 water.material.uniforms.eye.value.copy(camera.position)，避免多个反射平面互相渲染。
- createTileMaterial({color:0x87bab5,repeat:8,roughness:0.42}) 生成含法线和粗糙度贴图的 MeshStandardMaterial。灯光应照亮材质。
- 对静止 PlaneGeometry 网格，在变换确定后调用 mesh.material.lightMap=bakeBounceLight(mesh,[{position:[0,3,0],normal:[0,-1,0],area:4,intensity:3,color:0xffdda0}],{size:32,occluders:[]})，再设 material.needsUpdate=true。各接收面使用独立材质。输入为世界坐标下已受光的漫反射面片，返回 UV0 单次反弹辐照度贴图。仅初始化时计算，遮挡网格用简化代理，切换 lightMapIntensity 对照效果。不声称完整全局光追。
第一人称可行走场景请发布 phase=playing、x、z 与 W 前进动作，入口前方预留足够空间。启用试玩插件后，主 Agent 修改会先在隔离副本检查连续帧及可用的移动反馈。若候选被拒绝，基于保留的文件修复；已写入的初稿则直接编辑原稿。回执 visualCheck 不替代正式试玩。
宿主在首次Three.js自动分派前通过实际授权工具准备共享库，回执sourceDependency绑定版本、importPath、文件SHA和冻结基线。默认vendor/three/three.mjs；已有字节完全一致的完整库复用原路径，不覆盖不同或部分库。Main及角色以实际回执核对相对导入，不要在冻结后才安装一个子任务看不到的共享库。已有分派不会补装或重建旧基线。
角色只写当前writePaths；共享库是只读依赖。只有文件写权的角色无需安装，也不能写vendor或相邻模块；旧的目录授权角色仍可在自身目录使用实际工具。Gameplay模块保持纯逻辑，渲染/输入公开冻结接口，主Agent接唯一入口。

按原片确认的世界轴、相机投影、角色root/pivot和图层接入生成资源。需要3D模型时使用真实可用模型或明确建模流程；2D生成纹理可用Sprite/透明平面，但不能据此声称已还原立体角色。动画按源相位、帧数和时长播放，纹理颜色空间、透明排序和发光须在实际场景比较。
已加工的角色静态格或动画清单，用prepare_game_asset({mode:"three-runtime",sourcePath:"实际素材包/manifest.json",expectedSourceSha256:"实际清单SHA",outputDir:"当前授权的新目录"})生成three-atlas.mjs。Main负责共享接线模块；只有文件写权的表现角色用现有共享模块或自己在已授权源码内实现同等接口，不能为了安装扩大writePaths。相对导入loadThreeAtlas，将渲染器同一THREE命名空间传入并await一次。atlas.createSprite({width,height,frame:0})返回actor；必须scene.add(actor.sprite)，并将actor.sprite.position设为对应角色的世界锚点。只加载图片而不将材质或Sprite加入场景，不能算接入。
静态包用actor.setFrame(index)选择清单中的角色，不把不同人物当动画播放。动画包从真实玩法事件开始计时，渲染循环调用actor.update(elapsedMs,{durationMs:原事件可见时长,loop:false})；结束返回null并隐藏，可明确切回原角色。模块按frames[].atlas、rect、durationMs选择帧，每实例独立UV，帧pivot自动映射到Sprite.center。不要用录屏绝对秒数替代事件触发，不把普通静态姿势沿路径移动说成生成动作。
await资源校验后再开始可试玩状态；模块校验全部图集SHA和尺寸，错误须显式报告并修正实际路径或素材。不要静默resolve(null)或在验收画面中继续几何占位。删除没有实际消费者的纹理预载。重启重置事件时钟；拆除时actor.dispose()/atlas.dispose()。Sprite默认无灯光与色调映射、透明、depthWrite:false；按原片实测调整深度遮挡、层次、比例和相机，不能声称该2D图层是完整3D人物。
HUD使用可访问的标准DOM，真实按钮及声明按键。处理resize、DPR上限、暂停恢复、键盘释放、重启和资源释放。遇到浏览器具体问题用search_web_guidance，然后read_web_guidance按SHA分页读取相关原文。
用data-lightmao-playtest发布可核对的当前状态和按键，状态必须跟随实际玩法。用start_game_preview和run_browser_playtest验证本地模块、资源请求及玩家输入；export保留所有库和生成资源。先将真实载入的生成素材与同源码截图核对，再比较原片同阶段的构图、服饰、轮廓和HUD。Canvas draw位置诊断不覆盖WebGL，必须用实际截图、连续视频和音轨核对。同源码的引擎可用、技术通过和独立视觉/音频一致性分别记录。最后任何源码修改都须重新运行受影响操作；旧版passed不证明最终版本。`),
];
