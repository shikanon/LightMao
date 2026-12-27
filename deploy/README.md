# 后端运行说明

需要 Node.js 24+。本运行包包含 API、管理页面和运行依赖，不包含本地 Agent、用户数据或服务端凭据。

将 `deploy/server.env.example` 复制到运行包之外，填写方舟、管理员及可选 OSS 配置。生产环境必须使用绝对 `LIGHTMAO_DATA_DIR`，关闭 `LIGHTMAO_DEMO`，启用安全 Cookie，并将 `LIGHTMAO_WEB_ORIGINS` 设为实际 HTTPS 来源。

```bash
node --env-file=/etc/lightmao/server.env dist/api/index.js
```

确保环境文件只有服务账号可读。不要将密钥放入前端构建变量，不要在日志中打印环境变量。

API 默认只监听 `127.0.0.1:4318`。使用 `deploy/nginx.conf.example` 和 `deploy/lightmao-api.service` 作为反向代理及 systemd 模板，调整域名、证书、目录和运行账号后再启用。健康检查为 `/api/health`，管理页面为 `/admin`。

管理站「官方密钥」中设置的凭据以 AES-256-GCM 加密。图片、视频、决策和感知未单独配置时使用方舟通用密钥。方舟通用与豆包语音合成密钥优先使用管理站配置，移除该配置后分别读取 `ARK_API_KEY` 和 `DOUBAO_VOICE_API_KEY`。独立部署管理站时将 `dist/admin` 发布到站点根目录，同源代理 `/api/`，并将管理站的 HTTPS 来源加入 `LIGHTMAO_WEB_ORIGINS`。

桌宠语音需要超级管理员在「官方密钥 → 桌宠实时语音（阿里云百炼）」设置北京地域的 API Key，并开通 `qwen3.5-omni-flash-realtime` 和 `qwen3-asr-flash-realtime`。该项独立于方舟和豆包语音。密钥由 API 服务使用，新连接立即采用更新后的密钥。移除密钥后，后台停止签发语音凭证。

升级时请同步更新 API、管理站、桌面端及反向代理。参考 `deploy/nginx.conf.example` 为 `/api/voice/realtime` 转发 WebSocket 升级请求并保留 `Authorization` 请求头。API 服务需能连接 `wss://dashscope.aliyuncs.com`。客户端先用登录会话向 `POST /api/voice/session` 申请有效期 20 秒的一次性凭证，再连接同一 API 实例。每个账号最多同时连接 2 路，每分钟可申请 30 次。语音供应商费用由配置的百炼账号承担。

若备份命令返回 `separateCredentialKeyRequired: true`，请将数据目录的 `official-credentials.key` 单独存放在受限的密钥备份位置。数据库备份只含密钥文件的指纹。恢复时在下方 restore 命令后加上 `--credential-key-file /secure/official-credentials.key`，工具会校验该文件并以 0600 权限恢复。缺失匹配的文件将无法恢复已保存的官方密钥。

停止 API 后整体备份数据目录，包含 SQLite、对象文件及关联状态；不要只复制正在写入的 SQLite 主文件。运行包中的 `tools/backend-data.mjs` 提供备份与恢复工具，恢复时使用独立的新目录：

```bash
node tools/backend-data.mjs backup --data-dir /var/lib/lightmao --output /backups/lightmao-snapshot
node tools/backend-data.mjs restore --backup /backups/lightmao-snapshot --output /var/lib/lightmao-restored
```

更新运行包时保留数据目录及服务配置。

客户端更新仅由正式管理员在「发布管理」中按平台发布或撤回。服务端不跟踪代码仓库或最新 Release，部署新后端会保留已有通知。登录后的客户端每 5 分钟检查后台通知。手动打包、上传安装包、部署后端和通知用户是独立操作。

## 套餐、充值与微信支付

客户端登录后可在「设置 → 套餐管理 / 使用额度 / 个人空间」查看余额、用量及个人素材空间。管理后台的「充值订单」可查看和核对订单，核对结果以微信签名响应为准。

