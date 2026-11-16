/** Exact previous built-in body, exported from the authorized pre-upgrade stock record.
 * No account, credential or user-authored content is included. */
export const implementationBeforeEvidence = {
  name: '游戏模块实现',
  format: 'agent-skill' as const,
  bodySha256: '6354b70c0c00cdd97fca7b722344325024d8016ecaf65190879eb8c6f57cedb5',
  content: `---
name: game-implementation
description: "按当前游戏合同实现独立模块、修复运行问题并交接可核验变更，适用于浏览器游戏和Godot原生游戏。"
---

# 游戏模块实现
核对当前私有工程、Goal/合同、实际接口、分配写路径和相关资源后实施。读取直接依赖与具体报错位置，避免反复通读或整份重写已存在模块。接口错误以当前文件和运行返回为准，不能沿用过期Tool not found或缓存报告。
让输入驱动真实状态，状态驱动表现。接入资源manifest而不重命名邻接角色尚在制作的接口；缺素材时保留可识别的待接入项并报告，不能静默以圆球/文字替代后宣布美术完成。角色模块不另造主入口，也不修改别人的状态、资源或路径来解锁。
做最小可解释改动，按语法/模块接线、实际运行、相关行为逐层验证。浏览器使用真实试玩，Godot使用授权引擎和原生试玩；导入成功不能代替操作成功。复用当前版本已有有效日志和截图，代码变化后重验受影响行为。
连续修复没有新的运行观测时，先取得一个能区分假设的日志、输入结果或画面，再改。未知执行结果先核对原ID，不能为了通过而删断言、改成功条件或重提收费工具。真实进展可持续执行，无累计步骤截止。
交接变更路径和接口、实际证据引用、剩余缺陷与集成要求；私有分支完成不等于主工程已合并。主Agent核验当前源再应用，遇版本冲突保留当前修改并重新协调。`,
};
