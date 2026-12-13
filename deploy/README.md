# 后端运行说明

需要 Node.js 24+。本运行包包含 API、管理页面和运行依赖，不包含本地 Agent、用户数据或服务端凭据。

将 `deploy/server.env.example` 复制到运行包之外，填写方舟、管理员及可选 OSS 配置。生产环境必须使用绝对 `LIGHTMAO_DATA_DIR`，关闭 `LIGHTMAO_DEMO`，启用安全 Cookie，并将 `LIGHTMAO_WEB_ORIGINS` 设为实际 HTTPS 来源。

```bash
node --env-file=/etc/lightmao/server.env dist/api/index.js
```

确保环境文件只有服务账号可读。不要将密钥放入前端构建变量，不要在日志中打印环境变量。

API 默认只监听 `127.0.0.1:4318`。使用 `deploy/nginx.conf.example` 和 `deploy/lightmao-api.service` 作为反向代理及 systemd 模板，调整域名、证书、目录和运行账号后再启用。健康检查为 `/api/health`，管理页面为 `/admin`。

停止 API 后整体备份数据目录，包含 SQLite、对象文件及关联状态；不要只复制正在写入的 SQLite 主文件。运行包中的 `tools/backend-data.mjs` 提供备份与恢复工具，恢复时使用独立的新目录：

```bash
node tools/backend-data.mjs backup --data-dir /var/lib/lightmao --output /backups/lightmao-snapshot
node tools/backend-data.mjs restore --backup /backups/lightmao-snapshot --output /var/lib/lightmao-restored
```

更新运行包时保留数据目录及服务配置。

官方服务可在服务环境中设置 `LIGHTMAO_AUTO_DESKTOP_RELEASES=1`，重启后立即检查 GitHub 最新正式版，以后每 5 分钟检查一次。默认关闭。只接受 shikanon/LightMao 对应版本的 Windows x64 ZIP 和 Apple 芯片 Mac DMG。两份包需同时具备 SHA-256 摘要。后台可以撤回或单独调整通知，已处理的版本不会重复发布。客户端登录后每 5 分钟刷新，旧版无检测功能的用户须先手动升级一次。后端运行包由同一构建生成，服务切换与数据备份仍单独执行。

桌面客户端内置 `https://lightmao.tensorbytes.com`。登录、账号、模型网关和本机 Agent 的会话校验都连接同一个 HTTPS API。自托管时可在高级设置中切换，或用 `LIGHTMAO_API_URL` 指定服务根地址。反向代理只需转发云端 API 和管理页面，`/local/` 由客户端的私有 IPC 通道处理。方舟及 OSS 密钥始终留在后端。

## 套餐、充值与微信支付

客户端登录后可在「设置 → 套餐管理 / 使用额度 / 个人空间」查看余额、用量及个人素材空间。管理后台的「充值订单」可查看和核对订单，核对结果以微信签名响应为准。

- 默认周套餐（7 天）为 100、1,000、50,000 猫粮，原价分别为 ¥5、¥50、¥2,500；月套餐（30 天）为 1,000、50,000、500,000 猫粮，原价分别为 ¥50、¥2,500、¥25,000。猫粮单价为 ¥0.05（5 分），微信实付金额四舍五入到分，最低 1 分。
- 账号首笔成功购买默认 5 折。管理后台的「折扣活动」可按北京时间设定开始、结束时间、实付比例及适用套餐。多个优惠取最低价，已下单的价格不因活动启停而变化。待完成的首充订单最多一笔，确认未支付并关单后可换购。
- 演示账号在登录时一次性获赠 100,000 猫粮。可配置 `LIGHTMAO_BILLING_TEST_ACCOUNT_IDS`（已有测试账号 UUID，逗号分隔），API 启动时为对应账号各发放一次。赠送额度不会按月或每次登录重置。普通账号的自然月免费额度由 `LIGHTMAO_BILLING_FREE_MONTHLY_TOKENS` 设置；无支付时留空为不限量，设为 `0` 则需付费额度。
- `LIGHTMAO_BILLING_PRODUCTS` 留空使用上述六档。自定义环境仍可传单行 JSON，`priceFen` 必须符合统一单价。`plan` 商品指定 `days`，`recharge` 商品不填有效期。历史订单按快照核对。

开通微信支付时，使用直连商户的 Native 支付。将已绑定的 AppID、商户号、商户 API 证书序列号、商户私钥的绝对 PEM 路径和 32 字节 APIv3 密钥填入 `WECHAT_PAY_*`。`WECHAT_PAY_NOTIFY_URL` 使用外网可达的 HTTPS 地址，路径固定为 `/api/payments/wechat/notify`。代理应原样转发请求体和 `Wechatpay-*` 请求头。保持服务端时钟同步。部分填写或凭据格式错误会阻止启动。

配置微信支付公钥 ID 和公钥文件路径，或用 `WECHAT_PAY_PLATFORM_CERT_FILES` 填写从微信支付取得的平台证书 PEM 绝对路径。多张平台证书用逗号分隔。迁移期间同时配置两类凭据，后端按应答和通知里的 `Wechatpay-Serial` 选择验签材料。配置了微信支付公钥时，后端会在出站请求中携带公钥 ID。平台证书换发时，提前加入新证书并重启后端，在切换期间保留旧证书。

全部微信配置留空时仍可查看用量，不能创建支付订单。部署后，使用商户配置做一笔经授权的小额验收，核对扫码、通知、重复通知和客户端到账；通知未到时可在订单详情或管理后台核对。

付费套餐在确认到账时生效，已有付费套餐时顺延至当前付费周期结束。每期额度到期后不结转。充值额度确认到账即生效，优先抵扣套餐额度，用完后再扣充值额度。当前不支持自动续费或自动退款、退款后自动回收额度。

计费覆盖后端模型对话网关（含上下文重编排），每个上游回执中的 Token 扣 1 猫粮；没有用量回执的请求不计入扣减，媒体生成及其他能力也不扣对话额度。余额为零会阻止新对话，已启动的请求可能跨过余额边界。用量统计汇总历史可用回执；任务耗时、技能及插件使用由当前设备的本地记录提供。