- 默认周套餐（7 天）为 100、1,000、50,000 猫粮，原价分别为 ¥5、¥50、¥2,500；月套餐（30 天）为 1,000、50,000、500,000 猫粮，原价分别为 ¥50、¥2,500、¥25,000。初始兑换比例为 1 元换 20 猫粮，微信实付金额四舍五入到分，最低 1 分。
- 账号首笔成功购买默认 5 折。管理后台的「折扣活动」可按北京时间设定开始、结束时间、实付比例及适用套餐。多个优惠取最低价，已下单的价格不因活动启停而变化。待完成的首充订单最多一笔，确认未支付并关单后可换购。
- 本地演示账号登录时一次性获赠 1,000,000 猫粮。已有的 100,000 额度在下次演示登录时补足差额，保留已用量。配置 `LIGHTMAO_BILLING_TEST_ACCOUNT_IDS`（已有测试账号 UUID，逗号分隔）后，API 启动时为其他指定测试账号各发放一次 100,000 猫粮。赠送额度不会按月或每次登录重置。普通账号的自然月免费额度由 `LIGHTMAO_BILLING_FREE_MONTHLY_TOKENS` 设置。无支付时留空为不限量，设为 `0` 则需付费额度。
- `LIGHTMAO_BILLING_PRODUCTS` 留空使用上述六档。自定义环境仍可传单行 JSON，`priceFen` 使用初始单价（每猫粮 5 分），新订单按后台当前兑换比例计算原价。`plan` 商品指定 `days`，`recharge` 商品不填有效期。历史订单按快照核对。

开通微信支付时，使用直连商户的 Native 支付。将已绑定的 AppID、商户号、商户 API 证书序列号、商户私钥的绝对 PEM 路径和 32 字节 APIv3 密钥填入 `WECHAT_PAY_*`。`WECHAT_PAY_NOTIFY_URL` 使用外网可达的 HTTPS 地址，路径固定为 `/api/payments/wechat/notify`。代理应原样转发请求体和 `Wechatpay-*` 请求头。保持服务端时钟同步。部分填写或凭据格式错误会阻止启动。

配置微信支付公钥 ID 和公钥文件路径，或用 `WECHAT_PAY_PLATFORM_CERT_FILES` 填写从微信支付取得的平台证书 PEM 绝对路径。多张平台证书用逗号分隔。迁移期间同时配置两类凭据，后端按应答和通知里的 `Wechatpay-Serial` 选择验签材料。配置了微信支付公钥时，后端会在出站请求中携带公钥 ID。平台证书换发时，提前加入新证书并重启后端，在切换期间保留旧证书。

全部微信配置留空时仍可查看用量，不能创建支付订单。部署后，使用商户配置做一笔经授权的小额验收，核对扫码、通知、重复通知和客户端到账；通知未到时可在订单详情或管理后台核对。

付费套餐在确认到账时生效，已有付费套餐时顺延至当前付费周期结束。每期额度到期后不结转。充值额度确认到账即生效，优先抵扣套餐额度，用完后再扣充值额度。当前不支持自动续费或自动退款、退款后自动回收额度。

### 在管理后台调整模型计价

登录管理后台，进入「模型计价」。首次启动时初始化 v1，之后读取数据库中的版本。调整模型单价或兑换比例无需重启。配置自定义 Endpoint 时，请给完整 ID 添加价格。开启支付的计量账户在请求未定价模型时会收到错误。

1. 选择模型，核对每百万 Token 的输入、缓存命中和输出单价。输入长度按整次请求选档，命中部分只按缓存价计费。音频输入及命中量按独立价格计算。参考[方舟模型定价](https://docs.volcengine.com/docs/ark/model-pricing?lang=zh)和实际合同校准单价。分时默认关闭，启用后按北京时间的开始时刻（含）到结束时刻（不含）匹配，可跨午夜。
2. 应扣猫粮为人民币成本乘以成本倍率，再乘以每元猫粮数。默认倍率 1，单模型独立倍率会替代默认值。修改兑换比例后，新订单套餐原价须能精确换算为有效的人民币分。已有订单、猫粮余额和历史扣费保持不变。
3. 使用草稿试算最近一万条已结束的调用，再填写说明并发布。请求按发出时的版本结算，后台「调用记录」中可查成本、版本、应扣及实扣。恢复旧版本时先载入草稿，保留后续新增模型，发布后生成新版本。

计费覆盖对话、决策、感知及媒体生成。图片按实际像素档位、张数或图层数、额外参考图计费。视频按 720p 无视频输入的生成 Token 计费。Seed Audio 1.0 按原始时长计算，暂用[豆包语音计费说明](https://docs.volcengine.com/docs/doubao-voice/billing-instructions?lang=zh)中 30 分钟资源包的参考价。

供应商没有返回缓存量时使用普通输入单价。仅有总 Token 且无法区分输入输出等计量不足的记录不扣费。实扣保留小数，余额为零会阻止新的计量请求，已发出的请求至多扣至余额为零。环境变量和账本中的历史额度字段沿用 `tokens` 名称，单位为猫粮。用量统计中的 Token 仍为模型实际用量。
