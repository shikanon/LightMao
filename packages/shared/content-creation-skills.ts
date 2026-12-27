import { opinionVideoGuide, videoSearchGuide } from './video-material-skills.ts';
import { contentCreationTeam, contentSkillIds } from './content-creation.ts';
import type { Skill } from './types.ts';

const mediaWorkflow = `
## 素材、计费和交付
- 使用 LightMao 官方插件。generate_image 生成插图、封面或首尾帧，generate_audio 生成旁白或对白，generate_video 生成动态镜头。需要时通过 load_capabilities 加载 image、audio、video、project 或 browser。只用用户选定或已获授权的参考资料。参考传 assetId，不能传文件路径。工具缺失时先检查插件和权限，不用脚本直连模型或索取密钥。
- 每个收费任务只提交一次。保存 jobId 和 requestId，wait_media_job 等待原任务，排队或超时继续用同一 ID。unknown 用 get_media_job 核对，支持恢复入库时传 reconcile:true，禁止重提。仅 completed 且有产物时用 import_generated_asset 按实际格式导入项目新路径，核对字节和哈希。
- 明确要求配音时保留原台词。用引号区分旁白与表演指令，标注语速、停顿、重音和情绪。需要净人声就明确不带音乐或环境声。按实际语音时长对齐字幕和镜头。
- 按用户范围交付。只要求文案或分镜就停在文稿，要求成片则完成导出。用 FFmpeg 完整解码检查，核对画幅、时长、音轨、字幕和首尾帧，抽查转场、动作峰值与关键文字。记录成片、可编辑源文件和素材出处，区分实拍资料与生成画面。`;

function skill(
  id: (typeof contentSkillIds)[number],
  name: string,
  description: string,
  body: string,
): Skill {
  return {
    id,
    slug: id,
    name,
    description,
    category: '内容创作',
    enabled: true,
    scope: { kind: 'expert-team', expertTeamId: contentCreationTeam.id },
    format: 'agent-skill',
    updatedAt: id === 'code-video' || id === 'cinematic-video' ? '2026-12-26T00:00:00.000Z' : '2026-12-27T00:00:00.000Z',
    content: `---\nname: ${id}\ndescription: ${description}\n---\n\n# ${name}\n${body}\n${id === 'video-material-search' ? '' : mediaWorkflow}`,
  };
}

