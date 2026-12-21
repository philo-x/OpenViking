# Studio 账号密码登录

管理员在原有「用户管理」中创建用户并设置初始密码。用户登录后直接使用完整 Studio，点击左下角「设置 → API Key」即可为不同应用创建和管理个人 Key。已有客户端和管理员仍可用 API Key 登录。

## 启用

默认关闭。服务端与 Studio 必须共用同一 HTTP 源，使用一个服务实例、一个 worker，关闭账号文件监听，账号存储需要可写。保留原有的 `server.root_api_key` 和账号存储设置，将下列配置合并到 `ov.conf` 的 `server` 节点。

```json
{
  "auth_mode": "api_key",
  "workers": 1,
  "studio_login": {
    "enabled": true,
    "origin": "http://127.0.0.1:1933",
    "default_account": "acme",
    "credential_dir": "/var/lib/openviking/studio-passwords"
  }
}
```

- HTTP 不加密密码和会话，仅建议在本机使用。
- `origin` 换成浏览器访问的源，包含实际端口，不含路径和末尾斜杠。反向代理需保留 Origin 和 X-Studio-CSRF 请求头。
- `default_account` 可省略。设置后登录页只需用户名和密码，并将密码登录和密码管理限制在此租户。多个租户共用入口时省略该项，登录时填写租户 ID。
- 文件存储使用 `credential_dir` 指定服务用户独占的绝对路径，权限 0700。请放在资源目录和静态目录之外，随用户注册表一起备份。密码哈希及首次创建密钥时生成的 `api-keys.aes` 保存在私有目录。新密钥的验证哈希与加密副本保存在用户记录的 `keys` 数组中。旧记录按需转换。丢失该文件会影响回显，请单独安全备份。
- MySQL 使用 `server.account_store.provider = "mysql"`，省略 `credential_dir`。新库执行[建表脚本](../../../openviking/server/account_stores/sql/init.sql)。已有库先备份，在启用前一次性执行[增量脚本 0002](../../../openviking/server/account_stores/sql/changes/0002_studio_passwords.sql)。已完成 0002 的库跳过此步。停止旧版本写入后执行[增量脚本 0003](../../../openviking/server/account_stores/sql/changes/0003_named_keys.sql)，为凭证表增加名称列并解除单 Key 限制。原 Key 保持有效。使用多 Key 后请勿用旧版服务写入。未启用密码登录的旧库可以继续使用原表结构。
- MySQL 需要反复查看和复制时，在 `server.account_store.params` 设置 `credential_storage` 为 `encrypted`，并提供 `credential_encryption_key`（32 个随机字节的 Base64 编码）。已有加密配置请沿用原密钥。保留默认 `hash` 模式时只能在生成时复制。历史哈希无法回显，按需重新生成后更新应用配置。
- 更新 Studio 构建产物并重启服务。确认同源的 `/health` 返回 `studio_login` 后打开 `/studio/`。独立 Gateway、跨域部署及 `redis_mysql` 继续使用原认证方式。

## 操作

1. 首次使用时选择「使用 API Key 登录」，以 ROOT Key 进入管理后台。新建用户时填写 6 至 256 个字符的初始密码。已有用户使用「重置密码」开通登录。ROOT 可以重置普通用户和管理员密码，ADMIN 只能重置本租户普通用户密码。ROOT 和 GLOBAL 不支持密码登录。
2. 用户输入账号密码，进入原工作台。用户组、目录读写限制和后台角色沿用现有规则。密码会话固定当前身份，切换账号请先退出。
3. 在左下角「设置 → API Key」为每个应用分别命名和创建密钥。所有 Key 共享当前用户的权限。点击眼睛或复制按钮可取回加密保存的 Key。重命名不改变凭证。重新生成或撤销只影响选中的 Key 和它授权的 OAuth 令牌。多 Key 用户通过密码会话进行 OAuth 授权时需选择一个 Key。
4. 浏览历史会话无需个人 API Key。启用 VikingBot 后，文件系统的 Agent 面板和会话页共用对话密钥。没有密钥时点击「创建并使用 API Key」即可创建名为 Studio Agent 的个人密钥。只有一把可回显的密钥且无其他密钥时自动选中，多把密钥时通过输入框上方的下拉菜单选择或切换。当前标签页按租户和用户记住密钥 ID，刷新后通过登录会话重新取回密钥。明文仅保留在内存中，发送对话时只传给同源 Bot 代理。仅存哈希的密钥无法自动恢复，请在创建后复制保存，以后可直接使用 API Key 登录。
5. 修改或重置密码会结束该用户的登录会话，不影响已有 API Key。变更角色后需重新设置密码。默认空闲 30 分钟或登录满 8 小时后需重新登录，服务重启也会结束会话。

旧客户端调用原创建用户接口且不传 `password` 时，仍按原规则签发 Key。使用密码创建的用户不会自动获得 Key。要停用账号登录，将 `studio_login.enabled` 改为 `false` 并重启，保留已有列和密码文件即可。
