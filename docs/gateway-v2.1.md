# V2.1 历史设计：单管理员、独立 Bearer 密钥

> 此文保留原 V2.1 设计记录。当前 ChatGPT 网页 OAuth 和根路径接入方式以 [chatgpt-web-oauth.md](chatgpt-web-oauth.md) 为准。

本轮保持最简方案，不引入普通用户账号、注册、仓库 RBAC、额外 OAuth 服务或数据库。原 V2 的 Tunnel、HTTP 账户、CNB Token、自动工作区、并发及 PVC/Compose 数据卷保持兼容。ChatGPT 固定密钥模式只在实际客户端支持时使用；不是已完成的 ChatGPT 网页连接验收。

## 管理后台迁移

使用现有 gateway-data 卷及原 GATEWAY_MASTER_KEY，不重新生成主密钥。首次创建或从 V2 升级时，设置 GATEWAY_ADMIN_PASSWORD（16–256 UTF-8 字节，建议随机 32 字节）；若未设置，则沿用 GATEWAY_ADMIN_TOKEN 作为初始密码。用户名固定 admin，地址 http://127.0.0.1:8082/admin。

管理员密码以随机盐 scrypt 哈希持久化在 admin-auth.json，旧的静态管理员 Bearer API 认证不再接受。API 自动化先 POST /api/admin/login（JSON username/password）取得 sessionToken，再通过 Authorization: Bearer 发送。管理员会话存内存，绝对 8 小时、空闲 30 分钟到期；刷新页面需重新登录。退出、重启、修改密码撤销相应会话。修改密码要求当前密码，旧环境变量不会覆盖已保存的密码。登录限流全局每分钟最多 8 次失败，KDF 同时仅 1 个。管理界面保持私有。首次登录/升级后可从 .env.gateway 移除初始密码或旧令牌，但必须保留主密钥和卷；修改密码不影响已签发的 MCP 访问密钥。备份加密数据、密码哈希及主密钥；不要将明文凭据提交 Git。

## HTTPS 反向代理

将 Docker Compose 的 GATEWAY_BIND_ADDRESS 保持为 127.0.0.1，并在后台「运行概览 → 接入服务 → 修改地址」按需在线保存自定义 HTTPS 地址。GATEWAY_PUBLIC_MCP_URL 仅为首次默认值；后台保存覆盖环境变量，留空保存会清除。未自定义时自动显示当前浏览器 origin + /mcp，不代表公网可达。参考 deploy/nginx-mcp.conf.example，在宿主 Nginx 的 http 上下文加载配置，替换域名和受信任证书路径、核对 nginx -t，再 reload。仅 /mcp 对外；/admin、/api、/healthz 不对外转发。需要管理时使用 SSH 端口转发。不要开启未认证的 MCP、把 CNB Token 或 MCP 访问令牌放入 URL、代理日志或源文件。公网服务器建议配合防火墙、OpenAI 官方 mTLS 或按业务实际加 IP 白名单；仅网络限制不能替代每次请求的 Bearer 验证。示例 Nginx 限流为初始值，按负载调整。

管理员在线新增 HTTP 接入，输入名称和 CNB Token，服务端生成独立高熵 MCP 访问密钥。交给使用者的是 HTTPS MCP URL 和 MCP 访问密钥，不是 CNB Token 或管理员密码。每次请求按绑定身份校验权限，停用和重签会使旧 MCP 会话失效。不能仅以 session ID 认证。现有同 UID 进程不是不可信租户的强沙箱，内部可信团队试用。

## ChatGPT 私有插件固定密钥验证

官方 [Plugin manifest 规范](https://developers.openai.com/plugins/build/plugins#fixed-bearer-tokens-and-api-keys) 明确支持非公开用途的 api_key/bearer 声明，公共远程 MCP 发布不支持。ChatGPT 的通用自定义 MCP OAuth 文档仍说明不能提供任意自定义 API key；不能假设网页自定义 MCP 表单已支持固定密钥。

先在 ChatGPT 网页 Plugins 中查看添加自定义 MCP 服务时是否存在 API Key/Bearer 或私有插件连接配置。如果支持，输入真实 HTTPS MCP URL、管理员生成的 MCP 密钥，验证 initialize、tools/list 和最小权限只读调用。如果不支持，使用现有 Tunnel，不改成 no-auth，不在 URL 嵌入密钥；再决定是否需要最小 OAuth 适配。

生成便于测试私有导入的标准 portable 插件 ZIP（只包含 plugin.json 和 mcp.json，不带任何密钥，实际导入入口是否可用由账号和工作区决定）：

    python3 tools/export-private-plugin.py --url https://cnb-mcp.example.com/mcp --output cnb-mcp-private.zip

上传或安装时只在可信私有插件连接配置中输入 MCP 访问密钥，绝不将其写入 ZIP。这个包不是公开发布包，也不保证每个 ChatGPT 网页界面都支持固定密钥；没有现场 HTTPS 地址前不能完成远程端到端验证。

## 交付门禁

- 保留 V2 工作区数据，原静态管理员 API 客户端需迁移到登录会话。
- 回归验证初始密码迁移、错误密码、速率限制、密码轮换、旧会话撤销、重启后密码保留、MCP 密钥与管理员会话严格隔离。
- CI 使用临时可信证书和真实 Nginx 验证 HTTPS 转发、真实 CLI 工具发现、Bearer 鉴权、禁止管理员入口、禁止 query 参数及访问日志脱敏。该证书不用于实际部署。
- Compose 保留 pull_policy: always 和现有命名卷；升级前备份并保存工作。最新 GHCR 发布仅在用户批准合并且所有门禁通过后进行。
- 真实公网 TLS 证书、ChatGPT 私有插件安装和 Bearer 握手仍需使用实际域名验证；未提供域名及真实凭据，不宣称已打通。