export const initialContentSkills = [
  skill(
    'code-video',
    '代码制作视频',
    '制作知识讲解、文字排版、数据图表、UI 动画和 3D 演示。可搜索真实素材或生成写实镜头后混剪。',
    `按知识点拆解口播和时间轴，给每个镜头明确起止时间、要读的文字、动作和素材来源。先核实数字、单位和引用。复杂内容先做一段代表性样片，检查后完成其余镜头。

## 可复现的代码渲染
1. 读取现有工程，检查终端可用的浏览器、Node、Python 和 FFmpeg。沿用工程的渲染方式。新作可用 HTML/CSS、SVG 或 Canvas 做精确文字与 UI，用 Three.js/WebGL 或 Blender 做几何、光照、镜头与遮挡。保留时间轴、源码和重渲染命令。
2. 分离数据、布局和动画。按目标分辨率排版中文，测量换行与安全边距。一次突出一个要点，给长句留足阅读时间。3D 场景使用真实空间关系和透视，材质、阴影、运镜服务于解释。
3. 以帧号驱动时间，例如在页面暴露异步 window.renderFrame(t)，t = frame / fps。固定随机种子，等待 document.fonts.ready、图片解码和视频 seeked。用 Playwright 按目标视口逐帧调用 renderFrame 后截图，或用已有离线渲染器输出等长序列。不要依赖实时录屏或机器渲染速度。
4. 按真实时间轴剪辑、混音和添加字幕，留意最后一句不要截断。长片分段渲染，无须每次从头重做。若浏览器不可用，可用已有 Python 绘图库逐帧输出，再交给 FFmpeg 编码。

## 可运行的无声渲染示例
项目已具备 Node、Playwright、Chromium 和 FFmpeg 时，可将下列代码保存为 render.mjs。页面需实现 window.renderFrame(t)，使用自包含 HTML 或本地开发服务器。执行 node render.mjs scene.html draft.mp4 10 30 1920 1080。最后四项为秒数、帧率、宽和高。可用 FFMPEG_PATH 指定可执行文件。只渲染本次项目页面。
\`\`\`js
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
const [source,output,...opts] = process.argv.slice(2);
const [seconds,fps,width,height] = opts.map(Number);
if (!(seconds>0 && Number.isFinite(seconds)) || ![fps,width,height].every(n=>Number.isInteger(n)&&n>0) || width%2 || height%2) throw Error('请检查时长、帧率与偶数宽高');
const browser=await chromium.launch();
try {
  const page=await browser.newPage({viewport:{width,height},deviceScaleFactor:1});
  const errors=[];
  page.on('pageerror', e=>errors.push(e.message));
  await page.goto(source.startsWith('http:') ? source : pathToFileURL(source).href);
  await page.evaluate(async()=>{await document.fonts.ready});
  async function* frames() {
    for(let i=0;i<Math.round(seconds*fps);i++) {
      await page.evaluate(t=>window.renderFrame(t),i/fps);
      if(errors.length) throw Error(errors.join(' '));
      yield await page.screenshot({type:'png'});
    }
  }
  const ff=spawn(process.env.FFMPEG_PATH||'ffmpeg',[
    '-n','-loglevel','error','-f','image2pipe','-framerate',String(fps),'-i','pipe:0',
    '-c:v','libx264','-pix_fmt','yuv420p','-movflags','+faststart',output
  ],{stdio:['pipe','ignore','inherit']});
  const [[code]]=await Promise.all([once(ff,'close'),pipeline(frames(),ff.stdin)]);
  if(code!==0) throw Error('视频编码未成功');
} finally { await browser.close(); }
\`\`\`

## 真实场景
需要事实画面时用内置浏览器搜索公开素材，打开原始页面核对日期、主体和使用许可，记录来源网址与署名。下载可用的原始文件并验证格式和清晰度。需要示意性写实镜头时可用 generate_video 补拍，标明为生成示意。将镜头按时间轴合成，准确的文字、图表和 UI 始终留给代码绘制。`,
  ),
  skill(
    'cinematic-video',
    '视频模型直出',
    '用视频模型直接生成真人、真实光影、复杂自然运动、真人玄幻、电影级大场面、战斗和复杂运镜。',
    `## 镜头设计与生成
1. 默认直接用 generate_video 制作动态画面。明确主体和环境、景别焦距、光源方向、动作因果、镜头路径、落幅及声音。每个镜头选择一条清晰运动主线。单镜头可直接文生视频，无需先生成静帧。
2. 真人关注表情、重心和视线。自然运动说明风、水、布料与光影如何相互作用。宏大场面用前中远景和相对尺度建立纵深。战斗分蓄力、接触、反作用、落点，给出空间方位和镜头避让路径，保持人物、轴线和光向连续。
3. 按单镜头 4–30 秒拆分长片，明确横竖画幅。需要保持人物或场景一致时，用已授权图片或 generate_image 制作首尾帧，传 referenceAssetId 和可选 lastFrameAssetId。需要环境声可开启同步声音，独立旁白可关闭原声后用 generate_audio 配音。
4. 例子「雨夜，低机位跟随骑手掠过石桥，马蹄溅起积水。镜头从后侧加速并行，越过桥栏升至全景，远处山城的灯火逐层显露。冷色天光，水面反射暖光，保留雨声和马蹄声。」
5. 逐镜回看人脸、肢体、接触关系、遮挡、光影与镜头连续性。长片用本地剪辑拼接，精确标题和字幕在后期叠加。仅对已确认存在缺陷且需要重做的镜头新建任务。`,
  ),
];

export const materialSkills = [
  skill(
    'video-material-search',
    '视频素材搜索',
    '用中英文关键词找实拍、访谈和产品演示，解析官网视频，核对出处与使用条件。按时间码预览、选段和导出静音素材。',
    videoSearchGuide,
  ),
  skill(
    'knowledge-opinion-video',
    '知识观点视频',
    '把观点口播做成知识视频。规划论据和分镜，搭配真实素材、数据动画、中文排版和逐句字幕，剪辑并审片。',
    opinionVideoGuide,
  ),
];

export const contentCreationSkills = [...initialContentSkills, ...materialSkills];
