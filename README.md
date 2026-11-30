# Orca API Balance（中转余额）

在 Windows 版 Orca 的状态栏显示账户余额或席位的七天剩余余额。首次使用时，在本机填写显示名称、完整的 HTTPS 余额接口地址和该接口的凭证。查询方式可在面板中选择。

## 安装和配置

1. 在 Orca 1.4.277 或更高版本中打开 **Settings → Plugins**，选择从 Git URL 安装。填写 `https://github.com/Lazarus-glhf/orca-api-balance.git`，分支选择 `main`。私有仓库需要当前 Git 账号有读取权限。
2. 启用插件，从侧栏打开 **中转余额**。按面板提示配置接口和密钥。密钥由 Orca 的系统加密存储保存。
3. 使用「账户余额（JSON 字段）」时，填写余额字段路径和币种。例如返回 `{"success":true,"code":0,"data":{"balance":"12.50"}}`，路径填 `data.balance`，美元填 `USD`。保存接口设置后粘贴该接口接受的 API Key 或登录令牌，点击 **保存密钥**。插件通过 HTTPS GET 发送 Bearer 凭证。令牌过期时，在本机替换即可。
4. 使用「七天席位余额」时，可参照[合成响应样例](test/fixtures/current.json)。查询返回多个席位时，选择要显示的席位。面板显示七天余额、账本有效期、重置时间和数据时间。时间使用北京时间。

插件每十分钟刷新一次，也可以点击状态栏或面板中的 **立即刷新**。查询失败或金额未知时，状态栏显示相应状态。接口返回旧账本时，金额旁会标记“待刷新”。

## 本地开发

使用 Node.js 22 或更高版本运行 `npm test`。测试使用合成数据、模拟 HTTP 和模拟 Orca 宿主。已安装 Orca 桌面端 CLI 时，可以在仓库目录运行 `orca plugin validate .`，然后用 `orca plugin dev watch .` 加载插件。
