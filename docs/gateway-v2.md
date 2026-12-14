# CNB MCP Gateway V2 — internal test release

This milestone adds a single-Pod supervisor for independent STDIO tunnels and a small built-in admin UI. No extra CNB repository allowlist or role layer is introduced. CNB Token remains the remote authorization boundary; existing native Git safeguards are unchanged.

## Implemented in this candidate

- One gateway process can launch multiple independent Tunnel IDs, each with its own CLI credentials, home, health port and persistent Git workspace root. Duplicate IDs within the gateway are rejected. The same ID must never be active in another deployment.
- 在「接入管理 → 编辑」中单独填写新 CNB Token 并确认属于同一 CNB 账号。留空保留原值。网关不联网验证归属或有效性，换人或更换 Tunnel ID 请新增接入。原工作区和现有客户端授权将继续使用新权限。
- Admin-only `POST /api/connections/{id}/rotate-cnb-token` takes JSON fields `cnbToken` and `confirmSameAccount: true`. HTTP returns 409 while work is pending. The next tool request starts a fresh worker with existing sessions and OAuth grants. Enabled tunnels restart immediately and can interrupt work. Verify with a read-only call after saving.
- 仅已停用的接入显示“删除”。管理员确认前请核对名称、ID 和工作区数。预览有效期两分钟，重新启用或修改接入后需重新预览。删除会移除网关中的接入凭据，不会撤销 CNB 平台上的令牌，也不会删除历史备份。
- 默认保留原 ID 对应的 Git 目录，新接入不会继承。勾选永久清理后，网关先检查全部工作区。存在本地改动、未推送分支、标签、暂存堆栈或远端不可核验时，取消删除。接入移除后如文件清理失败，页面会提示运维复核。
- AES-256-GCM encrypted configuration on PVC, separate master key and admin bearer token in a Kubernetes Secret. Config is not returned by the API. The UI uses textContent and a restrictive CSP; the admin bearer token is in browser memory, not URL or storage. No public Ingress; use port-forward or an independently secured TLS admin endpoint.
- Persistent native Git metadata and stable workspace IDs per connection; clean shutdown no longer deletes persistent roots. Legacy run/doctor and ephemeral native Git semantics remain default.
- Automatic process exit retry and loopback readiness checks; fixed health ports assigned per active slot. Logs are bounded in-memory lifecycle events, not raw subprocess output.
- Existing per-Tunnel concurrency limit 1, per-account soft workspace disk budget 2 GiB by default; CPU, memory, and disk remain Kubernetes controls. Global FIFO admission for tools/call across HTTP and Tunnel, default 32, online adjustable (1–128); existing per-account serialization remains. Lowering the limit does not interrupt already admitted calls.

## HTTP direct access (internal trial)

Create an HTTP MCP entry in the admin page; supply only its CNB Token and name. Copy the newly generated 256-bit access token immediately. The gateway stores its SHA-256 digest (also inside the encrypted config); rotation revokes the old token and all sessions without changing the CNB credential or workspace root. Disabled accounts cannot initialize or call tools. Neither the admin token nor an MCP session ID is sufficient for HTTP access.

Use a trusted client that accepts an Authorization: Bearer header and Streamable HTTP, with endpoint http://127.0.0.1:8082/mcp when port-forwarded. Example Codex configuration (place the access token in an environment variable, never in Git):

    [mcp_servers.cnb]
    url = "http://127.0.0.1:8082/mcp"
    bearer_token_env_var = "CNB_MCP_ACCESS_TOKEN"

The current compatibility bridge supports JSON-only Streamable HTTP revisions 2025-03-26/2025-06-18/2025-11-25, virtual sessions, initialize/initialized, ping, tools/list, tools/call and session deletion. GET SSE is intentionally 405; no server push, resumability, batch, elicitation, sampling or progress/cancellation support. Newer 2026 protocol revisions require separate implementation and compatibility testing. HTTP worker initialization negotiates separately with the existing STDIO proxy; one worker per HTTP identity, multiple client sessions, idle workers retired after ten minutes. A failed or timed-out tool call is not replayed; inspect the workspace before retrying.

The global FIFO lease socket carries no tool arguments or tokens. It limits admitted tools/call across gateway-managed proxies; it is not a hard CPU/memory or Git subprocess quota. Queue cap 128 and wait deadline 60s. HTTP workers default to 64 (GATEWAY_MAX_HTTP_WORKERS, 1–128), per-account sessions default 1024, global sessions default 2048 (both online configurable), per-account pending requests 16; these are safety limits rather than CNB authorization. User-configurable resource limit persists in concurrency.json; existing values override the new default. Online public MCP URL persists in public-mcp-url.json (including an explicit null). The dashboard distinguishes process RSS from actual current cgroup v2 usage, if readable; unavailable measurements are unknown.

Keep the HTTP endpoint private during trial. Do not expose the admin UI publicly. Bearer tokens are not ChatGPT OAuth. ChatGPT direct connection still requires proper OAuth discovery, resource/audience validation and identity binding, plus TLS; prefer an established OAuth provider rather than inventing a password grant or accepting arbitrary JWTs.

## Independent test deployment

Never attach a real Tunnel ID already in use. First build a reviewed candidate image and replace the placeholder in deploy/gateway-template.yaml. Use a separate namespace or the existing cnb-tunnel-chatgpt namespace with a new name and PVC. Keep legacy deployment running.

Create GATEWAY_MASTER_KEY and GATEWAY_ADMIN_TOKEN independently with openssl rand -hex 32; create the Secret securely (do not commit its contents). Back up the master key separately; without it the encrypted config cannot be recovered.

