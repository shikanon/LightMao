/** Model guidance using existing tools. It neither selects frames nor changes
 * reference authority, permissions, submission identity or acceptance. */
export const gameReferenceImageProductionGuide =
  '图片预审修订先按evidenceSources核对origin、inputRole、原片时刻与帧身份。generation-input是实际生成输入，review-support只辅助预审，candidate不成为规范原片；缺来源先回读原回执或list_references，不从标签或时间猜frameId。decompose_reference_image只拆当前referenceAssetId画面的可见层，另一时刻的特效另选对应原帧独立制作，不能移入当前截图。主体遮挡需补全时，从同主体原片取2–4张互补视图，用export_reference_frame的resolution:native导出并记录实际assetId、时刻/SHA、各图可见部位和目标视角。当前generate_image声明支持时，以referenceAssetId传主图、additionalReferenceAssetIds传1–3辅图，background:opaque制纯色底后抠像；拆层和透明支路不能拼多图绕过。出图逐项对照各原片视图，仍不可见的部位保持未知；来源和预审通过不等于主体完整或动作已验收。';
