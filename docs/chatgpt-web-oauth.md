# ChatGPT 网页版 HTTPS MCP 接入

## 最短流程

1. 更新网关镜像及反向代理配置（见 deploy/nginx-mcp.conf.example）。保留原 .env.gateway、GATEWAY_MASTER_KEY、gateway-data 命名卷。旧 /mcp 和 Tunnel 继续可用。
2. 管理入口改为 https://你的域名/admin；根路径现在是 MCP，不再是管理页面。默认公网反代仅暴露 MCP 和必要的 OAuth 路由；管理员通过 SSH 端口转发或明确受限的 /admin、/api/* 路由访问。
3. Agent-OS 官方生产镜像默认配置可信 HTTPS 根域名 https://cnb-mcp.agent-os.lingmiaoai.com，OAuth 自动启用，无需后台点击启用。优先级：非空后台自定义地址 > GATEWAY_PUBLIC_MCP_URL > GATEWAY_DEFAULT_PUBLIC_MCP_URL。旧 /mcp 地址自动规范化，旧空值自动恢复部署默认；清空自定义地址不会关闭正式部署的 OAuth。其他域名在 .env.gateway 覆盖默认域名。无可信域名的纯本地部署仍不能签发 OAuth 令牌，不信任请求 Host。
4. 接入管理新增 HTTP MCP 接入，每人绑定自己的 CNB Token，安全分发独立 MCP 访问密钥。
5. ChatGPT 网页 https://chatgpt.com/plugins → + → 添加自定义 MCP 服务器：填写名称 CNB 和 HTTPS 根域名，选择 OAuth；先重试元数据发现。优先选择 CIMD，也可选择 DCR，均无需手填 client ID/secret。创建并安装插件，第一次授权在本服务的 /oauth/authorize 页面输入 MCP 访问密钥，而不是 CNB Token 或管理员密码。
6. 授权成功后通过 @CNB 查询可访问的仓库。ChatGPT 自动使用 OAuth access/refresh token；到期、撤销或刷新重放防护触发时需要重新授权。

本工程只实现服务端，**不实现 ChatGPT 的插件创建界面**。未完成真实公网 ChatGPT 联调之前，不宣称端到端已接通。

## 公开路径和代理

