# 团队网关：在线地址与容器资源

## 服务地址

Agent-OS 官方镜像默认使用可信 HTTPS 地址（旧 Compose 文件无需新增配置） `https://cnb-mcp.agent-os.lingmiaoai.com`，自动启用 ChatGPT OAuth。其他安装使用 `.env.gateway` 中 `GATEWAY_DEFAULT_PUBLIC_MCP_URL` 指定自己的可信地址（空值用于纯本地部署）。运行概览 → 接入服务 → 修改地址可按需覆盖。优先级为非空后台保存值、GATEWAY_PUBLIC_MCP_URL、部署默认地址；留空恢复部署默认，不禁用正式部署的 OAuth。旧 /mcp 地址规范化为根域名。仅当实际 issuer 变化时撤销旧 OAuth 授权。无可信配置时显示当前浏览器 origin 作为参考，不信任 Host 头。配置不修改 Nginx、DNS、TLS 或实际监听端口。

## 调度

新部署默认 32 个同时 tools/call；后台可调整为 1–128。原来显式保存的 concurrency.json 和显式环境变量仍有效，不静默覆盖。一次调用只占一个全局租约，同一 HTTP 接入串行，一个 Tunnel 仍沿用单实例并发限制。默认全局排队上限 128，等待 60s；HTTP Worker 默认 64，可通过 GATEWAY_MAX_HTTP_WORKERS 在 1–128 之间设置（需更新容器），单接入队列 16。HTTP 会话容量独立于 Worker 和请求并发（见下节）。32 个租约并不等同于 32 个真实 Worker 满载已通过；实际 CNB/Tunnel/仓库规模、网络和机器资源需要独立负载测试。

## HTTP 会话管理

后台「会话管理」独立 TAB 集中展示实时 HTTP MCP 会话、分页列表、账号/状态/创建时间/最近活动筛选、排序和回收策略；资源设置仅管理工具并发、Worker 与容器资源。接入管理保留账号级会话统计。协议会话不是 OAuth 授权、Git 工作区或 Worker；本页只处理协议状态。

### 容量和超时

- 单接入默认 256、全局默认 2,048；在线调整范围分别 1–4,096、1–32,768（全局不低于单账号）。原 session-limits.json 格式保留；降低上限不主动删除当前会话，后续初始化按新值分配。
- 默认定时回收开启，已初始化空闲 30 分钟，初始化绝对超时 60 秒，巡检间隔 30 秒。可调整空闲 1–1,440 分钟（以秒保存）、初始化 15–600 秒、巡检 5–300 秒，保存后即时调整，独立写入 session-recovery.json，重启保留。容量和回收策略分别保存，以兼容旧镜像配置格式。关闭定时回收仅停止后台巡检；请求访问超时检查及容量不足回收始终有效。列表/统计查询本身不删除记录。
- 容量紧张时先过期后 LRU，先满足当前账号再满足全局；新握手 10 秒内受保护。执行中、排队中、读取请求体中或客户端断开后仍处理中均不可自动或手动回收。管理员停用/重签、客户端 DELETE、重启仍沿用原失效语义。
- 会话 ID 被回收后返回 HTTP 404，客户端需重新 initialize；不自动重放可能已完成的工具调用。无法安全回收时才返回 429 与 Retry-After: 5。Worker、队列和全局工具并发的限制不变。

### 手动回收及审计

支持单条、当前页所选、当前账号、全部 HTTP 接入的空闲会话。全局/按账号操作不受其他列表筛选影响。先预览预计可回收、受保护、已消失数量，再使用自定义确认弹窗。预览冻结候选管理标识及活动版本，绑定当前管理员会话，有效 120 秒、一次使用，同一管理员会话重新预览使旧预览失效；服务端确认时原子复查，跳过正在处理、已发生新活动、已消失或其他受保护的记录。不会扩大到新会话。管理列表仅暴露独立管理标识，不返回 MCP Session ID、OAuth family、Token 或工具参数。普通 MCP 凭据不能访问管理 API。

过期、容量、手动回收和容量拒绝分别统计（本次进程启动以来，重启清零）；回收与策略变更在原有运行日志记录，最多 500 条、重启清空。已经触发的 CNB 云端构建不会由回收操作取消，Git 工作区和 OAuth 授权不删除，Worker 不主动停止。客户端重新握手能继续使用同一凭据和原工作区。后台检测不到云端构建是否仍在进行；只有 MCP 请求正在处理或排队时才保护对应会话。

### 验收

容量测试、真实 HTTP 手动回收/竞态/鉴权/分页/定时巡检、OAuth 令牌回归、浏览器六 TAB/手机/确认弹窗和 Compose 重启持久化。所有测试使用合成凭据及隔离工作区，不触发真实 CNB 构建。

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