After applying the isolated template, use:

    kubectl -n cnb-tunnel-chatgpt port-forward svc/cnb-mcp-gateway 8082:8082

Open http://127.0.0.1:8082 and enter the admin token. Docker Compose users should follow the installation section below; the default bind address is loopback. Add test connections. Disable only the test connection to verify isolation. Before migrating an existing Tunnel ID, save and push all old ephemeral workspaces and stop the old deployment; do not run two instances with the same ID.

## Docker Compose 安装与升级

使用 Docker Compose V2 插件，默认 GHCR 镜像 ghcr.io/lingmiao-agent-os/cnb-mcp-tunnel:latest，AMD64/ARM64 均由发布流水线测试后才更新 manifest。若仓库包非公开，需要先登录 GHCR；不把仓库访问令牌写进 Compose 文件。仅用于独立内部测试，不能与旧部署使用同一个 Tunnel ID。

首次安装：

    cp .env.gateway.example .env.gateway
    chmod 600 .env.gateway
    # Generate two independent keys with openssl rand -hex 32 and edit .env.gateway once.
    docker compose --env-file .env.gateway -f docker-compose.gateway.yml up -d --pull always --wait
    docker compose --env-file .env.gateway -f docker-compose.gateway.yml ps

管理后台默认 http://127.0.0.1:8082，MCP 地址 http://127.0.0.1:8082/mcp。远端测试机用 SSH 本地端口转发，或通过可信内网的 TLS 反向代理访问；公网不要暴露管理页面。配置项 GATEWAY_BIND_ADDRESS、GATEWAY_PUBLISH_PORT、GATEWAY_CPUS、GATEWAY_MEMORY_LIMIT 可在 .env.gateway 内修改并使用 --env-file 参数。默认 4 CPU / 4GiB 内存、无额外 Swap、2048 任务（GATEWAY_PIDS_LIMIT）；容器日志 10MiB × 3。未承诺 32 路真实多用户满载能力。现有资源覆盖值仍然有效。

以后更新（确认没有运行中的写操作，已保存工作并备份命名卷和原始主密钥）：

    docker compose --env-file .env.gateway -f docker-compose.gateway.yml up -d --pull always --wait
    docker compose --env-file .env.gateway -f docker-compose.gateway.yml ps
    docker compose --env-file .env.gateway -f docker-compose.gateway.yml logs --tail 100

pull_policy: always 确保每次 compose up 都检查仓库标签，镜像变化时 Compose 重建容器；restart/宿主自动重启不等于拉取新镜像。更新失败不能视为部署成功，检查 ps 与日志。无需 down 或删除数据卷；不要使用 down -v。Compose 项目名和 gateway-data 命名卷须保持一致，避免启动两个网关共享同一卷。停止后备份卷并备份主密钥，升级时原样保留 GATEWAY_MASTER_KEY，否则加密配置无法解密。HTTP 会话需重新初始化，工作区 ID 和已保存元数据应保持。对正在运行的工具调用不承诺无中断更新，禁止无人值守强制重启。

回滚：先备份并确认数据格式兼容，设 CNB_MCP_IMAGE 为已验收的完整镜像名及 sha-<完整 SHA> 标签或 digest，再使用同一 up 命令。不要用旧 V1 容器读取 V2 数据。对于旧单 Tunnel compose，默认镜像也改成 GHCR latest，但重启/升级前依然必须保存并推送临时 Git 工作区。

## Test commands

    node scripts/test-workspace-lifecycle.mjs
    node scripts/test-gateway.mjs
    node scripts/test-gateway-http.mjs
    docker build --target offline-test -t cnb-mcp-tunnel:offline-test .
    docker run --rm --network none --memory 256m --memory-swap 256m cnb-mcp-tunnel:offline-test

The fake process tests cover supervision and scheduling without real tokens. The offline image also runs test-gateway-real-cli.mjs against the actual pinned CNB CLI plus the native Git proxy through HTTP; only tool discovery, local help and empty workspace listing are invoked. This is not live CNB authorization or OpenAI connectivity. The gateway-browser CI job uses synthetic fixtures and uploads desktop/mobile/dashboard and HTTP form screenshots as gateway-ui-screenshots. Actual distinct tunnel-client connections, live CNB calls and crash recovery still require isolated integration testing.

## Remaining V2 gates — do not treat this milestone as a complete public gateway

- ChatGPT OAuth integration and live client compatibility, modern 2026 MCP revision, SSE or server-request support where needed.
- Real combined Tunnel/HTTP load test of global queue and Pod-wide resource metrics, durable audit retention, richer online diagnostics.
- Test with actual tunnel-client v0.0.22, simultaneous real distinct Tunnel IDs, credential revoke/reconnect, and CNB API calls; validate memory consumption.
- Abrupt process/Pod termination, power loss, volume recovery, orphan workspace reconciliation and PVC capacity/backup tests. Preserve old records and data; do not perform destructive migration or auto cleanup on failure.
- Same-UID subprocesses and a shared PVC are not a strong sandbox for mutually untrusted tenants. Only use trusted internal-team credentials. Local cached work does not automatically reflect a remote permission revocation; treat access disablement and credential rotation as identity boundaries. Encryption does not protect credentials from a compromised running gateway. Gateway mode requires a single writer and Recreate; no HPA or replica sharing.
- Admin TLS / network controls and security review before production. The bundled service is private, not a public MCP endpoint.

This release is for isolated internal testing, not a production rollout. No changes to existing deployments or live credentials.
