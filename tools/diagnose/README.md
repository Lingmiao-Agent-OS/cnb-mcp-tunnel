# CNB MCP Tunnel K3s 一键只读诊断工具 V1.1

基准：`ripotala2024/cnb-mcp-tunnel` 的 `main`，SHA `758d4a9c9c137e2362bf4d3eb1d1576da3d4a867`（PR #2 合入后）。默认命名空间固定为 `cnb-tunnel-chatgpt`。截至本次源码核对，默认镜像的 tunnel-client 为 v0.0.22、CNB CLI 为 1.25.3，Node 24。

## 1. 使用方式

在已经配置好 K3s/Kubernetes 凭据的管理机上执行。管理机需 Python 3.8+ 和 kubectl；容器使用镜像原有的 Node、Git、curl、GNU coreutils（du、timeout）。无需安装 Python 第三方包，无需提供任何 Token，不读取 Kubernetes Secret 资源。

```bash
# 如有多个 kubeconfig context，先在本机确认目标
kubectl config current-context
# 一键诊断（读取现有 Pod、日志、健康接口、工作区，有限的外部只读探测）
python3 cnb-tunnel-diagnose.py
# 重启前验证：额外用现有 CNB_TOKEN 进行最多 3 次远端引用查询 / 容器
python3 cnb-tunnel-diagnose.py --verify-remote --local-names
# 最低侵入：只使用 kubectl get/logs，不启动容器内进程
python3 cnb-tunnel-diagnose.py --no-exec --no-network
# 禁止外部网络访问（仍读取容器内本地健康接口和工作区）
python3 cnb-tunnel-diagnose.py --no-network
# 指定 context 与新的文件名
python3 cnb-tunnel-diagnose.py --context my-k3s --output report.json
```

`--kubectl /usr/local/bin/kubectl` 可指定 kubectl 可执行文件。默认最多诊断 20 个目标容器，`--max-pods 1..100` 可调整。默认所有实例顺序执行，单个 Pod 内探测有时间和输出预算。实例按 `component=cnb-mcp` 标签、容器名 `cnb-mcp` 或镜像名包含 `cnb-mcp-tunnel` 发现；完全不同的自定义命名可能无法匹配。仅使用已存在的运行中容器，不创建诊断 Pod。终止中的容器不执行 exec。

需要权限：命名空间的 pods/deployments/events 的 get/list、pods/log 的 get，以及默认完整模式的 pods/exec create（K8s API 使用 create 表示建立 exec 流，不是创建 Pod）。没有权限的检查报告 UNKNOWN，不扩大权限、不读取 Secret 对象。`--no-exec` 不需要 pods/exec 权限。

## 2. 分层判断

| 层级 | 信号 | 解读 |
|---|---|---|
| image | 容器状态、事件、镜像引用类型、image ID 是否存在 | 拉取失败与配置问题；对比实际 imageID 与已发布 manifest/index digest；匹配是正向证据，不匹配可能只是运行时使用 config digest，不能判定版本过旧；latest 本身不能证明已更新 |
| resources | OOMKilled、重启次数、调度和挂载事件、cgroup 内存 current/limit/peak、memory.events OOM/oom_kill/max、v1 failcnt、工作区体积 | 内存峰值是当前 cgroup 的观察值；体积与软预算量级比较不是硬限额判定。无 CPU 实测和节点磁盘剩余精确值。 |
| doctor | v0.0.22 的 doctor --json --explain | 对受支持的默认 STDIO 配置进行独立本地预检；临时 127.0.0.1:0，不占用生产 8080。定制配置/其他版本跳过，不把 doctor PASS 当成实际隧道已连接。 |
| mcp | /health/mcp 的 initialize/server_discover、完整 tools/list 投影、已知 17 个工具 | Ready 与真实 MCP 协议证据分离；部分列表不能证明工具缺失；HTTP 404 表示接口可能不支持。 |
| cnb_api | GET https://api.cnb.cool/user（Bearer token；不保存响应正文）；直接 HEAD /user | 200 且 JSON 对象表示该请求成功；401 为认证问题；403 可能只是缺少 account-profile:r，不代表仓库读权限全部失效。 |
| proxy | 显式代理 CONNECT 状态、目标 HTTPS 状态、curl 错误分类 | 407 为代理认证问题；CONNECT 200 + HTTPS 响应证明该探测路径；代理配置含自定义引用或复杂策略时不能完全模拟 Tunnel。 |
| openai_network | 直接 HEAD https://api.openai.com/v1/models 及配置代理路径 | 不带 OpenAI key；任何实际 HTTP 响应仅代表对应 HTTP 链路可达。401/403 不在此处当成 Runtime Key 权限诊断。 |
| tunnel | /healthz、/readyz、/health/control-plane、/health/response-delivery | 读取真实实例已有轮询/上传观察；轮询 401/403 提示 Runtime Key / Tunnels Use 权限问题；无观察不能宣称断线或成功。 |
| workspace | 已有磁盘目录、Git status、本地分支与当前 HEAD，可选 ls-remote | 检查未跟踪、忽略、已暂存、工作树修改；所有本地分支的实时 tip 必须完全一致。浅历史采取保守判定。 |

