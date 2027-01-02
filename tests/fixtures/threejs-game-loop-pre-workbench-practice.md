# Three.js 3D 游戏制作与试玩
通过 prepare_frontend_engine 导入固定版本的本地 ESM 库，从自包含 HTML 加载游戏模块。用 Three.js 实现场景、主体、相机和实际空间交互；状态与提示可用 DOM 展示。不得依赖 CDN、预录视频或 2D 占位画面。
用 requestAnimationFrame 更新，按实际时间处理移动与玩法；窗口尺寸变化时更新渲染区及相机比例。给出清楚的操作、即时反馈、胜负与重开。按实际键盘事件驱动状态。
给浏览器试玩提供 data-lightmao-playtest JSON，state 从真实游戏变量取值，actions 标明可操作按键。用 run_browser_playtest 完成至少一次真实输入、核对有意义的状态断言并查看 WebGL 实际截图。Canvas 画图调用和静态链接不能证明 WebGL 画面正确。修复后在当前版本复验，同时记录入口、真实试玩 ID 和未覆盖项。
