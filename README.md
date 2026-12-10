# CNB MCP Tunnel

独立的 CNB 官方 MCP + OpenAI Secure MCP Tunnel 容器。一个镜像服务多个 CNB 账号，每个账号通过独立 Deployment/Pod、Secret 和 Tunnel ID 隔离。无需 Kubernetes Service、Ingress、PVC，也不需要暴露公网端口。

## V2.1 HTTPS 优先网关（候选）

新增可选 `gateway` 启动模式，一个 Pod 托管多个独立 STDIO Tunnel，通过轻量后台在线启停并配置凭据，Git 工作区可持久化。旧模式保持默认。当前为内部测试版，已增加私有 Bearer HTTP MCP 直连及全局工具并发控制，新增 ChatGPT 网页 OAuth 自动发现及首次访问密钥授权，仍须实际公网 ChatGPT 联调；内部测试版，不要直接替换生产实例。参见 [V2 设计与隔离验收](docs/gateway-v2.md)。

Docker Compose 网关部署（默认拉取 GHCR 最新镜像）：

```sh
cp .env.gateway.example .env.gateway
chmod 600 .env.gateway
# 仅首次安装：填写两个独立的随机密钥（主密钥和初始管理员密码分别使用 openssl rand -hex 32）。升级时保持原密钥不变。
docker compose --env-file .env.gateway -f docker-compose.gateway.yml up -d --pull always --wait
```

