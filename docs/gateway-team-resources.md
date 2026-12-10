# 团队网关：在线地址与容器资源

## 服务地址

Agent-OS 官方镜像默认使用可信 HTTPS 地址（旧 Compose 文件无需新增配置） `https://cnb-mcp.agent-os.lingmiaoai.com`，自动启用 ChatGPT OAuth。其他安装使用 `.env.gateway` 中 `GATEWAY_DEFAULT_PUBLIC_MCP_URL` 指定自己的可信地址（空值用于纯本地部署）。运行概览 → 接入服务 → 修改地址可按需覆盖。优先级为非空后台保存值、GATEWAY_PUBLIC_MCP_URL、部署默认地址；留空恢复部署默认，不禁用正式部署的 OAuth。旧 /mcp 地址规范化为根域名。仅当实际 issuer 变化时撤销旧 OAuth 授权。无可信配置时显示当前浏览器 origin 作为参考，不信任 Host 头。配置不修改 Nginx、DNS、TLS 或实际监听端口。

## 调度

新部署默认 32 个同时 tools/call；后台可调整为 1–128。原来显式保存的 concurrency.json 和显式环境变量仍有效，不静默覆盖。一次调用只占一个全局租约，同一 HTTP 接入串行，一个 Tunnel 仍沿用单实例并发限制。默认全局排队上限 128，等待 60s；HTTP Worker 默认 64，可通过 GATEWAY_MAX_HTTP_WORKERS 在 1–128 之间设置（需更新容器），单接入队列 16。HTTP 会话容量独立于 Worker 和请求并发（见下节）。32 个租约并不等同于 32 个真实 Worker 满载已通过；实际 CNB/Tunnel/仓库规模、网络和机器资源需要独立负载测试。

## HTTP 会话容量与回收

默认单个 HTTP 接入最多 256 个会话、全局 2,048。后台「资源设置 → HTTP 会话容量」在线保存，单账号 1–4,096、全局 1–32,768 且不得小于单账号。配置写入原数据卷的 session-limits.json，镜像升级及重启后保留，无需修改 Compose。降低上限不主动删除当前会话或停止任务，后续初始化按新上限分配，可能暂时高于新值。

- 已初始化会话空闲 30 分钟过期；未初始化会话从创建时起 60 秒过期，不因 ping 延长。
- 容量不足先清理过期，再按最长空闲顺序回收；新握手前 10 秒不参与容量淘汰。先满足当前账号限制，再满足全局限制。若无法满足两个限制，不执行无意义的容量淘汰。
- 请求在读取请求体之前就锁定其会话，一直保护到响应处理结束，包含 Worker 初始化、排队、执行和客户端断开后仍在完成的任务。自动过期和容量回收均不触及有请求处理中的记录。管理员主动停用、重签、客户端 DELETE 和容器重启维持原失效语义。
- 淘汰后旧 Session ID 返回 HTTP 404，客户端需重新 initialize，不自动重放可能已经执行的工具操作。无法安全回收时才返回容量 429 和 Retry-After: 5；Worker/请求队列各自的保护不变。
- 接入管理按账号显示总会话、活跃（有处理中/排队请求）、待初始化、过期、容量回收和容量拒绝次数。计数从进程启动累计，重启清零；不会将 Worker 或请求队列的拒绝计为会话拒绝。资源设置展示全局同类数据。无需新增 HTTP Worker 或 Git 工作区。
- 测试包括 2,048 条轻量会话容量、300 次不主动 DELETE 的真实 HTTP 初始化、短过期、LRU、排队及执行保护、在线配置及重启、浏览器和 Compose 回归；真实 ChatGPT 并发行为需部署后验证。

## Compose 硬资源限制

在 .env.gateway 设置（以下是默认值，可扩容）：

    GATEWAY_CPUS=4
    GATEWAY_MEMORY_LIMIT=4g
    GATEWAY_PIDS_LIMIT=2048
    GATEWAY_MAX_HTTP_WORKERS=64

Compose 的 cpus、mem_limit、memswap_limit、pids_limit 作用于整个容器及其子进程；memswap_limit 与 mem_limit 相同表示不允许额外 Swap。日志 json-file 轮转 10m × 3。磁盘命名卷没有 Compose 硬配额，沿用每个 Git 接入的 2GiB 软预算。不要把进程 RSS 当作总容器内存。后台读取当前 cgroup v2 内存使用/上限、CPU 配额、任务/线程计数和 Swap 上限；系统不支持或无法读取时显示未知，父级资源限制可能更严格。

已保存的管理员密码、主密钥、授权和工作区保持兼容。升级前保存活动任务并备份，更新 Compose 文件后执行：

    docker compose --env-file .env.gateway -f docker-compose.gateway.yml up -d --pull always --wait

只更新镜像、不更新 Compose 文件不会应用新的硬资源限制；不要执行 down -v。实际资源不足时先观察 docker stats、容器 OOM 和 cgroup 指标，再增大硬限制或降低并发。测试门禁包括 32 个真实门禁租约及排队、配置持久化、Compose 实际 HostConfig、TLS 和 Playwright；不承诺真实 32 人并发 Git 负载。
