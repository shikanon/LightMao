import { gameReferenceImageProductionGuide } from '../../packages/shared/reference-image-production-guidance.ts';

/** Fresh model guidance only. It cannot amend contracts, old dispatches, review
 * verdicts, production budgets, tool permissions or completion requirements. */
export const gameReferenceProductionContractGuide =
  '完整复刻不因素材可选或引擎选择而缩减：assets.slots的required表示该文件是否必需，不表示对应角色、场景、HUD、动作或特效可以从最终还原中省略。按真实参考阶段写清视觉与动作的制作方法、负责角色/已有模块、接入接口和同阶段验收；没有文件槽位的程序化表现也保留这些职责。Three.js、Godot、2D或3D只决定技术路线。可用几何、绘制、骨骼、原片提取或生成素材，但未经实际画面与连续动作对照的替身标待验证；复杂主体/演出保留参考锚点和候选制作路径。可先接通技术基线，剩余视觉、动作与完整同步音频仍在原目标内。遵守用户明示制作边界、现有权限和额度，不为补字段编造观察、修改required或发起生成。';

export const gameReferenceProductionReviewGuide =
  '用户要求完整复刻所选原片时，素材可选或实现顺序不等于用户允许缺失。核对合同是否仍给已观察到的主体、场景、HUD、角色动作和独立特效保留具体制作与接入职责及同阶段验收；程序化方案同样需要这些职责。只有文件required:false、引擎名称或一句“几何实现/合成兜底”不能说明视觉与连续动作已还原。合理程序化方案可成立，不能只因没有PNG/视频槽位拒绝，也不能强迫抽象画面付费生成。没有动作/主体依据时列有来源的unknown；合同明确缩减用户目标时才按实际字段和用户/视听来源说明冲突。前置approve只证明本次有界一致性，不批准占位为正式成品；后续真实画面、动作、完整音轨与同步验收仍须保留。不要猜测未提交实现已失败，不修改原回复或完成门禁。';

export const gameInitialReferenceAssetsGuide =
  '本次初始素材职责覆盖所选原片的视觉与动作，可选槽位只描述该文件是否必需，不能据此把本任务缩成声音制作。先核对合同中角色/装备、敌人、场景、HUD、动作和独立特效的制作归属与参考锚点。已有正确素材先复用；选择几何/绘制/骨骼的项目，交接负责模块、接口与待对照项，由Main核验实际画面和连续动作，不代写相邻模块。没有足够方案或候选时，保留具体视觉/动作缺口，在授权范围内先完成一项可装配视觉增量并交接原回执；再按已观察相位处理动作。遵守用户明示制作边界与共享额度，不因本段强制生成，不把静态角色、技术占位或单帧QA当动作已完成，不改冻结合同或扩写权限。声音按原任务独立推进，unknown提交只查原ID；未完成职责与已有回执一并交Main。\n' +
  gameReferenceImageProductionGuide;
