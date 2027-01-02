# 轻喵卡桌面端联调

本目录的 `LMCCentral.swift` 和 `LMCProtocol.swift` 来自 [LightMao-Card 的共享 Swift 源码](https://github.com/shikanon/LightMao-Card/tree/main/shared/Swift)。`Main.swift` 只负责桌面进程管道。编译用 Swift 6，最低目标 macOS 13。无需为蓝牙另开 TCP 服务。实际语音转写要求当前服务器已开通阿里云百炼语音服务，个人助手需要可用的模型。

## 构建开发版

在仓库根目录执行以下命令。首次编译需仓库要求的 Node、pnpm、平台可选依赖、Xcode 命令行工具和 Swift 6 工具链。

```sh
pnpm install --frozen-lockfile
pnpm build:desktop
pnpm desktop
```

- 单独编译蓝牙助手用 `node scripts/build-card.mjs`。输出为 `dist/runtime/lightmao-card`，自带蓝牙用途说明和本机 ad hoc 签名。常规构建无需相邻仓库。开发时可运行 `LIGHTMAO_CARD_ROOT=../LightMao-Card node scripts/build-card.mjs --sync-card` 同步两个上游 Swift 文件，同时从 `firmware/main/portrait.c` 生成与卡上一致的 54×52 本人像素矩阵。SVG 预览和卡片绘图均不携带原始照片。
- Mac 打包沿用 `pnpm package:desktop` 的原有依赖和签名检查。安装后的首次蓝牙授权、拒绝后恢复、辅助进程签名与钥匙串访问需实机验证。只在用户点击搜索时启动助手。
- 公开名片可使用像素本人或像素猫，支持暖橘、银蓝和薄荷配色。账户显示名可用于昵称草稿，邮箱和常见电话号码会被过滤，昵称可以重新编辑。点击发送并在卡上确认才会公开。昵称最多一行，简介两行，链接只允许不带私密参数的公开 HTTPS 地址。主进程对传输对象做字段白名单，原生层在下发前复查字节和字宽，卡上确认才保存。换设备后先重新预览，不会自动带出另一台宿主的旧内容。
- 蓝牙身份与应用登记独立。钥匙串保存每个外设的应用密钥，主进程及工作台都不接收密钥。断开后请重新搜索。重装固件丢失绑定时，双方忘记卡片并清理系统配对再重新添加。

## 个人助手对话

1. 在 Mac「设置 → 常规 → 轻喵卡」连接卡片。仅当固件支持语音且协商分片长度足够时，才会出现「本次连接允许与个人助手语音对话」。开启后在卡上按住圆键说话，松开即发送。电脑可在该设置下看到最新一问一答，在个人助手中查看保留的对话。
2. 使用手机时，在电脑「手机遥控」里为本次配对明确授权，再去 iOS 端刷新连接并开启。电脑端的助手开关与工作共享授权彼此独立，锁屏、睡眠、退出账号和断开连接都会取消助手访问。主动关闭会清除设备上的临时对话，上传尚未结束时可能断开蓝牙。电脑已保存的个人助手对话仍保留。
3. 语音由卡上按键触发。Mac 的 Swift 助手只提交完整一轮录音，Electron 主进程在内存中按 100 ms 分片给已有听写服务，再补 700 ms 静音收尾。阿里云百炼做转写。只拼接最终结果，部分识别不会派发。主进程不把录音交给界面，也不会把模型密钥或短期服务票据交给卡片。
4. 经验证的文本送给 `PersonalAgent`。卡片使用同一登录账户、人格、模型与长期对话，模型只收到当次提问及本次授权下最近最多 8 条卡片对话。此路径关闭项目委托、审批、浏览器、电脑操作、记忆修改和读取其他聊天历史。接口只返回当前请求的简短回复。超时后请在电脑查看，无自动重发。卡片请求不会覆盖工作台草稿。
5. LM1 和 LM2 均沿用原有配对。配对手机可在 `projects.cardName` 取得处理后的昵称，授权助手时额外收到 `cardAssistant=1`。听写使用 `voice` 的 `cardDictate` 模式。发送文字用 `cardAssistant`，核对用 `cardAssistantQuery`，取消用 `cardAssistantCancel`。电脑端将查询范围绑定至当前账号和本次授权，不接受手机指定的路由、项目或会话。

## 只在测试账号验证停止

打包版本和默认启动均不开启卡片停止。需要在独立测试环境运行 `LIGHTMAO_CARD_TEST_CONTROL=1 pnpm desktop`。绝不要用真实工作或付费任务进行首轮验证。

- 直连时先在「轻喵卡」只读关注一个会话，再勾选本次关注的停止授权。手机中转时在「手机遥控」中点击「授权下一次卡片共享」，60 秒内用支持调试停止的 iOS 版本主动开启停止并共享。每次切换都要重新授权。
- 卡片只对已核实的普通 Act 运行提供停止。目标、计划、定时任务、看板、协作和已委派的执行不适用。确认时可在桌面切换会话验证绑定仍正确。取消或过期不影响任务。停止不会回滚已做修改。
- 预期看到受理后再看到终态。若网络中断，只读核对原运行结果。请勿重发停止。权限、计划审批和普通提问继续在原宿主处理。

## 离线测试

```sh
node --import tsx --test tests/{card,card-assistant,desktop-phone,phone-relay,phone-media,voice-service,voice-realtime,personal-session-routing}.test.ts
node --import tsx scripts/qa-card.mjs
node --import tsx scripts/qa-phone.mjs
```

第一条命令使用回环服务模拟 ASR 和模型供应端，验证临时票据、音频与静音分帧、识别去重、个人助手对话与项目隔离。第二条命令要求已经构建工作台和 Agent 运行资源，使用 Playwright Chromium，可设 `LIGHTMAO_CARD_QA_CHROME=1` 使用本机 Chrome。临时目录内创建演示账号和本地模型替身，以模拟卡片事件驱动真实界面、个人助手回复、Agent 路由、普通 Act 停止及终态核对。第三条命令启动隔离的隐藏 Electron，检查真实 IPC、LM1 手机配对、权限、跨会话隔离和撤销。以上测试均不扫描蓝牙、不访问在线模型。跨端验证可从 LightMao-iOS 运行 `Scripts/test-card.sh --desktop`。

## 代码入口

- `apps/desktop/card-speech.cjs` 负责语音识别。`apps/agent/personal/{service,routes,model}.ts` 实现仅聊天的 `/local/personal/card/{send,query,cancel}`。
- `apps/desktop/card.cjs` 管理辅助进程、限制管道消息、校验工作台 IPC 发送者，锁屏、休眠和窗口退出时终止连接。
- `apps/web/src/features/LightMaoCard.tsx` 与 `card-link.ts` 处理配对、预览、固定会话、提醒、快照续期和命令回执。watchRun 只作为刷新信号，不传输原始消息。
- `apps/agent/card.ts` 保存单一共享的临时令牌和版本。仅本地授权路由 `/local/card/{attach,view,stop,query,detach}` 可访问。Agent 在同一同步调度段核实身份和运行范围、消费许可并中断原运行。终态复查以原 run 为准。
- `apps/desktop/phone.cjs` 和 `phone-internet.cjs` 保留现有手机配对。新版客户端可读 `projects.cardBridge=1`，通过 `cardAttach`、带 `cardCtx` 的 `view`、`cardCommand`、`cardQuery`、`cardDetach` 中转。仅传卡片摘要，iOS 的完整会话内容不能写入蓝牙链路。