日志只扫描最近 2 小时，每容器最多 300 行/256 KiB（有重启记录则另取上一次容器日志）。原始日志不写入报告，匹配固定的故障类别计数。历史记录并不是当前故障的充分证据。

`doctor` 的配置是默认环境的有限重建，不读取实际运行进程的 `/proc/*/environ`，不会以任意配置参数启动其他进程。健康组件读的是现有实例，不发起 MCP initialize 或 tools/list。报告中同 ID 重复检测仅覆盖本次能够进入的容器，使用一次性 HMAC 做内存比较，不写出 ID 或 HMAC；外部节点、其他命名空间、不可进入容器不在覆盖范围内。replicas>1 或非 Recreate 策略单独告警，不代表已经发生重复连接。

## 3. 重启风险门禁（不自动授权重启）

- `BLOCK`：观测到脏文件或实时远端引用不能确认保存，停止重启计划。
- `UNKNOWN_BLOCK`：没有可靠证据，例如 Pod 不运行、RBAC 不足、工作区目录不完整、未启用远端验证、超出远端查询预算、Git 状态错误或内存保护跳过。
- `MANUAL_QUIESCENCE_AND_RECHECK_REQUIRED`：本次快照未发现未保存代码；仍需暂停所有开发会话并在重启前复核。**这不是重启授权。**

工作区 `DIRTY` / `REMOTE_NOT_CONFIRMED` / `UNVERIFIED` / `REMOTE_SAVED_SNAPSHOT` 分别表示脏、远端未确认、无法确认、快照中的当前 HEAD 和全部本地分支 tip 已匹配。与基准原生工具一致，远端 tip 前进也按未确认处理，不能据此断言一定有未推送提交。不会更新远端跟踪引用（不 fetch/pull），不写索引（GIT_OPTIONAL_LOCKS=0），不输出文件路径、内容、diff、分支名、SHA 或 workspace ID。

扫描 `/git-workspaces`（或 CNB_GIT_WORKSPACE_ROOT）以及兼容 `/tmp` 中的 `cnb-git-*` 目录，最多 30 个工作区/容器；不调用 `createGitService()`，不尝试访问旧 MCP stdio，不调用 gc，包括 dry-run gc。磁盘扫描包含异常退出遗留目录，但不代表 MCP 注册表里的可恢复 ID。无法检测编辑器中尚未保存到文件的内容，不具备原子快照或跨进程锁。运行诊断本身可能与开发操作并发。

需要定位保存对象时，在原来的 ChatGPT CNB 工具会话里调用 `cnb_git_list_workspaces`：

```json
{"offset":0,"limit":3,"verifyRemote":true}
```

按返回的 `nextOffset` 分页，直到 null。使用原实例的工具发现结果匹配 repo/branch/HEAD，再人工检查并保存需要的代码。不要为获得列表而启动新的 CNB MCP 服务，不要尝试新建工作区“探测”或调用 GC。即使 Pod 使用 PVC，当前基准的原生 Git 服务正常退出也会删除自己的进程目录，且工作区注册表不跨进程恢复。

## 4. Smoke 独立模式（不在生产 Pod 执行）

在你确定是本地、非生产且已有可信镜像的 Docker 环境执行；请先确认 `docker context show` 与 `DOCKER_HOST` 不是远程生产环境。不要在生产 K3s 容器运行此命令。示例：

```bash
python3 cnb-tunnel-diagnose.py \
  --smoke-image ghcr.io/ripotala2024/cnb-mcp-tunnel:sha-758d4a9c9c137e2362bf4d3eb1d1576da3d4a867 \
  --smoke-memory 256
```

复用仓库 `scripts/smoke-mcp.py` 的 initialize → notifications/initialized → tools/list 和 17 个预期工具，同时支持工具分页。仅使用本机已经存在的镜像（--pull=never）、禁网、模拟 CNB_TOKEN、256MiB 内存限制，直接进入 cnb-mcp.sh，不进入 tunnel-client。Docker 结束时自动移除本次临时测试容器（不操作任何已有容器或生产数据）。本模式不连接 K3s；不读取真实 Token。128MiB 测试仍不能替代真实负载验收。

## 5. 脱敏与限制

