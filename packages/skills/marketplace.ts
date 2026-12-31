import type { SkillMarketEntry, SkillMarketPackage } from '../shared/types.ts';
import { curated, curatedPackage } from './curated.ts';
import { naturalWriting } from './natural-writing.ts';
import { shortVideoStoryboard } from './short-video-storyboard.ts';
import { musicSearch } from './music-search.ts';
import {
  describeSkillResource,
  packageDigest,
  parseSkill,
  resourcePath,
  SKILL_LIMITS,
} from './format.ts';

export interface Publication {
  id: string;
  name: string;
  description: string;
  category: SkillMarketEntry['category'];
  version: string;
  instructions: string;
  references: Record<string, string>;
  scripts?: Record<string, string>;
}

function publish({
  id,
  name,
  description,
  category,
  version,
  instructions,
  references,
  scripts,
}: Publication): { entry: SkillMarketEntry; bundle: SkillMarketPackage } {
  const source = `---\nname: ${id}\ndescription: ${JSON.stringify(description)}\nmetadata:\n  version: ${JSON.stringify(version)}\n---\n# ${name}\n\n${instructions.trim()}\n`;
  parseSkill(source, id);
  const files = [
    { path: 'SKILL.md', bytes: Buffer.from(source) },
    ...Object.entries(references).map(([filename, text]) => ({
      path: resourcePath(`references/${filename}`),
      bytes: Buffer.from(text.trim() + '\n'),
    })),
    ...Object.entries(scripts ?? {}).map(([filename, text]) => ({
      path: resourcePath(`scripts/${filename}`),
      bytes: Buffer.from(text.trim() + '\n'),
    })),
  ];
  const totalBytes = files.reduce((sum, file) => sum + file.bytes.length, 0);
  if (
    files.length > SKILL_LIMITS.files ||
    totalBytes > SKILL_LIMITS.totalBytes ||
    files.some(({ bytes }) => bytes.length > SKILL_LIMITS.fileBytes)
  )
    throw new Error(`Market skill ${id} exceeds the local bundle limits`);
  const sha256 = packageDigest(files.map(({ path, bytes }) => describeSkillResource(path, bytes)));
  return {
    entry: {
      id,
      name,
      description,
      category,
      version,
      publisher: 'LightMao',
      sha256,
      fileCount: files.length,
      totalBytes,
    },
    bundle: {
      rootName: id,
      files: files.map(({ path, bytes }) => ({ path, base64: bytes.toString('base64') })),
    },
  };
}

const publications = [
  publish(naturalWriting),
  publish(shortVideoStoryboard),
  publish(musicSearch),
  publish({
    id: 'playtest-observation',
    name: '试玩观察记录',
    description: '用可复现的观察记录整理试玩问题，区分直接证据、推测和待验证项。',
    category: '测试',
    version: '1.0.0',
    instructions: `
先读 references/observation-sheet.md。根据用户提供的试玩素材或当前会话的试玩结果，写一份可以交给其他人复验的记录。

1. 记录版本、运行环境、关卡、起始状态和输入顺序；缺失的信息标为未记录。
2. 每条问题分别写期望、实际、复现步骤、影响和证据位置。保留原始时间点或帧号。
3. 只有可重复的观测才写成复现结果。偶发、未验证或样本不足的结论分别标注。
4. 最后列出最多三个优先复验项，说明完成复验需要观察到什么。`,
    references: {
      'observation-sheet.md': `
# 试玩记录表

- 版本 / 设备 / 控制方式：
- 场景 / 起点：
- 问题与影响：
- 逐步输入：
- 预期 / 实际：
- 证据位置：
- 重试次数、命中次数：
- 未验证或矛盾信息：

例：在房间入口按一次交互键，第 12.4 秒未打开门，画面仍显示提示。只试过一次，先记录为待复验。`,
    },
  }),
  publish({
    id: 'game-feature-brief',
    name: '玩法提案画布',
    description: '把一个玩法点子整理成可以快速制作和试玩验证的原型提案。',
    category: '策划',
    version: '1.0.0',
    instructions: `
读取 references/brief-template.md，围绕用户希望验证的一个玩法问题写提案。

1. 用一句话明确玩家身份、要做的事和反馈。
2. 将核心循环拆成输入、状态变化、反馈、下一次选择。用一个具体回合作为例子。
3. 明确首版需要的场景、道具和反馈。另列可延后项和明确不做的范围。
4. 给出试玩观察标准，说明什么结果支持本提案，什么结果要求调整。`,
    references: {
      'brief-template.md': `
# 玩法提案

- 玩家目标：
- 原型要回答的问题：
- 一回合示例：
- 最小可玩范围：
- 延后范围：
- 通过标准 / 反例：
- 建议的下一步：

用可观察事件定义标准，例如「玩家第一次拾取道具后能否在 10 秒内找到用途」。`,
    },
  }),
  publish({
    id: 'asset-handoff-sheet',
    name: '素材交付清单',
    description: '为角色、特效和界面素材制作可供项目集成的命名、尺寸与验收清单。',
    category: '美术',
    version: '1.0.0',
    instructions: `
先读 references/asset-contract.md，再按用户的风格要求与项目限制整理交付表。

1. 按用途列素材，记录输出格式、尺寸、透明要求和集成位置。
2. 带动画的资源另列动作、帧次、帧率、对齐点和循环要求。
3. 区分源文件和游戏运行时文件。仅把实际存在且已检查的文件写成已交付。
4. 将待定规格和缺件单列，给出一个可验证的集成检查。`,
    references: {
      'asset-contract.md': `
# 交付表字段

| 素材名 | 用途 | 格式 | 尺寸 | 透明/锚点 | 文件路径 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |

验收时查看原尺寸、目标缩放、透明边缘和锚点。角色动画还需比较起止帧是否能自然衔接。`,
    },
  }),
  publish({
    id: 'interface-state-map',
    name: '界面状态梳理',
    description: '用状态表梳理加载、空列表、失败与恢复，给出用户可验证的交互验收项。',
    category: '程序',
    version: '1.0.0',
    instructions: `
读取 references/state-matrix.md。选定一个用户动作，梳理从触发到完成的界面状态。

1. 记录数据从哪里来及入口条件，区分首次加载、空结果、已加载和加载失败。
2. 为每个状态规定能做的动作、反馈位置和返回路径。避免失败后丢失用户已输入的信息。
3. 补齐跨页面返回、重复点击和键盘操作。重要结果要能被辅助技术感知。
4. 给出一条正常流和一条恢复流的验收步骤，明确预期显示和状态变化。`,
    references: {
      'state-matrix.md': `
# 状态表

| 状态 | 进入条件 | 界面反馈 | 可执行动作 | 下一状态 |
| --- | --- | --- | --- | --- |
| 正在加载 | 发起读取 | 显示进度状态 | 等待、返回 | 成功、无结果、失败 |
| 失败 | 请求返回错误 | 显示原因和处理方式 | 重试、返回 | 正在加载、离开 |

验收时观察双击、断网后重试，以及返回时输入是否保留。`,
    },
  }),
];

export const skillMarket = [...publications, ...curated].map(({ entry }) => entry);
export const marketPackage = (id: string, version: string) =>
  publications.find(({ entry }) => entry.id === id && entry.version === version)?.bundle ?? curatedPackage(id, version);
