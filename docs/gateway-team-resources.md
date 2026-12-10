# 团队网关：在线地址与容器资源

## 服务地址

Agent-OS 官方镜像默认使用可信 HTTPS 地址（旧 Compose 文件无需新增配置） `https://cnb-mcp.agent-os.lingmiaoai.com`，自动启用 ChatGPT OAuth。其他安装使用 `.env.gateway` 中 `GATEWAY_DEFAULT_PUBLIC_MCP_URL` 指定自己的可信地址（空值用于纯本地部署）。运行概览 → 接入服务 → 修改地址可按需覆盖。优先级为非空后台保存值、GATEWAY_PUBLIC_MCP_URL、部署默认地址；留空恢复部署默认，不禁用正式部署的 OAuth。旧 /mcp 地址规范化为根域名。仅当实际 issuer 变化时撤销旧 OAuth 授权。无可信配置时显示当前浏览器 origin 作为参考，不信任 Host 头。配置不修改 Nginx、DNS、TLS 或实际监听端口。

## 调度

新部署默认 32 个同时 tools/call；后台可调整为 1–128。原来显式保存的 concurrency.json 和显式环境变量仍有效，不静默覆盖。一次调用只占一个全局租约，同一 HTTP 接入串行，一个 Tunnel 仍沿用单实例并发限制。默认全局排队上限 128，等待 60s；HTTP Worker 默认 64，可通过 GATEWAY_MAX_HTTP_WORKERS 在 1–128 之间设置（需更新容器），全局 HTTP 会话 256，单接入队列 16。32 个租约并不等同于 32 个真实 Worker 满载已通过；实际 CNB/Tunnel/仓库规模、网络和机器资源需要独立负载测试。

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
