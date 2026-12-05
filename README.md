# CNB MCP Tunnel

独立的 CNB 官方 MCP + OpenAI Secure MCP Tunnel 容器。一个镜像服务多个 CNB 账号，每个账号通过独立 Deployment/Pod、Secret 和 Tunnel ID 隔离。无需 Kubernetes Service、Ingress、PVC，也不需要暴露公网端口。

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
docker compose up -d
docker compose logs -f
```

| 环境变量 | 要求 | 说明 |
|---|---|---|
| CONTROL_PLANE_TUNNEL_ID | 必填 | 每个实例独立 |
| CONTROL_PLANE_API_KEY | 必填 | OpenAI Runtime Secret Key |
| CNB_TOKEN | 必填 | 当前实例的 CNB 访问凭据 |
| CONTROL_PLANE_HTTP_PROXY | 可选 | OpenAI 控制平面 HTTP CONNECT 代理；海外节点正常可不填 |

修改 `.env` 后，执行 `docker compose up -d --force-recreate`。不同实例使用不同的 env 文件与容器名；不要同时运行同 ID 的诊断/正式实例。

## K3s

```sh
kubectl apply -f deploy/namespace.yaml
cp .env.example user01.env
chmod 600 user01.env
# 编辑 user01.env，只保留实际需要的变量。
kubectl -n cnb-mcp create secret generic cnb-mcp-user01-secret \
  --from-env-file=user01.env
# 先将模板中的 registry.example.com/cnb-mcp-tunnel:1.0.0 改为实际镜像地址。
kubectl apply -f deploy/instance-template.yaml
kubectl -n cnb-mcp rollout status deployment/cnb-mcp-user01
kubectl -n cnb-mcp logs -f deployment/cnb-mcp-user01
```

私有制品库需配置 `imagePullSecrets`。如果只有部分节点有正确的出站网络，可在 Deployment 的 Pod spec 中配置对应 `nodeSelector` 或 affinity；默认不限定节点。新增用户时复制模板，把所有 `user01` 改为唯一用户标识，并创建对应 Secret。保留 `replicas: 1` 和 `Recreate`，不要配置 HPA。同一命名空间的 Kubernetes RBAC/Secret 访问权限需要独立管理；命名空间并非用户间的强安全边界。512Mi 内存限制是初始预算，需根据实测调整。

健康探针只监听 Pod 的 loopback，由 exec 探测，不需要公开端口。就绪后，在 ChatGPT 自定义 MCP 配置中选择 Tunnel，填入对应 ID；服务端提供 CNB 凭据。实际读写能力取决于 ChatGPT 账号和工作空间策略。

更新凭据：

```sh
kubectl -n cnb-mcp create secret generic cnb-mcp-user01-secret \
  --from-env-file=user01.env --dry-run=client -o yaml | kubectl apply -f -
kubectl -n cnb-mcp rollout restart deployment/cnb-mcp-user01
```

停用用户：`kubectl -n cnb-mcp scale deployment/cnb-mcp-user01 --replicas=0`。

## CNB CI/CD

将本项目同步至 CNB 后，`.cnb.yml` 在 CNB main push 事件构建并发布 AMD64/ARM64 镜像，使用当前仓库制品库，生成提交 SHA 标签和 latest。首次运行需验证构建机能拉取 GHCR/NPM 依赖，并确认 CNB 制品库的自动登录权限。生产 Deployment 建议使用已验证的提交 SHA 标签或 digest，而不是 latest。GitHub 不配置 Actions，因此提交代码本身不启动 GitHub 托管构建。GitHub 与 CNB 的同步需要另外建立。

## 安全与验收

真实 Token 不进入 Git、Docker build context 或镜像层；不记录完整凭据。Kubernetes Secret 默认不是加密保险库，应限制读取权限并启用静态加密。子进程启动时移除 OpenAI API Key 和专用代理，但同 UID 子进程不构成强安全沙箱。只为可信用户提供具备适当权限的 Token。不要将 kubeconfig 或其他账号密钥挂入容器。

首次验收：镜像构建、`doctor --explain`、Pod ready、ChatGPT MCP 工具发现、CNB 私有仓库读取、测试分支触发构建（有权限时）、Secret 更新及滚动替换无同 ID 重叠。本工程尚未在实际 CNB 或 OpenAI 环境执行端到端验收。

## 参考

- https://github.com/openai/tunnel-client
- https://github.com/openai/tunnel-client/blob/master/docs/configuration.md
- https://docs.cnb.cool/zh/develops/mcp.html
- https://docs.cnb.cool/zh/build/grammar.html
- https://docs.cnb.build/zh/artifact/docker.html
