# 手机公网中继

公网模式使用固定的 https://lightmao.tensorbytes.com 服务。桌面端和 Android 均只发起出站 HTTPS 请求。无需给电脑做端口转发。局域网模式独立运行。

## 部署

1. 需要 Node.js 24、systemd、含 http_auth_request 模块的 Nginx 和现有轻喵 API。用受信任的系统用户安装 server.cjs 到 /opt/lightmao-phone/。按服务器运行时路径调整 lightmao-phone.service，放入 /etc/systemd/system/。运行 systemctl daemon-reload 和 systemctl enable --now lightmao-phone。
2. 服务仅绑定 127.0.0.1:4326。请勿将该端口暴露到公网。首次启动在独立的 StateDirectory 创建票据签名密钥，服务重启会沿用，删除密钥会使未过期的票据失效。服务不需要管理员凭据或模型密钥。
3. 先备份 HTTPS 虚拟主机配置，再将 phone.nginx 放到 /etc/nginx/snippets/lightmao-phone.conf，在轻喵 HTTPS server 块中 include 该文件。保留现有 API 和官网路由。执行 nginx -t 成功后再平滑 reload。更换域名时需同步修改两端的固定中继地址。
4. 验证原站首页、/api/health 和 /updates/stable.json。未携带凭据 POST /api/phone/v2/open、/phone/v2/call 和 /phone/v2/next 应返回 401。登录桌面端、选择公网、扫码，确认可在 Wi-Fi 和移动数据之间切换。运行 `node --import tsx --test tests/phone-relay.test.ts` 可本机测试，不会访问线上服务。
5. 回滚时还原原站配置或移除独立的 include，检查 nginx -t 后重载，再执行 systemctl disable --now lightmao-phone。无需重启原有轻喵 API。

## 安卓安装包

桌面端的下载二维码指向固定地址 `https://lightmao.tensorbytes.com/downloads/android/LightMao.apk`。该地址由上述 Nginx 配置直接提供文件，独立于桌面端更新清单和中继认证。只发布使用轻喵 Android 发布证书签名的 APK。更新前核对应用 ID `dev.lightmao.remote`、递增的版本号和 `apksigner verify --verbose --print-certs` 输出的签名证书指纹。签名密钥保存在发布机上。

从 0.2.0 开始，发布证书的 SHA-256 指纹为 `a157f707d2b236a6b64a8044c46f503085662c97991855218a9d18bf0469f067`。此前安装调试版的手机需先卸载调试版，再安装发布版并重新配对。

在服务器创建 root 管理的 `/opt/lightmao-android` 目录，备份旧包，在同一目录暂存新包并核对 SHA-256。将新文件权限设为 0644，再原子重命名为 `LightMao.apk`。通过公网下载并复核 SHA-256 和签名。仅替换 APK 无需重启中继或重新加载 Nginx。

## 请求与有效期

- 只有 /api/phone/v2/open 可签发新的桌面票据。Nginx 先用原有 /api/me 验证当前账号，再清除登录头和 Cookie 后转发。桌面端使用票据调用 ready、next、reply 和 close。手机使用独立的票据摘要调用 call。票据均通过请求头传递，禁止记录配对码或授权头。
- 桌面端用长轮询领取请求。每个房间仅容纳一个在途调用，取出后不再派发。没有持久消息队列。断网不会自动重发指令。房间信息在内存中保留约一分钟，桌面端恢复联网后凭有效票据重建。中继能看到通信时间、地址、长度及路由标识，无法直接读取任务和回复。
- 二维码内的随机配对密钥只使用一次，3 分钟过期。配对响应包含新的随机会话密钥，最长 12 小时。双方使用 AES-256-GCM，消息由 12 字节随机 IV、密文、16 字节认证标签组成。请求附加数据为 LM2/request，回复使用 LM2/response 及原请求 IV。桌面端核对请求时间和已处理的 IV，两端时钟需相差不超过 90 秒。会话版本相同时只返回未改变标记。
- 电脑退出账号或关闭连接会销毁会话密钥。手机进程重启后使用 Android Keystore 保护的本地凭据恢复。手机主动断开会清除手机凭据并通知桌面端，离线时可在电脑上直接撤销。
