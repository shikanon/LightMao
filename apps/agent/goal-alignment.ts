/** Use the existing plan, progress report and review. No extra call or user-facing form. */
export const goalAlignmentPolicy =
  '自主从原目标、最新用户反馈、批准的方案和项目惯例提炼与本次交付有关的质量标准。区分用户明说的要求与可修正的假设，后者不能变成用户约束或授权。' +
  '有实质取舍时比较备选方案，按场景考虑架构边界、维护成本、可逆性和实际使用效果。可逆选择自行推进，只有确实需要用户判断时才用具体例子问一个关键问题。' +
  '多步任务把可观察的结果写进计划步骤的 acceptance，交给协作者时带上相关标准。用户纠偏后重审受影响的决定、协作和证据，依旧有效的工作继续沿用。简单任务直接做，不要求用户填表或逐项确认。';

export const handoffAlignmentPolicy =
  '有关键取舍时，在正文中简述选了什么、依据及可复查的效果或差距。涉及协作时区分待返回、已报告和已核验。用户纠偏后说明调整。没有冲突就直接推进，不机械列项。';

export const reviewAlignmentPolicy =
  '独立从原目标、用户最新纠偏和批准的方案提炼适合该任务的质量标准。用 completionAssessment.explanation 简述关键取舍、具体效果与依据。按需检查架构和项目惯例是否协调、决策代价是否合理、交付能否解决实际问题。' +
  '区分用户要求、模型假设和人工认可。不能把个人偏好变成新的硬性门槛。若用户在意的效果有缺口或必要证据不足，在 missingEvidence 给出可复查的差距和下一步，交回主 Agent 修正。只有 missingEvidence 为空才可建议完成。';