访问 `http://127.0.0.1:8082/admin`，用户名固定 `admin`，密码为首次配置的 `GATEWAY_ADMIN_PASSWORD`（旧版 `GATEWAY_ADMIN_TOKEN` 可作初始密码）。密码修改后以持久化密码为准，旧环境变量不会恢复密码。远程服务器建议 SSH 端口转发；公网使用新版 Nginx 模板暴露根 MCP 路径、兼容 `/mcp` 和精确 OAuth 路由。Agent-OS 官方镜像内置可信域名（旧 Compose 仅更新镜像也生效） `https://cnb-mcp.agent-os.lingmiaoai.com` 并启用 OAuth；ChatGPT 添加自定义 MCP 服务器使用根域名并选 OAuth。其他部署在 `.env.gateway` 设置 `GATEWAY_DEFAULT_PUBLIC_MCP_URL` 为自己的域名，或显式留空用于纯内网测试；也可通过 Docker build arg `GATEWAY_IMAGE_PUBLIC_MCP_URL` 覆盖镜像默认值。详见 [ChatGPT 网页接入](docs/chatgpt-web-oauth.md)。每次执行上述 up 命令会重新检查镜像标签并在有变化时重建容器，保留命名卷。`docker compose restart` 不会更新镜像。可设置 `CNB_MCP_IMAGE` 为完整镜像名及 `sha-<完整提交 SHA>` 标签或 digest 固定版本；不设置默认 `ghcr.io/lingmiao-agent-os/cnb-mcp-tunnel:latest`。升级前确认无活跃任务，备份数据卷和原始主密钥，避免 `down -v`。详细操作见 [Compose 部署与升级](docs/gateway-v2.md#docker-compose-安装与升级)。

运行概览默认自动识别 MCP URL，可从接入服务卡片按需修改；资源设置仅调整并发（默认 32，可设 1–128）及查看资源。Compose 默认限制 4 核、4GiB RAM、无额外 Swap、2048 任务；HTTP Worker 上限默认 64，均可通过 .env.gateway 中对应配置调整。已有后台保存的并发和非空地址优先于环境变量；空地址恢复部署默认配置。未配置公网地址时展示当前访问地址作为参考。参见 [团队部署及扩容](docs/gateway-team-resources.md)。

## 前置条件

- 在 OpenAI Platform 创建隧道并取得 Tunnel ID、具有该隧道 Read/Use 权限的运行密钥。
- 为对应 CNB 仓库创建最小权限 Token。通用 `cnb_run` 的操作范围受 Token 权限控制。
- 运行节点可以访问 OpenAI 和 CNB；默认不使用代理。ChatGPT 工作空间需允许接入该隧道及所需工具。
- 同一个 STDIO Tunnel ID 同时只能运行一个实例；部署前停止旧服务器上的同 ID 进程。

## 镜像

初始依赖基线：Node 24 Bookworm Slim、CNB CLI 1.25.3、tunnel-client v0.0.22。构建参数可覆盖。首次实际构建需要验证镜像标签、架构和 CLI 兼容性。

```sh
docker build -t cnb-mcp-tunnel:1.0.0 .
cp .env.example .env
chmod 600 .env
# 编辑 .env，填写三个必填项。
docker run --rm --env-file .env cnb-mcp-tunnel:1.0.0 doctor --explain
docker compose up -d --pull always
docker compose logs -f
```

| 环境变量 | 要求 | 说明 |
|---|---|---|
| CONTROL_PLANE_TUNNEL_ID | 必填 | 每个实例独立 |
| CONTROL_PLANE_API_KEY | 必填 | OpenAI Runtime Secret Key |
| CNB_TOKEN | 必填 | 当前实例的 CNB 访问凭据 |
| CONTROL_PLANE_HTTP_PROXY | 可选 | OpenAI 控制平面 HTTP CONNECT 代理；海外节点正常可不填 |
| CNB_GIT_WORKSPACE_QUOTA_MIB | 可选 | 每个原生 Git 服务进程的磁盘软预算，默认 2048 MiB |
| CNB_GIT_IDLE_TTL_SECONDS | 可选 | 自动清理的闲置阈值，默认 86400 秒（24 小时），0 禁用自动清理 |

修改 `.env` 后，执行 `docker compose up -d --pull always --force-recreate`。旧单实例模式仍会在进程退出时删除临时工作区，更新前必须保存并推送代码。不同实例使用不同的 env 文件与容器名；不要同时运行同 ID 的诊断/正式实例。

## K3s

```sh
kubectl apply -f deploy/namespace.yaml
cp .env.example user01.env
chmod 600 user01.env
# 编辑 user01.env，只保留实际需要的变量。
kubectl -n cnb-tunnel-chatgpt create secret generic cnb-mcp-user01-secret \
  --from-env-file=user01.env
# 先将模板中的 registry.example.com/cnb-mcp-tunnel:1.0.0 改为实际镜像地址。
kubectl apply -f deploy/instance-template.yaml
kubectl -n cnb-tunnel-chatgpt rollout status deployment/cnb-mcp-user01
kubectl -n cnb-tunnel-chatgpt logs -f deployment/cnb-mcp-user01
```

私有制品库需配置 `imagePullSecrets`。如果只有部分节点有正确的出站网络，可在 Deployment 的 Pod spec 中配置对应 `nodeSelector` 或 affinity；默认不限定节点。新增用户时复制模板，把所有 `user01` 改为唯一用户标识，并创建对应 Secret。保留 `replicas: 1` 和 `Recreate`，不要配置 HPA。同一命名空间的 Kubernetes RBAC/Secret 访问权限需要独立管理；命名空间并非用户间的强安全边界。64Mi request / 256Mi limit 是保守初始预算，128Mi 需真实隧道负载验证；默认每实例 MCP 并发为 1。

健康探针只监听 Pod 的 loopback，由 exec 探测，不需要公开端口。就绪后，在 ChatGPT 自定义 MCP 配置中选择 Tunnel，填入对应 ID；服务端提供 CNB 凭据。实际读写能力取决于 ChatGPT 账号和工作空间策略。

更新凭据：

```sh
kubectl -n cnb-tunnel-chatgpt create secret generic cnb-mcp-user01-secret \
  --from-env-file=user01.env --dry-run=client -o yaml | kubectl apply -f -
kubectl -n cnb-tunnel-chatgpt rollout restart deployment/cnb-mcp-user01
```

停用用户：`kubectl -n cnb-tunnel-chatgpt scale deployment/cnb-mcp-user01 --replicas=0`。

## K3s 一键只读故障诊断（V1.1）

在已配置 kubectl 的管理机上运行，无需修改 Deployment、Secret 或启动重复 Tunnel：

```sh
python3 tools/diagnose/cnb-tunnel-diagnose.py
# 重启前额外核对远端分支引用；仅本机终端显示实例名称
python3 tools/diagnose/cnb-tunnel-diagnose.py --verify-remote --local-names
# 资源紧张时只读 Kubernetes 资源及日志
python3 tools/diagnose/cnb-tunnel-diagnose.py --no-exec --no-network
```

报告仅保存在本机，默认脱敏。诊断结果不能自动授权重启；未知状态、脏工作区和未确认保存的提交均需先处理。独立工具不参与运行镜像构建。详见 [使用说明](tools/diagnose/README.md)、[主干 CI 证据](tools/diagnose/CI-EVIDENCE.md) 和 [离线回归记录](tools/diagnose/test-results.txt)。

## 原生 Git MCP

启动脚本运行一个 stdio 代理。初始化、官方工具调用及消息仍由 `cnb mcp` 处理。代理在工具列表中补充 `cnb_git_*`。官方 CLI 的 `git` 模块包装 CNB OpenAPI，仓库工作树与 Git HTTPS 传输由镜像中的 Git 处理。镜像保留 CLI 1.25.3，离线可验证该版本及 1.25.15 的凭据助手行为。

| 工具（统一前缀 `cnb_git_`） | 参数与行为 |
|---|---|
| `clone` | `repo` 为 CNB 仓库路径，例如 `group/project`。返回随机 `id`、默认分支名及本次自动回收的 `reclaimed` ID 列表，检出深度为 1，初始为 detached HEAD。 |
| `fetch` | `id`、`branch`。更新指定的远端跟踪分支，返回 SHA。 |
| `checkout` | `id`、`branch`。首次创建本地工作分支时，传入 `from` 指定已抓取的远端分支名。切换已有工作分支时省略 `from`，工作树必须干净。 |
| `status` / `diff` | `id`，diff 可选 `path`。status 包含未跟踪文件，diff 展示相对 HEAD 的已跟踪变更。 |
| `read` / `write` | `id`、仓库内相对 `path`。write 还需完整 UTF-8 `content`。 |
| `apply_patch` | `id`、`patch`。支持普通统一文本补丁，每次最多 32 个文件。 |
| `commit` | `id`、`message`、`paths`。显式选择最多 32 条文件路径，返回提交 SHA。提交者为 CNB MCP 服务身份，推送身份由 CNB_TOKEN 决定。 |
| `push` | `id`。将当前工作分支推送至同名远端分支，只允许快进。 |
| `list_workspaces` | 无必填参数；分页 `offset` / `limit`，列出 ID、仓库、分支、HEAD、脏状态、本地分支、闲置时长、磁盘用量。默认不访问远端；`verifyRemote: true` 每页最多 3 个，实时核对远端。 |
| `gc` | 默认 `dryRun: true`，按闲置时长从高到低预览；`minIdleSeconds: 0` 可立即扫描；`dryRun: false` 才删除经过验证的工作区；每次最多 3 个，返回 `nextOffset` 可继续。 |
| `cleanup` | `id`。默认只清理干净且实时远端核对确认已保存的工作区，不限闲置时长。只有明确使用 `force: true` 才允许丢弃本地修改/未推送提交。 |

例如为 WCP Issue #3 开发时，先 clone 对应 CNB 仓库，再以返回的默认分支为 `from` 创建 `mcp/issue-3`。进行修改，检查 status 和 diff，显式提交所需文件后 push。创建 PR 仍可通过官方 CNB 工具完成。如果远端分支已推进，从最新远端分支创建工作分支并重新应用修改。原生工具提供浅历史，并且没有 merge、rebase 或强推入口。

原生 Git 固定使用 `https://cnb.cool` 并校验 TLS，拒绝跳转、用户提供的 URL、任意 Git 参数及其他传输协议。Git 先写入受控的远端，再通过官方 `cnb git-credential` 获取 `CNB_TOKEN`。本地操作使用隔离的 Git 配置，禁用 hooks、外部 diff 与子模块递归。写入、提交和推送限定在 `mcp/` 工作分支，常见保护分支名称不得作为该前缀的第一级名称。push 会检查初始和当前远端默认分支。CNB 端仍须启用默认与敏感分支的服务端保护，以覆盖默认分支并发变动，以及外部或官方 CNB 工具的操作。

每个 stdio 进程不再设固定工作区数量上限，同时仍只运行 1 个原生 Git 操作。Git 子命令的本地、网络超时分别为 15 秒、60 秒。文本输入、文件读取与每个 Git 输出流的上限为 128 KiB。工作区路径禁止访问 Git 元数据、符号链接和非普通文件。原生错误返回退出码及可识别的原因，省略 Git 的原始诊断文本。官方工具沿用自身的权限和响应行为。实例及其工作区面向同一受信任账号，工作区 ID 不是账号隔离机制。

### 工作区生命周期及资源预算

- 工作区 ID 可以用 `cnb_git_list_workspaces` 重新发现，按 repo、branch、HEAD 选择复用，不需要每次 clone。实例内使用同一个受信任 CNB 账号；不要把它当作不同用户的安全边界。
- 创建新工作区时，自动检查至多一个超过闲置阈值的旧工作区，轮换扫描；也可以显式运行 `gc`。这是按需回收，不是定时任务；无请求时不会主动扫描。所有 ID 相关操作会更新最后使用时间，列表/GC 不更新。默认 24 小时，0 禁用自动回收。
- 安全清理必须确认工作树干净（包括未跟踪、被忽略的文件），且本地所有分支及当前 HEAD 的提交与实时远端分支 tip 一致。远端不可访问、分支删除、tip 变化、浅历史无法证明等均保留，不自动丢弃。保守策略可能留下实际上已安全保存的工作区；请先人工核对再决定是否 force 清理。
- 例如先调用 `cnb_git_list_workspaces({})`，再调用 `cnb_git_gc({minIdleSeconds:0,dryRun:true})` 查看候选，确认无活跃会话后按 ID 使用 `cleanup`，或明确设置 `dryRun:false` 逐页安全清理。旧客户端需刷新 MCP 工具列表。
- 默认磁盘预算 2048 MiB，统计当前服务根目录的实际分配块（含 Git 元数据），clone 前后、fetch/write/patch 前检查。超预算的新 clone 回滚自己的临时目录；已有工作区不回滚，commit/push/cleanup 仍可用于救出代码。fetch/patch/commit 过程中可能暂时超过预算，这是软门禁，不是文件系统硬配额。硬限额/宿主磁盘监控需另外配置。
- Compose 改为磁盘型匿名卷，不再使用 tmpfs。Kubernetes 模板使用磁盘型 2Gi emptyDir，Pod ephemeral-storage limit 3Gi；kubelet 超限可能驱逐，非同步写入硬配额。直接使用 Docker 可挂载独立磁盘目录，需保障 UID 1000 可写、宿主空间和文件系统配额。匿名卷不会随容器普通删除自动移除；确认不含需保留数据后用 Docker 卷管理命令清理。预算只统计当前进程根目录，不统计其他进程或异常退出留下的目录。
- 工作区仍为进程内临时状态，正常退出会删除该进程的工作区；重启/驱逐使旧 ID 失效，可能丢失未提交和未推送代码。升级前务必在旧实例内保存并推送所有工作，确认没有活跃开发会话，不能以重启替代安全回收。此版本不承诺跨进程持久化。256 MiB 内存基线需真实负载验证。

### 离线验证

```sh
docker build --target offline-test -t cnb-mcp-tunnel:offline-test .
docker run --rm --network none --memory 256m --memory-swap 256m cnb-mcp-tunnel:offline-test
# 已安装 Git、Node 和官方 CNB CLI 时也可以直接运行
node scripts/test-workspace-lifecycle.mjs
node scripts/test-native-git.mjs
```

测试对比官方 MCP 初始化和工具描述，验证 CLI 调用转发及合成令牌的凭据助手输出，并通过本地 bare 仓库验证原生 MCP 工具链与拒绝场景。实际 CNB HTTPS 权限、分支规则、服务端 CI 与 OpenAI 隧道连接需要单独验收。

## CNB CI/CD

将本项目同步至 CNB 后，`.cnb.yml` 在 `feat/**` push 和目标为 main 的 PR 上运行离线测试。CNB main push 先运行同套测试，再构建并发布 AMD64/ARM64 镜像，使用当前仓库制品库，生成提交 SHA 标签和 latest。首次运行需验证构建机能拉取 GHCR/NPM 依赖，并确认 CNB 制品库的自动登录权限。生产 Deployment 建议使用已验证的提交 SHA 标签或 digest，而不是 latest。CNB 方式仍然保留。GitHub 同时提供 GHCR 构建工作流（公开仓库标准 runner，不使用私有仓库构建分钟数），GitHub 与 CNB 的同步仍需要另外建立。

## 安全与验收

真实 Token 不进入 Git、Docker build context 或镜像层；不记录完整凭据。Kubernetes Secret 默认不是加密保险库，应限制读取权限并启用静态加密。子进程启动时移除 OpenAI API Key 和专用代理，但同 UID 子进程不构成强安全沙箱。只为可信用户提供具备适当权限的 Token。不要将 kubeconfig 或其他账号密钥挂入容器。

首次验收：镜像构建、`doctor --explain`、Pod ready、ChatGPT MCP 工具发现、CNB 私有仓库读取、测试分支触发构建（有权限时）、Secret 更新及滚动替换无同 ID 重叠。本工程尚未在实际 CNB 或 OpenAI 环境执行端到端验收。

## 参考

- https://github.com/openai/tunnel-client
- https://github.com/openai/tunnel-client/blob/master/docs/configuration.md
- https://docs.cnb.cool/zh/develops/mcp.html
- https://docs.cnb.cool/zh/build/grammar.html
- https://docs.cnb.build/zh/artifact/docker.html

## GHCR 镜像和 Kuboard

GitHub Actions 的 `Build and publish GHCR image` 在 main 的镜像相关文件变动或手动触发时，分别使用原生 AMD64 / ARM64 runner 构建，执行离线 MCP initialize / tools/list（256Mi 必须通过；128Mi 非阻塞测试），之后发布 multi-arch manifest。该离线测试不包含真实 OpenAI 隧道、真实 CNB API 或大日志负载，不可据此保证 128Mi 长期运行。

- 目标镜像：`ghcr.io/lingmiao-agent-os/cnb-mcp-tunnel:latest`
- 精确构建标签：`sha-<完整 Git commit SHA>`
- 构建结果：https://github.com/Lingmiao-Agent-OS/cnb-mcp-tunnel/actions
- 默认 GHCR 新包为 private；若保持私有，在 Kuboard 创建 `ghcr-pull` 镜像仓库凭据（GitHub 用户名 + classic PAT read:packages），在 Deployment 启用 imagePullSecrets。不要把 PAT 写入 Git。只有明确需要时才在 GitHub Package settings 手动设为 Public。
- Kuboard：创建 `cnb-tunnel-chatgpt` 命名空间，导入 `deploy/kuboard-secret-template.yaml`（仅在 Kuboard 内替换三个占位参数），再导入 `deploy/instance-template.yaml`。两者的 user01 名称必须匹配；如希望单次导入，用 `deploy/kuboard-instance.yaml`，已存在同名 Secret/Deployment 时先确认更新范围。
- 默认 256Mi，128Mi 实验时只调整 Deployment 的 memory limit；用 `kubectl top pod -n cnb-tunnel-chatgpt` 和 `kubectl describe pod -n cnb-tunnel-chatgpt <pod>` 观察实际负载及 OOMKilled。建议覆盖工具发现、实际仓库查询、日志读取等操作后再降低内存。也可在真实环境中读取 cgroup v2 memory.peak。没有测试通过前，不以 128Mi 作为生产承诺。
- 首次使用前应确认 Actions 成功且 GHCR 已存在目标标签；正式部署推荐固定 SHA 标签或 digest。