- 报告默认在运行脚本的本机新建 JSON，0600 权限，不覆盖已有文件；无自动上传。报告保留匿名实例编号、状态枚举、HTTP 状态码、资源量、已知工具名、计数。`--local-names` 仅本地 stderr 显示 Pod/容器名称；不要将 stderr 当脱敏报告分享。
- 不执行 apply、delete、patch、rollout restart、scale、kubectl run、Git fetch/push/commit/checkout 或 cleanup。仅本地隔离 smoke 会创建和移除自己的测试容器。doctor 只尝试短暂绑定回环端口。
- 不对生产环境启动额外 Tunnel 或 MCP 子进程；容器内读取会启动短时 node/Git/curl/doctor 进程，存在 CPU、磁盘 I/O、内存成本。默认检查至少 64 MiB 内存余量，不足或未知则跳过完整 probe；这不是绝对 OOM 保证。资源紧张时首选 `--no-exec`。
- 外部探测在原 Pod 进行，CNB_TOKEN 只发给固定 `https://api.cnb.cool/user` 和选定的 `https://cnb.cool/...git` 远端。OpenAI 探测不发送 Runtime Key；显式代理的凭据经 stdin curl 配置交给该代理，不进入命令行或报告。无重定向、不关闭 TLS 验证。代理探测不能验证所有真实 Go TLS、证书、代理环境组合，直接探测失败不必然意味着代理路径失败；若显式 CONTROL_PLANE_HTTP_PROXY 的 CONNECT 和 HTTPS 探测已成功，直连失败仅记为 WARN。
- 本次提供的是候选工具，并未执行真实生产 kubectl 或读取真实线上报告。示例 JSON 是合成故障用例生成的真实测试输出，不代表线上故障。当前测试容器没有 Docker、kubectl、实际 CNB CLI / tunnel-client 二进制，故本地未执行实际镜像 smoke、doctor 二进制和真实 Pod 端到端测试。另已核对主干已有 GitHub Actions 镜像 smoke 和原生 Git 测试日志，详见 CI-EVIDENCE.md。离线测试使用模拟 kubectl、curl/远端 Git、模拟 MCP stdio 和真实本地 Git 状态检查；16 项测试分别获得 PASS，首轮全套执行超时，剩余用例单项复测；详见 test-results.txt。
- 退出码 0 表示没有分类为 FAIL 的已观测检查且重启门禁仅剩人工复核（不代表所有检查 PASS）；2 表示硬故障、未确认/阻塞门禁、无权限或 smoke 不通过；3 表示报告无法写出。参数错误由 argparse 返回 2。

## 源码依据

- 基准主干：https://github.com/Lingmiao-Agent-OS/cnb-mcp-tunnel/tree/758d4a9c9c137e2362bf4d3eb1d1576da3d4a867
- smoke：https://github.com/Lingmiao-Agent-OS/cnb-mcp-tunnel/blob/758d4a9c9c137e2362bf4d3eb1d1576da3d4a867/scripts/smoke-mcp.py
- 工作区：https://github.com/Lingmiao-Agent-OS/cnb-mcp-tunnel/blob/758d4a9c9c137e2362bf4d3eb1d1576da3d4a867/scripts/native-git.mjs
- doctor 源码：https://github.com/openai/tunnel-client/blob/v0.0.22/cmd/client/doctor_command.go
- 健康组件：https://github.com/openai/tunnel-client/blob/v0.0.22/docs/health.md
- CNB API：https://docs.cnb.cool/zh/develops/openapi.html

## V1.1 增量与验收

- 内置主干已成功发布的三项镜像 digest 基准；报告仅保留匹配的架构类型，不输出原始运行时 digest。
- 增加 cgroup v2 OOM 事件与 OOM kill 累积计数、内存上限触发记录；兼容 v1 failcnt。历史事件不等于正在发生的 OOM。
- 对已成功探测的专用控制面代理，直连失败降级为 WARN；普通环境代理仅作为候选，不认定 Tunnel 必然使用。
- Deployment 副本为零或就绪副本少于期望时增加告警；不调整副本。
- CI 证据、实际离线测试日志、合成脱敏报告均随包提供。无真实集群连接，不授权重启。

复现离线用例：`python3 -m unittest discover -s tests -v`（需 Node、Git；可按测试名称拆分运行）。重新打包单文件：`python3 source/package.py`。

## 仓库集成与维护

本目录独立于运行镜像构建。从仓库根目录运行：

```sh
python3 tools/diagnose/cnb-tunnel-diagnose.py --no-exec --no-network
```

在 `tools/diagnose/` 内执行 `python3 source/package.py` 重新生成单文件，必须同步提交生成文件与源文件。离线 CI 检查重新生成后的文件一致性，并执行 Python、Node 语法检查及全部 16 项回归测试；不构建或发布镜像，不访问生产集群。

`test-results.txt` 记录本次仓库集成的完整离线复测（16/16）。原下载包中的合成示例报告可以用下列命令重新生成，无需生产数据：

```sh
cd tools/diagnose
SAMPLE_REPORT=/tmp/cnb-diagnose-sample.json python3 -m unittest discover -s tests -p test_diagnose.py -k test_full_cli_fixture -v
```

不要提交实际生产报告，即使已脱敏。新的镜像基准应以已发布的真实 CI digest 为准；单纯文档或诊断工具变更不代表运行镜像版本变更。