- /：默认 MCP Streamable HTTP。/mcp 是无重定向的旧入口。
- /.well-known/oauth-protected-resource：根资源发现；/.well-known/oauth-protected-resource/mcp：旧入口发现。
- /.well-known/oauth-authorization-server：发现授权服务器，issuer 为可信部署配置或管理员保存的 HTTPS origin。根资源的末尾斜杠等价；根和 /mcp OAuth audience 分别绑定。
- /oauth/authorize、/oauth/token、/oauth/register、/oauth/revoke：OAuth 授权码/刷新、DCR 和撤销。
- /admin：自包含管理页面（脚本嵌入 HTML，并由 CSP 哈希精确授权，不需要单独的脚本反代路径）；/admin/admin.js、/admin.js 保留旧客户端兼容。/api/* 管理接口，仍需管理员会话；默认公网 Nginx 拒绝管理路径。不要把旧 / 路由的管理登录当成 MCP。生产按实际网络和访问控制调整代理。
- /healthz、/readyz：内部健康检查。禁止在 URL 携带任何访问密钥。

反向代理必须保留请求方法、Authorization、MCP Session/Protocol 头，使用可信 TLS 证书，不记录 query/Authorization/请求体。OAuth authorize 的正常 query 要保留，MCP 入口禁止 query。更新 Nginx 文件后先 nginx -t 再 reload；只更新镜像不会自动修改宿主代理。

## 实现与边界

采用现有网关内的有限 OAuth 适配，复用 Node crypto、Node 内置 SQLite（同一持久化卷 oauth-state.sqlite），不部署额外 IdP 或普通用户系统。DCR 支持 public client none 和 basic/post client secret；CIMD 仅接受文档规定的 ChatGPT 稳定或 callback-ID URL，严格 HTTPS、禁止重定向、限制读取体积及超时，仅支持 none。不会请求任意第三方 client metadata URL。回调只允许 https://chatgpt.com/connector_platform_oauth_redirect 及文档规定的 https://chatgpt.com/connector/oauth/{callback_id}，精确绑定注册的 redirect URI；不接受自定义域名或通配回调。按照 RFC 9207 在有效授权回调返回 iss，强制授权码、PKCE S256、state 和资源绑定。授权页使用 Secure/HttpOnly/SameSite Cookie 绑定一次流程、限制尝试次数；不允许 iframe。

授权码有效 5 分钟，一次消费；OAuth access token 1 小时，refresh family 最长 30 天，刷新令牌轮换并检测重放，旧 access 随刷新失效。数据库只保存密钥摘要和授权关系，不保存 CNB Token 或原始访问/刷新令牌。每次请求验证目标资源、过期、接入状态、授权修订及 OAuth family。停止接入、重签 MCP 密钥使对应授权及会话失效；重新启用不恢复旧 OAuth 授权。实际生效的公网域名改变时撤销所有 OAuth grant 和注册；清空覆盖值若恢复同一域名则保留授权。其他直接 Bearer 和 Tunnel 不受影响。保留原 CNB 权限、并发和工作区机制。

这是针对 ChatGPT 的有限授权服务器，不是通用 OIDC/SSO 平台，不声明支持 private_key_jwt、其他供应商 CIMD、密码/机器 grant、完整 OIDC、完整 2026-07-28 MCP 无状态协议等。仍使用原三种 2025 MCP 初始化版本，双时代客户端可按规范回退；如实际 ChatGPT 客户端强制 2026 协议需进一步验证和实现。公开生产前应做独立安全审查、真实授权/刷新及跨用户权限验证，反代与公网访问策略由部署者确认。官方建议使用成熟 IdP；此实现为满足单容器、复用已有独立密钥的内部试用适配。勿将本服务开放给互不信任的租户（同 UID 进程隔离不是强沙箱）。

## 验收

node scripts/test-chatgpt-oauth.mjs：离线模拟 ChatGPT CIMD 文档，真实 HTTP 授权码/刷新、DCR、回调、PKCE、CSRF、两个接入的模拟 CLI、重启、过期、重放、撤销及域名变更。

scripts/test-compose-gateway.sh：实际 Nginx HTTPS + 测试 CA，通过 DCR、授权页、token、MCP 根路径发现真实固定版 CNB CLI 工具（不访问真实 CNB/ChatGPT）。保留直接 Bearer、旧 /mcp、容器硬限制与升级数据回归。

现场只读探测（无需密钥）：

    curl -i https://你的域名/
    curl -fsS https://你的域名/.well-known/oauth-protected-resource
    curl -fsS https://你的域名/.well-known/oauth-authorization-server

预期第一条 401 并带 WWW-Authenticate resource_metadata，后两条 200 JSON，issuer 与 resource 对应真实域名。若公网 404 而容器本地返回 200，检查反代精确路由，尤其是 `/.well-known/` 是否被隐藏文件规则拦截；若本地返回 503 oauth_not_configured，检查可信域名部署变量。若 401 但无 resource_metadata，同样检查可信域名配置。真实网页端完成插件创建、首次授权、实际 @CNB 只读查询、两个身份隔离和撤销，才完成最终验收。

参考：
- https://developers.openai.com/plugins/build/auth
- https://developers.openai.com/api/docs/guides/custom-mcp-server
- https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning

## /admin 登录故障排查

若页面能打开但点击登录时浏览器出现 form-action 'none' 的 CSP 报错，说明原生提交被拦截，需先检查 JS 是否正常初始化；不应修改为允许原生表单提交。新版 /admin HTML 内嵌可信静态 JS 并声明精确 SHA-256 CSP 哈希，避免旧反代只允许 /admin 而没有 /admin/admin.js 的问题。脚本未执行前登录控件保持禁用，表单使用 POST、凭据输入没有 name，避免密码出现在 URL。登录由 JS 向 /api/admin/login 发送 JSON；该 API 仍须在受保护的管理代理中正确转发。额外代理 CSP 必须允许此精确脚本哈希，不能覆盖成只允许外部 self 脚本。不要使用 unsafe-inline 或移除 form-action 'none'。浏览器控制台 Network 检查 /admin 返回 HTML、POST /api/admin/login 返回 JSON；不要共享带密码或 Token 的截图。部署时刷新浏览器，保留原主密钥和数据卷。

## OAuth 默认启用与 404 定位

官方镜像本身带有 Agent-OS 可信域名默认值。旧 Compose 没有新增域名变量时，普通镜像升级即可启用 OAuth；无需管理员操作或修改 Compose。若部署显式把 GATEWAY_DEFAULT_PUBLIC_MCP_URL 设为空（纯本地模式）或指向其他域名，仍尊重该配置。其他安装应覆盖为自己的可信域名，或构建时设置 GATEWAY_IMAGE_PUBLIC_MCP_URL。保留原 .env.gateway、项目名、数据卷和主密钥。反向代理须将 `/.well-known/oauth-protected-resource`、`/.well-known/oauth-protected-resource/mcp`、`/.well-known/oauth-authorization-server` 精确转发到网关 8082，优先于通用隐藏文件拒绝规则；同时保留 `/`、`/mcp` 和 `/oauth/*` 的既有转发。先 nginx -t 再重载。无需开放管理 API 到公网。容器内 `curl -i http://127.0.0.1:8082/.well-known/oauth-authorization-server` 与公网同路径应均返回 200 JSON，无需密钥。若公网与本地不同，先检查反代、WAF、旧镜像及缓存，不要手填 OAuth 客户端密钥来绕过发现失败。

## 授权表单 invalid_request 排查

旧授权页的 `Referrer-Policy: no-referrer` 会使真实浏览器原生 POST 发出 `Origin: null`，与服务端 issuer 校验冲突。授权页面（包括错误密钥后重试）使用 `strict-origin`，保留 HTTPS 来源而不把授权查询参数放入 Referer；回调 303、JSON 和失败页面继续使用 `no-referrer`。不放宽 Origin、Secure/HttpOnly Cookie、CSRF、PKCE 或回调校验。代理不要覆盖授权页面的 Referrer-Policy 为 no-referrer，不要改写 Origin 或丢弃 Cookie/Set-Cookie。浏览器错误页区分 origin_mismatch、invalid_flow、missing_flow_cookie 和 invalid_form，不展示敏感输入。升级后从 ChatGPT 重新开始授权，不直接刷新旧 POST 地址。CI 新增真实 Chromium + 隔离 HTTPS 代理 + 合成凭据，复现旧头失败并验证新头、错误密钥重试、授权码交换、MCP 工具调用及缺失 Cookie 拒绝。回调在测试代理中验证并截留，不访问真实 ChatGPT 或 CNB。
