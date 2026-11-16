import {
  gameContractReviewInstruction,
  gameContractSourceRegistry,
  type GameContractSource,
} from './game-contract-review-protocol.ts';
import { gameReferenceProductionReviewGuide } from './game-reference-production-guidance.ts';

/** Fresh outbound guidance only. Does not supply model citations or change
 * the decision parser, frozen evidence, prior requests or permission checks. */
export function gameContractReviewGuidance(sources: readonly GameContractSource[]) {
  const registry = gameContractSourceRegistry(sources);
  const required = registry.filter(s =>
    ['goal', 'constraint', 'contract', 'reference'].includes(s.kind));
  const keys = required.map(s => s.key);
  const constraints = required.filter(s => s.kind === 'goal' || s.kind === 'constraint').map(s => s.key);
  return gameContractReviewInstruction +
    '\n本次宿主从已提供的sourceRegistry推导了approve的必填来源，仍需逐项核对真实数据后决定：' +
    '\nrequiredTopLevelSourceRefs=' + JSON.stringify(keys) +
    '\nrequiredSourceKinds=' + JSON.stringify(required.map(s => ({ key: s.key, kind: s.kind }))) +
    '\napprove的顶层sourceRefs必须显式包含requiredTopLevelSourceRefs里的每个key，另保留实际结论依赖的视觉、片段与音频来源。原片reference条目代表所选原视频及其SHA；引用该片的frame、vision或video-clip不能替代顶层原片条目。合同条目也不能由用户Goal或原片条目替代。' +
    '\ncritical的constraint理解须分别覆盖这些用户来源：' + JSON.stringify(constraints) +
    '。原片reference/合同条目仅用于来源范围核对，不能单独作为observed事实的证据；观察仍引用实际vision/frame/audio/audio-clip/video-clip。' +
    '\nconstraintAllowedSourceRefs=' + JSON.stringify(constraints) +
    '。understanding中classification=constraint的每条事实必须真实来自用户Goal或userConstraints，并引用上述用户key；合同自己的假设归档、权限、入口、modules和验收约定不构成用户规范。类似“合同把未观察到的机制列为假设”是对合同写法的说明，放在summary或unknowns中，从understanding省略，不要标为critical constraint。不得为这类合同说明补一个Goal key来伪装为用户要求，也不要改标observed或inference来保留它。提交前逐条检查分类与真实来源类型。' +
    '\nobservedAllowedSourceRefs=' + JSON.stringify(registry
      .filter(s => ['vision', 'frame', 'audio', 'audio-clip', 'video-clip'].includes(s.kind))
      .map(s => s.key)) +
    '。每条observed必须有上述实际视听来源；只引用goal、contract或reference即使SHA正确也不能证明观察。原片宽高、时长、有无音轨等流元数据放在summary或unknowns并引用reference，不列为observed。不得为了通过格式检查给元数据随意补一个视觉key。' +
    '\n必填key齐全只证明引用范围齐全，不证明合同正确；真实矛盾、关键未知、critical inference和未理解的视听证据仍不能approve。reject仍逐项引用实际矛盾/未知的来源。不要从必填清单编造观察或改写事实。' +
    '\nreferenceMediaMetadata是宿主在同owner/project的ready原片记录中取得的流宽高、总时长及音视频轨存在性，绑定sourceRef；缺项保持未知。它不是视觉/听觉理解，不证明角色、声音内容或采样覆盖，也不证明旋转后的显示尺寸。技术元数据可在summary、contradictions或unknowns引用对应reference来源；understanding的observed仍必须引用实际vision/frame/audio/video-clip，不得补造感知来源。' +
    '\n完整复刻时把原片流宽高和实际画面朝向与合同的canvas、viewport、designWidth/designHeight核对。Three.js或桌面浏览器不意味着游戏必须横屏。横屏窗口内保留竖屏等比绘图区可以成立；未经用户允许把竖屏绘图区改为横屏重排、拉伸或裁去原内容需说明具体冲突。先结合已给画面核实旋转/裁切及坐标空间，不能只凭流尺寸断言显示朝向。没有写尺寸本身不是事实冲突，不强迫编造合同字段。原片总时长也不表示每个瞬间或整条音轨已被模型检查。' +
    '\n输出每条contradiction前，回读contractPaths所指的实际值，准确复述claim，再给出同一主体、同一阶段、同一坐标空间中与它不能同时成立的来源事实。明确两者的互斥点；名称、站位、左右路线的对应一致本身不是冲突。不同角色、时刻、视角或坐标空间不得直接当作互相否定；来源描述不明确或彼此分歧时保留有来源的unknown。' +
    '\nJSON pointer数组索引从0开始：例如只有10个observedFacts时最后一项是/observedFacts/9，/observedFacts/10不存在。只输出实际存在的字段路径；缺失某素材槽时可以指向实际存在的/assets/slots数组，不能编造缺失项的索引。路径必须针对本次完整contract.json，不借用旧版本序号。' +
    '\n将来的实现“可能接反”“容易混淆”“需要复验”不是已经发生的事实冲突；本次尚未提交的源码、素材或动画不能被推测为已错接。若尚未解决的关键身份或动作归属确实阻止开发，说明具体缺失证据并在unknowns中标blocking；一般命名、近似坐标及后续接线风险保留为非阻断待验收项。' +
    '\n最后核对claim和conflict是否真的互相否定。若自己的说明承认两者一致、数量合计一致或“不构成偏离”，不要把该一致项放进contradictions；只保留有实际依据的其他矛盾。不得为了获得approve删除真实矛盾、关键未知或视听证据覆盖要求。' +
    '\n' + gameReferenceProductionReviewGuide;
}
