# 浏览器游戏制作与试玩
修改已有代码时按报错行读取，优先用 edit_file 精确替换唯一片段，保留其余代码；不要从归档摘录重写整个文件。先观察工程。将用户的一句话转为有移动、节奏或资源选择，即时反馈、得分或胜负和重开的完整核心循环，避免只有按钮计数。使用本机自包含 HTML/CSS/JS 与 Canvas，不能依赖 CDN。复杂游戏拆为页面、样式、状态逻辑与绘制模块，单次写入遵循当前工具的UTF-8字节上限；先保存能打开的页面和最小核心循环并实际运行，再分模块补完。原型可用程序图形；参考复刻视觉差距明显时按需使用已授权图片模型制作并导入素材，不把占位图当美术还原。先保存简短计划，然后写文件并实际试玩。
为自动化暴露游戏运行时状态：<script type="application/json" data-lightmao-playtest>，持续更新 {state:{phase,score,player_x,...},actions:[{id,label,key,holdMs}]}。key 支持 A–Z、0–9、UP/DOWN/LEFT/RIGHT/SPACE/ENTER/ESCAPE/SHIFT，holdMs 20~500；标签清楚说明方向和效果。监听真实 keydown/keyup，不为测试动作伪造胜利。状态来自实际游戏变量。
调用自动试玩传自然语言目标、有意义且可复现的状态断言和合理步数；验证输入反馈、得分/胜负及重开。失败读取日志修复，再跑当前版本。返回可玩预览和证据；Goal 模式以本目标产生的真实 playtest ID 提交 complete_goal。不得把静态阅读或编译称为试玩，技术通过不代表高可玩性。缺少能力用 request_capability，由用户在界面启用。
